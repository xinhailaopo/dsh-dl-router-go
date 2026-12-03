/**
 * dl_config —— 读写本插件的设置（代理 / 镜像源 / 下载行为）。
 *
 * 与设置页**走同一条写路径**：`configEditor.edit()` 改 profile 的
 * `cordis.patch.yml` 那一行。两处如果各写各的，必然出现"页面显示 A、实际用 B"。
 *
 * 权限边界（用户拍板）：`set` 只改镜像源、代理地址、行为开关；
 * **不许改路径类配置**（下载目录属于"agent 工作区"的范畴，由调用方传 dir），
 * 也不碰用户的全局 `.npmrc` / `pip.ini` / `git config`。
 */

import {
  PROXY_PRESETS, describeSettings, findPreset, getSettings, validateSettings, writeConfig,
} from '../config.js';
import { bytes } from '../shared.js';

export const spec = {
  name: 'dl_config',
  description: [
    '读写 dsh-download-router-go 的设置：代理（中转地址）、镜像源（npm / PyPI / GitHub / HF）、下载行为。',
    '',
    'action="get"：看当前生效的设置（含每块的 source: default/user）',
    'action="set"：写一块配置并立刻生效。patch 形如 {"proxy":{"mode":"manual","endpoint":"127.0.0.1:7897"}}',
    'action="preset"：套用常见代理软件预设，name 如 clash-verge / v2rayn / surge / sing-box',
    'action="reset"：把某一块（或全部）恢复成内置默认',
    '',
    '注意：写的是这个 profile 的插件配置，不改你的全局 .npmrc / pip.ini / git config。',
    '下载目录不在这里改——它跟随 agent 工作区，需要时给 dl_get 传 dir。',
  ].join('\n'),
  parameters: {
    action: { type: 'string', description: 'get | set | preset | reset', required: true },
    patch: {
      type: 'json',
      description: 'set 时的配置块，如 {"proxy":{"mode":"auto"}} 或 {"mirrors":{"npm":[...]}}',
    },
    name: { type: 'string', description: 'preset 时的预设名（clash-verge / clash-for-windows / v2rayn / v2rayn-socks / surge / sing-box）' },
    section: { type: 'string', description: 'reset 时只重置这一块：proxy | mirrors | download | ui；不传则全部' },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        action: { type: 'string' },
        ok: { type: 'boolean' },
        settings: { type: 'object', additionalProperties: true },
        presets: { type: 'array', items: { type: 'json' } },
        errors: { type: 'array', items: { type: 'string' } },
      },
    },
    render(args, value) {
      return [{ type: 'text', text: format(args, value) }];
    },
  },
  timeoutMs: 10_000,
  isConcurrencySafe() { return false; },
};

export async function execute(ctx, args) {
  const action = String(args?.action ?? 'get').trim().toLowerCase();

  if (action === 'get') {
    return { action, ok: true, settings: describeSettings(), presets: PROXY_PRESETS };
  }

  if (action === 'preset') {
    const preset = findPreset(args?.name);
    if (!preset) {
      return {
        action, ok: false,
        errors: [`没有名为 ${args?.name} 的预设。可用：${PROXY_PRESETS.map((p) => p.name).join(' / ')}`],
        presets: PROXY_PRESETS,
      };
    }
    const patch = { proxy: { mode: 'manual', endpoint: preset.endpoint, proto: preset.proto } };
    const result = await writeConfig(ctx, patch);
    return {
      action, ok: result.ok, errors: result.ok ? [] : [result.error],
      settings: describeSettings(),
      preset,
      reason: result.reason,
    };
  }

  if (action === 'set') {
    const patch = args?.patch;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return { action, ok: false, errors: ['set 需要 patch 对象，如 {"proxy":{"mode":"auto"}}'] };
    }
    // 路径类配置不许从工具改（用户拍板的权限边界）
    if (patch.download && Object.prototype.hasOwnProperty.call(patch.download, 'dir')) {
      return {
        action, ok: false,
        errors: ['download.dir 不能通过这个工具改：下载目录跟随 agent 工作区（需要时给 dl_get 传 dir）。设置页里可以改，那是用户本人的动作。'],
      };
    }
    const errors = validateSettings(patch);
    if (errors.length) return { action, ok: false, errors };
    const result = await writeConfig(ctx, patch);
    return {
      action, ok: result.ok,
      errors: result.ok ? [] : [result.error],
      settings: describeSettings(),
      reason: result.reason,
    };
  }

  if (action === 'reset') {
    const section = typeof args?.section === 'string' ? args.section.trim().toLowerCase() : '';
    const allowed = ['proxy', 'mirrors', 'download', 'ui'];
    if (section && !allowed.includes(section)) {
      return { action, ok: false, errors: [`section 只能是 ${allowed.join(' / ')}，或不传（全部）`] };
    }
    // 用 null 表示"这一块回到默认"：normalizeConfig 里 null 会落回 DEFAULTS
    const patch = section ? { [section]: null } : { proxy: null, mirrors: null, download: null, ui: null };
    const result = await writeConfig(ctx, patch);
    return {
      action, ok: result.ok,
      errors: result.ok ? [] : [result.error],
      settings: describeSettings(),
      reset: section || 'all',
      reason: result.reason,
    };
  }

  return { action, ok: false, errors: [`不认识的 action: ${action}（可用 get / set / preset / reset）`] };
}

/* --------------------------------------------------------------- 渲染 */

function format(args, value) {
  const v = value ?? {};
  const lines = [];

  if (v.action === 'preset') {
    if (!v.ok) return `套用预设失败：${(v.errors ?? []).join('；')}`;
    lines.push(`已套用预设 ${v.preset?.label ?? ''}：代理 ${v.preset?.endpoint}（${v.preset?.proto}）`);
    lines.push('代理模式已设为 manual —— 之后只走这个口，自动扫描关闭。');
  } else if (v.action === 'set' || v.action === 'reset') {
    if (!v.ok) {
      lines.push(`保存失败：${(v.errors ?? []).join('；')}`);
      return lines.join('\n');
    }
    lines.push(v.action === 'reset' ? `已恢复默认（${v.reset}）` : '设置已保存');
  }

  const s = v.settings;
  if (s) {
    lines.push('');
    const proxy = s.proxy ?? {};
    lines.push(`代理：${proxy.mode}${proxy.endpoint ? ` · ${proxy.endpoint}（${proxy.proto}）` : ''}［${proxy.source === 'user' ? '你设的' : '默认'}］`);
    for (const kind of ['npm', 'pypi', 'github', 'hf']) {
      const block = s.mirrors?.[kind];
      if (!block) continue;
      const enabled = (block.items ?? []).filter((item) => item.enabled !== false);
      const summary = enabled.slice(0, 3).map((item) => item.note ?? item.id).join('、');
      lines.push(`${kind}：${block.enabled}/${block.total} 启用［${block.source === 'user' ? '你设的' : '默认'}］${summary ? ` — ${summary}` : ''}`);
    }
    const d = s.download ?? {};
    lines.push(`下载：分段 ${d.segments} · 代理并发 ${d.proxyConcurrency} · 拦截器 ${d.guard} · 目录 ${d.dir ?? '跟随工作区'}`);
    lines.push(`界面：闪电 ${s.ui?.lightning ? '开' : '关'} · 轮询 ${s.ui?.pollMs}ms`);
  }

  if (Array.isArray(v.presets) && v.presets.length) {
    lines.push('');
    lines.push(`可用预设：${v.presets.map((p) => `${p.name}(${p.endpoint})`).join(' / ')}`);
  }
  return lines.join('\n');
}

export { getSettings, bytes };
