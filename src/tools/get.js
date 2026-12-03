/**
 * dl_get —— 真的下载。
 *
 * ## 契约（这是整个插件最重要的一条）
 *
 * **最多等 15 秒。** 15 秒内下完就直接返回成功；没下完就返回 `jobId`，
 * 之后用 `dl_job` 看进度。这样：
 *   - 小文件（< 几 MB）一次调用就拿到，体验和普通工具一样；
 *   - 大文件不会把工具超时耗光，agent 也不会"干等 10 分钟"。
 *
 * 下载本身在后台跑（AbortController 管着），工具返回后它继续。
 *
 * ## 默认行为
 *
 * 没指定 `channel` 就先跑一次 probe（2–4 秒）挑最优通路，再下。
 * 指定了就跳过探测直接用 —— agent 已经知道该用哪条时不用再花这 4 秒。
 *
 * ## 落盘
 *
 * 目标目录默认 `<cwd>/.dl`（用户拍板：下载目录由 agent 的工作区决定）。
 * 临时文件 `<dest>.part` + 状态 `<dest>.dlstate.json`；中断保留，下次自动续。
 */

import { mkdir, stat } from 'node:fs/promises';
import { join, basename, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runProbe } from '../probe.js';
import { download, concurrencyFor, probeRemoteSize } from '../downloader.js';
import { expectations, verifyFile } from '../verify.js';
import { expandCandidates } from '../channels.js';
import { agentFor } from '../transport.js';
import { parseProxyUrl } from '../transport.js';
import { putJob, getJob, recordHealth } from '../store.js';
import { cwdOf, bytes, rate, describeError, ms } from '../shared.js';
import { registerJob, liveJob, cancelLive } from '../jobs.js';
import { filenameFromDisposition } from '../http.js';
import { getSettings } from '../config.js';

const WAIT_MS = 15_000;
// 进度落盘节流：下载器每 500ms 发一帧，全部写盘等于每秒两次 fsync。
// jobs.json 只需要"够新"给 dl_job 看，1.5 秒一次足够，也让 .part 的 IO 不被抢。
const STORE_INTERVAL_MS = 1500;

export const spec = {
  name: 'dl_get',
  description: [
    '下载文件（分段并发 + 断点续传 + 强制校验）。最多等 15 秒：小文件直接给结果，',
    '没下完就返回 jobId，用 dl_job 查进度/取消。',
    '',
    '不指定 channel 时会先自动探测 2–4 秒挑最快通路；已经知道用哪条就直接传 channel（形如',
    '"gh-api-asset" 或 "npmmirror-cdn"，从 dl_probe 的结果里抄）。',
    '',
    '默认下到 <cwd>/.dl/。中途取消或失败会保留 .part，下次同样的调用会续传。',
    '上游有摘要（GitHub digest / npm integrity / PyPI sha256）时强制校验，不匹配删文件报错。',
  ].join('\n'),
  parameters: {
    url: { type: 'string', description: '完整 URL' },
    kind: { type: 'string', description: '生态类型：github | npm | pypi | hf | git | url' },
    target: { type: 'string', description: '配合 kind（同 dl_probe）：npm 写 name@ver、pypi 写 name==ver、hf 写 org/model/file、github 写 owner/repo@tag/file、git 写 git:owner/repo[@tag]' },
    dir: { type: 'string', description: '下载目录，默认 <cwd>/.dl' },
    filename: { type: 'string', description: '文件名，默认从 URL 或 Content-Disposition 推断' },
    channel: { type: 'string', description: '指定渠道 id（跳过探测），如 gh-api-asset / npmmirror-cdn' },
    transport: { type: 'string', description: '指定传输：direct 或 proxy:<host>:<port>（可写 socks5://host:port 指定 SOCKS5）' },
    size: { type: 'number', description: '已知文件大小（字节）。给了就跳过远端探长，也让"已存在是否完整"的比对更准' },
    segments: { type: 'number', description: '分段数，默认按传输能力自动决定（直连 4–8，代理 2–4）' },
    sha256: { type: 'string', description: '期望的 sha256（上游没有摘要时用）' },
    overwrite: { type: 'boolean', description: '目标已存在且校验不一致时是否覆盖' },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        status: { type: 'string' },
        path: { type: 'string' },
        jobId: { type: 'string' },
        bytes: { type: 'number' },
        verified: { type: 'boolean' },
      },
    },
    render(args, value) {
      return [{ type: 'text', text: format(value) }];
    },
  },
  timeoutMs: 90_000,
  isConcurrencySafe() { return false; },
};

function format(value) {
  if (!value || typeof value !== 'object') return '下载没有返回结果。';
  const lines = [];

  if (value.status === 'completed') {
    lines.push(`下载完成：${value.path}`);
    lines.push(`  ${bytes(value.bytes)}｜${value.segments} 段｜${ms(value.elapsedMs)}${value.resumed ? '｜续传' : ''}`
      + (value.speed ? `｜${rate(value.speed)}` : ''));
    if (value.resumed) {
      // 续传时上面那个速度是"本次新下的字节 ÷ 本次耗时"，历史进度不算进去。
      lines.push(`  续传：本次新下 ${bytes(value.freshBytes ?? 0)}，已有 ${bytes(value.resumedBytes ?? 0)} 是上次的`);
    }
    lines.push(`  渠道：${value.channel}${value.transport && value.transport !== 'direct' ? ` · ${value.transport}` : ' · 直连'}`);
    if (value.verified) lines.push(`  校验：通过（${value.verifyAlgorithm ?? 'sha256'}）`);
    else lines.push(`  校验：**未校验** —— ${value.verifyReason ?? '上游没有摘要'}（文件保留，自行判断）`);
    return lines.join('\n');
  }

  if (value.status === 'running') {
    lines.push(`已开始下载，15 秒内没下完，转到后台继续。`);
    lines.push(`  jobId：${value.jobId}`);
    lines.push(`  目标：${value.path}`);
    if (value.sizeText) lines.push(`  大小：${value.sizeText}｜${value.segments} 段｜并发 ${value.concurrency ?? '?'}`);
    if (value.percent != null) lines.push(`  当前进度：${value.percent}%${value.speed ? `｜${rate(value.speed)}` : ''}`);
    lines.push('');
    lines.push(`用 dl_job（action="status", jobId="${value.jobId}"）看进度，或 action="cancel" 取消。`);
    return lines.join('\n');
  }

  if (value.status === 'exists') {
    lines.push(`文件已存在且校验一致，直接复用：${value.path}`);
    lines.push(`  ${bytes(value.bytes)}（省下这次流量）`);
    return lines.join('\n');
  }

  lines.push(`下载失败：${value.error ?? '未知错误'}`);
  if (value.failure) lines.push(`  失败分类：${value.failure}`);
  if (value.tried?.length) {
    lines.push('  试过的通路：');
    for (const t of value.tried) lines.push(`    ${t.channel}@${t.transport} → ${t.failure ?? t.error ?? '失败'}`);
  }
  if (value.hint) lines.push(`  建议：${value.hint}`);
  return lines.join('\n');
}

/** 从 URL 猜一个文件名。 */
function guessFilename(url, disposition) {
  const fromDisposition = filenameFromDisposition(disposition);
  if (fromDisposition) return fromDisposition;
  try {
    const parsed = new URL(url);
    const last = parsed.pathname.split('/').filter(Boolean).pop();
    if (last) return decodeURIComponent(last);
  } catch { /* ignore */ }
  return 'download.bin';
}

/**
 * 把 `transport` 参数解析成真正的传输对象。
 *
 * ## 为什么必须做这一步
 *
 * 早期版本只把字符串塞进 `id`：
 *
 *     transport = { id: args.transport ?? 'direct', kind: … }
 *
 * `endpoint` 一直是 undefined。走 `agentFor()` → `makeAgent(undefined)` →
 * `normalizeEndpoint(undefined)` 落回 `{host:'127.0.0.1', port:0}`，
 * 于是 `net.connect({port: 0})` 报 `EADDRNOTAVAIL 127.0.0.1`，工具边界上看到的是
 * 「下载失败：connect EADDRNOTAVAIL」——和"代理没开"长得一模一样，实际是参数没解析。
 *
 * 接受三种写法：
 *   - `direct`（或缺省）
 *   - `proxy:127.0.0.1:7897`
 *   - `socks5://127.0.0.1:10808` / `http://127.0.0.1:7897` / 裸 `127.0.0.1:7897`
 *
 * ⚠ 这里必须**严格**：底层的 `parseProxyUrl()` 是宽容的（`"garbage"` 会被补成
 * `http://garbage` → 主机 garbage、端口 8080），于是打错字的传输参数会静默变成
 * "连到一台不存在的机器:8080"，报错变成 `dns` 失败，用户完全看不出是自己写错了。
 * 所以这里要求**必须显式带端口**，否则判为不合法。
 *
 * @returns {{id:string, kind:string, endpoint?:{host:string,port:number}, proto?:string}|null} null 表示写法不合法
 */
export function parseTransportArg(raw) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (text.toLowerCase() === 'direct') return { id: 'direct', kind: 'direct' };

  // 去掉 `proxy:` 前缀后剩下的必须是 host:port
  const body = /^proxy:(.+)$/i.exec(text)?.[1] ?? text;

  // 必须是 host:port（允许 [::1]:7897），这是唯一能排除"打错字"的硬条件
  const shaped = /^(\[[0-9a-fA-F:.]+\]|[^\s/:]+):(\d{1,5})$/.exec(body.replace(/^[a-z0-9+.-]+:\/\//i, ''));
  if (!shaped) return null;
  const port = Number(shaped[2]);
  if (!Number.isFinite(port) || port < 1 || port > 65535) return null;

  const parsed = parseProxyUrl(body);
  if (!parsed) return null;
  return {
    id: `proxy:${parsed.host}:${parsed.port}`,
    kind: 'proxy',
    endpoint: { host: parsed.host, port: parsed.port },
    proto: parsed.proto,
  };
}

export async function execute(ctx, args, exec) {
  const { signal } = exec ?? {};
  // dir 是"下载目录"，默认 `<cwd>/.dl`。如果调用方显式传的目录本身就叫 .dl
  // （或就落在 .dl 里），不要再套一层 —— 否则会得到 `.dl/.dl/`，用户找文件时一脸问号。
  // 设置页里配了 download.dir 时优先用它（用户显式传参仍然最优先）。
  const configuredDir = getSettings()?.download?.dir;
  const base = cwdOf(ctx, args?.dir ?? configuredDir ?? null);
  const dir = /(^|[\\/])\.dl([\\/]|$)/.test(base) ? resolve(base) : resolve(base, '.dl');
  // 目录建不起来（指到文件上 / 权限不足 / 盘符不存在）是**用户可读的失败**，
  // 不是插件 bug：裸的 ENOTDIR 冒到工具边界会显示成 `ENOTDIR: not a directory, mkdir …`，
  // 看不出该改哪个参数。
  try {
    await mkdir(dir, { recursive: true });
  } catch (error) {
    return {
      status: 'failed',
      error: `下载目录建不起来：${describeError(error)}`,
      failure: 'bad-dir',
      path: dir,
      hint: `dir 要指向一个目录（当前：${base}）。换一个存在的目录，或不传 dir 用默认的 <工作区>/.dl`,
    };
  }

  /* ---- 1. 选通路 */
  let candidate;
  let transport;
  let probeResult = null;

  // 显式指定的传输优先于一切自动选择。写法不合法的要**当场说清楚**，
  // 不能带着一个 id 全是字符串、endpoint 是空的假对象往下走（见 parseTransportArg）。
  const wantedTransport = parseTransportArg(args?.transport);
  if (args?.transport != null && String(args.transport).trim() && !wantedTransport) {
    return {
      status: 'failed',
      error: `transport 写法不合法：${args.transport}`,
      failure: 'bad-transport',
      hint: '写 direct，或 proxy:127.0.0.1:7897，或 socks5://127.0.0.1:10808',
    };
  }

  if (args?.channel) {
    // 指定了渠道：展开候选找出那一条
    const expanded = await expandCandidates(
      { url: args.url, kind: args.kind, target: args.target },
      ctx,
      { signal },
    );
    candidate = expanded.items.find((i) => i.channelId === args.channel);
    if (!candidate) {
      const available = expanded.items.map((i) => i.channelId);
      // 展开一条都没成功时，别把锅甩给"渠道名不存在"——那会让人以为是自己写错了 id，
      // 实际是上游元数据没取到（网络/上游挂了）。这两种情况必须分开说。
      if (available.length === 0) {
        return {
          status: 'failed',
          error: `候选展开失败，没有可用渠道${expanded.notes?.length ? `：${expanded.notes.join('；')}` : ''}`,
          failure: 'expand-failed',
          notes: expanded.notes ?? [],
          hint: '用 dl_doctor 看网络与上游状态；也可以直接用 url 参数指定直链',
        };
      }
      return {
        status: 'failed',
        error: `没有名为 ${args.channel} 的渠道。可用：${available.join('、')}`,
        failure: 'unknown-channel',
        available,
      };
    }
    transport = wantedTransport ?? { id: 'direct', kind: 'direct' };
  } else {
    // runProbe 在"一条候选都展开不出来"时会抛异常。以前这个异常直接冒到工具边界，
    // 用户看到的是 `Error: 没有可用的下载渠道（检查输入，或网络全挂）` ——
    // 既不知道是包名写错了还是上游挂了，也没法重试。这里转成结构化失败。
    try {
      probeResult = await runProbe({ ...args, size: args?.size }, ctx, { signal });
    } catch (error) {
      return {
        status: 'failed',
        error: describeError(error),
        failure: 'expand-failed',
        hint: '确认包名/版本/文件路径是否存在；也可以直接用 url 参数指定直链。网络问题先用 dl_doctor 看',
      };
    }
    const top = probeResult.ranking?.[0];
    if (!top) {
      return {
        status: 'failed',
        error: '没有任何通路可用',
        failure: 'no-channel',
        tried: probeResult.failed ?? [],
        hint: '用 dl_doctor 看看网络与代理状态',
      };
    }
    const expanded = await expandCandidates({ url: args.url, kind: args.kind, target: args.target }, ctx, { signal });
    candidate = expanded.items.find((i) => i.channelId === top.channel) ?? expanded.items[0];
    // 展开可能一条都没成功（元数据取不到、包名写错、上游挂了）。
    // 不在这里拦住的话，下面 `candidate.filename` 会抛裸 TypeError
    // （实测：dl_get({kind:'pypi',target:'scipy==1.14.0'}) → Cannot read properties of undefined）。
    if (!candidate) {
      return {
        status: 'failed',
        error: `候选展开失败，没有可用渠道${expanded.notes?.length ? `：${expanded.notes.join('；')}` : ''}`,
        failure: 'expand-failed',
        notes: expanded.notes ?? [],
        hint: '确认包名/版本是否存在；也可以直接用 url 参数指定直链',
      };
    }
    // 传输对象要从 transport.js 重新拿（probe 返回的是快照，不含 agent 缓存）
    const { discoverTransports, probeTransport } = await import('../transport.js');
    if (wantedTransport) {
      // 调用方点名了传输：照用，但代理口仍要打一次 CONNECT，死了就退回直连并说明。
      transport = wantedTransport;
      if (transport.kind === 'proxy') {
        const verdict = await probeTransport(transport, { host: 'api.github.com', port: 443 }).catch(() => null);
        if (!verdict?.alive) {
          probeResult.notes = [
            ...(probeResult.notes ?? []),
            `指定的代理口 ${transport.id} 此刻打不通（${verdict?.failure ?? verdict?.error ?? '未知'}），已退回直连`,
          ];
          transport = { id: 'direct', kind: 'direct' };
        }
      }
    } else if (top.transport === 'direct') {
      transport = { id: 'direct', kind: 'direct' };
    } else {
      const discovery = await discoverTransports(ctx, { env: process.env });
      transport = discovery.transports.find((t) => t.id === top.transport)
        ?? { id: top.transport, kind: 'direct' };
      if (transport.kind === 'proxy') {
        const verdict = await probeTransport(transport, { host: 'api.github.com', port: 443 }).catch(() => null);
        if (!verdict?.alive) {
          // 探测时还活着、这会儿死了：退回直连，别硬用
          transport = { id: 'direct', kind: 'direct' };
        }
      }
    }
  }

  /* ---- 2. 目标文件 */
  // 文件名优先级：显式参数 > 渠道给的 filename > URL basename > Content-Disposition。
  // 渠道必须自己给（GitHub 签名直链的 basename 是资产 id，不是文件名）。
  const filename = args?.filename || candidate.filename || guessFilename(candidate.url);
  const dest = join(dir, basename(filename));

  /* ---- 3. 已存在？ */
  const list = expectations({
    integrity: candidate.integrity,
    shasum: candidate.shasum,
    sha256: candidate.sha256 ?? args?.sha256,
    digest: candidate.digest,
  });

  // 期望大小：渠道自己给的 > 探测实测的 > 现场问一次远端。
  // 早期只用 `candidate.expectedSize`，而 url/hf 候选根本不带这个字段（大小在
  // probeResult.plan.size 里），于是"文件已下好且 hash 已核对"也照样复下全量。
  let sizeHint = candidate.expectedSize ?? probeResult?.plan?.size ?? null;

  const existing = await stat(dest).catch(() => null);
  if (existing?.isFile() && !args?.overwrite) {
    if (list.length > 0) {
      const verdict = await verifyFile(dest, list, { size: sizeHint });
      if (verdict.verified) {
        return {
          status: 'exists', path: dest, bytes: existing.size,
          verified: true, verifyAlgorithm: verdict.checked.find((c) => c.match)?.algorithm,
        };
      }
      // 校验不一致：交给调用方决定，不自动删
      return {
        status: 'failed',
        error: `目标文件已存在但校验不一致（${verdict.reason}）`,
        failure: 'exists-mismatch',
        path: dest,
        hint: `确认要覆盖就传 overwrite:true；要续传先删掉 ${basename(dest)} 再下`,
      };
    }
    // 没有摘要可比，只能靠大小。差一点就现场问远端要一次总长。
    if (!sizeHint) {
      sizeHint = await probeRemoteSize(candidate.url, candidate.headers, transport, signal).catch(() => null);
    }
    if (sizeHint && existing.size === sizeHint) {
      return {
        status: 'exists', path: dest, bytes: existing.size,
        verified: false, verifyReason: '上游无摘要，仅比对大小',
      };
    }
    if (sizeHint && existing.size !== sizeHint) {
      return {
        status: 'failed',
        error: `目标文件已存在但大小不符（本地 ${bytes(existing.size)}，远端 ${bytes(sizeHint)}）`,
        failure: 'exists-mismatch',
        path: dest,
        hint: '多半是上次没下完。删掉它再下（或传 overwrite:true）',
      };
    }
    // 连大小都问不到：让调用方自己决定，别静默复下 1.7GB
    return {
      status: 'failed',
      error: '目标文件已存在但无法确认是否为完整版本（远端没给大小，也没有摘要）',
      failure: 'exists-unverified',
      path: dest,
      hint: '确认完整就传 overwrite:false 并改用别的文件名；要重下传 overwrite:true',
    };
  }

  /* ---- 4. 开下 */
  const jobId = `dl-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const controller = new AbortController();
  const size = candidate.expectedSize ?? probeResult?.plan?.size ?? null;
  const segments = concurrencyFor(transport, args?.segments ?? probeResult?.plan?.segments);

  const progress = {
    bytes: 0, size, percent: 0, speed: 0, etaSec: null, segments, note: null,
  };
  let lastStoreAt = 0;

  // path/filename 必须落盘：浮窗靠它显示文件名、「打开文件夹」靠它定位。
  // 早期只写 dest，导致 jobs.json 里 72 条记录没有一条能点开（m04519）。
  putJob({
    id: jobId, status: 'running', url: candidate.url, channel: candidate.channelId,
    path: dest, filename: basename(dest),
    transport: transport.id, dest, size, startedAt: Date.now(),
    percent: 0, bytes: 0, speed: 0,
  });

  const running = (async () => {
    const startedAt = Date.now();
    try {
      const result = await download({
        url: candidate.url,
        headers: candidate.headers,
        transport,
        dest,
        size: size ?? undefined,
        segments,
        signal: controller.signal,
        onProgress: (snapshot) => {
          Object.assign(progress, snapshot);
          // 快照落盘要节流：下载器 500ms 发一帧，每次都写 jobs.json 等于每秒两次磁盘写，
          // 而 jobs.json 只需要"够新"，1.5 秒一次足够看懂进度。
          const now = Date.now();
          if (now - lastStoreAt < STORE_INTERVAL_MS && !snapshot.note) return;
          lastStoreAt = now;
          putJob({
            id: jobId, status: 'running', dest, path: dest, filename: basename(dest),
            size: progress.size ?? size,
            percent: progress.percent ?? 0, bytes: progress.bytes ?? 0,
            speed: Math.round(progress.speed ?? 0),
            etaSec: progress.etaSec ?? null,
            segments: progress.segments ?? segments,
            channel: candidate.channelId, transport: transport.id,
            resumed: Boolean(progress.resumed),
            updatedAt: now,
          });
        },
      });

      if (!result.ok) {
        putJob({
          id: jobId, status: result.failure === 'aborted' ? 'cancelled' : 'failed',
          dest, path: dest, filename: basename(dest), error: result.error, failure: result.failure,
          bytes: result.bytes, elapsedMs: result.elapsedMs, finishedAt: Date.now(),
        });
        recordHealth({ channelId: candidate.channelId, transportId: transport.id, ok: false, failure: result.failure });
        return { ...result, path: dest, channel: candidate.channelId, transport: transport.id, verified: false };
      }

      // 校验
      const verdict = await verifyFile(dest, list, { size: size ?? null });
      // 速度 = 本次实际新下的字节 / 本次耗时。续传时 result.bytes 含历史进度，
      // 拿它当分子会报出不可能的数字（实测 1016.8MB/22.2s = 45.8MB/s，真值 12.99）。
      const freshBytes = result.freshBytes ?? result.bytes;
      const speed = freshBytes / Math.max(0.001, result.elapsedMs / 1000);

      if (list.length > 0 && !verdict.verified) {
        // 有摘要却不匹配：删掉，绝不留一个"看起来下好了"的坏文件
        const { unlink } = await import('node:fs/promises');
        await unlink(dest).catch(() => {});
        putJob({
          id: jobId, status: 'failed', dest, path: dest, filename: basename(dest),
          error: verdict.reason, failure: 'verify-failed',
          bytes: result.bytes, finishedAt: Date.now(),
        });
        return {
          status: 'failed', path: dest, error: verdict.reason, failure: 'verify-failed',
          channel: candidate.channelId, transport: transport.id,
          hint: '摘要不匹配，文件已删除。渠道可能被投毒或文件损坏，换个渠道重试',
        };
      }

      putJob({
        id: jobId, status: 'completed', dest, path: dest, filename: basename(dest),
        size: result.bytes,
        percent: 100, bytes: result.bytes, speed: Math.round(speed),
        elapsedMs: result.elapsedMs, resumed: Boolean(result.resumed),
        freshBytes, resumedBytes: result.resumedBytes ?? 0,
        segments: result.segments,
        channel: candidate.channelId, transport: transport.id,
        verified: verdict.verified, finishedAt: Date.now(),
      });
      recordHealth({ channelId: candidate.channelId, transportId: transport.id, ok: true, speed, ttfbMs: null });

      // 没有上游摘要时 verdict.checked 是空的、algorithm/reason 都是 undefined——
      // register.js 的 toLosslessJson() 会在出口统一剔掉 undefined，这里照常写即可。
      return {
        status: 'completed', path: dest, bytes: result.bytes,
        segments: result.segments, elapsedMs: result.elapsedMs, resumed: result.resumed,
        resumedBytes: result.resumedBytes ?? 0, freshBytes, speed: Math.round(speed),
        channel: candidate.channelId, transport: transport.id,
        verified: verdict.verified,
        verifyAlgorithm: verdict.checked.find((c) => c.match)?.algorithm,
        verifyReason: verdict.reason,
      };
    } catch (error) {
      putJob({
        id: jobId, status: 'failed', dest, path: dest, filename: basename(dest),
        error: describeError(error),
        failure: 'exception', finishedAt: Date.now(),
      });
      return { status: 'failed', path: dest, error: describeError(error), failure: 'exception' };
    }
  })();

  registerJob(jobId, { controller, promise: running, progress, dest, channel: candidate.channelId, transport: transport.id, size });

  /* ---- 5. 最多等 15 秒 */
  const waitStarted = Date.now();
  const finished = await Promise.race([
    running.then((value) => ({ done: true, value })),
    new Promise((resolve) => setTimeout(() => resolve({ done: false }), WAIT_MS)),
  ]);

  if (finished.done) return finished.value;

  return {
    status: 'running',
    jobId,
    path: dest,
    size,
    sizeText: size ? bytes(size) : null,
    segments,
    concurrency: segments,
    percent: progress.percent ?? 0,
    speed: progress.speed ?? 0,
    resumed: Boolean(progress.resumed),
    channel: candidate.channelId,
    transport: transport.id,
    waitedMs: Date.now() - waitStarted,
  };
}

export { getJob, liveJob, cancelLive, agentFor };
