/**
 * verify.js —— 校验。
 *
 * 三种摘要来源，优先级从高到低：
 *   1. 上游自带：GitHub asset `digest: "sha256:..."`、npm `integrity`（SRI `sha512-...`）、
 *      PyPI `digests.sha256`。**这是唯一能防中转投毒的东西。**
 *   2. 用户显式给的 `--sha256`。
 *   3. 都没有 → `verified: false` + 警告，**不删文件**（用户的决策是"允许下载，标警告"）。
 *
 * 一条硬规则：中转（relay）渠道和中转回来的文件，摘要不匹配时**必须删临时文件并报错**。
 * 镜像的死亡方式不止"连不上"，还有"连上了给你一个别的东西"（本次实测就有中转回 378 字节 HTML）。
 */

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';

/** 流式算 sha256，不把整个文件读进内存。 */
export async function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 解析 SRI：`sha512-<base64>` → { algorithm:'sha512', expected:'<hex>' }。 */
export function parseSRI(integrity) {
  if (typeof integrity !== 'string') return null;
  // 可能有多条，空格分隔，取第一条能认的
  for (const token of integrity.trim().split(/\s+/)) {
    const m = /^(sha1|sha256|sha384|sha512)-([A-Za-z0-9+/=]+)$/.exec(token);
    if (!m) continue;
    const [, algorithm, base64] = m;
    const expected = Buffer.from(base64, 'base64').toString('hex');
    return { algorithm, expected, raw: token };
  }
  return null;
}

/** 解析 GitHub 的 `digest: "sha256:<hex>"`。 */
export function parseDigest(digest) {
  if (typeof digest !== 'string') return null;
  const m = /^sha256:([a-f0-9]{64})$/i.exec(digest.trim());
  return m ? { algorithm: 'sha256', expected: m[1].toLowerCase() } : null;
}

/** 把各种来源归一成同一张"该用哪个摘要校验"的清单。 */
export function expectations({ integrity, shasum, sha256, digest } = {}) {
  const out = [];
  const sri = parseSRI(integrity);
  if (sri) out.push(sri);
  const fromDigest = parseDigest(digest);
  if (fromDigest) out.push(fromDigest);
  if (typeof sha256 === 'string' && /^[a-f0-9]{64}$/i.test(sha256.trim())) {
    out.push({ algorithm: 'sha256', expected: sha256.trim().toLowerCase() });
  }
  // npm 的 shasum 是 sha1（老式），只在没有更强摘要时才用
  if (out.length === 0 && typeof shasum === 'string' && /^[a-f0-9]{40}$/i.test(shasum.trim())) {
    out.push({ algorithm: 'sha1', expected: shasum.trim().toLowerCase() });
  }
  return out;
}

async function hashFile(path, algorithm) {
  if (algorithm === 'sha256') return sha256File(path);
  return new Promise((resolve, reject) => {
    const hash = createHash(algorithm);
    const stream = createReadStream(path);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * 校验一个文件。
 * @param {string} path
 * @param {Array<{algorithm:string, expected:string}>} list
 * @param {{size?:number|null}} [opts]
 * @returns {Promise<{verified:boolean, checked:Array<object>, size:number|null, reason:string|null}>}
 */
export async function verifyFile(path, list, opts = {}) {
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    return { verified: false, checked: [], size: null, reason: `读不到文件：${String(error?.message ?? error)}` };
  }

  if (opts.size && info.size !== opts.size) {
    return {
      verified: false,
      checked: [],
      size: info.size,
      reason: `大小不符：期望 ${opts.size} 字节，实际 ${info.size} 字节`,
    };
  }

  if (!list || list.length === 0) {
    return { verified: false, checked: [], size: info.size, reason: '上游没有提供摘要，无法校验' };
  }

  const checked = [];
  for (const item of list) {
    try {
      const actual = await hashFile(path, item.algorithm);
      const match = actual === item.expected;
      checked.push({ algorithm: item.algorithm, expected: item.expected, actual, match });
      if (match) return { verified: true, checked, size: info.size, reason: null };
    } catch (error) {
      checked.push({ algorithm: item.algorithm, expected: item.expected, actual: null, match: false, error: String(error?.message ?? error) });
    }
  }

  return {
    verified: false,
    checked,
    size: info.size,
    reason: `摘要不匹配（已试 ${checked.length} 种算法）；文件可能损坏或被投毒`,
  };
}
