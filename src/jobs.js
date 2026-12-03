/**
 * jobs.js —— 进程内的"活句柄"登记处。
 *
 * store.js 里的 jobs.json 是**可读快照**（跨进程可查，用来回答"那个下载怎么样了"）；
 * 这里的 Map 才是**真句柄**（AbortController + 实时进度）。两者分开是因为
 * JSON 存不下一个 AbortController，而快照又必须能跨工具调用被读到。
 *
 * ⚠ 铁律：**句柄必须在任务结束时释放**。
 * 早期版本 `forgetJob()` 全仓零调用，句柄永驻内存 → `dl_job status` 把三天前
 * 已完成的任务也报成「进行中 0%」，和同一工具里的 `list` 结论互相矛盾。
 * 现在 `registerJob()` 自己挂 `promise.finally()` 自动摘除，调用方不用记着收尾。
 * 另外：**活句柄只代表"能取消、能读实时进度"，不代表任务还在跑** ——
 * 状态的唯一真相来源是 store 里的持久化记录。
 */

const live = new Map();

/** 登记一个正在跑的下载。promise 一结算就自动摘除句柄。 */
export function registerJob(id, entry) {
  live.set(id, entry);
  // 自己收尾：成功、失败、取消、抛异常，任何一种结算都会走到这里。
  // 用 `live.get(id) === entry` 守卫，避免同一 id 被重新登记时误删新句柄。
  Promise.resolve(entry?.promise)
    .catch(() => {})   // 异常已经在 download 内部转成返回值，这里只是兜底，别抛
    .finally(() => {
      if (live.get(id) === entry) live.delete(id);
    });
  return entry;
}

export function liveJob(id) {
  return live.get(id) ?? null;
}

export function forgetJob(id) {
  live.delete(id);
}

/** 取消：先 abort，再从表里删。 */
export function cancelLive(id) {
  const entry = live.get(id);
  if (!entry) return false;
  try { entry.controller?.abort(); } catch { /* ignore */ }
  live.delete(id);
  return true;
}

export function liveIds() {
  return [...live.keys()];
}

/** 插件卸载时把还在跑的下载全停掉，别留悬挂的 socket。 */
export function cancelAll() {
  for (const [id, entry] of live) {
    try { entry.controller?.abort(); } catch { /* ignore */ }
    live.delete(id);
  }
}
