/**
 * probe.js —— 探速与选路。
 *
 * 一次 dl_probe 干四件事：
 *   1. 展开候选：渠道（github 官方 / API 签名 / npmmirror CDN / 腾讯 / 阿里 / 中转…）
 *      × 传输（直连 ∪ 探测到的可用代理口），总组合上限 8。
 *   2. 并发探测：每条拉 `Range: bytes=0-262143`（256 KB），连接 3.5s / 首字节 6s / 总 8s。
 *      失败要**分类**，因为 dns 挂了和中转返回 HTML 假成功是完全不同的病。
 *   3. 打分排名：0.45×速度 + 0.20×TTFB + 0.20×历史成功率 + 0.15×信任分，
 *      再乘传输惩罚（代理 ×0.85）；同分官方优先。
 *   4. 给方案：分段数、块大小、ETA、校验方式，以及**可直接粘进 bash 的命令**。
 *
 * 关键实测依据（2026-11-09/10，单机）：
 *   - github.com release 直链 10 分钟内从 180 KB/s 变成 21s 连接超时；同时
 *     api.github.com 200/0.23s、release-assets 206/181KB/s —— 所以"GitHub 能用吗"
 *     这个问题本身不成立，必须问"哪条 GitHub 通路此刻能用"。
 *   - 同一签名 URL 4 段 459 KB/s、8 段 972 KB/s（单连接 181 KB/s），5.4× —— 分段是刚需。
 *   - 本机 7897 端口 open，但 HTTP 明文路径 8s 零字节；CONNECT 隧道 200/2.07s。
 *     **只连端口不算探活**。
 */

import { PROBE_BYTES, PROBE_LIMITS, getBytes, redactUrl } from './http.js';
import { expandCandidates, githubToken } from './channels.js';
import { agentFor, closeAllAgents, discoverTransports, probeTransport } from './transport.js';
import { healthOf, isCoolingDown, recordHealth, successRate } from './store.js';
import { bytes, rate } from './shared.js';

/** 一次探测最多并行几条。8 是实测里"能榨满带宽又不会把对端 WAF 惹毛"的点。 */
const PROBE_CONCURRENCY = 8;
/** 代理并发上限比直连低一档 —— 实测 4 路走代理比单路还慢（69 KB/s < 95 KB/s）。 */
const PROXY_MAX_CONCURRENCY = 4;
/** 分段下载默认用几段（直连）。 */
const DEFAULT_SEGMENTS = 4;
/** 慢到什么程度才值得往上加段。 */
const SLOW_BPS = 400 * 1024;
/** 太小就别分段了，握手开销比省下的时间多。 */
const MIN_SEGMENT_BYTES = 4 * 1024 * 1024;

const WEIGHTS = { speed: 0.45, ttfb: 0.20, history: 0.20, trust: 0.15 };
const TRANSPORT_PENALTY = 0.85;

/**
 * 历史可靠性的"信誉税"。
 *
 * 来由（2026-11-10 实测）：`relay-ghproxy-net` 历史成功率只有 23%（多次 timeout），
 * 但某一次侥幸跑到 337 KB/s，就靠这一枪挤到了稳定的代理通道前面。一次探测量的是
 * **这一秒**，历史量的是**这段时间** —— 后者更能预测"下 2GB 会不会断在半路"。
 *
 * 所以在样本足够（≥3 次）且成功率 <50% 时，给总分打折。注意这不等于判死：
 * 它仍然参与排名、仍然可能被选（用户显式指定 channel 时更是照用），
 * 只是不再凭一次侥幸插队。样本不足时不罚 —— 探一次就神化/判死都不对。
 */
const HISTORY_MIN_SAMPLES = 3;
const HISTORY_LOW_RATE = 0.5;
const HISTORY_PENALTY = 0.75;

const TRUST_SCORE = { official: 1, mirror: 0.85, local: 1, relay: 0.45 };

/**
 * 探测一条（渠道 × 传输）组合。
 * @returns {Promise<object>} 探测结果（永不抛）
 */
async function probeOne(candidate, transport, opts = {}) {
  const { signal } = opts;
  const started = Date.now();

  const base = {
    channelId: candidate.channelId,
    transportId: transport.id,
    transportKind: transport.kind,
    trust: candidate.trust,
    url: redactUrl(candidate.url),
    ok: false,
    status: null,
    failure: null,
    ttfbMs: null,
    connectMs: null,
    speed: null,
    bytes: null,
    acceptRanges: null,
    expectedSize: candidate.expectedSize ?? null,
    hasIntegrity: Boolean(candidate.integrity || candidate.shasum || candidate.sha256 || candidate.digest),
    note: candidate.note ?? null,
    elapsedMs: 0,
  };

  if (isCoolingDown(candidate.channelId, transport.id)) {
    // 冷却**不跳过**，只是记一笔并在打分里扣分。
    // 跳过会让人没法"再试一次"——而网络状态十分钟就能翻个面（本次实测就是），
    // 记忆不该比此刻的实测更有发言权。
    base.cooling = true;
  }

  let result;
  try {
    result = await getBytes(candidate.url, {
      // http.js 的 range 是 {start,end}，不是 [start,end]
      range: { start: 0, end: PROBE_BYTES - 1 },
      headers: candidate.headers,
      transport,
      agent: agentFor(transport),
      signal,
      ...PROBE_LIMITS,
      // 探测就是"只读前 256KB"，不要把 256KB 全下完才算成功
      maxBytes: PROBE_BYTES,
    });
  } catch (error) {
    const failure = classifyProbeError(error);
    recordHealth({ channelId: candidate.channelId, transportId: transport.id, ok: false, failure });
    return { ...base, failure, elapsedMs: Date.now() - started };
  }

  const ttfbMs = result.ttfbMs ?? null;
  const elapsedMs = result.elapsedMs ?? Date.now() - started;

  // 速度按"首字节之后"算：TTFB 里含了 DNS+握手，混进去会把慢连接算成快连接
  const transferMs = Math.max(1, elapsedMs - (ttfbMs ?? 0));
  const speed = result.bytes > 0 ? (result.bytes / transferMs) * 1000 : null;

  if (!result.ok) {
    const failure = result.failure ?? `http-${result.status ?? 'error'}`;

    // `no-range` 不是"这条渠道死了"，只是"它不能分段"。
    //
    // 服务器对 Range 请求回 200 + 完整文件时，http.js 会把它标成 no-range，
    // 但那 256KB 字节是真的、能算速度、能单流下完。早先一律当失败处理，
    // 于是腾讯云 npm 镜像（tarball 不支持 Range）被记成 0% 健康度、
    // dl_probe 里直接判死 —— 明明它是能用只是不能切段的那一类。
    if (failure === 'no-range' && result.bytes >= 1024 && !result.html) {
      recordHealth({ channelId: candidate.channelId, transportId: transport.id, ok: true, speed, ttfbMs });
      return {
        ...base,
        ok: true,
        status: result.status,
        ttfbMs,
        speed,
        bytes: result.bytes,
        acceptRanges: 'none',
        contentLength: result.totalSize ?? result.contentLength ?? null,
        finalUrl: redactUrl(result.finalUrl ?? candidate.url),
        hops: result.hops ?? 0,
        segmented: false,
        note: '不支持 Range：只能单流，不能分段提速',
        elapsedMs,
      };
    }

    recordHealth({ channelId: candidate.channelId, transportId: transport.id, ok: false, failure });
    return {
      ...base,
      status: result.status ?? null,
      failure,
      ttfbMs,
      speed,
      bytes: result.bytes ?? 0,
      elapsedMs,
    };
  }

  // 拿到 200/206 还要看内容是不是"看起来像文件" —— 中转站经常回一个 HTML 错误页，
  // 状态码 200、长度 378 字节，只按状态码判会当成"能用"。
  if (result.html) {
    recordHealth({ channelId: candidate.channelId, transportId: transport.id, ok: false, failure: 'not-binary' });
    return { ...base, status: result.status, failure: 'not-binary', ttfbMs, speed, bytes: result.bytes, elapsedMs };
  }

  if (result.bytes < 1024) {
    recordHealth({ channelId: candidate.channelId, transportId: transport.id, ok: false, failure: 'too-small' });
    return { ...base, status: result.status, failure: 'too-small', ttfbMs, speed, bytes: result.bytes, elapsedMs };
  }

  recordHealth({
    channelId: candidate.channelId, transportId: transport.id,
    ok: true, speed, ttfbMs,
  });

  return {
    ...base,
    ok: true,
    status: result.status,
    ttfbMs,
    speed,
    bytes: result.bytes,
    acceptRanges: result.acceptRanges ?? null,
    contentLength: result.totalSize ?? result.contentLength ?? null,
    finalUrl: redactUrl(result.finalUrl ?? candidate.url),
    hops: result.hops ?? 0,
    // 大文件才有必要分段；小文件分了反而慢
    segmented: Boolean(result.acceptRanges) && (result.totalSize ?? 0) >= MIN_SEGMENT_BYTES,
    elapsedMs,
  };
}

function classifyProbeError(error) {
  const code = String(error?.code ?? '');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns';
  if (code === 'ECONNREFUSED') return 'refused';
  if (code === 'ECONNRESET' || code === 'EPIPE') return 'reset';
  if (code === 'CERT_HAS_EXPIRED' || /CERT/i.test(String(error?.message ?? ''))) return 'tls-cert';
  if (code === 'ETIMEDOUT' || /timeout/i.test(String(error?.message ?? ''))) return 'tcp-timeout';
  if (error?.name === 'AbortError') return 'aborted';
  return 'unknown';
}

/** 简单并发池：不做花哨调度，够用。 */
async function mapPool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        results[index] = { error: String(error?.message ?? error) };
      }
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * 打分。注意这不是"绝对速度排名"，是"此刻该用哪条"——
 * 所以慢但稳的镜像能压过最快但不稳的中转。
 */
/**
 * 这条"跑得快"是不是侥幸 —— 供排名旁注用（用户要能看出为什么某个快的没排第一）。
 * @returns {{ lowReliability: boolean, rate: number|null, samples: number }}
 */
function reliabilityOf(entry) {
  const health = healthOf(entry.channelId, entry.transportId);
  const rate = successRate(entry.channelId, entry.transportId);
  const samples = Number(health?.samples ?? 0);
  return {
    lowReliability: samples >= HISTORY_MIN_SAMPLES && rate != null && rate < HISTORY_LOW_RATE,
    rate,
    samples,
  };
}

function score(entry, { maxSpeed, maxTtfb }) {
  const speedScore = entry.speed && maxSpeed ? Math.min(1, entry.speed / maxSpeed) : 0;
  const ttfbScore = entry.ttfbMs != null && maxTtfb ? Math.max(0, 1 - entry.ttfbMs / maxTtfb) : 0;
  const health = healthOf(entry.channelId, entry.transportId);
  const history = successRate(entry.channelId, entry.transportId);
  const historyScore = history == null ? 0.6 : history;           // 没历史给中性分
  const trustScore = TRUST_SCORE[entry.trust] ?? 0.5;
  const penalty = entry.transportKind === 'proxy' ? TRANSPORT_PENALTY : 1;

  const raw = WEIGHTS.speed * speedScore
    + WEIGHTS.ttfb * ttfbScore
    + WEIGHTS.history * historyScore
    + WEIGHTS.trust * trustScore;

  // 信誉税：样本够了却成功率偏低，说明这次跑得快是侥幸，不是它变好了
  const unreliable = Number(health?.samples ?? 0) >= HISTORY_MIN_SAMPLES
    && history != null && history < HISTORY_LOW_RATE;

  return Math.round(raw * penalty * (unreliable ? HISTORY_PENALTY : 1) * 1000) / 1000;
}

/**
 * 主入口。
 *
 * @param {object} input  { url?, kind?, target?, transports?: 'auto'|'direct-only', includeRelays?:boolean, maxChannels?:number, probeBytes?:number }
 * @param {object} ctx    cordis 上下文
 * @param {object} [opts] { signal }
 */
export async function runProbe(input, ctx, opts = {}) {
  const { signal } = opts;
  const started = Date.now();

  const token = githubToken();
  const includeRelays = input?.includeRelays !== false;
  const maxChannels = clamp(input?.maxChannels ?? 8, 1, 8);
  const directOnly = input?.transports === 'direct-only';

  /* ---- 1. 展开渠道 */
  const expanded = await expandCandidates(
    { url: input?.url, kind: input?.kind, target: input?.target },
    ctx,
    { token, signal, includeRelays, maxChannels },
  );
  if (expanded.items.length === 0) {
    throw new Error('没有可用的下载渠道（检查输入，或网络全挂）');
  }

  /* ---- 2. 发现传输 */
  const discovery = directOnly
    ? { transports: [{ id: 'direct', kind: 'direct', label: '直连' }], sources: ['disabled'], candidates: [] }
    : await discoverTransports(ctx, { env: process.env });

  // 只用真的活着、且 CONNECT 打得通的代理口。**只连端口不算**。
  const liveProxies = [];
  for (const transport of discovery.transports.filter((t) => t.kind === 'proxy').slice(0, 3)) {
    const verdict = await probeTransport(transport, { host: 'api.github.com', port: 443 }).catch(() => null);
    if (verdict?.alive) liveProxies.push({ ...transport, connectMs: verdict.connectMs, tlsMs: verdict.tlsMs });
    else if (verdict) transport.failure = verdict.failure ?? null;
  }

  const transports = [discovery.transports[0], ...liveProxies];

  /* ---- 3. 组合（渠道 × 传输），上限 8 */
  const combos = [];
  for (const candidate of expanded.items) {
    for (const transport of transports) {
      // GitHub 签名直链带 Authorization，走中转会漏 token；中转渠道也不走代理（双跳更慢）
      if (candidate.signed && transport.kind === 'proxy') continue;
      if (candidate.trust === 'relay' && transport.kind === 'proxy') continue;
      combos.push({ candidate, transport });
    }
  }
  const trimmed = combos.slice(0, 12);   // 探测比最终候选略宽，排名后再收窄

  /* ---- 4. 并发探测 */
  const probes = await mapPool(trimmed, PROBE_CONCURRENCY, ({ candidate, transport }) =>
    probeOne(candidate, transport, { signal }));

  const alive = probes.filter((p) => p && !p.error && p.ok);
  const dead = probes.filter((p) => p && !p.error && !p.ok);

  /* ---- 5. 打分排名 */
  const maxSpeed = alive.reduce((m, p) => Math.max(m, p.speed ?? 0), 0);
  const maxTtfb = alive.reduce((m, p) => Math.max(m, p.ttfbMs ?? 0), 0) || 1;
  const scored = alive
    .map((p) => ({ ...p, score: score(p, { maxSpeed, maxTtfb }) }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      // 同分：官方优先，其次速度
      const rank = { official: 0, mirror: 1, local: 0, relay: 2 };
      const delta = (rank[a.trust] ?? 3) - (rank[b.trust] ?? 3);
      if (delta !== 0) return delta;
      return (b.speed ?? 0) - (a.speed ?? 0);
    });

  const best = scored[0] ?? null;

  /* ---- 6. 分段与并发方案 */
  const plan = best ? planFor(best, input) : null;

  /* ---- 7. 诊断与建议 */
  const advice = buildAdvice({ best, scored, dead, discovery, liveProxies, expanded });

  const elapsedMs = Date.now() - started;

  return {
    input: describeInput(input),
    elapsedMs,
    ranking: scored.map((p, index) => {
      const rel = reliabilityOf(p);
      return {
        rank: index + 1,
        channel: p.channelId,
        transport: p.transportId,
        trust: p.trust,
        score: p.score,
        speed: p.speed == null ? null : Math.round(p.speed),
        speedText: p.speed == null ? null : rate(p.speed),
        ttfbMs: p.ttfbMs,
        status: p.status,
        segmented: p.segmented,
        note: rel.lowReliability
          // 让用户看得懂"为什么快的没排第一"：不是它慢，是它不稳
          ? [p.note, `历史成功率仅 ${Math.round((rel.rate ?? 0) * 100)}%（${rel.samples} 次样本），这次跑得快不一定是它变好了`]
            .filter(Boolean).join('；')
          : p.note,
        lowReliability: rel.lowReliability,
        url: p.url,
      };
    }),
    failed: dead.map((p) => ({
      channel: p.channelId,
      transport: p.transportId,
      failure: p.failure,
      status: p.status,
      ttfbMs: p.ttfbMs,
    })),
    chosen: best ? { channel: best.channelId, transport: best.transportId, trust: best.trust, score: best.score } : null,
    transportPlan: {
      chosen: best?.transportId ?? 'direct',
      available: transports.map((t) => ({ id: t.id, kind: t.kind, label: t.label ?? t.id })),
      maxConcurrency: best?.transportKind === 'proxy' ? PROXY_MAX_CONCURRENCY : PROBE_CONCURRENCY,
      proxyMaxConcurrency: PROXY_MAX_CONCURRENCY,
      proxiesAlive: liveProxies.length,
    },
    plan,
    advice,
    probeMatrix: {
      candidates: expanded.allCount ?? expanded.items.length,
      combos: trimmed.length,
      alive: alive.length,
      dead: dead.length,
    },
    notes: expanded.notes,
  };
}

function describeInput(input) {
  if (input?.url) return { url: redactUrl(String(input.url)) };
  return { kind: input?.kind ?? null, target: input?.target ?? null };
}

/**
 * 分段方案。
 * 实测：单连接 181 KB/s，4 段 459 KB/s，8 段 972 KB/s（同一 URL、同一时刻）。
 * 但代理是另一套账：4 路走代理比单路还慢，所以代理一律给 2 段起。
 */
function planFor(best, input) {
  // 实测到的总长优先于调用方给的提示：探测已经拿到了 `Content-Range` 里的真实大小，
  // 那比上游口述的 size 可靠（提示偏大就会多分段、白开连接）。
  const measured = Number(best.contentLength ?? 0) || null;
  const hinted = Number(input?.size ?? best.expectedSize ?? 0) || null;
  const size = measured ?? hinted;
  const sizeSource = measured ? 'measured' : hinted ? 'hinted' : null;
  const sizeMismatch = measured && hinted && Math.abs(measured - hinted) > Math.max(4096, measured * 0.01);
  const canSegment = best.segmented === true || (best.acceptRanges != null && best.acceptRanges !== 'none');
  const proxy = best.transportKind === 'proxy';

  let segments = 1;
  let chunkBytes = size ?? null;

  if (canSegment && size && size >= MIN_SEGMENT_BYTES) {
    const base = proxy ? 2 : DEFAULT_SEGMENTS;
    segments = Math.min(base, Math.max(1, Math.ceil(size / MIN_SEGMENT_BYTES)));
    // 太慢就多加几段（对端限单连接、不限总带宽是本机的典型形态）
    if (!proxy && (best.speed ?? 0) > 0 && best.speed < SLOW_BPS && size >= 16 * 1024 * 1024) {
      segments = Math.min(8, segments * 2);
    }
    chunkBytes = Math.ceil(size / segments);
  }

  const etaSec = size && best.speed
    ? Math.ceil(size / (best.speed * (canSegment ? Math.min(segments, proxy ? 2 : 4) : 1)))
    : null;

  const verify = best.hasIntegrity
    ? { required: true, source: 'upstream-digest', note: '上游提供摘要，下载后强制校验' }
    : { required: false, source: null, note: '上游没有摘要：标 verified:false 并警告，不因此删文件' };

  return {
    segments,
    chunkBytes,
    size,
    sizeText: size ? bytes(size) : null,
    sizeSource,
    ...(sizeMismatch ? { sizeWarning: `调用方提示 ${bytes(hinted)}，实测 ${bytes(measured)}，按实测走` } : {}),
    etaSec,
    etaText: etaSec == null ? null : formatEta(etaSec),
    segmented: segments > 1,
    verify,
    concurrency: { direct: PROBE_CONCURRENCY, proxy: PROXY_MAX_CONCURRENCY, chosen: proxy ? PROXY_MAX_CONCURRENCY : PROBE_CONCURRENCY },
  };
}

function formatEta(seconds) {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (m < 60) return `${m}m${s ? `${s}s` : ''}`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

/** 把探测结果翻译成"人话建议"。这一段是给模型读的，不是给人看的总结。 */
function buildAdvice({ best, scored, dead, discovery, liveProxies, expanded }) {
  const advice = [];

  if (best) {
    advice.push(`最佳：${best.channelId} · ${best.transportId} · ${rate(best.speed ?? 0)} · TTFB ${best.ttfbMs ?? '?'}ms`);
  }

  // 代理相关的三条硬结论
  if (liveProxies.length === 0 && discovery.candidates.length > 0) {
    advice.push(`探测到 ${discovery.candidates.length} 个代理端口，但没有一个通过 CONNECT 校验（端口 open ≠ 能用），本次全部按直连处理`);
  }
  if (expanded.items.some((i) => i.trust === 'relay') && best?.trust !== 'relay') {
    advice.push('中转渠道已探测但未胜出；中转死亡率高，只在官方/镜像全挂时才值得用');
  }
  if (best?.transportKind === 'proxy') {
    advice.push('代理胜出：代理是节点级瓶颈，并发上限压到 4，别按直连的 8 段去切');
  }

  const deadReasons = new Map();
  for (const d of dead) {
    const key = d.failure ?? 'unknown';
    deadReasons.set(key, (deadReasons.get(key) ?? 0) + 1);
  }
  if (deadReasons.size > 0) {
    const text = [...deadReasons.entries()].map(([k, v]) => `${k}×${v}`).join('、');
    advice.push(`失败分布：${text}`);
  }

  if (scored.length >= 2) {
    const second = scored[1];
    if (best.speed && second.speed && best.speed / second.speed < 1.2) {
      advice.push(`前两名速度接近（${rate(best.speed)} vs ${rate(second.speed)}），换一条更稳的可能更好`);
    }
  }

  const htmlFakes = dead.filter((d) => d.failure === 'not-binary');
  if (htmlFakes.length > 0) {
    advice.push(`有 ${htmlFakes.length} 条渠道返回 HTML 而不是文件（假成功），已判死`);
  }

  return advice;
}

/**
 * 生成可直接粘进 shell 的命令。
 *
 * 注意：这里**不改任何全局配置**（.npmrc / pip.ini / git config），
 * 只生成一次性命令。要装到全局是用户自己的事。
 */
export function buildBashHint({ input, probe }) {
  const best = probe.ranking?.[0] ?? null;
  const chosenTransport = probe.transportPlan?.chosen ?? 'direct';
  const proxyPrefix = chosenTransport === 'direct' ? '' : `HTTPS_PROXY=http://${chosenTransport} HTTP_PROXY=http://${chosenTransport} `;
  const plan = probe.plan ?? {};
  const warning = '不要用 10 分钟的工具超时干等下载；慢就交给 dl_get（它 15s 内没下完就返回 jobId），或用下面这条命令自己控超时。';

  const target = input?.url ?? input?.target ?? '';
  const kind = String(input?.kind ?? '').toLowerCase();

  // 生态命令优先
  if (kind === 'git' || /^git:/i.test(String(input?.target ?? ''))) {
    const spec = String(input?.target ?? '').replace(/^git:/i, '');
    const m = /^([^/\s]+)\/([^/\s@#]+)(?:[@#]([^/\s]+))?$/.exec(spec);
    const owner = m?.[1] ?? '';
    const name = m?.[2] ?? '';
    const ref = m?.[3] ?? '';
    const tarball = best?.url && /codeload|\.tar\.gz/.test(best.url)
      ? best.url
      : `https://codeload.github.com/${owner}/${name}/tar.gz/${ref ? `refs/heads/${ref}` : 'HEAD'}`;
    return {
      kind: 'git',
      command: `curl -L --fail --retry 3 --retry-delay 1 --connect-timeout 5 --max-time 1800 -o ${name || 'repo'}${ref ? `-${ref}` : ''}.tar.gz '${tarball}' && tar xzf ${name || 'repo'}${ref ? `-${ref}` : ''}.tar.gz`,
      note: '用 codeload 归档包替代 git clone：不用等 .git 历史、断点可控、不卡在无进度状态。需要 .git 历史时才用 gitClone 那条。',
      gitClone: ref
        ? `git clone --depth 1 --branch ${ref} --filter=blob:none https://github.com/${owner}/${name}.git`
        : `git clone --depth 1 --filter=blob:none https://github.com/${owner}/${name}.git`,
      warning,
    };
  }

  if (kind === 'npm' || /^npm:/i.test(String(input?.target ?? ''))) {
    const spec = String(input?.target ?? '').replace(/^npm:/i, '');
    const registry = 'https://registry.npmmirror.com';
    return {
      kind: 'npm',
      command: `npm install ${spec} --registry=${registry} --fetch-timeout=60000 --fetch-retries=3`,
      note: `走 npmmirror（实测最快）；本项目不改你的全局 .npmrc`,
      warning,
    };
  }
  if (kind === 'pypi' || /^pypi:/i.test(String(input?.target ?? ''))) {
    const spec = String(input?.target ?? '').replace(/^pypi:/i, '');
    return {
      kind: 'pypi',
      command: `pip install ${spec} -i https://mirrors.aliyun.com/pypi/simple --timeout 30 --retries 3`,
      note: '走阿里云 PyPI 镜像（实测最快）；不改你的全局 pip.ini',
      warning,
    };
  }

  if (!target) return null;

  // 普通 URL / GitHub 直链：curl 分段并发
  const segments = plan.segments ?? 1;
  const urlPart = best?.url && /^https?:/.test(best.url) ? best.url : target;

  // gh-api-asset 的 URL 是 `api.github.com/.../assets/<id>`：
  // 不带 `Accept: application/octet-stream` 会拿到一坨 JSON 元数据，不是文件。
  // 这是最容易"命令看起来对、跑出来是个 json"的地方。
  // ranking 条目用的字段是 `channel`（不是 channelId，那个只在 probeOne 的内部条目里有）。
  const chosenChannel = best?.channel ?? null;
  const headerFlags = chosenChannel === 'gh-api-asset'
    ? `-H 'Accept: application/octet-stream'${process.env.GITHUB_TOKEN || process.env.GH_TOKEN ? ' -H "Authorization: Bearer $GITHUB_TOKEN"' : ''} `
    : '';
  const extraNote = chosenChannel === 'gh-api-asset'
    ? '注意：这条 URL 必须带 Accept: application/octet-stream，否则返回的是 JSON 元数据'
    : null;

  if (segments <= 1) {
    return {
      kind: 'curl',
      command: `${proxyPrefix}curl -L --fail --retry 3 --retry-delay 1 --connect-timeout 5 --max-time 1800 ${headerFlags}-C - -o <文件名> '${urlPart}'`,
      note: extraNote ?? '单连接；-C - 是断点续传',
      warning,
    };
  }

  // 多段：给一段可直接跑的 bash（每个段写自己的 part 文件，最后 cat 合并）
  const size = plan.size ?? 0;
  const chunk = plan.chunkBytes ?? Math.ceil(size / segments);
  const lines = [
    `# ${segments} 段并发（实测本机单连接 181KB/s → 8 段 972KB/s）`,
    `URL='${urlPart}'`,
    `SEG=${segments}; SIZE=${size}; CHUNK=${chunk}`,
    'for i in $(seq 0 $((SEG-1))); do (',
    '  s=$((i*CHUNK)); e=$((s+CHUNK-1)); [ $e -ge $SIZE ] && e=$((SIZE-1))',
    `  ${proxyPrefix}curl -sSL --fail --retry 3 ${headerFlags}-r "$s-$e" -o "part.$i" "$URL" &`,
    '); done; wait',
    'cat $(for i in $(seq 0 $((SEG-1))); do echo part.$i; done) > file.bin',
  ];
  return {
    kind: 'curl-parallel',
    command: lines.join('\n'),
    note: `已按 ${segments} 段切好；需要 Range 支持（探测已确认 accept-ranges: ${best?.segmented ? 'yes' : 'unknown'}）${extraNote ? `。${extraNote}` : ''}`,
    warning,
  };
}

function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export { closeAllAgents };
