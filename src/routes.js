/**
 * routes.js —— 给浏览器半边（设置页 + 闪电浮窗）用的 HTTP 路由。
 *
 * ## 为什么走 HTTP 而不是 `host.call`
 *
 * 我们是**静态 client 半边**（`window.__ModuleLoader__.load({factory(require)})`）。
 * `host.call` 只存在于 `cordis_run` 生成的**动态半边**；静态半边能用的只有
 * `fetch`。dshmarket 也是这么做的（`fetch(api('/dsh-market/api/v1/...'))`）。
 *
 * ## 安全边界（按用途分权，不是一刀切）
 *
 * - `transport/test`：**只允许回环地址**（127.0.0.1 / ::1 / localhost）。
 *   它的用途是"测我刚填的代理口通不通"，允许任意地址就等于给了一个
 *   从浏览器发起内网探测的 SSRF 跳板。
 * - `mirror/test`：**必须拒绝私网/回环**。镜像源是公网 URL，
 *   允许回环就是把上面那条禁令绕过去了（先 mirror/test 打内网，再 transport/test 收结果）。
 * - `reveal`：只允许打开**下载目录内**的文件，防止用它当"任意文件浏览器"。
 * - 所有 POST：同源校验 + JSON body 上限 64KB。
 */

import { existsSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { getBytes, UA } from './http.js';
import {
  describeSettings, getSettings, validateSettings, writeConfig,
} from './config.js';
import { discoverTransports, parseProxyUrl, probeTransport } from './transport.js';
import { channelCatalog, githubRelays, hfMirrors, npmMirrors, pypiMirrors } from './channels.js';
import { healthTable, listJobs, pruneHealth, putJob } from './store.js';
import { cancelLive, liveJob, liveIds } from './jobs.js';
import {
  bytes, cwdOf, describeError, dshHome, rate, serviceOf, stateDir,
} from './shared.js';

// 带插件名前缀，避免与别的插件的 /api/v1 撞车
const PREFIX = '/dsh-download-router-go/api/v1';
const MAX_BODY = 64 * 1024;

/* ------------------------------------------------------------------ 基础 */

function sendJson(response, status, payload) {
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
  });
  response.end(JSON.stringify(payload ?? {}));
}

/** Host 必须指的是回环 authority（防 DNS rebinding）。缺席则放行（桌面代理会剥头）。 */
function loopbackHost(request) {
  const host = request.headers?.host;
  if (host === undefined) return true;
  const lower = String(host).toLowerCase();
  const name = lower.startsWith('[') ? lower.slice(0, lower.indexOf(']') + 1) : lower.split(':')[0];
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]';
}

/** 同源校验：Origin 缺席放行（非页面调用），存在则必须与 Host 相同。 */
function sameOrigin(request) {
  if (!loopbackHost(request)) return false;
  const origin = request.headers?.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;   // `Origin: null`（沙箱 iframe / data:）按拒绝处理
  }
}

async function readJsonBody(request, maxBytes = MAX_BODY) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) throw new Error('请求体过大');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

/** 内网 / 回环 / 链路本地 —— mirror/test 一律拒绝。 */
export function isPrivateHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '0.0.0.0' || host === '::') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return true;          // fc00::/7 唯一本地
  if (/^fe80:/.test(host)) return true;                      // 链路本地
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;                 // 云元数据 169.254.169.254
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;        // CGNAT
  }
  return false;
}

/** 只允许回环的探测目标。 */
function isLoopbackHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

/* --------------------------------------------------- 进度采样（滑窗 ETA） */

/**
 * 每个 job 的最近若干次 (时间, 已下字节) 采样。
 *
 * **为什么不用 `progress.speed` 直接算 ETA**：那是"从头到现在的平均速度"，
 * 下到 90% 时网速掉了一半，它还会告诉你"还剩 3 秒"。用户看到的应该是最
 * 近这十秒的真实趋势，所以这里留一个 10 秒滑窗。
 */
const samples = new Map();
const WINDOW_MS = 10_000;

function sample(jobId, doneBytes) {
  const now = Date.now();
  const list = samples.get(jobId) ?? [];
  list.push({ at: now, bytes: Number(doneBytes) || 0 });
  while (list.length > 2 && now - list[0].at > WINDOW_MS) list.shift();
  samples.set(jobId, list);
  return list;
}

/** 用滑窗算速度；样本不足退回下载器自己报的速度。 */
function windowSpeed(jobId, doneBytes, fallback) {
  const list = sample(jobId, doneBytes);
  if (list.length >= 2) {
    const first = list[0];
    const last = list[list.length - 1];
    const dt = (last.at - first.at) / 1000;
    const db = last.bytes - first.bytes;
    if (dt >= 1 && db > 0) return db / dt;
  }
  return Number(fallback) > 0 ? Number(fallback) : 0;
}

function forgetSamples(jobId) {
  samples.delete(jobId);
}

/* ------------------------------------------------------------ 单个任务 */

function percentOf(done, total) {
  if (!Number.isFinite(total) || total <= 0) return null;
  // 下载器的 percent 已经是一位小数；这里再兜一次，避免浮点抖出 100.04
  return Math.min(100, Math.round((done / total) * 1000) / 10);
}

/** 把一个任务（活句柄或持久化记录）折成浮窗要的形状。 */
function jobView(record, live) {
  const total = Number(record?.size ?? live?.progress?.size ?? 0) || 0;
  const running = Boolean(live) && (record?.status ?? 'running') === 'running';
  const done = Number(running ? live?.progress?.bytes : record?.bytes) || 0;
  const speed = running
    ? windowSpeed(record.id, done, live?.progress?.speed)
    : Number(record?.speed) || 0;
  // 百分比一律从字节数重算。持久化的 record.percent 是"开始时写下的 0"，
  // 已完成/失败的任务会永远显示 0%（实测：`已下 2.7 KB / 共 2.7 KB · 0%`）。
  const pct = total > 0
    ? percentOf(done, total)
    : (Number.isFinite(record?.percent) && record.percent != null ? record.percent : null);
  const remaining = total > 0 ? Math.max(0, total - done) : null;
  const etaSec = running && speed > 0 && remaining != null ? Math.round(remaining / speed) : null;

  // 老记录只写了 dest（早期没写 path/filename），这里兜回来：
  // 浮窗标题要显示文件名、/reveal 要真能打开，不能只给一个 jobId。
  const filePath = record?.path ?? record?.dest ?? null;
  const fileName = record?.filename ?? (filePath ? basename(filePath) : null);

  return {
    id: record.id,
    filename: fileName,
    path: filePath,
    status: running ? 'running' : (record.status ?? 'unknown'),
    percent: pct,
    bytes: done,
    total,
    bytesText: bytes(done),
    totalText: total ? bytes(total) : null,
    speed,
    speedText: speed > 0 ? rate(speed) : null,
    etaSec,
    // 绝对完成时间优先于"还剩 N 秒"——用户更想知道几点完事
    etaAt: etaSec != null ? new Date(Date.now() + etaSec * 1000).toISOString() : null,
    segments: record.segments ?? live?.progress?.segments ?? null,
    channel: record.channel ?? null,
    transport: record.transport ?? null,
    viaProxy: String(record.transport ?? '').startsWith('proxy:'),
    resumed: Boolean(record.resumed),
    verified: record.verified ?? null,
    failure: record.failure ?? null,
    error: record.error ?? null,
    startedAt: record.startedAt ?? null,
    updatedAt: record.updatedAt ?? null,
    finishedAt: record.finishedAt ?? null,
    live: Boolean(live),
  };
}

/** 合并"活句柄"与"持久化记录"，只返回最近 limit 条，按 startedAt 倒序。 */
function collectJobs(limit = 20) {
  const records = listJobs();
  const byId = new Map(records.map((r) => [r.id, r]));
  // 活句柄可能还没有持久化记录（刚开始那一瞬间）
  for (const id of liveIds()) {
    if (!byId.has(id)) {
      const handle = liveJob(id);
      byId.set(id, {
        id,
        status: 'running',
        filename: handle?.dest ? String(handle.dest).split(/[\\/]/).pop() : null,
        path: handle?.dest ?? null,
        size: handle?.size ?? 0,
        startedAt: Date.now(),
      });
    }
  }
  const views = [...byId.values()]
    .map((record) => jobView(record, liveJob(record.id)))
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));

  const active = views.filter((v) => v.status === 'running');
  const recent = views.filter((v) => v.status !== 'running');
  // 收尾的任务不再需要滑窗采样，顺手清掉防止无限增长
  for (const id of [...samples.keys()]) {
    if (!active.some((v) => v.id === id)) forgetSamples(id);
  }
  return {
    active,
    recent: recent.slice(0, Math.max(0, limit - active.length)),
    total: views.length,
  };
}

/* --------------------------------------------------- 汇总（每 2 秒轮询） */

/**
 * 极简汇总，给闪电图标用（`/downloads/summary`）。
 * **刻意压到 200 字节内**：它是最频繁的那个请求。
 *
 * 状态只看"最近半小时内结束的"任务：否则三天前一次失败会把闪电永久钉在
 * "下载失败"上——用户会以为现在还有东西在失败（实测就是这样）。
 */
const FAIL_FRESH_MS = 30 * 60 * 1000;
function isFresh(record, now) {
  const at = Number(record?.finishedAt ?? record?.updatedAt ?? record?.startedAt ?? 0);
  return at > 0 && now - at < FAIL_FRESH_MS;
}

function buildSummary() {
  const { active, recent } = collectJobs(50);
  const now = Date.now();
  const failedFresh = recent.filter((v) => v.status === 'failed' && isFresh(v, now)).length;
  const failedTotal = recent.filter((v) => v.status === 'failed').length;
  const doneFresh = recent.filter((v) => v.status === 'completed' && isFresh(v, now)).length;

  if (active.length === 0) {
    return {
      v: 1,
      state: failedFresh > 0 ? 'failed' : doneFresh > 0 ? 'done' : 'idle',
      active: 0,
      failed: failedFresh,
      failedTotal,
      done: doneFresh,
    };
  }

  // 多个任务时取"最快能完事的那条"的百分比做主数字？不——取总进度更诚实
  const withTotal = active.filter((v) => v.total > 0);
  let pct = 0;
  let etaSec = null;
  if (withTotal.length > 0) {
    const totalSum = withTotal.reduce((s, v) => s + v.total, 0);
    const doneSum = withTotal.reduce((s, v) => s + v.bytes, 0);
    pct = Math.min(100, Math.round((doneSum / totalSum) * 1000) / 10);
    const speeds = withTotal.map((v) => v.speed).filter((s) => s > 0);
    const speedSum = speeds.reduce((s, x) => s + x, 0);
    if (speedSum > 0) etaSec = Math.round((totalSum - doneSum) / speedSum);
  } else {
    // 拿不到总大小：报不确定态，绝不编一个假百分比
    pct = null;
  }
  return {
    v: 1,
    state: 'running',
    active: active.length,
    pct,
    eta: etaSec,
    failed: failedFresh,
    failedTotal,
    done: doneFresh,
  };
}

/* ------------------------------------------------------------------ 路由 */

/**
 * 注册全部路由。返回 disposer；宿主没有 webServer 时返回 null（不抛）。
 */
export function registerRoutes(ctx) {
  // 两件事都别做错，否则路由一条都注册不上、浏览器端只看到 HTTP 404：
  //   ① 不能用 `ctx.get('webServer')` —— 未 inject 的服务恒为 undefined；
  //   ② **注册必须发生在 `ctx.inject` 的回调里** —— 回调是"服务可用时"才跑，
  //      在 apply 同步流程里立刻去取，那一刻服务通常还没就位（实测回调延后 ~5s）。
  const disposers = [];
  let mounted = false;

  const wire = () => {
    try {
      ctx?.inject?.(['webServer'], (hostCtx) => {
        const server = hostCtx?.webServer;
        if (!server || typeof server.register !== 'function') {
          ctx?.logger?.warn?.('[dsh-download-router-go] 拿到 webServer 但它没有 register()');
          return;
        }
        mountAll(server);
      });
    } catch (error) {
      ctx?.logger?.warn?.(`[dsh-download-router-go] 接不上 webServer，设置页与浮窗不可用：${describeError(error)}`);
    }
  };

  const mountAll = (server) => {
    if (mounted) return;
    mounted = true;
    const mount = (path, handler) => {
      disposers.push(server.register({ kind: 'exact', path: `${PREFIX}${path}`, handler }));
    };

  /* ---- GET /status：环境 + 配置概览（缓存 60s，探测是异步的，别阻塞首屏） */
  let statusCache = null;
  mount('/status', async (request, response) => {
    if (request.method !== 'GET') return sendJson(response, 405, { error: 'method-not-allowed' });
    try {
      const now = Date.now();
      if (statusCache && now - statusCache.at < 60_000) return sendJson(response, 200, statusCache.value);

      // v2 起配置落在 <stateDir>/settings.json（不经过 configEditor，
      // 因为 patch 插入的条目改不动），所以设置页永远可写。
      const settings = { ...describeSettings(), writable: true };
      const discovery = await discoverTransports(ctx, { env: process.env });
      const transports = [];
      for (const t of discovery.transports) {
        if (t.kind === 'direct') {
          transports.push({ id: 'direct', kind: 'direct', alive: true, note: t.note ?? '直连' });
          continue;
        }
        // 判活要发真 CONNECT，慢但有意义；并行跑，整体上限 8s
        transports.push({
          id: t.id,
          kind: 'proxy',
          endpoint: `${t.endpoint.host}:${t.endpoint.port}`,
          proto: t.proto,
          source: t.source,
          alive: null,
          note: t.note ?? null,
        });
      }
      const value = {
        v: 1,
        host: { node: process.version, platform: process.platform, arch: process.arch, dshHome: dshHome(), stateDir: stateDir() },
        settings,
        transports,
        sources: discovery.sources,
        downloadDir: resolveDownloadDir(ctx),
        catalog: channelCatalog(),
        health: healthTable().slice(0, 20),
      };
      statusCache = { at: now, value };
      return sendJson(response, 200, value);
    } catch (error) {
      return sendJson(response, 200, { v: 1, error: describeError(error) });
    }
  });

  /* ---- POST /transport/test：测一个代理口（**只允许回环目标**） */
  mount('/transport/test', async (request, response) => {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method-not-allowed' });
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted-origin' });
    let body;
    try { body = await readJsonBody(request); } catch (error) {
      return sendJson(response, 400, { error: describeError(error) });
    }
    const parsed = parseProxyUrl(body?.endpoint ?? '');
    if (!parsed) return sendJson(response, 400, { error: 'endpoint 格式应为 127.0.0.1:7897 或 socks5://127.0.0.1:1080' });
    if (!isLoopbackHost(parsed.host)) {
      return sendJson(response, 400, {
        error: '只允许测试本机回环地址（127.0.0.1 / localhost / ::1）：代理口必须在本机',
      });
    }
    const proto = body?.proto === 'socks5' ? 'socks5' : parsed.proto;
    const transport = {
      id: `proxy:${parsed.host}:${parsed.port}:${proto}`,
      kind: 'proxy',
      endpoint: { host: parsed.host, port: parsed.port },
      proto,
      note: 'setting-test',
    };
    // 8 秒上限：CONNECT 2.5s + TLS 6s 已够，再慢就是死的
    const verdict = await Promise.race([
      probeTransport(transport, { host: 'api.github.com', port: 443 }),
      new Promise((r) => setTimeout(() => r({ alive: false, failure: 'timeout', error: '探测超过 8 秒' }), 8000).unref?.()),
    ]).catch((error) => ({ alive: false, error: describeError(error), failure: 'unknown' }));
    return sendJson(response, 200, {
      v: 1,
      endpoint: `${parsed.host}:${parsed.port}`,
      proto,
      alive: Boolean(verdict.alive),
      connectMs: verdict.connectMs ?? null,
      tlsMs: verdict.tlsMs ?? null,
      ttfbMs: verdict.ttfbMs ?? null,
      failure: verdict.failure ?? null,
      error: verdict.error ?? null,
      // 端口开着但 CONNECT 被拒 → 那是个普通 HTTP 服务，不是代理
      hint: verdict.alive === false && verdict.failure === 'reset'
        ? '端口能连上但拒绝 CONNECT：这多半是个普通 HTTP 服务，不是代理口。'
        : undefined,
    });
  });

  /* ---- POST /mirror/test：测一个镜像源（**必须拒绝私网**） */
  mount('/mirror/test', async (request, response) => {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method-not-allowed' });
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted-origin' });
    let body;
    try { body = await readJsonBody(request); } catch (error) {
      return sendJson(response, 400, { error: describeError(error) });
    }

    // 可以从配置里按 id 取，也可以直接给一条还没保存的 url（"先测再存"）
    let url = typeof body?.url === 'string' ? body.url.trim() : '';
    let allowHtml = Boolean(body?.allowHtml);
    if (!url && body?.kind && body?.id) {
      const kind = String(body.kind);
      if (kind === 'npm') {
        // 只查 npm 表。早期写成 `npmMirrors().find(...) ?? pypiMirrors().find(...)`，
        // 于是一个 pypi 的 id 传进来也能命中、拼出 `${simple}/is-number` 这种不存在的
        // 路径，测出一个假的 404 让人以为那条 npm 源坏了。
        const hit = npmMirrors().find((m) => m.id === body.id);
        if (hit?.base) url = `${hit.base}/is-number`;
        else return sendJson(response, 404, { error: `npm 源里没有 ${body.id}` });
      } else if (kind === 'pypi') {
        const hit = pypiMirrors().find((m) => m.id === body.id);
        if (hit?.simple) { url = `${hit.simple}/is-number/`; allowHtml = true; }
        else return sendJson(response, 404, { error: `PyPI 源里没有 ${body.id}` });
      } else if (kind === 'hf') {
        const hit = hfMirrors().find((m) => m.id === body.id);
        // 树接口比 resolve 小得多，用来判断"这个镜像活着"
        if (hit?.endpoint) url = `${String(hit.endpoint).replace(/\/+$/, '')}/api/models/gpt2/tree/main`;
        else return sendJson(response, 404, { error: `HF 镜像里没有 ${body.id}` });
      } else if (kind === 'github') {
        // 中转站没法凭空造一个资产，统一拿一个小文件试：raw 的 LICENSE（约 1KB）
        const hit = githubRelays().find((m) => m.id === body.id);
        const raw = 'https://raw.githubusercontent.com/BurntSushi/ripgrep/14.1.1/LICENSE-MIT';
        if (hit?.prefix) {
          url = hit.replaceHost
            ? raw.replace('raw.githubusercontent.com', String(hit.prefix).replace(/^https?:\/\//, '').replace(/\/+$/, ''))
            : (String(hit.prefix).includes('{url}')
              ? String(hit.prefix).replace('{url}', encodeURIComponent(raw))
              : `${String(hit.prefix).replace(/\/+$/, '')}/${raw}`);
        } else {
          return sendJson(response, 404, { error: `GitHub 中转里没有 ${body.id}` });
        }
      } else {
        return sendJson(response, 400, { error: `不认识的 kind：${kind}（可用 npm / pypi / hf / github）` });
      }
    }
    if (!url) return sendJson(response, 400, { error: '给 url，或 kind+id' });

    let parsedUrl;
    try { parsedUrl = new URL(url); } catch { return sendJson(response, 400, { error: 'url 不合法' }); }
    if (!/^https?:$/.test(parsedUrl.protocol)) return sendJson(response, 400, { error: '只支持 http(s)' });
    if (isPrivateHost(parsedUrl.hostname)) {
      return sendJson(response, 400, { error: '镜像源不能指向本机或内网地址' });
    }

    const started = Date.now();
    const result = await getBytes(url, {
      signal: AbortSignal.timeout(10_000),
      connectMs: 4000, ttfbMs: 8000, totalMs: 10_000,
      allowHtml,
      headers: { 'user-agent': UA },
    }).catch((error) => ({ ok: false, error: describeError(error), failure: 'unknown' }));

    return sendJson(response, 200, {
      v: 1,
      url,
      ok: Boolean(result.ok),
      status: result.status ?? 0,
      ttfbMs: result.ttfbMs ?? null,
      elapsedMs: result.elapsedMs ?? Date.now() - started,
      speed: result.speed ?? null,
      speedText: result.speed ? rate(result.speed) : null,
      bytes: result.bytes ?? 0,
      failure: result.failure ?? null,
      error: result.error ?? null,
      // 403 多半是 WAF 按 TLS 指纹拦 node（curl 能过）——如实说出来
      hint: result.status === 403 ? '403：可能是 WAF 按 TLS 指纹拦 node（curl 能过，本插件过不去）' : undefined,
    });
  });

  /* ---- GET /health、POST /health/reset */
  mount('/health', async (request, response) => {
    if (request.method !== 'GET') return sendJson(response, 405, { error: 'method-not-allowed' });
    return sendJson(response, 200, { v: 1, table: healthTable() });
  });
  mount('/health/reset', async (request, response) => {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method-not-allowed' });
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted-origin' });
    // pruneHealth() 是"清空全部条目"，返回 void —— 自己数前后条数
    const before = healthTable().length;
    pruneHealth();
    const after = healthTable().length;
    return sendJson(response, 200, { v: 1, removed: Math.max(0, before - after), before, after });
  });

  /* ---- GET /downloads、/downloads/summary（浮窗的两个轮询） */
  mount('/downloads/summary', async (request, response) => {
    if (request.method !== 'GET') return sendJson(response, 405, { error: 'method-not-allowed' });
    return sendJson(response, 200, buildSummary());
  });
  mount('/downloads', async (request, response) => {
    if (request.method !== 'GET') return sendJson(response, 405, { error: 'method-not-allowed' });
    const url = new URL(String(request.url ?? ''), 'http://localhost');
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20));
    const { active, recent, total } = collectJobs(limit);
    return sendJson(response, 200, { v: 1, active, recent, total });
  });

  /* ---- POST /cancel：浮窗的取消按钮（保留 .part，下次能续传） */
  mount('/cancel', async (request, response) => {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method-not-allowed' });
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted-origin' });
    let body;
    try { body = await readJsonBody(request); } catch (error) {
      return sendJson(response, 400, { error: describeError(error) });
    }
    const jobId = typeof body?.jobId === 'string' ? body.jobId.trim() : '';
    if (!jobId) return sendJson(response, 400, { error: '给 jobId' });

    const record = listJobs().find((job) => job.id === jobId);
    if (!record) return sendJson(response, 404, { error: `没有这个任务：${jobId}` });

    const wasLive = cancelLive(jobId);
    // 取消也要落到持久化记录里：句柄被摘掉了，但 store 还写着 running 的话，
    // 用户会看到一个永远 0% 的"下载中"。这是早期最招人烦的那个 bug。
    putJob({
      id: jobId,
      status: 'cancelled',
      finishedAt: Date.now(),
      updatedAt: Date.now(),
      cancelledVia: 'client',
    });
    return sendJson(response, 200, {
      v: 1,
      ok: true,
      jobId,
      wasLive,
      note: wasLive ? '已取消，保留了 .part 文件，下次 dl_get 会续传' : '这条任务在本进程里已经没有活句柄（可能已结束或插件重载过）',
    });
  });

  /* ---- POST /reveal：在文件管理器里定位（**只允许下载目录内**） */
  mount('/reveal', async (request, response) => {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method-not-allowed' });
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted-origin' });
    let body;
    try { body = await readJsonBody(request); } catch (error) {
      return sendJson(response, 400, { error: describeError(error) });
    }
    const target = typeof body?.path === 'string' ? resolve(body.path) : '';
    if (!target) return sendJson(response, 400, { error: '给 path' });

    const root = resolveDownloadDir(ctx);
    const inside = target === root || target.startsWith(`${root}${sep}`);
    if (!inside) {
      return sendJson(response, 403, { error: `只允许打开下载目录内的文件（${root}）` });
    }
    if (!existsSync(target)) return sendJson(response, 404, { error: '文件不存在（可能已被移动或删除）' });

    const sub = serviceOf(ctx, 'subprocess');
    if (!sub || typeof sub.spawn !== 'function') {
      return sendJson(response, 200, { v: 1, ok: false, error: '宿主没有 subprocess 服务，无法打开文件管理器', path: target });
    }
    try {
      const isDir = statSync(target).isDirectory();
      const argv = process.platform === 'win32'
        ? (isDir ? ['explorer', target] : ['explorer', `/select,${target}`])
        : process.platform === 'darwin'
          ? ['open', isDir ? target : '-R', ...(isDir ? [] : [target])]
          : ['xdg-open', isDir ? target : dirname(target)];
      const handle = await sub.spawn({ argv, stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } }, graceMs: 1000 });
      // explorer 常常不退出，别等：给它 1.5s，超时就撒手
      await Promise.race([
        handle.done.catch(() => 0),
        new Promise((r) => setTimeout(r, 1500).unref?.()),
      ]);
      return sendJson(response, 200, { v: 1, ok: true, path: target });
    } catch (error) {
      return sendJson(response, 200, { v: 1, ok: false, error: describeError(error), path: target });
    }
  });

  /* ---- POST /config：设置页保存（与 dl_config 工具走同一条 configEditor） */
  mount('/config', async (request, response) => {
    if (request.method === 'POST') {
      if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted-origin' });
      let body;
      try { body = await readJsonBody(request); } catch (error) {
        return sendJson(response, 400, { error: describeError(error) });
      }
      const patch = body?.patch ?? body;
      const errors = validateSettings(patch);
      if (errors.length) return sendJson(response, 400, { error: '无效配置', errors });
      const result = await writeConfig(ctx, patch);
      return sendJson(response, result.ok ? 200 : 409, result.ok
        ? { v: 1, ok: true, settings: describeSettings() }
        : { v: 1, ok: false, reason: result.reason, error: result.error });
    }
    if (request.method !== 'GET') return sendJson(response, 405, { error: 'method-not-allowed' });
    return sendJson(response, 200, { v: 1, settings: describeSettings() });
  });

  /* ---- POST /pnpm/registry：把选出的最优 npm 源交给 pnpm（第一轮 §10.4） */
  mount('/pnpm/registry', async (request, response) => {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method-not-allowed' });
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted-origin' });
    let body;
    try { body = await readJsonBody(request); } catch (error) {
      return sendJson(response, 400, { error: describeError(error) });
    }
    // 只写 profile 里 npm/pnpm 用的 .npmrc（不改用户的全局 ~/.npmrc）
    const list = npmMirrors();
    const chosen = body?.id ? list.find((m) => m.id === body.id) : list[0];
    if (!chosen?.base) return sendJson(response, 400, { error: '没有可用的 npm 源（设置 → 镜像源 → npm）' });

    const profileDir = typeof body?.profile === 'string' && body.profile.trim()
      ? body.profile.trim()
      : join(dshHome(), 'profiles', 'web');
    const target = join(profileDir, '.npmrc');
    try {
      const { readFile, writeFile } = await import('node:fs/promises');
      const prev = await readFile(target, 'utf8').catch(() => '');
      const lines = prev.split(/\r?\n/).filter((line) => !/^\s*registry\s*=/.test(line));
      lines.unshift(`registry=${chosen.base}`);
      await writeFile(target, `${lines.join('\n').replace(/\n+$/, '')}\n`, 'utf8');
      return sendJson(response, 200, {
        v: 1, ok: true, registry: chosen.base, file: target,
        note: '只改了这个 profile 的 .npmrc，没动你的全局配置。下次 pnpm install 生效。',
        before: prev.trim() || null,
      });
    } catch (error) {
      return sendJson(response, 200, { v: 1, ok: false, error: describeError(error), file: target });
    }
  });

    ctx?.logger?.info?.(`[dsh-download-router-go] 已挂载 ${disposers.length} 条数据路由（${PREFIX}）`);
  };            // ← mountAll 结束

  wire();
  // 回退：万一 inject 在此版本上不回调，但服务其实取得到，就直接挂上。
  // 不在这里报「没有 webServer」——注入回调是异步的，此刻没挂上不代表之后不会挂。
  const eager = serviceOf(ctx, 'webServer');
  if (eager && typeof eager.register === 'function') mountAll(eager);

  return () => {
    mounted = false;
    for (const dispose of disposers) {
      try { dispose(); } catch { /* ignore */ }
    }
    disposers.length = 0;
  };
}

/** 下载目录：配置 > 工作区/.dl > 进程 cwd/.dl。 */
export function resolveDownloadDir(ctx) {
  const configured = getSettings()?.download?.dir;
  if (typeof configured === 'string' && configured.trim()) return resolve(configured.trim());
  const base = cwdOf(ctx, null);
  return resolve(base, '.dl');
}

/** 顺手给 dl_config / 设置页复用的导出。 */
export { buildSummary, collectJobs, PREFIX };
