/**
 * shared.js —— 工具层共用的小东西。
 *
 * ## 两条踩过的坑（都是静默失败，不写下来还会再踩）
 *
 * 1. **cordis 的 ctx 是 Proxy**。服务没写进 `inject` 时，访问 `ctx.tools`
 *    会抛 `cannot get property "tools" without inject`，`ctx?.tools`
 *    **挡不住异常**（`?.` 只挡 null/undefined，不挡 throw）。
 *    所以取可选服务一律走 `serviceOf()`：先 `ctx.get()`，再 try 兜一次。
 *
 * 2. **`inject` 只声明硬依赖**。可选服务写进 inject 会让 apply 永不调用且不报错。
 *
 * 3. **可选服务用 `ctx.inject([name], cb)` 惰性接入，不要指望 `ctx.get` 拿到。**
 *    `webServer` 就是这样：`ctx.get('webServer')` 一直是 undefined，路由一条都注册不上，
 *    浏览器那边只看到 HTTP 404（"连不上插件（它加载了吗？）"）。
 *    实测同一个进程里 `/dsh-market/api/v1/capabilities` 200、本插件 `/status` 404 —— 
 *    差别就在 dshmarket 用的是 `ctx.inject(['webServer','loader'], …)`。
 *    `subprocess` 同理（关系到"打开文件夹"和读 WinINET 注册表）。
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * 取一个可选服务。拿不到返回 null，**不抛**。
 *
 * @param {object} ctx cordis 上下文
 * @param {string} name 服务名
 */
/** 惰性接进来的可选服务（apply 时 wireServices() 填）。 */
const wired = { webServer: null, subprocess: null };

/**
 * 在 `apply()` 里调一次：把需要"注入才能拿到"的服务提前接住。
 *
 * @returns {() => void} 解绑函数
 */
export function wireServices(ctx) {
  const bind = (name) => {
    try {
      ctx?.inject?.([name], (cctx) => {
        const service = cctx?.[name] ?? null;
        if (service) wired[name] = service;
      });
    } catch {
      // 服务不存在就永远为空，调用方各自降级
    }
  };
  bind('webServer');
  bind('subprocess');
  return () => {
    wired.webServer = null;
    wired.subprocess = null;
  };
}

export function serviceOf(ctx, name) {
  if (name in wired && wired[name]) return wired[name];
  if (!ctx) return null;
  try {
    const direct = typeof ctx.get === 'function' ? ctx.get(name) : null;
    if (direct) return direct;
  } catch {
    // ctx.get 在某些实现里也会因为未 inject 而抛
  }
  try {
    return ctx[name] ?? null;
  } catch {
    return null;
  }
}

/** `$DSH_HOME`，宿主进程里通常已设置；没有就退回桌面版默认位置。 */
export function dshHome() {
  const env = process.env.DSH_HOME;
  if (typeof env === 'string' && env.trim()) return env.trim();
  return join(homedir(), 'AppData', 'Roaming', 'dsh-desktop', 'harness');
}

/** 我们自己的状态目录（健康库、doctor 缓存）。 */
export function stateDir() {
  return join(dshHome(), 'storages', 'download-router-go');
}

/**
 * 上一代插件（`dsh-download-router`，无 -go 后缀）的状态目录。
 *
 * 改名之后如果直接换目录，老用户那些"哪个镜像实测最快"的健康库、以及
 * 设置页里点过的代理口就全丢了，插件看起来像失忆。所以首次启动时从旧目录
 * 只搬 `settings.json` 一个文件（健康库重学一遍不痛，配置丢了才痛）。
 *
 * @returns {string}
 */
export function legacyStateDir() {
  return join(dshHome(), 'storages', 'download-router');
}

/** 统一的工作目录：优先工具参数，其次 ctx 的 cwd，最后进程 cwd。 */
export function cwdOf(ctx, explicit) {
  if (explicit) return explicit;
  try {
    const wd = ctx?.workspace?.path ?? ctx?.cwd;
    if (typeof wd === 'string' && wd) return wd;
  } catch {
    // ignore
  }
  return process.cwd();
}

/** 把错误折成一句人能读的话。 */
export function describeError(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error;
  const code = error.code ? ` [${error.code}]` : '';
  return `${String(error.message ?? error)}${code}`;
}

/** 数字参数兜底（模型经常把数字写成字符串）。 */
export function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** 人类可读的字节数。 */
export function bytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '?';
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** 人类可读的速率。 */
export function rate(bytesPerSec) {
  const v = Number(bytesPerSec);
  if (!Number.isFinite(v) || v <= 0) return '0 KB/s';
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(0)} KB/s`;
  return `${(v / 1024 / 1024).toFixed(2)} MB/s`;
}

/** 把毫秒折成 `1.2s` / `340ms`。 */
export function ms(value) {
  const v = Number(value);
  if (!Number.isFinite(v) || v < 0) return '?';
  if (v < 1000) return `${Math.round(v)}ms`;
  return `${(v / 1000).toFixed(2)}s`;
}
