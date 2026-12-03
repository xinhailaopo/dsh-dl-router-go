/**
 * dl_doctor —— "我这儿到底什么情况"。
 *
 * 回答四件事，全是一个个查出来的，不猜：
 *   1. 你的 npm / pip 现在指向哪个源？那个源此刻多快？
 *   2. 本机有没有代理口？**端口 open ≠ 能用**，所以每个都打一次真实 CONNECT。
 *   3. 历史健康库记了什么（哪条渠道死过、死因、速度）。
 *   4. 下载目录在哪、能不能写、磁盘还剩多少。
 *
 * 用户特别在意第 1 条（m00517/m00559）：他平时就是在"添加插件"对话框里切
 * 中国大陆镜像源（registry.npmmirror.com）来绕开慢下载的。doctor 要把这件事
 * 显式说出来 —— "你现在用的源是 X，它此刻 Y KB/s"。
 */

import { statfs, access, mkdir } from 'node:fs/promises';
import { constants as FS } from 'node:fs';
import { join } from 'node:path';
import { channelCatalog, npmMirrors, pypiMirrors } from '../channels.js';
import { discoverTransports, probeTransport } from '../transport.js';
import { healthTable, pruneHealth } from '../store.js';
import { getBytes, redactUrl } from '../http.js';
import { bytes, cwdOf, dshHome, describeError, rate, stateDir } from '../shared.js';
import { readFile } from 'node:fs/promises';

export const spec = {
  name: 'dl_doctor',
  description: [
    '诊断本机下载环境：npm/pip 当前指向哪个源、那个源此刻多快、本机代理口是否真的能用',
    '（端口开不算，要打真实 CONNECT）、历史渠道健康度、下载目录与磁盘余量。',
    '',
    '装不上包、下不动文件、怀疑镜像挂了、想知道"我的 Clash 到底帮不帮忙"时先用它。',
    'resetHealth=true 会清空历史健康库（只在你确定旧数据误导时才用）。',
  ].join('\n'),
  parameters: {
    resetHealth: { type: 'boolean', description: '清空渠道健康库（一般不用）' },
    skipSpeedTest: { type: 'boolean', description: '跳过测速，只报配置与端口' },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        environment: { type: 'object', additionalProperties: true },
        registries: { type: 'array', items: { type: 'json' } },
        transports: { type: 'array', items: { type: 'json' } },
        health: { type: 'array', items: { type: 'json' } },
        downloadDir: { type: 'object', additionalProperties: true },
      },
    },
    render(args, value) {
      return [{ type: 'text', text: format(value) }];
    },
  },
  timeoutMs: 60_000,
  isConcurrencySafe() { return true; },
};

function format(value) {
  const lines = [];
  const env = value.environment ?? {};
  lines.push(`环境：${env.platform} · node ${env.node} · ${env.cpus} 核`);
  lines.push(`DSH 数据目录：${env.dshHome}`);
  lines.push(`状态目录：${env.stateDir}`);

  if (value.registries?.length) {
    lines.push('', '包管理器当前指向的源（← 当前 = 你正在用的那个）：');
    for (const group of ['npm', 'pypi']) {
      const rows = value.registries.filter((r) => r.manager === group);
      if (!rows.length) continue;
      lines.push(`  [${group}]`);
      // 当前用的排最前，其余按速度降序（没测到速度的排最后）
      const sorted = [...rows].sort((a, b) => {
        if (a.current !== b.current) return a.current ? -1 : 1;
        return (b.speed ?? -1) - (a.speed ?? -1);
      });
      for (const reg of sorted) {
        const speed = reg.speedText ? `${reg.speedText}` : '未测';
        const mark = reg.current ? ' ← 当前' : '';
        const blocked = reg.blocked ? ' · WAF 拦 node，实质不可用' : '';
        lines.push(`    ${reg.base}${mark} · ${speed}${reg.error ? ` · ${reg.error}` : ''}${blocked}`);
      }
    }
  }

  if (value.transports?.length) {
    lines.push('', '代理口（端口 open ≠ 能用，下面是真实 CONNECT 结果）：');
    for (const t of value.transports) {
      if (t.kind === 'direct') { lines.push(`  直连：可用（基线）`); continue; }
      const verdict = t.alive ? `可用 · CONNECT ${t.connectMs}ms · TLS ${t.tlsMs}ms` : `不可用 · ${t.failure ?? t.error ?? '未知'}`;
      lines.push(`  ${t.endpoint}（${t.proto}）：${verdict}`);
    }
  }

  if (value.health?.length) {
    lines.push('', '历史健康度（最近 10 条）：');
    for (const h of value.health.slice(0, 10)) {
      const okRate = h.okRate == null ? '—' : `${Math.round(h.okRate * 100)}%`;
      const speed = h.speedBps ? rate(h.speedBps) : '—';
      const cool = h.coolingDownSec ? ` · 冷却 ${h.coolingDownSec}s` : '';
      lines.push(`  ${h.channel}@${h.transport}：成功 ${okRate} · ${speed}${h.lastFailure ? ` · 上次失败 ${h.lastFailure}` : ''}${cool}`);
    }
  } else {
    lines.push('', '历史健康度：暂无记录（第一次用）');
  }

  if (value.downloadDir) {
    const d = value.downloadDir;
    lines.push('', `下载目录：${d.path}`);
    lines.push(`  可写：${d.writable ? '是' : '否'}${d.freeBytes ? ` · 剩余 ${bytes(d.freeBytes)}` : ''}`);
  }

  if (value.notes?.length) {
    lines.push('', '备注：');
    for (const note of value.notes) lines.push(`  · ${note}`);
  }
  return lines.join('\n');
}

/** 读 `~/.npmrc` 里的 registry 与 proxy 配置（不执行任何命令，纯读文件）。 */
async function readNpmrcRegistry() {
  try {
    const text = await readFile(join(process.env.USERPROFILE ?? '', '.npmrc'), 'utf8');
    const reg = /^\s*registry\s*=\s*(\S+)/m.exec(text);
    const proxy = /^\s*(?:https-proxy|proxy)\s*=\s*(\S+)/m.exec(text);
    return { registry: reg ? reg[1] : null, proxy: proxy ? proxy[1] : null };
  } catch {
    return { registry: null, proxy: null };
  }
}

/** 读 pip 的 index-url（pip config 的三个可能位置，纯读文件）。 */
async function readPipIndex(env) {
  const files = [
    join(process.env.USERPROFILE ?? '', 'pip', 'pip.ini'),
    join(process.env.APPDATA ?? '', 'pip', 'pip.ini'),
    join(env?.PIP_CONFIG_FILE ?? '\0', ''),
  ].filter((p) => p && !p.startsWith('\0'));
  for (const file of files) {
    try {
      const text = await readFile(file, 'utf8');
      const m = /^\s*index-url\s*=\s*(\S+)/m.exec(text);
      if (m) return { indexUrl: m[1], file };
    } catch { /* 继续找下一个 */ }
  }
  return { indexUrl: env?.PIP_INDEX_URL ?? null, file: null };
}

/** 测一个 registry 的元数据响应速度（拿一个小包）。 */
async function speedOfRegistry(base, signal) {
  const started = Date.now();
  try {
    const result = await getBytes(`${base}/is-number`, {
      signal,
      maxBytes: 64 * 1024,
      totalMs: 6000,
    });
    if (!result.ok) return { error: result.failure ?? `HTTP ${result.status}`, ttfbMs: result.ttfbMs };
    const elapsed = Math.max(1, result.elapsedMs);
    return { speed: (result.bytes / elapsed) * 1000, ttfbMs: result.ttfbMs, bytes: result.bytes };
  } catch (error) {
    return { error: describeError(error) };
  }
}

/**
 * 测一个 PyPI 源的 simple 索引速度。
 *
 * 注意：pip 的索引（simple 页面）与真正的轮子直链在**不同域名**上
 * （`pypi.tuna.tsinghua.edu.cn/simple/` vs `files.pythonhosted.org/packages/`），
 * 所以这里只代表"索引快不快"，不代表"下载快不快"。
 */
async function speedOfPypi(base, signal) {
  try {
    // 注意 base 已经是 simple 根（如 `https://mirrors.aliyun.com/pypi/simple`），
    // 不能再拼一个 `/simple`，否则变成 `/simple/simple/requests/` → 404。
    // 也不能用默认的"HTML 就是假成功"判定：simple 索引**本来就是 HTML 页面**，
    // 所以要显式允许 html（allowHtml: true），否则每条都报 not-binary。
    const result = await getBytes(`${base.replace(/\/+$/, '')}/requests/`, {
      signal,
      maxBytes: 96 * 1024,
      totalMs: 6000,
      allowHtml: true,
      // 必须伪装成 pip：清华 TUNA 的 simple 索引对浏览器 UA 返回 403，对 pip UA 正常 200。
      headers: { 'user-agent': 'pip/24.0', accept: 'text/html,application/vnd.pypi.simple.v1+html;q=0.9' },
    });
    if (!result.ok) return { error: result.failure ?? `HTTP ${result.status}` };
    return { speed: (result.bytes / Math.max(1, result.elapsedMs)) * 1000, ttfbMs: result.ttfbMs, bytes: result.bytes };
  } catch (error) {
    return { error: describeError(error) };
  }
}

export async function execute(ctx, args, exec) {
  const { signal } = exec ?? {};
  const notes = [];

  if (args?.resetHealth) {
    pruneHealth();
    notes.push('已清空渠道健康库');
  }

  const environment = {
    platform: `${process.platform}-${process.arch}`,
    node: process.version,
    cpus: (await import('node:os')).cpus().length,
    dshHome: dshHome(),
    stateDir: stateDir(),
  };

  /* ---- 包管理器指向 */
  const npmrc = await readNpmrcRegistry();
  const npmrcBase = npmrc.registry;
  const pip = await readPipIndex(process.env);
  const registries = [];

  // 源清单来自用户配置（只有 enabled 的参与体检，停用的不测也不显示为"挂了"）
  const npmList = npmMirrors();
  const pypiList = pypiMirrors();
  for (const r of npmList) {
    registries.push({
      manager: 'npm',
      base: r.base,
      current: npmrcBase ? npmrcBase.replace(/\/+$/, '') === r.base.replace(/\/+$/, '') : r.id === 'npm-official',
      note: r.note,
    });
  }
  for (const m of pypiList) {
    registries.push({
      manager: 'pypi',
      base: m.simple,          // PYPI 源用 simple/files 两个字段，不是 base
      files: m.files,
      current: pip.indexUrl ? pip.indexUrl.replace(/\/+$/, '') === m.simple.replace(/\/+$/, '') : false,
      note: m.note,
    });
  }

  if (!args?.skipSpeedTest) {
    const measured = await Promise.all(registries.map((entry) => (
      entry.manager === 'pypi'
        ? speedOfPypi(entry.base, signal)
        : speedOfRegistry(entry.base, signal)
    ).catch(() => ({ error: '测量失败' }))));
    measured.forEach((m, i) => {
      const entry = registries[i];
      if (m.speed) {
        entry.speed = Math.round(m.speed);
        entry.speedText = rate(m.speed);
        entry.ttfbMs = m.ttfbMs;
      } else {
        entry.error = m.error ?? '未知';
      }
    });

    // TLS 指纹拦截：curl 能过、node 全 403。
    // 实测（2026-11-10）清华 TUNA 的 WAF 就是这样——同一个 URL，
    // `curl -A pip/24.0` 得 206，node 的 https 无论换 TLS 版本 / ALPN / UA 都是 403。
    // 这条渠道对我们（node 实现的下载器）**实际不可用**，所以要如实说出来，
    // 别让用户看着"未测"以为只是没测。
    for (const entry of registries) {
      if (entry.error === 'http-403') {
        entry.blocked = true;
        notes.push(`${entry.base} 返回 403：多半是 WAF 按 TLS 指纹拦 node（curl 能过、node 不过）。这条渠道对插件实际不可用。`);
      }
    }
  }

  if (!npmrcBase) notes.push('没读到 ~/.npmrc（可能没设置过 registry，npm 会用默认 npmjs.org）');
  else {
    const hit = npmList.find((r) => r.base.replace(/\/+$/, '') === npmrcBase.replace(/\/+$/, ''));
    notes.push(hit
      ? `你的 npm registry = ${npmrcBase}（${hit.note}）`
      : `你的 npm registry = ${npmrcBase}（不在内置清单里，可能是私有源）`);
  }
  if (pip.indexUrl) {
    const hit = pypiList.find((m) => m.simple.replace(/\/+$/, '') === pip.indexUrl.replace(/\/+$/, ''));
    notes.push(`你的 pip index-url = ${pip.indexUrl}${hit ? `（${hit.note}）` : ''}${pip.file ? ` · 来自 ${pip.file}` : ''}`);
  } else {
    notes.push('没读到 pip 的 index-url（用默认 pypi.org）');
  }
  if (npmrc.proxy) notes.push(`~/.npmrc 里配了代理：${npmrc.proxy}（只影响 npm/pnpm，不影响 dl_get）`);

  /* ---- 代理口（真实 CONNECT） */
  const discovery = await discoverTransports(ctx, { env: process.env });
  const transports = [];
  for (const transport of discovery.transports) {
    if (transport.kind === 'direct') { transports.push({ id: 'direct', kind: 'direct', alive: true, note: '直连（基线）' }); continue; }
    const verdict = await probeTransport(transport, { host: 'api.github.com', port: 443 }).catch((error) => ({
      alive: false, error: describeError(error), failure: 'unknown', connectMs: 0, tlsMs: 0,
    }));
    transports.push({
      id: `${transport.proto === 'socks5' ? 'socks5' : 'http'}-${transport.endpoint.host}:${transport.endpoint.port}`,
      kind: 'proxy',
      endpoint: `${transport.endpoint.host}:${transport.endpoint.port}`,
      proto: transport.proto,
      source: transport.source,
      alive: Boolean(verdict.alive),
      connectMs: verdict.connectMs ?? null,
      tlsMs: verdict.tlsMs ?? null,
      failure: verdict.failure ?? null,
      error: verdict.error ?? null,
    });
  }
  const aliveProxies = transports.filter((t) => t.kind === 'proxy' && t.alive);
  if (discovery.candidates.length === 0) notes.push('没有发现任何代理端口（直连环境）');
  else if (aliveProxies.length === 0) notes.push(`发现 ${discovery.candidates.length} 个代理端口，但没有一个通过 CONNECT 校验 —— 端口开着不等于能用`);

  /* ---- 下载目录 */
  const dir = join(cwdOf(ctx, args?.dir), '.dl');
  let downloadDir = { path: dir, writable: false, freeBytes: null };
  try {
    await mkdir(dir, { recursive: true });
    await access(dir, FS.W_OK);
    downloadDir.writable = true;
    const fs = await statfs(dir);
    downloadDir.freeBytes = fs.bavail * fs.bsize;
  } catch (error) {
    notes.push(`下载目录不可用：${describeError(error)}`);
  }

  return {
    environment,
    registries,
    transports,
    health: healthTable(),
    downloadDir,
    catalog: channelCatalog(),
    pypiMirrors: pypiList.map((m) => ({ id: m.id, note: m.note, trust: m.trust })),
    notes,
  };
}

export { redactUrl };
