/**
 * http.js —— 探针与下载共用的 HTTP 客户端。
 *
 * ## 为什么不用全局 fetch
 *
 * `fetch` 拿不到 TTFB，也不给"已经收到多少字节"的中间量；更要紧的是它
 * **不能塞一个已经建好的 socket**，所以做不了"自己开隧道、自己测首字节"。
 * 这里的每一条渠道、每一种传输都要在同一把尺子下比较，所以直接用
 * `node:https` / `node:http` 的 request，自己记时间戳。
 *
 * ## 失败分类是本文件的核心产出
 *
 * agent 看到 "ghfast.top 失败" 是没法决策的；看到 `dns` / `tcp-timeout` /
 * `tls-cert-expired` / `http-404` / `not-binary` / `no-range` 才知道下一步该换
 * 域名、换协议，还是干脆放弃这条渠道。分类在这里一次性做对。
 */

import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';

/** 统一的 UA：有些镜像对空 UA / 非浏览器 UA 直接 403。 */
export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/** 探针读的字节数：够算速度，又不至于把 8 个渠道一起拉成整文件。 */
export const PROBE_BYTES = 256 * 1024;

/** 一次探测默认预算。 */
export const PROBE_LIMITS = {
  connectMs: 3500,
  ttfbMs: 6000,
  totalMs: 8000,
};

/** 这些 host 的 URL 里可能带签名，日志里要截断。 */
const SECRET_QUERY_KEYS = new Set(['X-Amz-Signature', 'X-Amz-Credential', 'X-Amz-Security-Token', 'sig', 'token']);

/** 把 URL 里敏感的查询串打码，用于日志与错误信息。 */
export function redactUrl(raw) {
  try {
    const url = new URL(String(raw));
    let touched = false;
    for (const key of [...url.searchParams.keys()]) {
      if (SECRET_QUERY_KEYS.has(key)) {
        url.searchParams.set(key, '***');
        touched = true;
      }
    }
    return touched ? url.toString() : String(raw);
  } catch {
    return String(raw);
  }
}

/** 从错误里归纳出探测失败类型。 */
export function classifyError(error) {
  if (!error) return 'unknown';
  const code = String(error.code ?? '');
  const name = String(error.name ?? '');
  const msg = String(error.message ?? '');
  if (/ENOTFOUND|EAI_AGAIN|EAI_FAIL|ENODATA/.test(code)) return 'dns';
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS_CERT|CERT_HAS_EXPIRED/.test(code)) return 'tls-cert';
  if (/EPROTO|ERR_SSL|HANDSHAKE|wrong version number/.test(code) || /EPROTO|ERR_SSL/.test(msg)) return 'tls-handshake';
  if (/ETIMEDOUT|ESOCKETTIMEDOUT/.test(code)) return 'timeout';
  if (/ECONNREFUSED/.test(code)) return 'refused';
  if (/ECONNRESET|EPIPE/.test(code)) return 'reset';
  if (/EHOSTUNREACH|ENETUNREACH/.test(code)) return 'unreachable';
  // AbortError 只有 name，没有 code —— 只看 code+msg 会把它漏成 unknown
  if (/ABORT_ERR|abort/i.test(code + name + msg)) return 'aborted';
  return 'unknown';
}

/** 前 512 字节是不是 HTML（假成功的典型形态）。 */
export function looksLikeHtml(buf) {
  if (!buf || buf.length === 0) return false;
  const head = buf.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<!doctype html') || head.startsWith('<html')) return true;
  if (head.startsWith('<')) return true; // xml 错误页也算
  return false;
}

/**
 * 发一个 GET，只读到 `maxBytes` 就主动断开。
 *
 * @param {string} rawUrl
 * @param {object} opts
 * @param {import('node:https').Agent} [opts.agent] 隧道 agent（不给就是直连）
 * @param {Record<string,string>} [opts.headers]
 * @param {{start?:number,end?:number}} [opts.range] 请求的字节区间
 * @param {number} [opts.maxBytes] 最多读多少字节（默认 256KB，0 = 只读头）
 * @param {number} [opts.connectMs]
 * @param {number} [opts.ttfbMs]
 * @param {number} [opts.totalMs]
 * @param {number} [opts.follow] 最多跟随几次 302（默认 5）
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{
 *   ok: boolean, status: number, finalUrl: string, hops: number,
 *   ttfbMs: number, elapsedMs: number, bytes: number, speed: number,
 *   contentType: string, contentLength: number|null, contentRange: string|null,
 *   acceptRanges: string|null, html: boolean, body: Buffer, error: string|null,
 *   failure: string|null
 * }>}
 */
export async function getBytes(rawUrl, opts = {}) {
  const {
    agent, headers = {}, range, maxBytes = PROBE_BYTES,
    connectMs = PROBE_LIMITS.connectMs,
    ttfbMs = PROBE_LIMITS.ttfbMs,
    totalMs = PROBE_LIMITS.totalMs,
    follow = 5,
    allowHtml = false,
    signal,
  } = opts;

  const startedAt = Date.now();
  let url = String(rawUrl);
  let hops = 0;
  let firstByteAt = 0;

  for (;;) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return fail('dns', `不是合法 URL：${redactUrl(url)}`, { startedAt, hops });
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return fail('unknown', `不支持的协议 ${parsed.protocol}`, { startedAt, hops });
    }

    const isHttps = parsed.protocol === 'https:';
    const mod = isHttps ? https : http;

    const reqHeaders = {
      'user-agent': UA,
      accept: '*/*',
      'accept-encoding': 'identity',
      ...headers,
    };
    if (range && Number.isFinite(range.start)) {
      const end = Number.isFinite(range.end) ? range.end : '';
      reqHeaders.range = `bytes=${range.start}-${end}`;
    }

    const result = await once(mod, {
      url: parsed,
      isHttps,
      agent,
      headers: reqHeaders,
      maxBytes,
      connectMs,
      ttfbMs,
      totalMs,
      signal,
      startedAt,
    });

    if (result.redirectTo && hops < follow) {
      hops += 1;
      url = result.redirectTo;
      // 跨 host 重定向时不要把 Authorization 带过去
      if (!sameHost(result.redirectTo, parsed) && reqHeaders.authorization) {
        delete reqHeaders.authorization;
      }
      if (firstByteAt === 0) firstByteAt = result.ttfbAt;
      continue;
    }

    // 连都没连上（status 0）：错误分类已经在 once() 里做过了，直接带出去。
    // 不要掉到下面的"bytes===0 → empty"分支，那会把 DNS 失败/证书过期统统说成"没数据"。
    if (result.status === 0) {
      return {
        ...result,
        ok: false,
        failure: result.failure ?? 'unknown',
        error: result.error ?? '连接失败',
        finalUrl: url,
        hops,
      };
    }

    if (result.status >= 400) {
      const kind = result.status >= 500 ? `http-${result.status}` : `http-${result.status}`;
      return {
        ...result,
        ok: false,
        failure: kind,
        error: `HTTP ${result.status}`,
        finalUrl: url,
        hops,
      };
    }

    // 200/206 才算候选成功，但还要看内容像不像目标
    //
    // `allowHtml` 是为**索引/元数据**请求准备的：PyPI 的 simple 索引本身就是 HTML
    // 页面，把它按"HTML = 假成功"判死会让每个 pip 镜像都显示不可用。
    // 只有明确知道自己要读 HTML 的调用方才传这个开关。
    const html = looksLikeHtml(result.body);
    const askedRange = Boolean(range && Number.isFinite(range.start));
    const gotRange = Boolean(result.contentRange);
    let failure = null;
    if (result.bytes === 0) failure = 'empty';
    else if (html && !allowHtml) failure = 'not-binary';
    else if (askedRange && !gotRange && result.status === 200) failure = 'no-range';

    return {
      ...result,
      ok: failure === null,
      failure,
      error: failure ? describeFailure(failure, result) : null,
      finalUrl: url,
      hops,
      html,
      // 206 的 content-length 是"这一段的长度"，不是文件总长。
      // 总长只能从 Content-Range 的尾巴拿：`bytes 0-262143/2058893`
      totalSize: totalFromContentRange(result.contentRange) ?? result.contentLength ?? null,
    };
  }
}

function sameHost(a, b) {
  try {
    return new URL(a).host === b.host;
  } catch {
    return false;
  }
}

function describeFailure(failure, result) {
  switch (failure) {
    case 'empty': return '连上但没有返回任何字节';
    case 'not-binary': return '返回的是 HTML（多半是错误页/欢迎页，假成功）';
    case 'no-range': return '不支持 Range，无法分段';
    default: return failure;
  }
}

function fail(failure, message, { startedAt, hops }) {
  return {
    ok: false, failure, error: message, status: 0, finalUrl: '',
    hops, ttfbMs: 0, elapsedMs: Date.now() - startedAt, bytes: 0, speed: 0,
    contentType: '', contentLength: null, contentRange: null, acceptRanges: null,
    html: false, body: Buffer.alloc(0),
  };
}

/** 真正发一次请求并读字节。重定向不在这里跟，交回上层计数。 */
function once(mod, o) {
  return new Promise((resolve) => {
    const { url, headers, maxBytes, connectMs, ttfbMs, totalMs, signal, startedAt } = o;
    // agent 可能是单个 Agent，也可能是 { https, http } 一对（transport.direct() 给的是后者）
    const agent = o.agent && (o.agent.https || o.agent.http)
      ? (o.isHttps ? o.agent.https : o.agent.http)
      : o.agent;
    let ttfbAt = 0;
    let firstByteAt = 0;
    let settled = false;
    const chunks = [];
    let received = 0;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve(payload);
    };

    let req;
    try {
      req = mod.request({
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (o.isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers,
        ...(agent ? { agent } : {}),
        ...(o.isHttps ? { servername: url.hostname } : {}),
      });
    } catch (error) {
      finish({
        status: 0, error: String(error?.message ?? error), failure: classifyError(error),
        ttfbMs: 0, ttfbAt: 0, elapsedMs: Date.now() - startedAt, bytes: 0, speed: 0,
        contentType: '', contentLength: null, contentRange: null, acceptRanges: null,
        body: Buffer.alloc(0), redirectTo: null,
      });
      return;
    }

    const totalTimer = setTimeout(() => {
      const err = new Error(`总时长超过 ${totalMs}ms`);
      err.code = 'ETIMEDOUT';
      try { req.destroy(err); } catch { /* ignore */ }
      finish({
        status: 0, error: `总时长超过 ${totalMs}ms`, failure: 'timeout',
        ttfbMs: ttfbAt ? ttfbAt - startedAt : 0, ttfbAt,
        elapsedMs: Date.now() - startedAt, bytes: received, speed: received / Math.max(0.001, (Date.now() - startedAt) / 1000),
        contentType: '', contentLength: null, contentRange: null, acceptRanges: null,
        body: Buffer.concat(chunks), redirectTo: null,
      });
    }, totalMs);
    totalTimer.unref?.();

    const onAbort = () => {
      const err = new Error('aborted');
      err.code = 'ABORT_ERR';
      try { req.destroy(err); } catch { /* ignore */ }
    };
    if (signal) {
      if (signal.aborted) {
        finish({
          status: 0, error: 'aborted', failure: 'aborted', ttfbMs: 0, ttfbAt: 0,
          elapsedMs: 0, bytes: 0, speed: 0, contentType: '', contentLength: null,
          contentRange: null, acceptRanges: null, body: Buffer.alloc(0), redirectTo: null,
        });
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    // 连接超时：socket 还没建立就超时
    req.setTimeout(connectMs, () => {
      if (!ttfbAt) {
        const err = new Error(`连接超时 ${connectMs}ms`);
        err.code = 'ETIMEDOUT';
        try { req.destroy(err); } catch { /* ignore */ }
      }
    });

    req.on('socket', (socket) => {
      socket.once('connect', () => {
        // 连上之后改用首字节计时
        try { req.setTimeout(ttfbMs); } catch { /* ignore */ }
      });
      socket.once('secureConnect', () => {
        try { req.setTimeout(ttfbMs); } catch { /* ignore */ }
      });
    });

    req.on('response', (res) => {
      ttfbAt = Date.now();
      firstByteAt = ttfbAt;

      const status = Number(res.statusCode ?? 0);
      const location = res.headers.location;
      if (status >= 300 && status < 400 && location) {
        const redirectTo = new URL(location, url).toString();
        res.resume();
        finish({
          status, redirectTo, error: null, failure: null,
          ttfbMs: ttfbAt - startedAt, ttfbAt,
          elapsedMs: Date.now() - startedAt, bytes: 0, speed: 0,
          contentType: String(res.headers['content-type'] ?? ''),
          contentLength: numOrNull(res.headers['content-length']),
          contentRange: res.headers['content-range'] ?? null,
          acceptRanges: res.headers['accept-ranges'] ?? null,
          body: Buffer.alloc(0),
        });
        return;
      }

      res.on('data', (chunk) => {
        if (settled) return;
        chunks.push(chunk);
        received += chunk.length;
        if (maxBytes > 0 && received >= maxBytes) {
          try { res.destroy(); } catch { /* ignore */ }
          done();
        }
      });
      res.on('end', done);
      res.on('error', (error) => {
        finish({
          status, redirectTo: null, error: String(error?.message ?? error),
          failure: classifyError(error), ttfbMs: ttfbAt - startedAt, ttfbAt,
          elapsedMs: Date.now() - startedAt, bytes: received,
          speed: received / Math.max(0.001, (Date.now() - startedAt) / 1000),
          contentType: String(res.headers['content-type'] ?? ''),
          contentLength: numOrNull(res.headers['content-length']),
          contentRange: res.headers['content-range'] ?? null,
          acceptRanges: res.headers['accept-ranges'] ?? null,
          body: Buffer.concat(chunks),
        });
      });

      function done() {
        const elapsed = Date.now() - startedAt;
        const body = Buffer.concat(chunks);
        // 速度只算"首字节之后"的传输段：把 DNS/握手算进去会把慢连接显示成快连接
        const transferMs = Math.max(1, elapsed - (ttfbAt - startedAt));
        finish({
          status, redirectTo: null, error: null, failure: null,
          ttfbMs: ttfbAt - startedAt, ttfbAt, elapsedMs: elapsed,
          bytes: body.length,
          speed: (body.length / transferMs) * 1000,
          contentType: String(res.headers['content-type'] ?? ''),
          contentLength: numOrNull(res.headers['content-length']),
          contentRange: res.headers['content-range'] ?? null,
          acceptRanges: res.headers['accept-ranges'] ?? null,
          body,
        });
      }
    });

    req.on('error', (error) => {
      finish({
        status: 0, redirectTo: null, error: `${String(error?.message ?? error)}${error?.code ? ` [${error.code}]` : ''}`,
        failure: classifyError(error), ttfbMs: firstByteAt ? firstByteAt - startedAt : 0,
        ttfbAt: firstByteAt, elapsedMs: Date.now() - startedAt, bytes: received,
        speed: received / Math.max(0.001, (Date.now() - startedAt) / 1000),
        contentType: '', contentLength: null, contentRange: null, acceptRanges: null,
        body: Buffer.concat(chunks),
      });
    });

    req.end();
  });
}

function numOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * 发一个请求只取响应体（JSON / 文本），带重定向与大小上限。
 * 用于解析 GitHub API、npm 元数据、PyPI JSON。
 */
export async function getJson(rawUrl, opts = {}) {
  // 32MB 而不是 4MB：PyPI 的"整包 JSON"随版本数增长，numpy 已经 5.36MB。
  // 4MB 上限会**正好切在 JSON 中间**，下游只看到 `Unterminated string in JSON
  // at position 4207166` —— 看起来像镜像坏了，其实是自己读少了（实测踩过）。
  const limit = opts.maxBytes ?? 32 * 1024 * 1024;
  const res = await getBytes(rawUrl, {
    ...opts,
    maxBytes: limit,
    range: undefined,
    totalMs: opts.totalMs ?? 15000,
    ttfbMs: opts.ttfbMs ?? 10000,
  });
  if (!res.ok) throw Object.assign(new Error(res.error ?? `HTTP ${res.status}`), { failure: res.failure, status: res.status });
  // 被 maxBytes 截断时说清楚是截断，别让 JSON.parse 抛一句看不懂的话
  if (res.contentLength != null && res.bytes < res.contentLength) {
    throw Object.assign(
      new Error(`响应 ${res.contentLength} 字节，只读到 ${res.bytes} 字节（超过上限 ${limit}），已截断`),
      { failure: 'truncated', status: res.status },
    );
  }
  try {
    return JSON.parse(res.body.toString('utf8'));
  } catch (error) {
    throw Object.assign(new Error(`响应不是 JSON：${String(error?.message ?? error)}`), { failure: 'not-json' });
  }
}

/** 从 `Content-Range: bytes 0-1/12345` 里取总大小。 */
export function totalFromContentRange(value) {
  if (!value) return null;
  const m = /\/\s*(\d+)\s*$/.exec(String(value));
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

/** 从 `Content-Disposition` 里取文件名。 */
export function filenameFromDisposition(value) {
  if (!value) return null;
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(String(value));
  if (star) {
    try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch { return star[1].trim(); }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(String(value));
  return plain ? plain[1].trim() : null;
}
