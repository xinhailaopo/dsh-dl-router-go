/**
 * store.js —— 一个小而稳的落盘状态库。
 *
 * 两件事：
 *  1) **渠道健康库** `<stateDir>/health.json`：每条渠道（+传输）的历史成功率与速度，
 *     用 EMA(α=0.3) 记速度，连续失败 2 次冷却 10 分钟。没有它的话，每个新会话都会
 *     从零重新踩一遍已经踩死的坑（本次实测里 6 个中转全死，重探一次就是 6×8 秒）。
 *  2) **任务记录** `<stateDir>/jobs.json`：dl_get 返回 jobId 之后，跨工具调用/跨进程
 *     还能查到进度。进程内另有内存态（真实下载句柄），这里只存可读快照。
 *
 * 落盘策略：**写一半不算数**。先写 `<file>.tmp` 再 rename，进程被杀也不会留下半截 JSON；
 * 文件坏了就当空的用（健康库丢了只会"重新学一遍"，不该让工具报错）。
 */

import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from './shared.js';

const EMA_ALPHA = 0.3;
const COOLDOWN_MS = 10 * 60 * 1000;
const FAIL_STREAK = 2;
const MAX_ENTRIES = 400;
const MAX_JOBS = 200;

function filePath(name) {
  const dir = stateDir();
  mkdirSync(dir, { recursive: true });
  return join(dir, name);
}

function readJson(path, fallback) {
  try {
    if (!existsSync(path)) return fallback;
    const text = readFileSync(path, 'utf8');
    if (!text.trim()) return fallback;
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : fallback;
  } catch {
    // 半个 JSON / 编码坏了：当空的用，下次写就修好了
    return fallback;
  }
}

function writeJson(path, value) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  renameSync(tmp, path);
}

/* ------------------------------------------------------------ 健康库 */

/**
 * 健康条目：{ channelId, transportId, ok, failStreak, cooldownUntil, speedEma, ttfbEma, samples, updatedAt }
 * 键是 `channelId@transportId` —— 同一条渠道走直连和走代理是**两个不同的东西**
 * （实测：直连 142 KB/s，走 Clash 95 KB/s，且代理 4 路并发反而更慢）。
 */
function healthKey(channelId, transportId) {
  return `${channelId}@${transportId}`;
}

let healthCache = null;

function loadHealth() {
  if (healthCache) return healthCache;
  const raw = readJson(filePath('health.json'), { version: 1, entries: {} });
  healthCache = {
    version: 1,
    entries: raw?.entries && typeof raw.entries === 'object' ? raw.entries : {},
  };
  return healthCache;
}

function saveHealth(db) {
  // 条目太多就按 updatedAt 淘汰最老的，别让文件无限长
  const keys = Object.keys(db.entries);
  if (keys.length > MAX_ENTRIES) {
    keys
      .sort((a, b) => (db.entries[a]?.updatedAt ?? 0) - (db.entries[b]?.updatedAt ?? 0))
      .slice(0, keys.length - MAX_ENTRIES)
      .forEach((k) => delete db.entries[k]);
  }
  writeJson(filePath('health.json'), db);
}

export function healthOf(channelId, transportId) {
  const db = loadHealth();
  return db.entries[healthKey(channelId, transportId)] ?? null;
}

export function isCoolingDown(channelId, transportId, now = Date.now()) {
  const entry = healthOf(channelId, transportId);
  if (!entry) return false;
  return Number(entry.cooldownUntil ?? 0) > now;
}

/**
 * 记一次探测/下载结果。
 * @param {{channelId:string, transportId:string, ok:boolean, speed?:number|null, ttfbMs?:number|null, bytes?:number|null, failure?:string|null}} result
 */
export function recordHealth(result) {
  const { channelId, transportId } = result;
  if (!channelId || !transportId) return null;
  const db = loadHealth();
  const key = healthKey(channelId, transportId);
  const prev = db.entries[key] ?? {
    channelId, transportId, samples: 0, okCount: 0,
    speedEma: null, ttfbEma: null, failStreak: 0, cooldownUntil: 0, lastFailure: null,
  };

  const next = { ...prev };
  next.samples = (prev.samples ?? 0) + 1;
  next.updatedAt = Date.now();

  if (result.ok) {
    next.okCount = (prev.okCount ?? 0) + 1;
    next.failStreak = 0;
    next.cooldownUntil = 0;
    next.lastFailure = null;
    const speed = Number(result.speed);
    if (Number.isFinite(speed) && speed > 0) {
      next.speedEma = prev.speedEma == null ? speed : prev.speedEma * (1 - EMA_ALPHA) + speed * EMA_ALPHA;
    }
    const ttfb = Number(result.ttfbMs);
    if (Number.isFinite(ttfb) && ttfb >= 0) {
      next.ttfbEma = prev.ttfbEma == null ? ttfb : prev.ttfbEma * (1 - EMA_ALPHA) + ttfb * EMA_ALPHA;
    }
  } else {
    next.failStreak = (prev.failStreak ?? 0) + 1;
    next.lastFailure = result.failure ?? 'unknown';
    if (next.failStreak >= FAIL_STREAK) next.cooldownUntil = Date.now() + COOLDOWN_MS;
  }

  db.entries[key] = next;
  saveHealth(db);
  return next;
}

/** 历史成功率（0..1）。样本太少时给一个中性值，避免"探一次就神化/判死"。 */
export function successRate(channelId, transportId) {
  const entry = healthOf(channelId, transportId);
  if (!entry || !entry.samples) return null;
  const rate = (entry.okCount ?? 0) / entry.samples;
  // 拉普拉斯平滑：1 次成功不给满分，1 次失败也不给 0 分
  return (entry.okCount + 1) / (entry.samples + 2);
}

/** 健康库全貌（doctor 用）。 */
export function healthTable() {
  const db = loadHealth();
  const now = Date.now();
  return Object.values(db.entries)
    .map((e) => ({
      channel: e.channelId,
      transport: e.transportId,
      samples: e.samples,
      okRate: e.samples ? (e.okCount ?? 0) / e.samples : null,
      speedBps: e.speedEma == null ? null : Math.round(e.speedEma),
      ttfbMs: e.ttfbEma == null ? null : Math.round(e.ttfbEma),
      lastFailure: e.lastFailure ?? null,
      coolingDownSec: e.cooldownUntil > now ? Math.ceil((e.cooldownUntil - now) / 1000) : 0,
      updatedAt: e.updatedAt ?? null,
    }))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

export function pruneHealth() {
  const db = loadHealth();
  db.entries = {};
  healthCache = db;
  saveHealth(db);
}

/* ---------------------------------------------------------- 任务记录 */

let jobsCache = null;

function loadJobs() {
  if (jobsCache) return jobsCache;
  const raw = readJson(filePath('jobs.json'), { version: 1, jobs: {} });
  jobsCache = { version: 1, jobs: raw?.jobs && typeof raw.jobs === 'object' ? raw.jobs : {} };
  return jobsCache;
}

function saveJobs(db) {
  const ids = Object.keys(db.jobs);
  if (ids.length > MAX_JOBS) {
    ids
      .sort((a, b) => (db.jobs[a]?.startedAt ?? 0) - (db.jobs[b]?.startedAt ?? 0))
      .slice(0, ids.length - MAX_JOBS)
      .forEach((id) => delete db.jobs[id]);
  }
  writeJson(filePath('jobs.json'), db);
}

export function putJob(job) {
  const db = loadJobs();
  db.jobs[job.id] = { ...(db.jobs[job.id] ?? {}), ...job };
  saveJobs(db);
  return db.jobs[job.id];
}

export function getJob(id) {
  const db = loadJobs();
  return db.jobs[id] ?? null;
}

export function listJobs() {
  const db = loadJobs();
  return Object.values(db.jobs).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

export function dropJob(id) {
  const db = loadJobs();
  const existed = Boolean(db.jobs[id]);
  delete db.jobs[id];
  saveJobs(db);
  return existed;
}
