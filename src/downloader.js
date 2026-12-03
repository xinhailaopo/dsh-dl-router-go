/**
 * downloader.js —— 分段并发下载器。
 *
 * ## 为什么非得分段
 *
 * 实测（2026-11-09，同一 GitHub 签名 URL、同一时刻）：
 *   单连接 181 KB/s（23.2s）→ 4 段 459 KB/s（8.9s）→ 8 段 972 KB/s（4.2s，5.4×）。
 * 本机这类宿主的典型形态是**限单连接、不限总带宽**，所以分段不是优化而是刚需。
 *
 * 但分段的账要单独算，不能套直连的数：
 *   同一资产走 Clash 7897，单路 95 KB/s，4 路并发只有 69 KB/s（**比单路还慢**）。
 * 代理是节点级瓶颈，并发越高越挤。所以 `concurrencyFor(transport)` 给代理压到 2–4 段。
 *
 * ## 落盘策略
 *
 * - 预分配：`truncate(size)` 先把文件撑到目标大小，写完才 rename。
 *   ⚠ 句柄必须用 `'w+'`（新建）或 `'r+'`（续传）；`'a+'` 在 Windows 上会让 ftruncate 报 EPERM。
 * - 定位写：每段用 `FileHandle.write(buf, 0, len, offset)`，各段互不干扰，天然可续。
 * - 状态跟文件走：`<file>.dlstate.json` 记每段已下载字节数。删文件=清状态；
 *   换工作区、换会话、插件重载都能续上（用户 m00670 的拍板）。
 * - 中断不删临时文件：`<file>.part` 留着，下次续。
 *
 * ## 坑
 *
 * - 必须 `Accept-Encoding: identity`。服务端若 gzip，Range 偏移就全错位了。
 * - 每段 8s 没字节判 stall，指数退避 0.5/1/2/4s；连续 2 次失败换渠道（由上层 probe 重选）。
 * - 写完必须 fsync 吗？不需要 —— 校验读的是同一个文件句柄路径，rename 前 close 即可。
 */

import http from 'node:http';
import https from 'node:https';
import { createWriteStream } from 'node:fs';
import { open, stat, rename, unlink, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { UA, looksLikeHtml } from './http.js';
import { agentFor } from './transport.js';

const STALL_MS = 8000;
const EVAL_INTERVAL_MS = 10000;
const MIN_BYTES_FOR_SEGMENTS = 1024 * 1024;
const MAX_SEGMENTS = 12;
const SLOW_BPS = 30 * 1024;
/**
 * 进度发布与状态落盘的节流间隔。
 *
 * 之前 `publish()` 只在**开始前**调一次，之后全程不再发布 —— 结果是
 * `dl_job status` 查一个大文件永远显示 `0%`（用户 2026-11-10 追问过进度条为什么不动）。
 * 现在按 500ms 推一次，够细也不吵；状态按 2s 落一次，进程被硬杀也还能续。
 */
const PROGRESS_INTERVAL_MS = 500;
const STATE_INTERVAL_MS = 2000;

/** 直连给 8 段（实测 8 段 5.4×），代理压到 4 段以内。 */
export function concurrencyFor(transport, requested) {
  const proxy = transport?.kind === 'proxy';
  const cap = proxy ? 4 : 8;
  const n = Number(requested);
  if (!Number.isFinite(n) || n <= 0) return proxy ? 2 : 4;
  return Math.min(cap, Math.max(1, Math.trunc(n)));
}

/** 每段的字节边界。 */
export function segmentRanges(size, count) {
  const n = Math.max(1, Math.min(MAX_SEGMENTS, Math.trunc(count) || 1));
  const chunk = Math.ceil(size / n);
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const start = i * chunk;
    if (start >= size) break;
    const end = Math.min(size - 1, start + chunk - 1);
    out.push({ index: out.length, start, end, total: end - start + 1, done: 0 });
  }
  return out;
}

function statePathFor(dest) {
  return `${dest}.dlstate.json`;
}

async function readState(dest) {
  try {
    const text = await readFile(statePathFor(dest), 'utf8');
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

async function writeState(dest, state) {
  const path = statePathFor(dest);
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
  await rename(tmp, path);
}

/**
 * 单段下载：从 offset 拿到 end（含），写进 file handle 的 offset 位置。
 *
 * 返回 `{ ok, bytes, error, failure }`。**永不抛**，让上层的失败计数统一处理。
 */
function fetchRange({ url, headers, agent, start, end, signal, onChunk, connectMs = 5000 }) {
  return new Promise((resolve) => {
    let settled = false;
    let received = 0;
    let req;
    let stallTimer = null;
    let current = String(url);

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (stallTimer) clearTimeout(stallTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve(payload);
    };

    const onAbort = () => {
      try { req?.destroy(); } catch { /* ignore */ }
      finish({ ok: false, bytes: received, error: 'aborted', failure: 'aborted' });
    };

    const armStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        try { req?.destroy(); } catch { /* ignore */ }
        finish({ ok: false, bytes: received, error: `超过 ${STALL_MS}ms 没有收到字节`, failure: 'stall' });
      }, STALL_MS);
      stallTimer.unref?.();
    };

    const go = (target) => {
      let parsed;
      try {
        parsed = new URL(target);
      } catch {
        finish({ ok: false, bytes: received, error: `不是合法 URL`, failure: 'dns' });
        return;
      }
      const isHttps = parsed.protocol === 'https:';
      const mod = isHttps ? https : http;

      const reqHeaders = {
        'user-agent': UA,
        accept: '*/*',
        // 必须 identity：一旦服务端 gzip，Range 偏移就全错了
        'accept-encoding': 'identity',
        ...headers,
        range: `bytes=${start + received}-${end}`,
      };

      try {
        req = mod.request({
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: `${parsed.pathname}${parsed.search}`,
          method: 'GET',
          headers: reqHeaders,
          ...(agent ? { agent: isHttps ? agent.https : agent.http } : {}),
          ...(isHttps ? { servername: parsed.hostname } : {}),
        });
      } catch (error) {
        finish({ ok: false, bytes: received, error: String(error?.message ?? error), failure: 'unknown' });
        return;
      }

      req.setTimeout(connectMs, () => {
        if (received === 0) {
          try { req.destroy(); } catch { /* ignore */ }
          finish({ ok: false, bytes: 0, error: `连接超时 ${connectMs}ms`, failure: 'tcp-timeout' });
        }
      });

      req.on('response', (res) => {
        const status = Number(res.statusCode ?? 0);

        // 重定向：自己跟，不让它落到 3xx 被当失败
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          let next;
          try {
            next = new URL(res.headers.location, parsed).toString();
          } catch {
            finish({ ok: false, bytes: received, error: '重定向地址不合法', failure: 'unknown' });
            return;
          }
          try { req.destroy(); } catch { /* ignore */ }
          if (current === next) {
            finish({ ok: false, bytes: received, error: '重定向死循环', failure: 'unknown' });
            return;
          }
          current = next;
          armStall();
          go(next);
          return;
        }

        if (status >= 400) {
          res.resume();
          finish({ ok: false, bytes: received, error: `HTTP ${status}`, failure: `http-${status}` });
          return;
        }

        // 要了 Range 却回 200：只有本来就没偏移时才算 OK
        if (status === 200 && start + received > 0) {
          res.resume();
          finish({ ok: false, bytes: received, error: '服务器忽略了 Range', failure: 'no-range' });
          return;
        }

        armStall();
        res.on('data', (chunk) => {
          if (settled) return;
          received += chunk.length;
          armStall();
          onChunk(chunk);
        });
        res.on('end', () => {
          finish({ ok: true, bytes: received, error: null, failure: null });
        });
        res.on('error', (error) => {
          finish({ ok: false, bytes: received, error: String(error?.message ?? error), failure: 'reset' });
        });
      });

      req.on('error', (error) => {
        const code = String(error?.code ?? '');
        const failure = code === 'ECONNREFUSED' ? 'refused'
          : code === 'ECONNRESET' ? 'reset'
            : code === 'ENOTFOUND' ? 'dns'
              : code === 'ETIMEDOUT' ? 'tcp-timeout'
                : 'unknown';
        finish({ ok: false, bytes: received, error: `${String(error?.message ?? error)}${code ? ` [${code}]` : ''}`, failure });
      });

      req.end();
    };

    if (signal) {
      if (signal.aborted) {
        finish({ ok: false, bytes: 0, error: 'aborted', failure: 'aborted' });
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    armStall();
    go(current);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 主下载流程。
 *
 * @param {object} options
 * @param {string} options.url
 * @param {object} [options.headers]
 * @param {object} options.transport direct 或 proxy 传输对象
 * @param {string} options.dest 目标文件绝对路径
 * @param {number} [options.size] 已知总大小（不知道就先 HEAD/Range 探一次）
 * @param {number} [options.segments] 请求的分段数（会按传输能力 clamp）
 * @param {AbortSignal} [options.signal]
 * @param {(progress:object)=>void} [options.onProgress]
 * @returns {Promise<{ok:boolean, path?:string, bytes:number, elapsedMs:number, segments:number, resumed:boolean, error?:string, failure?:string}>}
 */
export async function download(options) {
  const {
    url, headers = {}, transport, dest, size: knownSize,
    segments: requestedSegments, signal, onProgress, maxSegments,
  } = options;

  const startedAt = Date.now();
  const agent = agentFor(transport);
  const segmentCount = concurrencyFor(transport, requestedSegments ?? maxSegments);

  await mkdir(dirname(dest), { recursive: true });
  const partPath = `${dest}.part`;

  // 先探一次总大小与 Range 支持（已知就跳过）
  let size = Number(knownSize) || 0;
  if (!size) {
    const head = await fetchRange({
      url, headers, agent, start: 0, end: 0, signal, connectMs: 8000,
      onChunk: () => {},
    });
    // 这里只是探活而已，别被 1 字节的结果骗；大小要从 Content-Range 拿
    const probed = await probeSize(url, headers, transport, signal).catch(() => null);
    if (probed?.size) size = probed.size;
    else if (!head.ok) {
      return { ok: false, bytes: 0, elapsedMs: Date.now() - startedAt, segments: 1, resumed: false, error: head.error ?? '无法确定文件大小', failure: head.failure ?? 'unknown' };
    }
  }

  if (!size || size <= 0) {
    // 大小未知 + 不支持 Range：退回单流下载
    return downloadSingle({ url, headers, transport, dest, signal, onProgress, startedAt });
  }

  // 续传：读 state，看每段已下多少
  const previous = await readState(dest);
  let ranges;
  let resumed = false;
  if (previous && previous.size === size && Array.isArray(previous.ranges) && previous.ranges.length > 0) {
    ranges = previous.ranges.map((r) => ({ ...r }));
    resumed = true;
  } else {
    const count = size >= MIN_BYTES_FOR_SEGMENTS ? segmentCount : 1;
    ranges = segmentRanges(size, count);
  }

  // 预分配。注意：**不能用 'a+'**——Windows 上以 append 方式打开的文件句柄
  // 会拒绝 ftruncate（EPERM: operation not permitted）。新建用 'w+'，续传用 'r+'。
  let handle;
  const existing = await stat(partPath).then((s) => s.size).catch(() => null);
  if (existing === null) {
    handle = await open(partPath, 'w+');
    await handle.truncate(size);
  } else {
    handle = await open(partPath, 'r+');
    if (existing !== size) await handle.truncate(size);
  }

  let failed = null;
  // baseline：续传时已经躺在 .part 里的字节数。speed 必须用"这次实际新下了多少"算，
  // 否则续传会把历史进度算进分子：实测 1.02GB 的文件续传 51.5s 只补了 669MB，
  // 却报 19.74MB/s（真值 12.99），更早一条直接报出 45.82MB/s 这种不可能的读数。
  const baselineDone = ranges.reduce((sum, r) => sum + (r.done ?? 0), 0);
  let totalDone = baselineDone;
  let lastPublishAt = 0;
  let lastStateAt = Date.now();
  let lastSpeed = 0;

  const publish = (force = false) => {
    const now = Date.now();
    if (!force && now - lastPublishAt < PROGRESS_INTERVAL_MS) return;
    lastPublishAt = now;
    const elapsedMs = now - startedAt;
    // 速度分母不能太小：首帧 elapsed≈1ms 时 totalDone/0.001 会算出 621 TB/s 这种荒谬值，
    // 用户会当成 bug 报回来。不足 400ms 就沿用上一次的有效速度（首帧给 0）。
    const fresh = Math.max(0, totalDone - baselineDone);
    const speed = elapsedMs >= 400 ? fresh / (elapsedMs / 1000) : lastSpeed;
    if (speed > 0) lastSpeed = speed;
    onProgress?.({
      bytes: totalDone,
      size,
      percent: size ? Math.round((totalDone / size) * 1000) / 10 : null,
      speed,
      elapsedMs,
      etaSec: speed > 0 && size > totalDone ? Math.ceil((size - totalDone) / speed) : null,
      segments: ranges.length,
      resumed,
    });
  };

  /**
   * 把已完成字节落盘。
   *
   * 只在失败时写 state 是不够的 —— 插件被宿主硬杀（或机器断电）时进程没有机会
   * 执行任何 finally，`.part` 明明已经下了 800MB，下次却从零开始。
   * 这里每 2 秒把各段进度写一次，`dl_get` 下次能准确接上。
   */
  const snapshotState = async (force = false) => {
    const now = Date.now();
    if (!force && now - lastStateAt < STATE_INTERVAL_MS) return;
    lastStateAt = now;
    await writeState(dest, {
      size, ranges: ranges.map((r) => ({ index: r.index, start: r.start, end: r.end, total: r.total, done: r.done })),
      url: String(url), updatedAt: now,
    }).catch(() => {});
  };

  publish(true);
  // 一开跑就把分段计划落一次盘：这样即使 2 秒内就被杀，下次也知道该按什么切
  await snapshotState(true);

  // 每段的执行器。retry 用指数退避；连续 2 次失败就整体失败（上层换渠道）
  const runSegment = async (range) => {
    let attempt = 0;
    for (;;) {
      if (signal?.aborted) return { ok: false, failure: 'aborted', error: 'aborted' };
      if (failed) return { ok: false, failure: 'skipped', error: '已中止' };
      const remaining = range.total - range.done;
      if (remaining <= 0) return { ok: true };

      const start = range.start + range.done;
      const end = range.end;
      const result = await fetchRange({
        url, headers, agent, start, end, signal,
        onChunk: (chunk) => {
          // 注意：这里必须写进 handle 的正确偏移，而不是顺序追加
          const offset = start + (range.written ?? 0);
          handle.write(chunk, 0, chunk.length, offset).catch(() => {});
          range.written = (range.written ?? 0) + chunk.length;
          range.done += chunk.length;
          totalDone += chunk.length;
          publish();
          snapshotState();
        },
      });

      if (result.ok) {
        range.written = 0;
        // 短读：拿到的比期望少，继续补
        if (range.done >= range.total) return { ok: true };
        attempt = 0;
        continue;
      }

      range.written = 0;
      if (result.failure === 'aborted') return { ok: false, failure: 'aborted', error: result.error };
      if (result.failure === 'no-range') {
        // 服务器不认 Range，但这条流本身是通的 —— 别把它当失败，
        // 交给上层退回单流下载（downloadSingle）。
        return { ok: false, failure: 'no-range', error: '服务器不支持 Range，无法分段', fallbackSingle: true };
      }
      attempt += 1;
      if (attempt > 2) return { ok: false, failure: result.failure, error: result.error };
      await sleep([500, 1000, 2000][Math.min(attempt - 1, 2)]);
    }
  };

  // 评估器：慢就涨段。只在直连上做（代理并发越高越慢，涨段是负优化）
  let evaluation = null;
  if (transport?.kind !== 'proxy' && ranges.length >= 2 && ranges.length < MAX_SEGMENTS) {
    evaluation = setInterval(async () => {
      if (failed) return;
      const elapsed = Date.now() - startedAt;
      const speed = totalDone / Math.max(0.001, elapsed / 1000);
      if (speed > 0 && speed < SLOW_BPS && !previous) {
        // 只涨一次，别无限分裂
        previous = { growthAttempted: true };
        onProgress?.({ note: '速度低于 30KB/s，下次提升分段数', speed, segments: ranges.length });
      }
    }, EVAL_INTERVAL_MS);
    evaluation.unref?.();
  }

  try {
    const results = await Promise.all(ranges.map((r) => runSegment(r)));
    const bad = results.find((r) => !r.ok);
    if (bad) failed = bad;

    await handle.sync().catch(() => {});
    await handle.close().catch(() => {});

    if (failed) {
      const meta = { size, ranges, url: String(url), updatedAt: Date.now() };
      if (failed.fallbackSingle) {
        // 服务器不支持 Range：先把分段残留清掉，退回单流重下。
        // 不断言"这条渠道坏了"——它只是不能切段。
        await handle.close().catch(() => {});
        await unlink(partPath).catch(() => {});
        await rm(statePathFor(dest), { force: true }).catch(() => {});
        const single = await downloadSingle({ url, headers, transport, dest, signal, onProgress, startedAt });
        return { ...single, segments: 1, fallbackFrom: 'segmented' };
      }
      // 失败保留 .part 与 state，下次能续
      await writeState(dest, {
        size,
        ranges: ranges.map((r) => ({ index: r.index, start: r.start, end: r.end, total: r.total, done: r.done })),
        url: String(url), updatedAt: Date.now(), failed: failed.failure,
      });
      return {
        ok: false, bytes: totalDone, elapsedMs: Date.now() - startedAt,
        segments: ranges.length, resumed,
        error: failed.error ?? '下载失败', failure: failed.failure ?? 'unknown',
      };
    }

    // 完整性检查：段拼起来必须刚好等于 size
    const partInfo = await stat(partPath).catch(() => null);
    if (!partInfo || partInfo.size !== size) {
      return {
        ok: false, bytes: totalDone, elapsedMs: Date.now() - startedAt,
        segments: ranges.length, resumed,
        error: `临时文件大小 ${partInfo?.size ?? '?'} ≠ 期望 ${size}`,
        failure: 'size-mismatch',
      };
    }

    // 假成功检查：中转/镜像挂了会回一张 200 的 HTML 错误页、跳转页，
    // 或者更常见的 JSON 错误体（{"error":"[NOT_FOUND] ..."}）。
    // 不拦住的话，agent 会拿到一个"下好了"的 31KB JSON 当 zip 用。
    const head = await readHead(partPath, 2048);
    const wrong = looksLikeHtml(head) && !isHtmlTarget(dest)
      ? { bad: true, format: 'html', snippet: head.toString('utf8').trim().slice(0, 120) }
      : looksLikeWrongPayload(head, dest);
    if (wrong.bad) {
      await unlink(partPath).catch(() => {});
      await rm(statePathFor(dest), { force: true }).catch(() => {});
      return {
        ok: false, bytes: totalDone, elapsedMs: Date.now() - startedAt,
        segments: ranges.length, resumed,
        error: `下载到的不是目标文件（服务器返回的是 ${wrong.format} 内容，多半是中转/镜像的错误页或跳转页）：${wrong.snippet ?? ''}`,
        failure: 'not-binary',
      };
    }

    await rename(partPath, dest);
    await rm(statePathFor(dest), { force: true }).catch(() => {});

    // 完成时强制发一次 100%，否则 dl_job 的进度条会停在最后一个节流点（如 97.5%）
    totalDone = size;
    publish(true);

    return {
      ok: true, path: dest, bytes: size, elapsedMs: Date.now() - startedAt,
      segments: ranges.length, resumed,
      // 本次实际新下的字节数：调用方算速度必须用它，不能用 bytes（续传时 bytes 含历史进度）
      freshBytes: Math.max(0, size - baselineDone), resumedBytes: baselineDone,
    };
  } finally {
    if (evaluation) clearInterval(evaluation);
    await handle.close().catch(() => {});
  }
}

/** 单流兜底：服务器不支持 Range 或大小未知时用。 */
async function downloadSingle({ url, headers, transport, dest, signal, onProgress, startedAt }) {
  const agent = agentFor(transport);
  const partPath = `${dest}.part`;
  const stream = createWriteStream(partPath);
  let bytes = 0;
  let lastPublishAt = 0;
  // 单流以前只在**结束时**发一帧进度 —— 一个大文件在 Range 不支持的镜像上要下几分钟，
  // 期间 dl_job 一直显示 0%、jobs.json 的 mtime 也不动，看起来像卡死。
  const tick = () => {
    const now = Date.now();
    if (now - lastPublishAt < PROGRESS_INTERVAL_MS) return;
    lastPublishAt = now;
    const elapsedMs = now - startedAt;
    const speed = elapsedMs >= 400 ? bytes / (elapsedMs / 1000) : 0;
    onProgress?.({ bytes, size: null, percent: null, speed, elapsedMs, etaSec: null, segments: 1, resumed: false });
  };
  const result = await fetchRange({
    url, headers, agent, start: 0, end: Number.MAX_SAFE_INTEGER, signal,
    onChunk: (chunk) => { bytes += chunk.length; stream.write(chunk); tick(); },
  });
  await new Promise((resolve) => stream.end(resolve));
  if (!result.ok) {
    return { ok: false, bytes, elapsedMs: Date.now() - startedAt, segments: 1, resumed: false, error: result.error, failure: result.failure };
  }
  // 单流也要查假成功：HTML 错误页、JSON 错误体都是最常见的坑
  const head = await readHead(partPath, 2048);
  const wrong = looksLikeHtml(head) && !isHtmlTarget(dest)
    ? { bad: true, format: 'html', snippet: head.toString('utf8').trim().slice(0, 120) }
    : looksLikeWrongPayload(head, dest);
  if (wrong.bad) {
    await unlink(partPath).catch(() => {});
    return {
      ok: false, bytes, elapsedMs: Date.now() - startedAt, segments: 1, resumed: false,
      error: `下载到的不是目标文件（服务器返回的是 ${wrong.format} 内容，多半是中转/镜像的错误页或跳转页）：${wrong.snippet ?? ''}`,
      failure: 'not-binary',
    };
  }
  await rename(partPath, dest);
  onProgress?.({ bytes, size: bytes, percent: 100, elapsedMs: Date.now() - startedAt, segments: 1 });
  return { ok: true, path: dest, bytes, elapsedMs: Date.now() - startedAt, segments: 1, resumed: false };
}

/**
 * 用一次 `Range: 0-0` 请求拿总大小。
 *
 * **必须自己跟重定向**（实测 2026-11-10）：npmmirror 的 tarball 会 302 到
 * `cdn.npmmirror.com`，而 302 响应自己带着 `Content-Length: 86`（跳转页 body 长度）。
 * 早期版本只看第一跳的 content-length → 把 86 当成文件总长 → 分段范围只切到 0..85
 * → 下载器老老实实只下 86 字节，落盘一个 86 字节的"tgz"。
 * 有上游摘要时会被 SRI 拦住（看起来像校验 bug），**没有摘要时就是静默产出坏文件**。
 */
/**
 * 用一次 `Range: 0-0` 请求拿总大小（对外版本，给 `dl_get` 判断"已有文件是否完整"）。
 * 返回字节数或 null。
 */
export async function probeRemoteSize(url, headers, transport, signal) {
  const result = await probeSize(url, headers, transport, signal).catch(() => null);
  return result?.size ?? null;
}

async function probeSize(url, headers, transport, signal) {
  const agent = agentFor(transport);
  const MAX_HOPS = 5;
  let captured = null;

  await new Promise((resolve) => {
    let settled = false;
    let current = url;
    let hops = 0;

    const finish = () => {
      if (settled) return;
      settled = true;
      try { req?.destroy(); } catch { /* ignore */ }
      resolve();
    };

    let req = null;

    const go = (target) => {
      let parsed;
      try { parsed = new URL(target); } catch { finish(); return; }
      const isHttps = parsed.protocol === 'https:';
      const mod = isHttps ? https : http;

      req = mod.request({
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: { 'user-agent': UA, accept: '*/*', 'accept-encoding': 'identity', ...headers, range: 'bytes=0-0' },
        ...(agent ? { agent: isHttps ? agent.https : agent.http } : {}),
        ...(isHttps ? { servername: parsed.hostname } : {}),
      });

      req.setTimeout(6000, finish);
      req.on('error', finish);
      req.on('response', (res) => {
        const status = Number(res.statusCode ?? 0);
        const location = res.headers.location;

        // 重定向：这一跳的 content-length 是跳转页的长度，不能当文件大小
        if (status >= 300 && status < 400 && location) {
          res.resume();
          let next;
          try { next = new URL(location, parsed).toString(); } catch { finish(); return; }
          if (next === current || hops >= MAX_HOPS) { finish(); return; }
          current = next;
          go(next);
          return;
        }

        const cr = res.headers['content-range'];
        const m = typeof cr === 'string' ? /\/(\d+)\s*$/.exec(cr) : null;
        if (m) captured = Number(m[1]);
        else if (status === 200 && res.headers['content-length']) captured = Number(res.headers['content-length']);
        res.resume();
        finish();
      });

      if (signal?.aborted) { finish(); return; }
      signal?.addEventListener('abort', finish, { once: true });
      req.end();
    };

    go(url);
  });

  return captured ? { size: captured } : null;
}

/** 读文件开头的 N 字节，用来判"下回来的其实是一张网页"。 */
async function readHead(path, count) {
  const handle = await open(path, 'r').catch(() => null);
  if (!handle) return Buffer.alloc(0);
  try {
    const buf = Buffer.alloc(count);
    const { bytesRead } = await handle.read(buf, 0, count, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * 目标扩展名期望的"压缩/二进制"容器。
 *
 * 这一层是为 `looksLikeJsonPayload()` 服务的：错误页不止有 HTML 一种形态，
 * 镜像/中转挂了更常见的是一张 **JSON 错误体**（`{"error":"[NOT_FOUND] ..."}`），
 * 甚至合法 JSON 数组（`registry.npmmirror.com/-/binary/` 返回 99 条 category）。
 * 实测：`dl_get({url:'https://registry.npmmirror.com/-/binary/', filename:'fake.zip'})`
 * 曾经 status:completed 落盘 31KB 的 JSON 当 zip 用。
 */
const COMPRESSED_EXT_RE = /\.(zip|gz|tgz|bz2|xz|zst|7z|rar|whl|jar|apk|exe|msi|dmg|pkg|deb|rpm|iso|bin|tar)$/i;

/**
 * 下回来的内容是不是"另一种格式的文本错误页"。
 *
 * 只对**期望是压缩/二进制容器**的目标做判断；下 json/yaml/txt 之类的正经文本文件
 * 不拦（`isBinaryTarget` 为 false 时直接放行）。
 *
 * @param {Buffer} head 文件开头字节
 * @param {string} dest 目标路径
 * @returns {{bad:boolean, format?:string, snippet?:string}}
 */
function looksLikeWrongPayload(head, dest) {
  if (!isBinaryTarget(dest)) return { bad: false };
  if (!head || head.length === 0) return { bad: false };

  const text = head.toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (!text) return { bad: false };

  const first = text[0];
  // JSON 对象/数组：错误页最常见的形态
  if (first === '{' || first === '[') {
    // 合法 JSON 就必然是错误体（zip 魔数 PK\x03\x04 不可能以 { 开头）
    try {
      JSON.parse(text.length > 2048 ? head.toString('utf8').trim() : text);
      return { bad: true, format: 'json', snippet: text.slice(0, 120) };
    } catch {
      // 截断了也八九不离十：只要开头是 { 或 [ 就不是 zip/gz
      return { bad: true, format: 'json', snippet: text.slice(0, 120) };
    }
  }
  // XML（RSS/错误页）
  if (text.startsWith('<?xml') || /^<(Error|error|html|HTML|!DOCTYPE)/.test(text)) {
    return { bad: true, format: 'xml-or-html', snippet: text.slice(0, 120) };
  }
  return { bad: false };
}

/** 目标是不是"压缩包/二进制"这类绝不该是纯文本的东西。 */
function isBinaryTarget(dest) {
  return COMPRESSED_EXT_RE.test(dest);
}

/** 目标本身就是要 html 的时候别误杀（少数情况下真有人下网页）。 */
function isHtmlTarget(dest) {
  return /\.(html?|htm|shtml|xhtml)$/i.test(dest);
}

export { stat };
