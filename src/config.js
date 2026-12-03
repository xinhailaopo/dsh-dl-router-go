/**
 * config.js —— v2 的配置层：内置默认 + 用户配置合并，全局一份。
 *
 * ## 为什么要有这一层
 *
 * v1 的渠道表是模块级常量（`NPM_REGISTRIES` / `PYPI_MIRRORS` / `GITHUB_RELAYS`），
 * 用户想加一个镜像源只能改代码。v2 把"来源"抽出来：**内置默认表照旧存在**，
 * 但每个调用点都改成问 `getSettings()` 要"此刻生效的那份"。
 *
 * ## 三条硬规则
 *
 * 1. **`config` 缺席 = 完全等于 v1 的行为**。老用户升级后看不到任何变化，
 *    这是刻意的：升级不该改变行为，只有用户改设置才改变行为。
 *
 * 2. **列表是"全量覆盖"，不是"增量合并"**。`mirrors.npm` 给了就**以它为准**
 *    （哪怕是空数组），没给才用内置默认。这样"删除一个内置源"才有意义
 *    —— 增量合并会让被删掉的默认项自动复活，"恢复默认"就没法实现了。
 *
 * 3. **不引 schemastery**。它是 Host 侧的 peer 依赖，插件目录里
 *    `import('@deepseek-ai/schemastery')` 实测 `ERR_MODULE_NOT_FOUND`。
 *    所以配置校验自己写（见 `validateSettings`），Config schema 交给
 *    宿主 patch 那一层，我们只读 apply(ctx, config) 传进来的对象。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describeError, legacyStateDir, stateDir } from './shared.js';

/* ------------------------------------------------------------------ 默认值 */

/** 内置 GitHub 中转。全部 relay 信任级，只做兜底。 */
export const DEFAULT_GITHUB_MIRRORS = [
  { id: 'relay-ghfast', prefix: 'https://ghfast.top/', trust: 'relay', enabled: true, note: 'ghfast.top' },
  { id: 'relay-ghproxy', prefix: 'https://gh-proxy.com/', trust: 'relay', enabled: true, note: 'gh-proxy.com' },
  { id: 'relay-moeyy', prefix: 'https://github.moeyy.xyz/', trust: 'relay', enabled: true, note: 'github.moeyy.xyz' },
  { id: 'relay-ghproxy-net', prefix: 'https://ghproxy.net/', trust: 'relay', enabled: true, note: 'ghproxy.net' },
  { id: 'relay-llkk', prefix: 'https://gh.llkk.cc/', trust: 'relay', enabled: true, note: 'gh.llkk.cc' },
  { id: 'relay-kkgithub', prefix: 'https://kkgithub.com/', trust: 'relay', enabled: true, note: 'kkgithub.com（原域替换）', replaceHost: true },
];

/** 内置 npm 源。`metaMs` 是元数据预算——官方最慢，给短一点最划算（反正并行）。 */
export const DEFAULT_NPM_MIRRORS = [
  { id: 'npm-npmmirror', base: 'https://registry.npmmirror.com', trust: 'mirror', enabled: true, note: '中国大陆镜像源（实测最快）', metaMs: 4000 },
  { id: 'npm-tencent', base: 'https://mirrors.cloud.tencent.com/npm', trust: 'mirror', enabled: true, note: '腾讯云', metaMs: 4000 },
  { id: 'npm-huawei', base: 'https://mirrors.huaweicloud.com/repository/npm', trust: 'mirror', enabled: true, note: '华为云', metaMs: 4000 },
  { id: 'npm-official', base: 'https://registry.npmjs.org', trust: 'official', enabled: true, note: 'npm 官方', metaMs: 2500 },
];

/**
 * 内置 PyPI 源。**字段是 simple / files 两个，不是 base**——拼错会 404。
 * 清华 TUNA 保留在清单里是刻意的：node 过不去（WAF 按 TLS 指纹拦，curl 能过），
 * 让探测如实判死并在 doctor 里说出原因，比假装它不存在好。
 */
export const DEFAULT_PYPI_MIRRORS = [
  { id: 'pypi-aliyun', simple: 'https://mirrors.aliyun.com/pypi/simple', files: 'https://mirrors.aliyun.com/pypi/packages', trust: 'mirror', enabled: true, note: '阿里云（实测最快）' },
  { id: 'pypi-tuna', simple: 'https://pypi.tuna.tsinghua.edu.cn/simple', files: 'https://pypi.tuna.tsinghua.edu.cn/packages', trust: 'mirror', enabled: true, note: '清华 TUNA（WAF 拦 node，curl 能过）' },
  { id: 'pypi-official', simple: 'https://pypi.org/simple', files: 'https://files.pythonhosted.org/packages', trust: 'official', enabled: true, note: 'PyPI 官方' },
];

/** 内置 HF 镜像。官方站经常连不上，镜像能答。 */
export const DEFAULT_HF_MIRRORS = [
  { id: 'hf-official', endpoint: 'https://huggingface.co', trust: 'official', enabled: true, note: 'huggingface.co' },
  { id: 'hf-mirror', endpoint: 'https://hf-mirror.com', trust: 'mirror', enabled: true, note: 'hf-mirror.com（国内）' },
];

export const DEFAULTS = Object.freeze({
  proxy: { mode: 'auto', endpoint: null, proto: 'http-connect' },
  mirrors: {
    npm: DEFAULT_NPM_MIRRORS,
    pypi: DEFAULT_PYPI_MIRRORS,
    github: DEFAULT_GITHUB_MIRRORS,
    hf: DEFAULT_HF_MIRRORS,
  },
  download: { dir: null, segments: 'auto', proxyConcurrency: 4, guard: 'warn' },
  ui: { lightning: true, pollMs: 2000 },
});

/** 代理软件常见预设（设置页的快捷按钮，也是 dl_config preset 的取值）。 */
export const PROXY_PRESETS = [
  { name: 'clash-verge', label: 'Clash Verge', endpoint: '127.0.0.1:7897', proto: 'http-connect' },
  { name: 'clash-for-windows', label: 'Clash for Windows', endpoint: '127.0.0.1:7890', proto: 'http-connect' },
  { name: 'v2rayn', label: 'v2rayN', endpoint: '127.0.0.1:10809', proto: 'http-connect' },
  { name: 'v2rayn-socks', label: 'v2rayN (SOCKS)', endpoint: '127.0.0.1:10808', proto: 'socks5' },
  { name: 'surge', label: 'Surge', endpoint: '127.0.0.1:6152', proto: 'http-connect' },
  { name: 'sing-box', label: 'sing-box', endpoint: '127.0.0.1:2080', proto: 'http-connect' },
];

const TRUST_LEVELS = new Set(['official', 'mirror', 'relay', 'local']);
const PROXY_MODES = new Set(['auto', 'manual', 'off']);
const GUARD_MODES = new Set(['warn', 'strict', 'off']);

/* --------------------------------------------------------------- 归一化 */

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** 顺手剥掉尾斜杠，但保留协议头。 */
function trimBase(text) {
  const s = String(text ?? '').trim();
  return s ? s.replace(/\/+$/, '') : '';
}

function asBool(value, fallback = true) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  const s = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

function normalizeList(raw, defaults, kind) {
  // 规则 2：给了就以它为准（空数组也算给了）
  if (raw === undefined || raw === null) return defaults.map((item) => ({ ...item }));
  if (!Array.isArray(raw)) return defaults.map((item) => ({ ...item }));
  const seen = new Set();
  const out = [];
  raw.forEach((entry, index) => {
    if (!isPlainObject(entry)) return;
    const byId = defaults.find((d) => d.id === entry.id);
    const merged = { ...(byId ?? {}), ...entry };
    merged.id = String(merged.id ?? `${kind}-custom-${index + 1}`).trim();
    if (!merged.id || seen.has(merged.id)) {
      merged.id = `${merged.id || `${kind}-custom`}-${index + 1}`;
    }
    seen.add(merged.id);
    merged.enabled = asBool(merged.enabled, true);
    merged.trust = TRUST_LEVELS.has(merged.trust) ? merged.trust : (byId?.trust ?? 'mirror');
    if (kind === 'npm') merged.base = trimBase(merged.base);
    if (kind === 'pypi') {
      merged.simple = trimBase(merged.simple);
      merged.files = trimBase(merged.files);
    }
    if (kind === 'github') {
      const prefix = String(merged.prefix ?? '').trim();
      merged.prefix = prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix;
    }
    if (kind === 'hf') merged.endpoint = trimBase(merged.endpoint);
    out.push(merged);
  });
  return out;
}

/**
 * 把 apply(ctx, config) 拿到的原始对象归一成 settings。
 * 任何字段坏掉都退回默认值，**不抛**——配置写错不该让插件起不来。
 */
export function normalizeConfig(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const proxyRaw = isPlainObject(source.proxy) ? source.proxy : {};
  const mirrorsRaw = isPlainObject(source.mirrors) ? source.mirrors : {};
  const downloadRaw = isPlainObject(source.download) ? source.download : {};
  const uiRaw = isPlainObject(source.ui) ? source.ui : {};

  const mode = PROXY_MODES.has(proxyRaw.mode) ? proxyRaw.mode : DEFAULTS.proxy.mode;
  const endpoint = typeof proxyRaw.endpoint === 'string' && proxyRaw.endpoint.trim()
    ? proxyRaw.endpoint.trim()
    : null;
  const proto = proxyRaw.proto === 'socks5' ? 'socks5' : 'http-connect';

  const segmentsRaw = downloadRaw.segments;
  const segments = segmentsRaw === 'auto' || segmentsRaw === undefined || segmentsRaw === null
    ? 'auto'
    : Math.min(12, Math.max(1, Number(segmentsRaw) || 4));

  const pollRaw = Number(uiRaw.pollMs);
  return {
    proxy: { mode, endpoint, proto },
    mirrors: {
      npm: normalizeList(mirrorsRaw.npm, DEFAULT_NPM_MIRRORS, 'npm'),
      pypi: normalizeList(mirrorsRaw.pypi, DEFAULT_PYPI_MIRRORS, 'pypi'),
      github: normalizeList(mirrorsRaw.github, DEFAULT_GITHUB_MIRRORS, 'github'),
      hf: normalizeList(mirrorsRaw.hf, DEFAULT_HF_MIRRORS, 'hf'),
    },
    download: {
      dir: typeof downloadRaw.dir === 'string' && downloadRaw.dir.trim() ? downloadRaw.dir.trim() : null,
      segments,
      proxyConcurrency: Math.min(8, Math.max(1, Number(downloadRaw.proxyConcurrency) || 4)),
      guard: GUARD_MODES.has(downloadRaw.guard) ? downloadRaw.guard : DEFAULTS.download.guard,
    },
    ui: {
      lightning: asBool(uiRaw.lightning, true),
      pollMs: Number.isFinite(pollRaw) ? Math.min(60_000, Math.max(500, pollRaw)) : DEFAULTS.ui.pollMs,
    },
    // 记下用户到底显式给了哪些块，设置页要区分"默认"与"你设的"
    _explicit: {
      proxy: isPlainObject(source.proxy),
      mirrors: Object.fromEntries(
        ['npm', 'pypi', 'github', 'hf'].map((k) => [k, Array.isArray(mirrorsRaw[k])]),
      ),
      download: isPlainObject(source.download),
      ui: isPlainObject(source.ui),
    },
  };
}

/* --------------------------------------------------- 宿主写入口（惰性接入） */

let editorRef = null;
let editorCtx = null;
let ownEntry = null;

/* ------------------------------------------------------- 全局生效的那一份 */

let active = normalizeConfig(null);

/** Cordis config（cordis.patch.yml 那一行给的）——作为基线。 */
let baseRaw = {};
/** 设置页/GUI 写入的部分，落在 `<stateDir>/settings.json`，覆盖基线。 */
let overlayRaw = {};
/** 文件只在第一次读，之后由 writeSettings 维护内存副本。 */
let overlayLoaded = false;

/** 用户配置的落盘位置。跟 health.json / jobs.json 同一目录。 */
export function settingsFile() {
  return join(stateDir(), 'settings.json');
}

/**
 * 改名迁移：新目录里还没有 settings.json、但旧插件目录里有，就搬过来。
 *
 * 只搬一个配置文件，**不搬健康库**——健康库重学一遍不痛（几分钟的事），
 * 而设置页里点过的代理口、停用过的源丢了，用户会以为插件失忆了。
 * 迁移失败不影响启动（配置退回默认）。
 */
let migrationTried = false;
function migrateLegacySettings() {
  if (migrationTried) return;
  migrationTried = true;
  try {
    const target = settingsFile();
    // 已经有自己的配置就别覆盖
    readFileSync(target, 'utf8');
    return;
  } catch {
    // 没有自己的，试试旧的
  }
  try {
    const legacy = readFileSync(join(legacyStateDir(), 'settings.json'), 'utf8');
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(settingsFile(), legacy, 'utf8');
  } catch {
    // 旧的也没有 / 读不动：一切用默认
  }
}

function loadOverlay() {
  if (overlayLoaded) return overlayRaw;
  overlayLoaded = true;
  migrateLegacySettings();
  try {
    const parsed = JSON.parse(readFileSync(settingsFile(), 'utf8'));
    overlayRaw = isPlainObject(parsed) ? parsed : {};
  } catch {
    // 文件不存在 / 坏了 = 没有用户覆盖，一切回落到默认与 Cordis config
    overlayRaw = {};
  }
  return overlayRaw;
}

function saveOverlay() {
  try {
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(settingsFile(), `${JSON.stringify(overlayRaw, null, 2)}\n`, 'utf8');
    return true;
  } catch (error) {
    return error;
  }
}

/** 基线 + 用户覆盖 → 此刻生效的那份。 */
function recompute() {
  const merged = mergePatch(isPlainObject(baseRaw) ? baseRaw : {}, loadOverlay());
  return normalizeConfig(merged);
}

/** apply() 时调用；也用于测试注入。 */
export function setSettings(settings) {
  active = isPlainObject(settings) && settings.mirrors ? settings : normalizeConfig(settings);
  return active;
}

/**
 * 从 Cordis 传来的 config 归一化并设为生效值，同时叠加设置页写过的用户覆盖。
 *
 * 为什么还要叠文件：真宿主上 `configEditor.edit()` 对"由 patch 插入的条目"会抛
 * `Configuration for "dsh-download-router-go" is overridden by a home patch or
 * command-line overlay`（实测），设置页的保存就永远失败。文件这条路没有这层限制，
 * 也不再要求宿主版本有 configEditor。
 */
export function applyConfig(raw) {
  baseRaw = isPlainObject(raw) ? raw : {};
  overlayLoaded = false;
  active = recompute();
  return active;
}

export function getSettings() {
  return active;
}

/** 只保留启用的条目（探测/展开只该看见这些）。 */
export function enabledMirrors(kind) {
  const list = active.mirrors?.[kind] ?? [];
  return list.filter((item) => item.enabled !== false);
}

/** 全部条目（设置页要显示停用的行）。 */
export function allMirrors(kind) {
  return active.mirrors?.[kind] ?? [];
}

/** 某个 kind 的某一条。 */
export function mirrorById(kind, id) {
  return allMirrors(kind).find((item) => item.id === id) ?? null;
}

/* ------------------------------------------------------------- 校验 */

/**
 * 校验用户想写的设置。返回错误数组（空数组 = 合法）。
 * 只做"会让功能坏掉"的检查，不做风格挑剔。
 */
export function validateSettings(patch) {
  const errors = [];
  if (!isPlainObject(patch)) return ['配置必须是一个对象'];

  if (patch.proxy !== undefined && patch.proxy !== null) {
    if (!isPlainObject(patch.proxy)) errors.push('proxy 必须是对象');
    else {
      if (patch.proxy.mode !== undefined && !PROXY_MODES.has(patch.proxy.mode)) {
        errors.push(`proxy.mode 只能是 ${[...PROXY_MODES].join(' / ')}`);
      }
      const endpoint = patch.proxy.endpoint;
      if (endpoint !== undefined && endpoint !== null && String(endpoint).trim()) {
        if (!/^([a-z0-9+.-]+:\/\/)?[^\s/:]+:\d{1,5}$/i.test(String(endpoint).trim())) {
          errors.push('proxy.endpoint 格式应为 127.0.0.1:7897 或 socks5://127.0.0.1:1080');
        }
      }
      if (patch.proxy.mode === 'manual' && !String(patch.proxy.endpoint ?? '').trim()) {
        errors.push('proxy.mode=manual 时必须给 proxy.endpoint');
      }
    }
  }

  if (patch.mirrors !== undefined && patch.mirrors !== null) {
    if (!isPlainObject(patch.mirrors)) errors.push('mirrors 必须是对象');
    else {
      for (const kind of ['npm', 'pypi', 'github', 'hf']) {
        const list = patch.mirrors[kind];
        if (list === undefined) continue;
        // 单张表给 null = "这张表回到默认"，和整块 null 同义（dl_config reset 与设置页
        // 的"恢复默认"都要能只动一张表，不必连带把另外三张也重置）。
        if (list === null) continue;
        if (!Array.isArray(list)) {
          errors.push(`mirrors.${kind} 必须是数组`);
          continue;
        }
        list.forEach((item, i) => {
          const at = `mirrors.${kind}[${i}]`;
          if (!isPlainObject(item)) {
            errors.push(`${at} 必须是对象`);
            return;
          }
          if (!String(item.id ?? '').trim()) errors.push(`${at}.id 不能为空`);
          if (item.trust !== undefined && !TRUST_LEVELS.has(item.trust)) {
            errors.push(`${at}.trust 只能是 official / mirror / relay / local`);
          }
          if (kind === 'npm' && !/^https?:\/\/\S+$/i.test(trimBase(item.base))) {
            errors.push(`${at}.base 必须是 http(s) 地址`);
          }
          if (kind === 'pypi') {
            if (!/^https?:\/\/\S+$/i.test(trimBase(item.simple))) errors.push(`${at}.simple 必须是 http(s) 地址`);
            if (!/^https?:\/\/\S+$/i.test(trimBase(item.files))) errors.push(`${at}.files 必须是 http(s) 地址`);
          }
          if (kind === 'github') {
            const prefix = String(item.prefix ?? '');
            if (!/^https?:\/\/\S+$/i.test(prefix)) errors.push(`${at}.prefix 必须是 http(s) 地址`);
            else if (!prefix.includes('{url}') && !prefix.endsWith('/')) {
              errors.push(`${at}.prefix 要么含 {url}，要么以 / 结尾（当前：${prefix}）`);
            }
          }
          if (kind === 'hf' && !/^https?:\/\/\S+$/i.test(trimBase(item.endpoint))) {
            errors.push(`${at}.endpoint 必须是 http(s) 地址`);
          }
        });
      }
    }
  }

  if (patch.download !== undefined && patch.download !== null) {
    if (!isPlainObject(patch.download)) errors.push('download 必须是对象');
    else {
      if (patch.download.guard !== undefined && !GUARD_MODES.has(patch.download.guard)) {
        errors.push(`download.guard 只能是 ${[...GUARD_MODES].join(' / ')}`);
      }
      if (patch.download.segments !== undefined && patch.download.segments !== 'auto') {
        const n = Number(patch.download.segments);
        if (!Number.isFinite(n) || n < 1 || n > 12) errors.push('download.segments 只能是 auto 或 1–12');
      }
      if (patch.download.dir !== undefined && patch.download.dir !== null) {
        const dir = String(patch.download.dir).trim();
        // 只做最基本的形状检查；可写性由 dl_doctor / 设置页运行时给出警告
        if (dir && !/^([a-zA-Z]:[\\/]|\\\\|\/)/.test(dir)) {
          errors.push('download.dir 要写绝对路径（如 D:\\Downloads\\dsh）');
        }
      }
    }
  }

  if (patch.ui !== undefined && patch.ui !== null) {
    if (!isPlainObject(patch.ui)) errors.push('ui 必须是对象');
    else if (patch.ui.pollMs !== undefined) {
      const n = Number(patch.ui.pollMs);
      if (!Number.isFinite(n) || n < 500 || n > 60_000) errors.push('ui.pollMs 要在 500–60000 之间');
    }
  }

  return errors;
}

/* ------------------------------------------------- 写配置（configEditor） */

/**
 * 把一块配置写进 profile 的 `cordis.patch.yml` 那一行，然后宿主会 reconcile。
 *
 * **必须走这条路，不要自己 fs 写文件**：`configEditor` 是宿主唯一认的写入口，
 * 它知道该写哪一行、写完要重载谁。自己改 yaml 会出现"文件改了但运行时没变"。
 *
 * @returns {Promise<{ok:boolean, error?:string, reason?:string}>}
 */
/** 由 `apply()` 调一次：把 configEditor 与"我们自己那一行"抓到手。 */
export function bindConfigEditor(ctx) {
  // 先清空：重载时若沿用上一次的 editorRef，它指向的 entry 已经失效，
  // edit() 会抛 "Configuration entry is no longer available"。
  editorRef = null;
  editorCtx = null;
  ownEntry = ctx?.fiber?.entry ?? null;
  try {
    ctx?.inject?.(['configEditor'], (cctx) => {
      const editor = cctx?.configEditor;
      if (!editor || typeof editor.edit !== 'function') return;
      editorRef = editor;
      editorCtx = cctx;
    });
  } catch (error) {
    try { ctx?.logger?.warn?.(`[dsh-download-router-go] configEditor 未接入：${describeError(error)}`); } catch {}
  }
  return () => { editorRef = null; editorCtx = null; ownEntry = null; };
}

/**
 * 把一块配置写进 profile 的 `cordis.patch.yml` 那一行，然后宿主会 reconcile。
 *
 * **必须走这条路，不要自己 fs 写文件**：`configEditor` 是宿主唯一认的写入口，
 * 它知道该写哪一行、写完要重载谁。自己改 yaml 会出现"文件改了但运行时没变"。
 *
 * `editor.edit(entry, change)` 的 `change` 收到的是**那一行的 config 对象本身**
 * （形如 `(previous) => ({...previous, field: v})`），不是整行 `{id,name,config}`。
 *
 * @returns {Promise<{ok:boolean, error?:string, reason?:string}>}
 */
/**
 * 把一块用户配置写进 `<stateDir>/settings.json`，立刻生效（不用重启）。
 *
 * 不写 profile 的 cordis.patch.yml 是实测决定的：那种"由 patch 插入的条目"改不动
 * （宿主报 `overridden by a home patch or command-line overlay`）。文件这条路：
 *   - 不依赖宿主版本（0.1.x 没有 configEditor 也能改）
 *   - 不需要重启（模块内 active 立刻换新）
 *   - cordis.patch.yml 里的 config 仍然生效，作为**基线**被文件里的值覆盖
 */
export function writeSettings(patch) {
  const errors = validateSettings(patch);
  if (errors.length) return { ok: false, reason: 'invalid', error: errors.join('；') };

  overlayRaw = mergePatch(loadOverlay(), patch);
  // `null` 表示"这一块回到默认"（dl_config reset 用）：从覆盖层里删掉，
  // 让 Cordis 基线或内置默认重新说了算，而不是把一个 null 存进去。
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === null) delete overlayRaw[key];
  }
  const saved = saveOverlay();
  if (saved !== true) {
    return { ok: false, reason: 'write-failed', error: describeError(saved) };
  }
  active = recompute();
  return { ok: true, path: settingsFile() };
}

/** 兼容旧调用点：以前是想写 configEditor，现在统一落到 settings.json。 */
export async function writeConfig(_ctx, patch) {
  return writeSettings(patch);
}

/** 浅合并 + mirrors 四表逐表覆盖（表给了就整表替换，见规则 2）。 */
export function mergePatch(base, patch) {
  const out = { ...base };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (key === 'mirrors' && isPlainObject(value)) {
      const merged = { ...(isPlainObject(base?.mirrors) ? base.mirrors : {}), ...value };
      // 单张表的 null 与整块 null 同义：从覆盖层里删掉这张表，回落到内置默认，
      // 而不是把 null 存进文件（存 null 会让 describeSettings 把"默认"报成"用户"）。
      for (const kind of ['npm', 'pypi', 'github', 'hf']) {
        if (merged[kind] === null) delete merged[kind];
      }
      out.mirrors = merged;
    } else if (isPlainObject(value) && isPlainObject(base?.[key])) {
      out[key] = { ...base[key], ...value };
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** 把设置折成"人话 + 来源"，给 dl_config get 与设置页用。 */
export function describeSettings() {
  const s = active;
  return {
    proxy: {
      ...s.proxy,
      source: s._explicit.proxy ? 'user' : 'default',
    },
    mirrors: Object.fromEntries(
      ['npm', 'pypi', 'github', 'hf'].map((kind) => [kind, {
        source: s._explicit.mirrors[kind] ? 'user' : 'default',
        total: allMirrors(kind).length,
        enabled: enabledMirrors(kind).length,
        items: allMirrors(kind),
      }]),
    ),
    download: { ...s.download, source: s._explicit.download ? 'user' : 'default' },
    ui: { ...s.ui, source: s._explicit.ui ? 'user' : 'default' },
  };
}

/** 给 dl_config preset 用：按名字找预设。 */
export function findPreset(name) {
  const key = String(name ?? '').trim().toLowerCase();
  return PROXY_PRESETS.find((p) => p.name === key || p.label.toLowerCase() === key) ?? null;
}
