/**
 * index.js —— 插件入口。
 *
 * ## 三条硬教训（都吃过亏，别再改回去）
 *
 * 1. **`inject` 只声明硬依赖。** 把可选服务（workspace、subprocess…）写进 inject，
 *    会让 apply 在那些服务不存在时**永不调用、也不报错** —— 表现为"插件装了但没工具"。
 *    可选服务一律用 `serviceOf(ctx, name)` 现取，取不到就降级。
 *
 * 2. **apply 全程 try/catch + 超时。** 最坏情况应该是"没注册上工具"，而不是让
 *    整个应用起不来。
 *
 * 3. **`disposers` 必须在 apply 最前面声明。** 曾经因为暂时性死区抛 ReferenceError
 *    被 catch 吞掉，工具注册上了但解绑函数一个没登记，热重载时旧实例全留着。
 */

import { loadDefineTool } from './define-tool.js';
import { buildTools } from './register.js';
import { installGuard } from './guard.js';
import { closeAllAgents } from './transport.js';
import { cancelAll } from './jobs.js';
import { applyConfig, bindConfigEditor } from './config.js';
import { registerRoutes } from './routes.js';
import { describeError, wireServices } from './shared.js';

export const name = 'dsh-download-router-go';

// 只有 tools 是硬依赖：没有它这个插件没有任何意义。
export const inject = ['tools'];

const withTimeout = (promise, ms, label) => Promise.race([
  promise,
  new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时 ${ms}ms`)), ms);
    timer.unref?.();
  }),
]);

export async function apply(ctx, config = {}) {
  const disposers = [];

  // 提前接住"必须 inject 才拿得到"的服务（webServer / subprocess）。
  // 少了这一步，路由一条都注册不上，浏览器那边只看到 HTTP 404。
  try {
    const disposeWired = wireServices(ctx);
    if (typeof disposeWired === 'function') disposers.push(disposeWired);
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-download-router-go] 服务接线失败：${describeError(error)}`);
  }

  // 配置先落地：后面所有模块（channels / transport / get）都要问它要"此刻生效的源"。
  // 放在 try 里是因为配置写坏了也只该降级，不该让插件起不来。
  let settings = null;
  try {
    settings = applyConfig(config);
    // 设置页与 dl_config 都靠它把改动写回 profile 的 cordis.patch.yml 那一行。
    // 拿不到 configEditor（DSH 0.1.x）时只是写不进去，读取与下载都不受影响。
    const disposeEditor = bindConfigEditor(ctx);
    if (typeof disposeEditor === 'function') disposers.push(disposeEditor);
  } catch (error) {
    ctx.logger?.error?.(`[dsh-download-router-go] 配置解析失败，退回默认值：${describeError(error)}`);
  }

  const registerAll = async () => {
    const tools = typeof ctx.get === 'function' ? ctx.get('tools') : ctx.tools;
    if (!tools || typeof tools.register !== 'function') {
      throw new Error('拿不到 tools 服务（可能没写进 inject）');
    }

    const defineTool = await loadDefineTool();
    const definitions = buildTools(defineTool, ctx);

    for (const definition of definitions) {
      disposers.push(tools.register(definition));
    }

    // 拦截器：warn 模式只放行+提示，strict 模式拒绝长超时下载
    const guardMode = settings?.download?.guard ?? 'warn';
    const disposeGuard = installGuard(ctx, { mode: guardMode });
    if (typeof disposeGuard === 'function') disposers.push(disposeGuard);

    // 设置页 / 闪电浮窗要的数据通路（fetch → 这些路由）
    try {
      const disposeRoutes = registerRoutes(ctx);
      if (typeof disposeRoutes === 'function') disposers.push(disposeRoutes);
    } catch (error) {
      // 路由注册失败不影响工具：浮窗不可用，但下载照常
      ctx.logger?.warn?.(`[dsh-download-router-go] 路由注册失败：${describeError(error)}`);
    }

    ctx.logger?.info?.(`[dsh-download-router-go] 已注册 ${definitions.length} 个工具，拦截器模式=${guardMode}`);
  };

  try {
    await withTimeout(registerAll(), 15_000, '注册工具');
  } catch (error) {
    // 记日志但**不抛** —— 插件起不来不该带走整个应用
    ctx.logger?.error?.(`[dsh-download-router-go] 注册失败：${describeError(error)}`);
  }

  return () => {
    cancelAll();
    closeAllAgents();
    for (const dispose of disposers) {
      try {
        dispose();
      } catch { /* ignore */ }
    }
  };
}
