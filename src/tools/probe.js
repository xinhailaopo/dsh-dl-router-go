/**
 * dl_probe —— "这个文件此刻该从哪条路下、分几段"。
 *
 * 2–4 秒内并发探测最多 8 条（渠道 × 传输）组合，返回：
 *   - `ranking`：按分数排好序的可用通路（含速度、TTFB、是否支持 Range）
 *   - `failed`：死了的，**带失败分类**（dns / tcp-timeout / not-binary / http-5xx…）
 *   - `plan`：分段数、块大小、ETA、校验方式
 *   - `transportPlan`：走直连还是走代理口，各自并发上限
 *   - `bashHint`：可直接粘的命令（不改任何全局配置）
 *
 * 这个工具**不下载**，也不改任何东西。它是只读的。
 */

import { runProbe, buildBashHint } from '../probe.js';
import { rate, describeError } from '../shared.js';

export const spec = {
  name: 'dl_probe',
  description: [
    '探测"从哪条路下载最快"。并发测速 2–4 秒，返回可用渠道排名（GitHub 官方 / API 签名直链 /',
    'npmmirror / 腾讯云 / 阿里云 / 中转）、失败分类、分段方案、ETA，以及可直接粘的 bash 命令。',
    '',
    '什么时候用：下载大文件之前、npm/pip 装得慢、怀疑某个镜像挂了、想知道本机代理到底有没有用。',
    '它只探测不下载，也不改任何全局配置。',
    '',
    '输入三选一：',
    '  url:   完整 URL（GitHub release / raw / 普通直链）',
    '  kind+npm/pypi/hf:  kind="npm" target="react@18" / kind="pypi" target="requests==2.32" / kind="hf" target="org/model/file.bin"',
    '  kind="github" target="owner/repo@v1.0.0/file.zip"',
    '  kind="git" target="git:owner/repo"（或 git:owner/repo@tag）：用 codeload 归档包替代 git clone',
  ].join('\n'),
  parameters: {
    url: { type: 'string', description: '完整 URL（GitHub release/raw 或任意直链）' },
    kind: { type: 'string', description: '生态类型：github | npm | pypi | hf | git | url' },
    target: { type: 'string', description: '配合 kind：npm 写 name@ver，pypi 写 name==ver，hf 写 org/model/file，github 写 owner/repo@tag/file，git 写 git:owner/repo[@tag]' },
    size: { type: 'number', description: '已知文件大小（字节），给了就能算准确的 ETA 与分段数' },
    transports: { type: 'string', description: 'auto（默认，含本机代理口）或 direct-only（只测直连）' },
    includeRelays: { type: 'boolean', description: '是否探测 GitHub 中转站，默认 true。中转死亡率很高，只在官方/镜像全挂时才值得等它' },
    maxChannels: { type: 'number', description: '最多参与探测的渠道数，默认 8' },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        elapsedMs: { type: 'number' },
        ranking: { type: 'array', items: { type: 'json' } },
        failed: { type: 'array', items: { type: 'json' } },
        chosen: { type: 'object', additionalProperties: true },
        transportPlan: { type: 'object', additionalProperties: true },
        plan: { type: 'object', additionalProperties: true },
        advice: { type: 'array', items: { type: 'json' } },
      },
    },
    render(args, value) {
      return [{ type: 'text', text: format(value, args) }];
    },
  },
  // 声明了 timeoutMs 宿主才会到点打断；不声明则永不超时（钻牛角尖之前先看这里）
  timeoutMs: 30_000,
  isConcurrencySafe() { return true; },
};

function format(value, args) {
  if (!value || typeof value !== 'object') return '探测没有返回结果。';
  const lines = [];

  const target = value.input?.url ?? `${value.input?.kind ?? ''} ${value.input?.target ?? ''}`.trim();
  lines.push(`探测耗时 ${value.elapsedMs}ms｜${value.probeMatrix?.candidates ?? '?'} 条渠道 × ${value.probeMatrix?.combos ?? '?'} 个组合 → ${value.probeMatrix?.alive ?? 0} 活 / ${value.probeMatrix?.dead ?? 0} 死`);

  if (value.ranking?.length) {
    lines.push('', '可用通路（按"此刻该用哪条"排序）：');
    for (const item of value.ranking) {
      const speed = item.speedText ?? '—';
      const transport = item.transport === 'direct' ? '直连' : item.transport;
      const flags = [item.segmented ? '可分段' : null, item.trust === 'relay' ? '中转（需校验）' : null].filter(Boolean).join('，');
      lines.push(`  ${item.rank}. ${item.channel} · ${transport} · ${speed} · TTFB ${item.ttfbMs ?? '?'}ms${flags ? ` · ${flags}` : ''}`);
    }
  } else {
    lines.push('', '没有任何通路探测成功。');
  }

  if (value.failed?.length) {
    const byReason = new Map();
    for (const f of value.failed) {
      const list = byReason.get(f.failure) ?? [];
      list.push(`${f.channel}@${f.transport}`);
      byReason.set(f.failure, list);
    }
    lines.push('', '判死的通路：');
    for (const [reason, list] of byReason) {
      lines.push(`  ${reason}：${list.join('、')}`);
    }
  }

  const plan = value.plan;
  if (plan) {
    lines.push('');
    lines.push(`下载方案：${plan.segments} 段${plan.chunkBytes ? ` × ${plan.sizeText ?? plan.chunkBytes}` : ''}`
      + `｜并发 ${plan.concurrency?.chosen ?? '?'}`
      + (plan.etaText ? `｜预计 ${plan.etaText}` : '')
      + (plan.verify ? `｜校验 ${plan.verify.required ? '强制（上游摘要）' : '无上游摘要'}` : ''));
  }

  if (value.transportPlan) {
    const tp = value.transportPlan;
    lines.push(`传输：${tp.chosen}${tp.proxiesAlive ? `（另有 ${tp.proxiesAlive} 个代理口可用，并发上限 ${tp.proxyMaxConcurrency}）` : '（未发现可用代理口）'}`);
  }

  if (value.advice?.length) {
    lines.push('', '诊断：');
    for (const line of value.advice) lines.push(`  · ${line}`);
  }

  const hint = value.bashHint;
  if (hint?.command) {
    lines.push('', `建议命令（${hint.kind}）：`);
    lines.push('```bash');
    lines.push(hint.command);
    lines.push('```');
    if (hint.note) lines.push(hint.note);
  }

  lines.push('', '提示：这个工具只探测，不下载。要下就直接 dl_get（它 15s 内没下完会返回 jobId，不占工具超时）。');
  return lines.join('\n');
}

export async function execute(ctx, args, exec) {
  try {
    const result = await runProbe(args ?? {}, ctx, { signal: exec?.signal });
    result.bashHint = buildBashHint({ input: args, probe: result });
    return result;
  } catch (error) {
    const wrapped = new Error(`探测失败：${describeError(error)}`);
    wrapped.code = 'DL_PROBE_FAILED';
    throw wrapped;
  }
}

export { rate };
