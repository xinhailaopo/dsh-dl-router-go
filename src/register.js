/**
 * register.js —— 把 4 个工具模块折成 defineTool 能吃的定义。
 *
 * 两个容易踩的坑：
 *
 * 1. `execute` 必须**透传 exec**。不透传的话 handler 里 signal 恒为 undefined，
 *    取消/超时都杀不掉正在跑的请求。
 *
 * 2. 宿主对工具返回值做**严格 JSON 检查**（isJsonValue），对象里只要有一个
 *    `undefined` 值，整个工具调用就报 `tool "xxx" returned invalid output:
 *    value is not lossless JSON` —— 注意这不是我们自己抛的错，看起来像插件崩了。
 *    实测踩过：`verdict.checked.find(...)?.algorithm` 在没有上游摘要时是 undefined。
 *    所以出口统一过一遍 `toLosslessJson()`，别指望每个 return 都记得删。
 */

import * as probe from './tools/probe.js';
import * as doctor from './tools/doctor.js';
import * as get from './tools/get.js';
import * as job from './tools/job.js';
import * as config from './tools/config.js';

const MODULES = [probe, doctor, get, job, config];

export const TOOL_NAMES = MODULES.map((mod) => mod.spec.name);

/**
 * 把值里所有 `undefined`（对象属性）与 `undefined` 的数组元素去掉，
 * 同时丢掉函数、Symbol、BigInt 这类 JSON 表达不了的东西。
 *
 * 只处理普通对象/数组；Date 转 ISO，其余非普通对象转成字符串。
 */
export function toLosslessJson(value, seen = new Set()) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') {
    // NaN / Infinity 会被 JSON.stringify 变成 null，这里提前归一，行为可预期
    if (type === 'number' && !Number.isFinite(value)) return null;
    return value;
  }
  if (type === 'undefined' || type === 'function' || type === 'symbol' || type === 'bigint') {
    return undefined;
  }
  if (value instanceof Date) return value.toISOString();

  if (seen.has(value)) return '[circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const clean = toLosslessJson(item, seen);
      if (clean !== undefined) out.push(clean);
    }
    seen.delete(value);
    return out;
  }

  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      // Error 之类：保留人能读的信息，而不是丢成 {}
      if (value instanceof Error) {
        seen.delete(value);
        return `${value.message ?? value}${value.code ? ` [${value.code}]` : ''}`;
      }
      seen.delete(value);
      return String(value);
    }
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const clean = toLosslessJson(item, seen);
      if (clean !== undefined) out[key] = clean;
    }
    seen.delete(value);
    return out;
  }

  seen.delete(value);
  return undefined;
}

export function buildTools(defineTool, ctx) {
  return MODULES.map((mod) => defineTool({
    ...mod.spec,
    execute: async (args, exec) => toLosslessJson(await mod.execute(ctx, args, exec)),
  }));
}
