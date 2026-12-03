/**
 * channels.js —— 渠道注册表 + 适配器。
 *
 * ## 核心概念
 *
 * **渠道** 回答"从哪条路拿这个文件"（GitHub 官方 / GitHub API 签名直链 /
 * npmmirror CDN / 腾讯云镜像 / 中转前缀…）。
 * **传输** 回答"这条路走直连还是走本机代理口"（见 transport.js）。
 * 候选空间 = `渠道 × 传输`，两者正交 —— 同一条 GitHub 签名直链，直连 142 KB/s、
 * 走 Clash 只有 95 KB/s，是本次实测里最贵的一课。
 *
 * ## 适配器，而不是字符串拼接
 *
 * GitHub release 的 `github.com/.../releases/download/...` 在 302 到
 * `release-assets.githubusercontent.com` 之后才真正可用，而那条签名地址要走
 * `api.github.com` 才拿得到（1 小时过期）。这类改写有状态、要发请求，
 * 所以每个渠道自带一个 `adapt()`，而不是在 URL 上套字符串模板。
 *
 * ## 信任分级
 *
 * `official` > `mirror` > `relay`。中转站死亡率极高（本次实测 6 个中转全挂、
 * 2 个证书过期、1 个返回 378 字节假成功），所以它们**只做兜底**，
 * 且必然强制校验摘要。`local` 是"本机已有缓存"这类零网络来源。
 */

import { getJson, redactUrl } from './http.js';
import { serviceOf } from './shared.js';
import { DEFAULT_NPM_MIRRORS, DEFAULT_PYPI_MIRRORS, enabledMirrors } from './config.js';

/** 渠道：一条"能拿到这个文件的路径"。 */
export function channel(spec) {
  return {
    trust: 'mirror',
    addedAt: '2026-11-10',
    ...spec,
  };
}

/* ------------------------------------------------------------ GitHub */

const RELEASE_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/(.+?)(?:\?.*)?$/;
const RAW_RE = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+?)(?:\?.*)?$/;

/**
 * 当前生效的 GitHub 中转列表（来自用户配置，只有 enabled 的）。
 *
 * v1 这里是 `const GITHUB_RELAYS = [...]` 常量；v2 起改成函数，因为设置页
 * 可以增删停用。**调用点每一次都重新问**，不要缓存到模块作用域——
 * 用户在设置页改完立刻生效，不需要重启。
 */
export function githubRelays() {
  return enabledMirrors('github');
}

/** 当前生效的 npm 源。 */
export function npmMirrors() {
  return enabledMirrors('npm');
}

/** 当前生效的 PyPI 源。 */
export function pypiMirrors() {
  return enabledMirrors('pypi');
}

/** 当前生效的 HF 源（官方 + 镜像）。 */
export function hfMirrors() {
  return enabledMirrors('hf');
}

/** 取第一个非官方 HF 镜像的 endpoint（hfFileMeta 查清单用）。 */
function hfMirrorEndpoint() {
  const list = hfMirrors();
  return (list.find((m) => m.trust !== 'official') ?? list[0])?.endpoint ?? null;
}

/**
 * 把一条中转配置套到原始 URL 上。
 *
 * 两种写法都支持，因为社区中转的约定不一致：
 * - **前缀式**（多数）：`https://ghfast.top/` + 原 URL
 * - **占位式**：`https://x.com/?url={url}` —— 用户自己加的源常常是这种
 */
function relayUrl(relay, rawUrl) {
  const prefix = String(relay.prefix ?? '');
  if (prefix.includes('{url}')) return prefix.replace('{url}', encodeURIComponent(rawUrl));
  if (relay.replaceHost) return rawUrl.replace('https://github.com/', prefix);
  return `${prefix}${rawUrl}`;
}

/**
 * 判断一个 ref 是分支还是标签（codeload 上它们是两条不同路径）。
 * 查不到就返回 null，让上层把两条都探一遍——多一次探测好过猜错。
 */
async function resolveRepoRef({ owner, repo, ref }, { token = null, signal } = {}) {
  const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
  if (token) headers.authorization = `Bearer ${token}`;
  const base = `https://api.github.com/repos/${owner}/${repo}`;

  // 没给 ref 时要先问出默认分支。**codeload 没有 HEAD 这个路径**
  // （`/tar.gz/refs/heads/HEAD` 是 404），早先按字面拼 HEAD 探了个寂寞。
  if (!ref || ref === 'HEAD') {
    try {
      const info = await getJson(base, { headers, signal, totalMs: 6000 });
      if (info?.default_branch) return { ref: info.default_branch, kind: 'branch' };
    } catch { /* 拿不到就让上层只探 tag */ }
    return null;
  }

  const encoded = encodeURIComponent(ref);
  const [branch, tag] = await Promise.allSettled([
    getJson(`${base}/branches/${encoded}`, { headers, signal, totalMs: 6000 }),
    getJson(`${base}/git/ref/tags/${encoded}`, { headers, signal, totalMs: 6000 }),
  ]);
  if (branch.status === 'fulfilled' && branch.value?.name) {
    return { ref: branch.value.name, kind: 'branch' };
  }
  if (tag.status === 'fulfilled' && tag.value?.ref) {
    return { ref: String(tag.value.ref).replace(/^refs\/tags\//, ''), kind: 'tag' };
  }
  return null;
}

/**
 * GitHub API 拿 release 资产的签名直链。
 * 有 token 用 token（5000/h），没有就匿名（60/h），限流了返回 null 让上层跳过这条渠道。
 */
async function githubAssetUrl({ owner, repo, tag, file }, { token = null, signal } = {}) {
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
  if (token) headers.authorization = `Bearer ${token}`;

  const releaseApi = `https://api.github.com/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`;
  let release;
  try {
    release = await getJson(releaseApi, { headers, signal, totalMs: 8000 });
  } catch (error) {
    // tag 可能是 `latest` 或被重命名；退一步问 latest
    if (error?.status === 404) {
      try {
        release = await getJson(`https://api.github.com/repos/${owner}/${repo}/releases/latest`, { headers, signal, totalMs: 8000 });
      } catch {
        return null;
      }
    } else {
      return null;
    }
  }

  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const asset = assets.find((a) => a?.name === file);
  if (!asset) return null;
  return {
    // 这个 url + Accept: octet-stream 才走 302 到签名 CDN；
    // browser_download_url 会再绕回 github.com（而我们正是因为 github.com 死了才走这条路）
    url: asset.url,
    apiHeaders: { accept: 'application/octet-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    size: Number(asset.size) || null,
    digest: typeof asset.digest === 'string' ? asset.digest : null,
  };
}

/* ------------------------------------------------------------- npm */

/**
 * 内置 npm 源（保留导出以兼容旧调用与测试）。
 *
 * ⚠️ 运行时**不要直接用它**——用 `npmMirrors()` 拿用户配置生效后的那份。
 * 这个常量只是默认值的快照，给"恢复默认"和单测用。
 */
export const NPM_REGISTRIES = DEFAULT_NPM_MIRRORS;

/** npmmirror 的 CDN 直链（跳过 registry 的 302，少一跳）。 */
export function npmmirrorCdnTarball(name, version, filename) {
  const [scope, base] = name.startsWith('@') ? name.split('/') : [null, name];
  const file = filename ?? `${base}-${version}.tgz`;
  const dir = scope ? `${encodeURIComponent(scope)}/${base}` : base;
  return `https://cdn.npmmirror.com/packages/${dir}/${version}/${file}`;
}

/** 解析 `npm:react@18.2.0` / `npm:@types/node@22.10.2`。 */
export function parseNpmSpec(target) {
  const text = String(target).replace(/^npm:/i, '').trim();
  const at = text.lastIndexOf('@');
  if (at > 0) return { name: text.slice(0, at), version: text.slice(at + 1) || 'latest' };
  return { name: text, version: 'latest' };
}

/** 从 npm 元数据里挑 tarball 与 integrity。 */
function pickNpmDist(meta, version) {
  if (!meta) return null;
  if (version && version !== 'latest' && meta.versions?.[version]) {
    const v = meta.versions[version];
    return { version, tarball: v.dist?.tarball ?? null, integrity: v.dist?.integrity ?? null, shasum: v.dist?.shasum ?? null };
  }
  const latest = meta['dist-tags']?.latest;
  if (latest && meta.versions?.[latest]) {
    const v = meta.versions[latest];
    return { version: latest, tarball: v.dist?.tarball ?? null, integrity: v.dist?.integrity ?? null, shasum: v.dist?.shasum ?? null };
  }
  return null;
}

/* ------------------------------------------------------------- PyPI */

/**
 * 内置 PyPI 源（仅默认值快照；运行时用 `pypiMirrors()`）。
 *
 * 字段是 `simple` / `files` 两个，**不是 base**——拼错会 404。
 * 清华 TUNA 保留在清单里是刻意的：node 过不去（WAF 按 TLS 指纹拦，curl 能过），
 * 让探测如实判死并在 doctor 里说出原因，比假装它不存在好。
 */
export const PYPI_MIRRORS = DEFAULT_PYPI_MIRRORS;

/** 解析 `pypi:requests==2.32.3` / `pypi:requests`。 */
export function parsePypiSpec(target) {
  const text = String(target).replace(/^pypi:/i, '').trim();
  const m = /^([A-Za-z0-9._-]+)\s*(?:==|===)\s*(.+)$/.exec(text);
  if (m) return { name: m[1], version: m[2].trim() };
  return { name: text, version: null };
}

/**
 * 从 PyPI JSON 里挑一个文件。
 *
 * **必须按平台/ABI 过滤轮子**：早期实现是 `pure[0] ?? wheels[0] ?? urls[0]`，
 * 完全没有平台概念 —— 在 Windows 上会挑中 macOS cp310 的 scipy wheel，
 * 结果是"文件下好了但根本不是给这台机器的"。
 *
 * 第二轮补上解释器版本：光过滤操作系统还不够，`cp310` 的轮子装不进 Python 3.12。
 * 能问到本机 python 版本时按它过滤，问不到就优先 abi3（跨版本兼容）。
 *
 * 优先级：纯 Python 轮子（py3-none-any）→ 本平台本版本轮子 → abi3 → sdist。
 * sdist 是源码包不是二进制，只在没有可用轮子时降级使用并明确标注。
 */
const PLATFORM_TAGS = process.platform === 'win32'
  ? (process.arch === 'arm64' ? ['win_arm64', 'any'] : ['win_amd64', 'win32', 'any'])
  : process.platform === 'darwin'
    ? ['macosx', 'any']
    : ['manylinux', 'musllinux', 'linux', 'any'];

let pythonTagCache;
let pythonTagResolved = false;

/**
 * 问一下本机 Python 是哪个版本，转成 wheel 的 `cpXYZ` 标签。
 * 问不到返回 null（此时不做版本过滤，只优先 abi3）。
 */
export async function detectPythonTag(ctx) {
  if (pythonTagResolved) return pythonTagCache;
  pythonTagResolved = true;
  const candidates = [['python', '--version'], ['python3', '--version'], ['py', '-3', '--version']];
  for (const argv of candidates) {
    try {
      const sub = serviceOfSubprocess(ctx);
      if (!sub) break;
      const handle = await sub.spawn({
        argv, stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } }, graceMs: 1000,
      });
      const timer = setTimeout(() => { try { handle.kill?.(); } catch { /* ignore */ } }, 2000);
      const code = await handle.done.finally(() => clearTimeout(timer));
      const text = `${handle.collected?.stdout?.readFrom(0)?.text ?? ''}${handle.collected?.stderr?.readFrom(0)?.text ?? ''}`;
      const m = /Python\s+(\d+)\.(\d+)/i.exec(text);
      if (code === 0 && m) {
        pythonTagCache = `cp${m[1]}${m[2]}`;
        return pythonTagCache;
      }
    } catch { /* 换下一个命令 */ }
  }
  pythonTagCache = null;
  return null;
}

function serviceOfSubprocess(ctx) {
  return serviceOf(ctx, 'subprocess');
}

/**
 * 从 PyPI JSON payload 里取出"候选文件列表"。
 *
 * 两个端点的结构不一样，必须分开处理：
 * - `pypi.org/pypi/<n>/<v>/json`：**没有 `releases`**，文件在 `urls` 里
 * - `mirrors.aliyun.com/pypi/web/json/<n>`：全量，文件在 `releases[<v>]` 里
 *
 * 返回 `{urls}` 供 `pickPypiFile` 用；拿不到对应版本返回 null。
 */
function pypiFilesFromPayload(payload, spec) {
  if (!payload || typeof payload !== 'object') return null;
  const releases = payload.releases && typeof payload.releases === 'object' ? payload.releases : null;
  const urls = Array.isArray(payload.urls) ? payload.urls : [];
  if (spec?.version) {
    // 全量元数据（有 releases）：只认这个版本，**绝不 fallback 到 payload.urls**
    // —— 那份 urls 是"最新版"的文件，会让 `numpy==9.9.9` 静默下成 numpy 2.5.4。
    if (releases) {
      const list = releases[spec.version];
      return Array.isArray(list) && list.length ? { urls: list } : null;
    }
    // 带版本的端点（/<name>/<version>/json）：urls 就是该版本的
    return urls.length ? { urls } : null;
  }
  // 没指定版本：用最新版。带版本的响应里 info.version 就是它
  const info = payload.info && typeof payload.info === 'object' ? payload.info : null;
  const latest = info?.version ?? null;
  if (releases && latest && Array.isArray(releases[latest]) && releases[latest].length) {
    return { urls: releases[latest] };
  }
  if (urls.length) return { urls };
  return null;
}

/** 轮子适配分：-1 = 不适用，越高越优先。 */
function wheelScore(filename, pythonTag) {
  const name = String(filename ?? '').toLowerCase();
  if (!name.endsWith('.whl')) return -1;
  // 纯 Python：任何 3.x 都能装
  if (/-py3-none-any\.whl$/.test(name) || /-py2\.py3-none-any\.whl$/.test(name)) return 100;
  const parts = name.replace(/\.whl$/, '').split('-');
  const plat = parts[parts.length - 1] ?? '';
  const abi = parts[parts.length - 2] ?? '';
  const pyTag = parts[parts.length - 3] ?? '';
  if (plat === 'any') return 90;
  // 别的操作系统的轮子直接排除
  const rank = PLATFORM_TAGS.findIndex((t) => plat === t || plat.startsWith(t));
  if (rank < 0) return -1;
  // **平台精度要参与打分**：numpy 的 releases 里 win32 排在 win_amd64 前面，
  // 两者都"匹配 windows"，只按 pyTag 打分会让 32 位轮子险胜。rank 越小越精确。
  const platBias = (PLATFORM_TAGS.length - rank) * 2;
  // abi3（稳定 ABI）：向下兼容，装哪个 3.x 都行
  if (/^abi3$/i.test(abi)) return 70 + platBias;
  // 知道本机版本就要求精确匹配 —— cp310 装不进 3.12
  if (pythonTag) {
    if (pyTag === pythonTag) return 80 + platBias;
    return -1;
  }
  // 不知道版本：任何 cp 轮子都可能是错的，排最后但保留（好过只剩 sdist）
  return (/^cp\d+$/i.test(pyTag) ? 40 : 30) + platBias;
}

function pickPypiFile(payload, pythonTag = null) {
  const urls = Array.isArray(payload?.urls) ? payload.urls : [];
  if (urls.length === 0) return null;

  let best = null;
  let bestScore = -1;
  for (const item of urls) {
    const score = wheelScore(item?.filename, pythonTag);
    if (score > bestScore) { best = item; bestScore = score; }
  }

  if (!best) {
    const sdist = urls.find((u) => /\.(tar\.gz|zip)$/i.test(String(u.filename ?? '')));
    if (!sdist) return null;
    return {
      filename: sdist.filename,
      url: sdist.url,
      size: Number(sdist.size) || null,
      sha256: sdist.digests?.sha256 ?? null,
      fileKind: 'sdist',
      note: '没有适配本机平台与 Python 版本的轮子，只能下源码包（sdist），装它需要先编译',
    };
  }

  return {
    filename: best.filename,
    url: best.url,
    size: Number(best.size) || null,
    sha256: best.digests?.sha256 ?? null,
    fileKind: 'wheel',
  };
}

/** 测试出口：把 pickPypiFile 暴露给 .probe 下的验收脚本。 */
export const pickPypiFileForTest = pickPypiFile;

/** 把 files.pythonhosted.org 的路径挂到镜像的 /packages 上。 */
function mirrorPypiPath(mirrorBase, officialUrl) {
  const m = /^https:\/\/files\.pythonhosted\.org\/packages\/(.+)$/.exec(String(officialUrl));
  if (!m) return null;
  return `${mirrorBase}/${m[1]}`;
}

/* --------------------------------------------------------------- HF */

/** 解析 `hf:org/model/file.bin` / `hf:org/model@rev/file.bin`。 */
export function parseHfSpec(target) {
  const text = String(target).replace(/^hf:/i, '').trim();
  const slash = text.indexOf('/');
  if (slash < 0) return null;
  const org = text.slice(0, slash);
  const rest = text.slice(slash + 1);
  const lastSlash = rest.lastIndexOf('/');
  if (lastSlash < 0) return null;
  let model = rest.slice(0, lastSlash);
  let rev = 'main';
  const at = model.indexOf('@');
  if (at > 0) {
    rev = model.slice(at + 1);
    model = model.slice(0, at);
  }
  const file = rest.slice(lastSlash + 1);
  return { org, model, rev, file };
}

const hfMetaCache = new Map();
const HF_META_TTL_MS = 10 * 60 * 1000;
// 摘要只是"锦上添花"：不能让一次慢元数据把整个探测/下载拖死。
const HF_META_BUDGET_MS = 6000;

/**
 * 问 HF 要文件的 sha256 与大小。
 *
 * `GET /api/models/<org>/<model>/tree/<rev>` 返回该 revision 下的文件清单，
 * 每个大文件在 `lfs.oid` 里带 sha256。官方站与 hf-mirror 并行问，谁先答用谁：
 * 实测官方站常年连不上（timeout），hf-mirror 2.5s 能给完整清单。
 */
export async function hfFileMeta(spec, ctx, opts = {}) {
  const cacheKey = `${spec.org}/${spec.model}@${spec.rev}`;
  const cached = hfMetaCache.get(cacheKey);
  if (cached && Date.now() - cached.at < HF_META_TTL_MS) {
    const hit = cached.list.find((f) => f?.path === spec.file);
    if (hit) return { sha256: hit?.lfs?.oid ?? null, size: hit?.lfs?.size ?? hit?.size ?? null, source: 'cache' };
  }

  const path = `/api/models/${spec.org}/${spec.model}/tree/${spec.rev}`;
  const fetchList = async (base) => {
    const data = await getJson(`${base}${path}`, { signal: opts.signal, connectMs: 3000, ttfbMs: 5000, totalMs: 7000 });
    const list = Array.isArray(data) ? data : data?.siblings ?? [];
    if (!list.length) throw new Error('empty tree');
    // 拿到整张清单就缓存：同一 repo 的多个量化文件常常要连问好几次（探测 + 下载各一轮）。
    hfMetaCache.set(cacheKey, { at: Date.now(), list });
    return list;
  };
  // 源来自配置：每条 HF 源都试一遍。镜像偶尔会慢到 5s 才答（实测 1.1s / 2.0s / 5.0s
  // 都有），所以镜像给两次机会；官方站常连不上，只给一次。
  const sources = hfMirrors().filter((m) => String(m.endpoint ?? '').trim());
  if (sources.length === 0) return null;
  const attempts = sources.map((source) => {
    const base = String(source.endpoint).replace(/\/+$/, '');
    const isOfficial = source.trust === 'official';
    const tries = isOfficial ? 1 : 2;
    return (async () => {
      for (let i = 0; i < tries; i += 1) {
        try { return { list: await fetchList(base), source: new URL(base).host }; } catch { /* 再试一次 */ }
      }
      return null;
    })();
  });

  // 摘要只是"锦上添花"，不能让元数据慢拖死探测。两端点并行，**谁先给出结果就用谁**
  // （等 allSettled 会白等官方站那 5 秒超时，实测 hf-mirror 2.5s 就能答）；
  // 整体最多等 HF_META_BUDGET_MS，等不到就当没有摘要。
  const settle = new Promise((resolve) => {
    let pending = attempts.length;
    for (const attempt of attempts) {
      attempt.then(
        (value) => { if (value) resolve(value); else if (--pending === 0) resolve(null); },
        () => { if (--pending === 0) resolve(null); },
      );
    }
  });
  const timeout = new Promise((resolve) => { setTimeout(() => resolve(null), HF_META_BUDGET_MS).unref?.(); });
  const answer = await Promise.race([settle, timeout]);
  if (!answer?.list) return null;
  const entry = answer.list.find((f) => f?.path === spec.file);
  // 清单拿到了但没有这个文件 —— 和"问不到清单"是两回事，上层要分开提示，
  // 否则用户会以为是网络问题去重试（其实是文件名写错了）。
  if (!entry) return { missing: true, source: answer.source, files: answer.list.map((f) => f?.path).filter(Boolean) };
  return {
    sha256: entry?.lfs?.oid ?? null,
    size: entry?.lfs?.size ?? entry?.size ?? null,
    source: answer.source,
  };
}

/* ----------------------------------------------------------- 展开候选 */
/**
 * 把任意输入展开成候选列表。
 *
 * @param {object} input
 * @param {string} [input.url] 原始 URL
 * @param {string} [input.kind] github|npm|pypi|hf|url|binary
 * @param {string} [input.target] 生态目标（`owner/repo@tag/file`、`npm:react@18`…）
 * @param {object} [ctx] cordis 上下文
 * @param {{token?:string|null, signal?:AbortSignal, includeRelays?:boolean, maxChannels?:number}} [opts]
 * @returns {Promise<{items: Array<object>, notes: string[], resolved: object}>}
 */
export async function expandCandidates(input, ctx, opts = {}) {
  const { token = null, signal, includeRelays = true, maxChannels = 8 } = opts;
  const notes = [];
  const items = [];

  const rawUrl = typeof input?.url === 'string' ? input.url.trim() : '';
  const kind = String(input?.kind ?? '').trim().toLowerCase();
  const target = typeof input?.target === 'string' ? input.target.trim() : '';

  /* ---- GitHub release */
  const release = rawUrl ? RELEASE_RE.exec(rawUrl) : null;
  if (release) {
    const [, owner, repo, tag, file] = release;
    // 注意：**每条候选都要带 filename**。gh-api-asset 的 url 是
    // `https://api.github.com/repos/o/r/releases/assets/191354245`，
    // 从它 basename 出来的是资产 id（191354245），不是真正的文件名。
    // 早先只靠 url 猜 → 下出来一个叫 `191354245` 的 zip，用户根本认不出是什么。
    items.push({
      channelId: 'gh-direct',
      kind: 'github',
      trust: 'official',
      url: rawUrl,
      filename: file,
      note: 'github.com 原链（受 github.com 波动影响）',
    });

    const api = await githubAssetUrl({ owner, repo, tag, file }, { token, signal }).catch(() => null);
    if (api) {
      items.push({
        channelId: 'gh-api-asset',
        kind: 'github',
        trust: 'official',
        url: api.url,
        filename: file,
        headers: api.apiHeaders,
        expectedSize: api.size,
        digest: api.digest,
        note: 'api.github.com → 签名 CDN（绕过 github.com；约 1h 过期）',
        signed: true,
      });
    } else {
      notes.push(token
        ? '未能从 GitHub API 取到签名直链（tag 不存在 / 限流 / 网络不通）'
        : '没有 GITHUB_TOKEN，GitHub API 只走匿名额度；未取到签名直链');
    }

    if (includeRelays) {
      for (const relay of githubRelays()) {
        items.push({
          channelId: relay.id,
          kind: 'github',
          trust: 'relay',
          url: relayUrl(relay, rawUrl),
          filename: file,
          note: `中转 ${relay.note}（可能投毒，必须校验摘要）`,
        });
      }
    }

    return finalize(items, notes, maxChannels, { owner, repo, tag, file, type: 'github-release' });
  }

  /* ---- GitHub raw */
  const raw = rawUrl ? RAW_RE.exec(rawUrl) : null;
  if (raw) {
    const [, owner, repo, ref, path] = raw;
    items.push({ channelId: 'gh-raw', kind: 'github', trust: 'official', url: rawUrl, note: 'raw.githubusercontent.com' });
    items.push({
      channelId: 'jsdelivr-gh',
      kind: 'github',
      trust: 'mirror',
      url: `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${ref}/${path}`,
      note: 'jsDelivr（国内通常比 raw 快）',
    });
    if (includeRelays) {
      for (const relay of githubRelays().slice(0, 3)) {
        items.push({ channelId: `${relay.id}-raw`, kind: 'github', trust: 'relay', url: relayUrl(relay, rawUrl), note: `中转 ${relay.note}` });
      }
    }
    return finalize(items, notes, maxChannels, { owner, repo, ref, path, type: 'github-raw' });
  }

  /* ---- npm */
  const npmTarget = target && (kind === 'npm' || /^npm:/i.test(target)) ? target : (rawUrl && /registry\.npmjs\.org\/.+\/-\/.+\.tgz/.test(rawUrl) ? `npm-url:${rawUrl}` : null);
  if (npmTarget) {
    if (npmTarget.startsWith('npm-url:')) {
      const original = npmTarget.slice(8);
      for (const registry of npmMirrors()) {
        const rewritten = original.replace('https://registry.npmjs.org', registry.base);
        items.push({ channelId: `${registry.id}-path`, kind: 'npm', trust: registry.trust, url: rewritten, note: `pathRewrite → ${registry.note}` });
      }
      return finalize(items, notes, maxChannels, { type: 'npm-tarball', original });
    }

    const spec = parseNpmSpec(npmTarget);
    let chosen = null;
    // 并行问所有 registry。串行问的话，慢的那家会把整个 dl_get 拖住
    // （实测串行 4 家共 33s，其中 npmjs 一家就占掉大半）。
    const registries = npmMirrors();
    const settled = await Promise.allSettled(
      registries.map((registry) => getJson(
        `${registry.base}/${encodeScope(spec.name)}`,
        { signal, totalMs: registry.metaMs ?? 4000, maxBytes: 32 * 1024 * 1024 },
      ).then((meta) => ({ registry, dist: pickNpmDist(meta, spec.version) }))),
    );
    for (let i = 0; i < settled.length; i += 1) {
      const outcome = settled[i];
      const registry = registries[i];
      if (outcome.status === 'rejected') {
        notes.push(`${registry.note} 元数据失败：${String(outcome.reason?.message ?? outcome.reason)}`);
        continue;
      }
      const { dist } = outcome.value;
      if (!dist?.tarball) continue;
      if (!chosen) chosen = { registry, dist };
      // npm tarball 的 basename 本来就是 `typescript-5.6.3.tgz`，但 scoped 包
      // （@types/node）basename 只有 `node-22.10.2.tgz`，落盘会丢掉 scope，
      // 所以统一显式给文件名：`<scope不带@>-<name>-<ver>.tgz`。
      const tarballName = `${spec.name.replace(/^@/, '').replace(/\//g, '-')}-${dist.version}.tgz`;
      items.push({
        channelId: `${registry.id}-tarball`,
        kind: 'npm', trust: registry.trust,
        url: dist.tarball, filename: tarballName, integrity: dist.integrity, shasum: dist.shasum,
        note: `${registry.note} · ${spec.name}@${dist.version}`,
      });
      if (registry.id === 'npm-npmmirror') {
        const cdn = npmmirrorCdnTarball(spec.name, dist.version);
        items.push({
          channelId: 'npmmirror-cdn', kind: 'npm', trust: 'mirror',
          url: cdn, filename: tarballName, integrity: dist.integrity, shasum: dist.shasum,
          note: 'cdn.npmmirror.com 直链（少一跳 302，实测最快）',
        });
      }
    }
    if (!chosen) notes.push(`没有找到 ${spec.name}@${spec.version} 的 tarball`);
    return finalize(items, notes, maxChannels, { ...spec, type: 'npm', resolved: chosen?.dist ?? null });
  }

  /* ---- PyPI */
  const pypiTarget = target && (kind === 'pypi' || /^pypi:/i.test(target)) ? target : null;
  if (pypiTarget) {
    const spec = parsePypiSpec(pypiTarget);
    let picked = null;
    let officialUrl = null;
    // ── PyPI 元数据的三个坑（都是实测踩出来的，别再退回老写法）──
    // ① 不指定版本时 `https://pypi.org/pypi/numpy/json` 会稳定卡死：给 30s 预算
    //    也只读到 748544 字节就 timeout（60s 同样）。而**指定版本**的
    //    `pypi.org/pypi/numpy/2.1.0/json` 只要 825ms / 97125 字节。
    // ② 阿里云镜像有同构的全量 JSON（numpy 5.36MB / 152 个版本），但不支持带
    //    版本的路径（`web/json/numpy/2.1.0` → 404 "About us" 页）。
    // ③ 带版本的响应没有 `releases`，文件清单在 `urls` 里；不带版本的相反。
    // 所以：有版本 → 先 pypi.org 带版本（快且小），拿不到再退镜像全量；
    //       没版本 → 先镜像全量（9s），pypi.org 只给小预算兜底。
    const name = encodeURIComponent(spec.name);
    const jsonEndpoints = spec.version
      ? [
        { url: `https://pypi.org/pypi/${name}/${encodeURIComponent(spec.version)}/json`, totalMs: 10000, attempts: 2 },
        { url: `https://mirrors.aliyun.com/pypi/web/json/${name}`, totalMs: 12000, attempts: 1 },
      ]
      : [
        { url: `https://mirrors.aliyun.com/pypi/web/json/${name}`, totalMs: 12000, attempts: 2 },
        { url: `https://pypi.org/pypi/${name}/json`, totalMs: 8000, attempts: 1 },
      ];
    const failures = [];
    // 问一次本机 Python 版本：cp310 的轮子装不进 3.12，光过滤操作系统不够
    const pythonTag = await detectPythonTag(ctx).catch(() => null);
    for (const endpoint of jsonEndpoints) {
      for (let attempt = 0; attempt < endpoint.attempts && !picked; attempt += 1) {
        try {
          const payload = await getJson(endpoint.url, {
            signal, connectMs: 5000, ttfbMs: 8000, totalMs: endpoint.totalMs,
            maxBytes: 64 * 1024 * 1024,   // 整包 JSON 随版本数增长，numpy 已 5.36MB
          });
          const files = pypiFilesFromPayload(payload, spec);
          if (!files) {
            failures.push(`${new URL(endpoint.url).host} 里没有${spec.version ? ` ${spec.version} ` : '可用的'}文件`);
            break; // 端点通了但没文件：换端点也没用，别再重试
          }
          picked = pickPypiFile(files, pythonTag);
          if (picked) officialUrl = picked.url;
          else {
            failures.push(`${new URL(endpoint.url).host} 有 ${files.urls.length} 个文件，但没有适配本机平台/Python 版本的`);
            break;
          }
        } catch (error) {
          failures.push(`${new URL(endpoint.url).host}：${String(error?.message ?? error)}`);
          if (signal?.aborted) break;
        }
      }
      if (picked) break;
    }
    if (!picked) {
      notes.push(`PyPI 元数据失败：${[...new Set(failures)].join('；')}`);
    }
    if (officialUrl) {
      const fileNote = picked.fileKind === 'sdist' ? `（${picked.note}）` : '';
      items.push({
        channelId: 'pypi-files', kind: 'pypi', trust: 'official',
        url: officialUrl, filename: picked.filename, sha256: picked.sha256, expectedSize: picked.size,
        note: `files.pythonhosted.org · ${picked.filename}${fileNote}`,
      });
      if (picked.fileKind === 'sdist') notes.push(picked.note);
      // 官方那条恒为 `pypi-files`（channelId 稳定，历史健康度才对得上）；
      // 镜像走用户配置里启用的那些，排除官方项避免重复。
      for (const mirror of pypiMirrors().filter((m) => m.trust !== 'official' && m.id !== 'pypi-official')) {
        const mirrorUrl = mirrorPypiPath(mirror.files, officialUrl);
        if (mirrorUrl) {
          items.push({
            channelId: `${mirror.id}-files`, kind: 'pypi', trust: mirror.trust,
            url: mirrorUrl, filename: picked.filename, sha256: picked.sha256, expectedSize: picked.size,
            note: `${mirror.note} · 同路径镜像`,
          });
        }
      }
    }
    return finalize(items, notes, maxChannels, { ...spec, type: 'pypi', resolved: picked });
  }

  /* ---- HuggingFace */
  const hfTarget = target && (kind === 'hf' || /^hf:/i.test(target)) ? target : null;
  if (hfTarget) {
    const spec = parseHfSpec(hfTarget);
    if (spec) {
      // HF 的 sha256 只在 tree API 的 lfs.oid 里。不查它的话，1.7GB 的 gguf 下完
      // 只能报"未校验（上游没摘要）"—— 而这个 sha256 明明就在上游摆着。
      // 官方站经常连不上，镜像能答，两边并行、谁先答用谁。
      const meta = await hfFileMeta(spec, ctx, opts).catch(() => null);
      if (meta?.missing) {
        // 清单拿到了但没有这个文件：直接给候选也没用，下到的一定是 404 页面。
        const files = meta.files ?? [];
        const gguf = files.filter((f) => /\.(gguf|safetensors|bin|onnx)$/i.test(f));
        notes.push(`HF 仓库 ${spec.org}/${spec.model} 里没有 \`${spec.file}\`。`
          + (gguf.length ? `可选文件（${gguf.length} 个）：${gguf.slice(0, 12).join('、')}` : ''));
        return finalize([], notes, maxChannels, { ...spec, type: 'hf' });
      }
      const sha256 = meta?.sha256 ?? null;
      const expectedSize = meta?.size ?? null;
      const extra = { ...(sha256 ? { sha256 } : {}), ...(expectedSize ? { expectedSize } : {}) };
      // HF 源现在也来自配置：官方 + 任意镜像，每条都带 resolve 路径。
      // channelId 对官方固定 `hf-official`、对镜像用 `hf-<host首段>`（稳定，健康度才积累得起来）。
      const hfList = hfMirrors();
      if (hfList.length === 0) {
        notes.push('配置里没有启用的 HF 源（设置 → 下载与网络 → 镜像源 → HF）');
        return finalize([], notes, maxChannels, { ...spec, type: 'hf' });
      }
      for (const source of hfList) {
        const base = String(source.endpoint ?? '').replace(/\/+$/, '');
        if (!base) continue;
        const channelId = source.trust === 'official' ? 'hf-official' : `hf-${source.id.replace(/^hf-/, '')}`;
        items.push({
          channelId,
          kind: 'hf',
          trust: source.trust ?? 'mirror',
          url: `${base}/${spec.org}/${spec.model}/resolve/${spec.rev}/${spec.file}`,
          filename: spec.file,
          note: source.note ?? base,
          ...extra,
        });
      }
      if (items.length === 0) notes.push('HF 源配置的 endpoint 都是空的，无法构造下载地址');
      if (sha256) notes.push(`HF 摘要取自 ${meta.source}（sha256 ${sha256.slice(0, 12)}…）`);
      else if (meta?.source) notes.push(`HF 文件清单取自 ${meta.source}，但该文件没 lfs 摘要（小文件通常没有）`);
      else notes.push('问不到 HF 的文件清单，这单没有上游摘要可验（不影响下载）');
      return finalize(items, notes, maxChannels, { ...spec, type: 'hf' });
    }
    notes.push('hf 目标要写成 `hf:org/model/file`');
  }

  /* ---- GitHub API 直接给 owner/repo@tag/file */
  if (target && (kind === 'github' || /^[^/\s]+\/[^/\s]+@/.test(target))) {
    const m = /^([^/\s]+)\/([^/\s@]+)@([^/\s]+)\/(.+)$/.exec(target);
    if (m) {
      const [, owner, repo, tag, file] = m;
      return expandCandidates({ url: `https://github.com/${owner}/${repo}/releases/download/${tag}/${file}` }, ctx, opts);
    }
    notes.push('GitHub 目标要写成 `owner/repo@tag/file`');
  }

  /* ---- git：仓库整份下载（tar.gz / zipball），替代 `git clone` */
  //
  // `git clone` 是最典型的"干等型"命令：没有进度、没有超时、断了要重来。
  // 大多数时候人真正想要的只是"把代码弄下来"，那用 codeload 的归档包更快也更可控。
  // codeload **不支持 Range**（实测三个 URL 全 200/no-range），所以它只能单流——
  // 但单流 3.85MB/s 也远好过 clone 卡在那里。
  const gitTarget = target && (kind === 'git' || /^git:/i.test(target)) ? target.replace(/^git:/i, '') : null;
  if (gitTarget) {
    const m = /^([^/\s]+)\/([^/\s@#]+)(?:[@#]([^/\s]+))?$/.exec(gitTarget);
    if (m) {
      const [, owner, repo, askedRef] = m;
      const resolved = await resolveRepoRef({ owner, repo, ref: askedRef }, { token, signal }).catch(() => null);
      // ref 必须是真实存在的分支/标签名。codeload 没有 HEAD 路径，
      // 拼 /refs/heads/HEAD 会 404，所以拿不到就别造候选。
      const ref = resolved?.ref ?? askedRef ?? null;
      if (!ref) {
        notes.push(`问不出 ${owner}/${repo} 的默认分支（API 不通或限流）；请显式指定，如 git:${owner}/${repo}@main`);
        return finalize(items, notes, maxChannels, { owner, repo, ref: null, type: 'git-archive', resolved: null });
      }
      const base = `https://codeload.github.com/${owner}/${repo}`;
      const stem = `${repo}-${ref}`.replace(/[^\w.@-]+/g, '_');
      // 分支和标签在 codeload 上是两条不同路径，探测会告诉我们哪条是真的
      const refPaths = resolved?.kind === 'tag'
        ? [`refs/tags/${ref}`]
        : resolved?.kind === 'branch'
          ? [`refs/heads/${ref}`]
          : [`refs/heads/${ref}`, `refs/tags/${ref}`];
      for (const refPath of refPaths) {
        const suffix = refPath.replace('refs/', '');
        for (const [ext, fmt] of [['tar.gz', 'tar.gz'], ['zip', 'zip']]) {
          items.push({
            channelId: `codeload-${fmt}`,
            kind: 'git',
            trust: 'official',
            url: `${base}/${ext}/${refPath}`,
            filename: `${stem}.${fmt}`,
            note: `codeload 归档包（${suffix}），不用 git clone`,
          });
        }
      }
      if (includeRelays) {
        for (const relay of githubRelays().slice(0, 2)) {
          items.push({
            channelId: `${relay.id}-codeload`,
            kind: 'git',
            trust: 'relay',
            url: relayUrl(relay, `${base}/tar.gz/${refPaths[0]}`),
            filename: `${stem}.tar.gz`,
            note: `中转 ${relay.note}`,
          });
        }
      }
      return finalize(items, notes, maxChannels, { owner, repo, ref, type: 'git-archive', resolved });
    }
    notes.push('git 目标要写成 `git:owner/repo` 或 `git:owner/repo@branch-or-tag`');
  }

  /* ---- 普通 URL：只有直链本身 + 代理传输 */
  if (rawUrl) {
    items.push({ channelId: 'direct-url', kind: 'url', trust: 'official', url: rawUrl, note: '原始直链' });
    return finalize(items, notes, maxChannels, { type: 'url' });
  }

  // 到这里说明 kind+target 给了、但这一种 kind 没能展开出任何候选。
  // 报错必须指向**具体原因**：原先一律回"给一个 url，或 kind+target（…）"，
  // 于是 `kind:'hf', target:'gpt2/config.json'`（少一段）会被说成"你没给参数"，
  // 用户按提示去检查参数只会更糊涂。
  if (kind && target) {
    // 每种 kind 对 target 的形状要求不同，把写错的这一条原文带回去
    const expects = {
      npm: 'name 或 name@version（例：react@18）',
      pypi: 'name 或 name==version（例：requests==2.32）',
      hf: 'org/model/file（三段，例：gpt2/config.json 缺了 org 或 file）',
      github: 'owner/repo@tag/file（例：BurntSushi/ripgrep@14.1.1/README.md）',
      git: 'git:owner/repo 或 git:owner/repo@branch',
    }[kind];
    if (expects) {
      throw new Error(`kind="${kind}" 的 target 写法不对：「${target}」。应该是 ${expects}`);
    }
    throw new Error(`不认识的 kind："${kind}"（可用：github / npm / pypi / hf / git / url）`);
  }
  if (kind && !target) {
    throw new Error(`给了 kind="${kind}" 但没给 target。target 写法：github owner/repo@tag/file、npm react@18、pypi requests==2.32、hf org/model/file、git git:owner/repo`);
  }

  throw new Error('给一个 url，或 kind+target（github: owner/repo@tag/file、npm:react@18、pypi:requests==2.32、hf:org/model/file）');
}

function encodeScope(name) {
  return name.startsWith('@') ? name.replace('/', '%2f') : name;
}

function finalize(items, notes, maxChannels, resolved) {
  // 按信任级稳定排序：official → mirror → relay，同级别保持登记顺序
  const rank = { official: 0, mirror: 1, local: 0, relay: 2 };
  const sorted = [...items].sort((a, b) => (rank[a.trust] ?? 3) - (rank[b.trust] ?? 3));
  const trimmed = sorted.slice(0, Math.max(1, maxChannels));
  if (sorted.length > trimmed.length) {
    notes.push(`候选 ${sorted.length} 条，按信任级截取前 ${trimmed.length} 条参与探测`);
  }
  return { items: trimmed, notes, resolved, allCount: sorted.length };
}

/** 从当前环境里取 GitHub token（不打印、不进日志）。 */
export function githubToken(env = process.env) {
  for (const key of ['GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_PAT']) {
    const value = env[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/** 给用户看的渠道清单（doctor 用）。全部来自当前生效的配置。 */
export function channelCatalog() {
  return {
    github: [
      { id: 'gh-direct', trust: 'official', note: 'github.com release 原链' },
      { id: 'gh-api-asset', trust: 'official', note: 'api.github.com → release-assets 签名直链' },
      ...githubRelays().map((r) => ({ id: r.id, trust: r.trust ?? 'relay', note: r.note ?? r.prefix })),
      { id: 'jsdelivr-gh', trust: 'mirror', note: 'cdn.jsdelivr.net/gh（raw 文件）' },
    ],
    npm: npmMirrors().map((r) => ({ id: `${r.id}-tarball`, trust: r.trust, note: r.note ?? r.base }))
      .concat(npmMirrors().some((r) => /^https?:\/\/registry\.npmmirror\.com/.test(r.base))
        ? [{ id: 'npmmirror-cdn', trust: 'mirror', note: 'cdn.npmmirror.com 直链' }]
        : []),
    pypi: pypiMirrors().map((m) => ({ id: `${m.id}-files`, trust: m.trust, note: m.note ?? m.files })),
    hf: hfMirrors().map((m) => ({
      id: m.trust === 'official' ? 'hf-official' : `hf-${m.id.replace(/^hf-/, '')}`,
      trust: m.trust ?? 'mirror',
      note: m.note ?? m.endpoint,
    })),
    binaries: [
      { id: 'npmmirror-binaries', trust: 'mirror', note: 'cdn.npmmirror.com/binaries/<category>/<ver>/<file>（node/python/git/electron…）' },
    ],
  };
}

/** 二进制镜像直链（node、python、git-for-windows、electron 等）。 */
export function npmmirrorBinaryUrl(category, version, filename) {
  return `https://cdn.npmmirror.com/binaries/${category}/${version}/${filename}`;
}

export { redactUrl };
