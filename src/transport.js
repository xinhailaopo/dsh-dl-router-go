/**
 * transport.js —— 本机加速器（Clash / Mihomo / v2ray / sing-box / Surge）当作**传输层**。
 *
 * ## 三条从实测里换来的规矩
 *
 * 1. **端口开着不算数**。本机 7897 端口 open，但走它打 `http://…/generate_204`
 *    8 秒零字节；只有 `CONNECT github.com:443` 能成功（200 / 2.07s）。
 *    所以探活一律打到**真实目标**，绝不拿"端口 listen"当可用。
 * 2. **能用不等于更快**。同一 GitHub 资产：直连 142 KB/s，走 7897 只有 95 KB/s
 *    （TTFB 7.4s）；4 路并发时直连聚合 5.4×，代理 4 路反而比单路还慢。
 *    所以每次都要和直连同台同时刻比，且代理的并发上限单独标定。
 * 3. **只读**。只发现端口 + 测速，不读 Clash 的 9090 控制口、不列节点、不切节点、
 *    不改任何代理软件配置。代理慢就如实报告，换节点由用户自己在 Clash 里点。
 *
 * ## 实现方式
 *
 * 自己写 HTTP CONNECT 与 SOCKS5 隧道，封成 `https.Agent` / `http.Agent` 子类，
 * 上层（probe.js / downloader.js）完全不用知道有没有代理 —— 同一个请求代码，
 * 换个 agent 就是在走隧道。零 npm 依赖。
 */

import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import { getSettings } from './config.js';
import { serviceOf } from './shared.js';

/** 常见代理端口。9090 是 Clash 控制口，**不**当传输用。 */
export const CANDIDATE_PORTS = [
  { port: 7890, note: 'Clash mixed' },
  { port: 7897, note: 'Clash Verge mixed' },
  { port: 7891, note: 'Clash mixed alt' },
  { port: 1080, note: 'v2ray/socks' },
  { port: 10808, note: 'v2ray SOCKS' },
  { port: 10809, note: 'v2ray HTTP' },
  { port: 2080, note: '常用 HTTP' },
  { port: 8080, note: '常用 HTTP' },
  { port: 8888, note: '常用 HTTP' },
  { port: 6152, note: 'Surge' },
  { port: 7892, note: 'Clash alt' },
  { port: 20171, note: 'v2rayN' },
];

const CONNECT_TIMEOUT_MS = 2500;
const TCP_TIMEOUT_MS = 300;

/* ------------------------------------------------------------------ 隧道 */

/**
 * 端点允许两种写法：`{host,port}` 或 `"host:port"`。
 * 早先只认对象，自测时传字符串直接炸 ERR_MISSING_ARGS —— 这种输入不该让调用方踩。
 */
function normalizeEndpoint(endpoint) {
  if (!endpoint) return { host: '127.0.0.1', port: 0 };
  if (typeof endpoint === 'string') {
    const m = /^\[?([^\]]+)\]?:(\d+)$/.exec(endpoint.trim());
    if (m) return { host: m[1], port: Number(m[2]) };
    return { host: endpoint.trim(), port: 0 };
  }
  return { host: endpoint.host ?? endpoint.hostname ?? '127.0.0.1', port: Number(endpoint.port ?? 0) };
}

/**
 * 一条经 HTTP 代理的连接：连代理 → 发 CONNECT → 等 200 → 交回裸 socket。
 * @param {{host:string,port:number}|string} endpoint
 * @param {string} targetHost
 * @param {number} targetPort
 * @param {{timeoutMs?:number, headers?:Record<string,string>}} [opts]
 */
export function httpConnectTunnel(endpoint, targetHost, targetPort, opts = {}) {
  const { timeoutMs = CONNECT_TIMEOUT_MS, headers = {} } = opts;
  const ep = normalizeEndpoint(endpoint);
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: ep.host, port: ep.port });
    let settled = false;
    let buffer = '';

    const timer = setTimeout(() => {
      finish(new Error(`CONNECT 超时 ${timeoutMs}ms`), 'timeout');
    }, timeoutMs);
    timer.unref?.();

    const finish = (error, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        try { socket.destroy(); } catch { /* ignore */ }
        if (code) error.code = code;
        reject(error);
      } else {
        resolve(socket);
      }
    };

    socket.once('error', (error) => finish(error, error?.code));
    socket.once('close', () => finish(Object.assign(new Error('代理连接被关闭'), { code: 'ECONNRESET' })));
    socket.setTimeout(timeoutMs, () => finish(Object.assign(new Error('CONNECT 读响应超时'), { code: 'ETIMEDOUT' })));

    socket.once('connect', () => {
      const lines = [`CONNECT ${targetHost}:${targetPort} HTTP/1.1`, `Host: ${targetHost}:${targetPort}`];
      for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      const idx = buffer.indexOf('\r\n\r\n');
      if (idx < 0) {
        if (buffer.length > 8192) finish(new Error('CONNECT 响应头过大'), 'EPROTO');
        return;
      }
      const head = buffer.slice(0, idx);
      const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(head);
      const status = m ? Number(m[1]) : 0;
      if (status !== 200) {
        finish(Object.assign(new Error(`代理拒绝 CONNECT：HTTP ${status || '?'}`), { code: 'ECONNREFUSED', status }), 'refused');
        return;
      }
      // CONNECT 成功后 socket 就变成裸隧道；多余的字节（不该有）丢回给上层
      socket.removeAllListeners('data');
      socket.setTimeout(0);
      socket.removeAllListeners('close');
      const rest = Buffer.from(buffer.slice(idx + 4), 'latin1');
      if (rest.length > 0) socket.unshift(rest);
      finish(null);
    });
  });
}

/**
 * 一条经 SOCKS5 的连接（只支持无认证，覆盖 v2ray 默认配置）。
 * 握手：`05 01 00` → `05 00` → `05 01 00 03 <len> <domain> <port>`
 * @param {{host:string,port:number}|string} endpoint
 * @param {string} targetHost
 * @param {number} targetPort
 * @param {{timeoutMs?:number}} [opts]
 */
export function socks5Tunnel(endpoint, targetHost, targetPort, opts = {}) {
  const { timeoutMs = CONNECT_TIMEOUT_MS } = opts;
  const ep = normalizeEndpoint(endpoint);
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: ep.host, port: ep.port });
    let settled = false;
    let stage = 'greeting';

    const timer = setTimeout(() => finish(Object.assign(new Error(`SOCKS5 超时 ${timeoutMs}ms`), { code: 'ETIMEDOUT' })), timeoutMs);
    timer.unref?.();

    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        try { socket.destroy(); } catch { /* ignore */ }
        reject(error);
      } else {
        resolve(socket);
      }
    };

    socket.once('error', (error) => finish(error));
    socket.once('connect', () => {
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    socket.setTimeout(timeoutMs, () => finish(Object.assign(new Error('SOCKS5 读响应超时'), { code: 'ETIMEDOUT' })));

    let acc = Buffer.alloc(0);
    const onData = (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      if (stage === 'greeting') {
        if (acc.length < 2) return;
        if (acc[0] !== 0x05 || acc[1] !== 0x00) {
          finish(Object.assign(new Error('SOCKS5 代理要求认证或不支持无认证'), { code: 'EPROTO' }));
          return;
        }
        acc = acc.subarray(2);
        stage = 'request';
        const host = Buffer.from(targetHost, 'utf8');
        // 报文长度：ver(1)+cmd(1)+rsv(1)+atyp(1)+len(1)+host+port(2) = 5 + host.length + 2
        // 原来少算 atyp/len 那 1 字节，writeUInt16BE 会抛 ERR_OUT_OF_RANGE
        const req = Buffer.alloc(5 + host.length + 2);
        req[0] = 0x05; // ver
        req[1] = 0x01; // CONNECT
        req[2] = 0x00; // rsv
        req[3] = 0x03; // domain name
        req[4] = host.length;
        host.copy(req, 5);
        req.writeUInt16BE(targetPort, 5 + host.length);
        socket.write(req);
        return;
      }
      // reply: 05 <rep> 00 <atyp> <addr> <port>
      if (acc.length < 5) return;
      if (acc[0] !== 0x05) {
        finish(Object.assign(new Error('SOCKS5 响应版本不对'), { code: 'EPROTO' }));
        return;
      }
      const rep = acc[1];
      if (rep !== 0x00) {
        const reason = ['成功', '一般失败', '规则不允许', '网络不可达', '主机不可达', '连接被拒绝', 'TTL 过期', '命令不支持', '地址类型不支持'][rep] ?? `错误码 ${rep}`;
        finish(Object.assign(new Error(`SOCKS5 拒绝连接：${reason}`), { code: 'ECONNREFUSED' }));
        return;
      }
      const atyp = acc[3];
      let addrLen = 0;
      if (atyp === 0x01) addrLen = 4;
      else if (atyp === 0x04) addrLen = 16;
      else if (atyp === 0x03) addrLen = 1 + acc[4];
      else {
        finish(Object.assign(new Error('SOCKS5 未知地址类型'), { code: 'EPROTO' }));
        return;
      }
      const total = 4 + addrLen + 2;
      if (acc.length < total) return;
      socket.removeListener('data', onData);
      socket.setTimeout(0);
      const rest = acc.subarray(total);
      if (rest.length > 0) socket.unshift(rest);
      finish(null);
    };
    socket.on('data', onData);
  });
}

/** 按传输类型开隧道。 */
function openTunnel(transport, host, port) {
  if (transport.proto === 'socks5') return socks5Tunnel(transport.endpoint, host, port);
  return httpConnectTunnel(transport.endpoint, host, port);
}

/* --------------------------------------------------------------- Agents */

/**
 * 给一个代理传输造一对 agent（https 与 http 各一个）。
 *
 * https 侧必须自己做 TLS：`https.Agent` 的 `createConnection` 默认返回 TLS socket，
 * 我们这里先开隧道再在隧道上套 `tls.connect`，否则 SNI 与证书校验都会错。
 * @param {{host:string,port:number}} endpoint
 * @param {'http-connect'|'socks5'} proto
 * @param {{maxSockets?:number, timeoutMs?:number}} [opts]
 */
export function makeAgent(endpoint, proto, opts = {}) {
  const base = { keepAlive: true, maxSockets: opts.maxSockets ?? 16, timeoutMs: opts.timeoutMs ?? 10000 };

  class TunnelHttpsAgent extends https.Agent {
    createConnection(options, callback) {
      const host = String(options.host ?? options.hostname ?? '');
      const port = Number(options.port ?? 443);
      openTunnel({ endpoint, proto }, host, port).then((raw) => {
        const secure = tls.connect({
          socket: raw,
          servername: options.servername ?? host,
          ...(options.rejectUnauthorized === false ? { rejectUnauthorized: false } : {}),
        });
        secure.once('error', (error) => {
          secure.destroy();
          callback(error);
        });
        secure.once('secureConnect', () => callback(null, secure));
      }).catch((error) => callback(error));
    }
  }

  class TunnelHttpAgent extends http.Agent {
    createConnection(options, callback) {
      const host = String(options.host ?? options.hostname ?? '');
      const port = Number(options.port ?? 80);
      openTunnel({ endpoint, proto }, host, port).then((raw) => callback(null, raw)).catch((error) => callback(error));
    }
  }

  return {
    https: new TunnelHttpsAgent({ ...base }),
    http: new TunnelHttpAgent({ ...base }),
  };
}

/** 直接连接时用的 agent（keep-alive，避免每次探测都重握手）。 */
let directAgents = null;
export function direct() {
  if (!directAgents) {
    directAgents = {
      https: new https.Agent({ keepAlive: true, maxSockets: 32 }),
      http: new http.Agent({ keepAlive: true, maxSockets: 32 }),
    };
  }
  return directAgents;
}

/**
 * 给一个 transport 挑 agent；`direct` 返回 keep-alive 直连 agent。
 * @param {{kind:'direct'|'proxy', endpoint?:{host:string,port:number}, proto?:string}} transport
 */
export function agentFor(transport) {
  if (!transport || transport.kind === 'direct') return direct();
  const cached = transport._agentCache;
  if (cached) return cached;
  const made = makeAgent(transport.endpoint, transport.proto ?? 'http-connect', {
    maxSockets: transport.maxSockets ?? 16,
  });
  // 挂在 transport 上复用；transport 是我们自己造的对象，可以随便加字段
  Object.defineProperty(transport, '_agentCache', { value: made, enumerable: false, configurable: true });
  return made;
}

/** 关掉所有缓存的 agent（插件卸载时调用，避免留着 socket）。 */
export function closeAllAgents() {
  try {
    directAgents?.https.destroy();
    directAgents?.http.destroy();
  } catch { /* ignore */ }
  directAgents = null;
}

/* ------------------------------------------------------------- 发现传输 */

/** 直连传输（永远排第一，作为基线）。 */
export function directTransport() {
  return {
    id: 'direct',
    kind: 'direct',
    endpoint: null,
    proto: null,
    alive: true,
    note: '直连（基线）',
  };
}

/**
 * 从环境变量里找代理。
 * 顺序：HTTPS_PROXY / https_proxy / HTTP_PROXY / ALL_PROXY（agent 自己起进程时常带）。
 */
export function fromEnv(env = process.env) {
  const found = [];
  const keys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
  for (const key of keys) {
    const raw = env[key];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const parsed = parseProxyUrl(raw.trim());
    if (parsed) found.push({ ...parsed, source: `env:${key}` });
  }
  return dedupe(found);
}

/** 解析 `http://127.0.0.1:7897` / `socks5://127.0.0.1:1080` / `127.0.0.1:7897`。 */
export function parseProxyUrl(raw) {
  let text = String(raw).trim();
  if (!text) return null;
  if (!/^[a-z0-9+.-]+:\/\//i.test(text)) text = `http://${text}`;
  try {
    const url = new URL(text);
    const port = Number(url.port || (url.protocol.startsWith('socks') ? 1080 : 8080));
    if (!Number.isFinite(port) || port <= 0) return null;
    return {
      host: url.hostname.replace(/^\[|\]$/g, ''),
      port,
      proto: url.protocol.startsWith('socks') ? 'socks5' : 'http-connect',
    };
  } catch {
    return null;
  }
}

function dedupe(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const key = `${item.host}:${item.port}:${item.proto}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * 从 Windows 注册表读 WinINET 代理（本机就是从这儿拿到 7897 的）。
 * 走 ctx.subprocess —— 插件里 `child_process` 会被沙箱挡（EPERM）。
 * 拿不到就静默跳过：端口扫描还能兜住。
 */
export async function fromWindowsRegistry(ctx) {
  if (process.platform !== 'win32') return [];
  const subprocess = (() => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get('subprocess') : null;
    } catch {
      return null;
    }
  })();
  if (!subprocess || typeof subprocess.spawn !== 'function') return [];
  try {
    const handle = subprocess.spawn({
      argv: ['reg', 'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyEnable'],
      stdio: { stdin: 'ignore', stdout: { maxBytes: 64 * 1024 }, stderr: { maxBytes: 64 * 1024 } },
      graceMs: 2000,
    });
    const done = await Promise.race([handle.done, sleep(2500).then(() => null)]);
    if (!done) { try { handle.kill?.(); } catch { /* ignore */ } return []; }
    const out = handle.collected?.stdout?.readFrom(0)?.text ?? '';
    if (!/ProxyEnable\s+REG_DWORD\s+0x1/.test(out)) return [];

    const handle2 = subprocess.spawn({
      argv: ['reg', 'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'],
      stdio: { stdin: 'ignore', stdout: { maxBytes: 64 * 1024 }, stderr: { maxBytes: 64 * 1024 } },
      graceMs: 2000,
    });
    const done2 = await Promise.race([handle2.done, sleep(2500).then(() => null)]);
    if (!done2) { try { handle2.kill?.(); } catch { /* ignore */ } return []; }
    const out2 = handle2.collected?.stdout?.readFrom(0)?.text ?? '';
    const m = /ProxyServer\s+REG_SZ\s+(\S+)/.exec(out2);
    if (!m) return [];
    // ProxyServer 可能是 "http=127.0.0.1:7897;https=...;socks=..." 或裸 "127.0.0.1:7897"
    return dedupe(
      m[1].split(';')
        .map((part) => part.includes('=') ? part.split('=')[1] : part)
        .map((part) => parseProxyUrl(`http://${part}`))
        .filter(Boolean),
    );
  } catch {
    return [];
  }
}

/** TCP 连一下，看端口是否 listen（300ms 预算）。 */
export function tcpAlive(host, port, timeoutMs = TCP_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    socket.once('connect', () => { clearTimeout(timer); finish(true); });
    socket.once('error', () => { clearTimeout(timer); finish(false); });
  });
}

/**
 * 扫描本机常见的代理端口，只留下 **TCP open** 的候选。
 * 注意：这一步只缩小范围，真正的可用性由 probeTransport 用 CONNECT 判定。
 */
export async function scanPorts(host = '127.0.0.1') {
  const results = await Promise.all(
    CANDIDATE_PORTS.map(async (item) => ({ ...item, open: await tcpAlive(host, item.port) })),
  );
  return results.filter((r) => r.open);
}

/**
 * 完整发现：env → 注册表 → 端口扫描，去重后返回候选传输列表（含 direct）。
 *
 * @param {object} ctx cordis 上下文（取 subprocess 读注册表；可空）
 * @param {{scan?:boolean, env?:Record<string,string>}} [opts]
 */
export async function discoverTransports(ctx, opts = {}) {
  const { scan = true, env = process.env } = opts;
  const found = [];
  const sources = [];

  // ---- 0. 用户配置（设置页）：manual 时只认这一个口，auto 时把它排在最前
  //
  // 为什么要放在最前面：auto 模式扫出来的口是"猜"的（7890/7897/10808…），
  // 用户亲手填的地址才是确定的。两者同时存在时，用户填的必须优先被探测。
  let configured = null;
  try {
    const settings = getSettings();
    const proxy = settings?.proxy ?? {};
    const endpoint = typeof proxy.endpoint === 'string' ? proxy.endpoint.trim() : '';
    if (proxy.mode !== 'off' && endpoint) {
      const parsed = parseProxyUrl(endpoint);
      if (parsed) {
        configured = {
          host: parsed.host,
          port: parsed.port,
          proto: proxy.proto === 'socks5' ? 'socks5' : parsed.proto,
          source: 'config:manual',
        };
        found.push(configured);
        sources.push(`config:${parsed.host}:${parsed.port}`);
      }
    }
    // manual 且填了地址：不再扫描（用户已经明确指定走哪个口，
    // 再扫出一堆别的只是让排名里混进不该用的路径）
    if (proxy.mode === 'manual' && configured) {
      const transports = [directTransport()];
      for (const item of dedupe(found)) {
        transports.push({
          id: `proxy:${item.host}:${item.port}:${item.proto}`,
          kind: 'proxy',
          endpoint: { host: item.host, port: item.port },
          proto: item.proto,
          source: item.source,
          alive: false,
          note: `${item.proto} @ ${item.host}:${item.port}（设置页指定）`,
        });
      }
      return { transports, sources, candidates: dedupe(found) };
    }
    if (proxy.mode === 'off') {
      // 明确关闭：只留直连基线
      return { transports: [directTransport()], sources: ['config:off'], candidates: [] };
    }
  } catch { /* 配置读不到就走老路 */ }

  for (const item of fromEnv(env)) {
    found.push(item);
    sources.push(item.source);
  }

  try {
    const reg = await fromWindowsRegistry(ctx);
    for (const item of reg) {
      found.push({ ...item, source: 'registry:WinINET' });
      sources.push('registry:WinINET');
    }
  } catch { /* ignore */ }

  if (scan) {
    const open = await scanPorts();
    for (const item of open) {
      found.push({ host: '127.0.0.1', port: item.port, proto: 'http-connect', source: `scan:${item.port}(${item.note})` });
      // 1080/10808 这类口很可能是纯 SOCKS，也列一个 socks5 变体
      if (item.port === 1080 || item.port === 10808) {
        found.push({ host: '127.0.0.1', port: item.port, proto: 'socks5', source: `scan:${item.port}(socks5)` });
      }
    }
    if (open.length > 0) sources.push(`scan:${open.map((o) => o.port).join(',')}`);
  }

  const uniq = dedupe(found);
  const transports = [directTransport()];
  for (const item of uniq) {
    transports.push({
      id: `proxy:${item.host}:${item.port}:${item.proto}`,
      kind: 'proxy',
      endpoint: { host: item.host, port: item.port },
      proto: item.proto,
      source: item.source,
      alive: false,
      note: `${item.proto} @ ${item.host}:${item.port}`,
    });
  }
  return { transports, sources, candidates: uniq };
}

/**
 * 用一次真实 CONNECT 判定代理是否真的能用（端口开不算）。
 *
 * 判定分三段，全部成功才算 alive：
 *   1. `CONNECT <targetHost>:<targetPort>` 拿到 200
 *   2. 在隧道上做 TLS 握手（能抓到"CONNECT 通了但隧道是坏的"）
 *   3. 记录 CONNECT 与 TLS 各自的耗时 —— TTFB 高的节点要降级
 *
 * @param {object} transport
 * @param {{host:string, port:number, timeoutMs?:number}} target
 */
export async function probeTransport(transport, target) {
  if (transport.kind === 'direct') {
    return { id: transport.id, kind: 'direct', alive: true, connectMs: 0, tlsMs: 0, ttfbMs: 0, error: null };
  }
  const started = Date.now();
  let raw;
  try {
    raw = await openTunnel(transport, target.host, target.port);
  } catch (error) {
    return {
      id: transport.id, kind: 'proxy', alive: false,
      connectMs: Date.now() - started, tlsMs: 0, ttfbMs: 0,
      error: `${String(error?.message ?? error)}${error?.code ? ` [${error.code}]` : ''}`,
      failure: error?.code === 'ETIMEDOUT' ? 'tcp-timeout' : (error?.code ?? 'unknown'),
    };
  }
  const connectMs = Date.now() - started;

  const tlsStarted = Date.now();
  // TLS 握手超时给 6s，不是 3s。
  //
  // 实测本机 Clash（7897）走隧道做 TLS 握手要 946–1581ms，偶尔 3s 以上；
  // 3s 的判定线会把"能用但慢"的节点判成"死"，于是 dl_probe 里明明有代理
  // 却报"没有代理通过 CONNECT 校验"（连测三次两次判死，一次活）。
  // 慢该由 TTFB 打分去降级，不该在这里一票否决。
  const tlsOk = await verifyTls(raw, target.host, target.timeoutMs ?? 6000);
  const tlsMs = Date.now() - tlsStarted;
  if (!tlsOk.ok) {
    try { raw.destroy(); } catch { /* ignore */ }
    return {
      id: transport.id, kind: 'proxy', alive: false,
      connectMs, tlsMs, ttfbMs: 0,
      error: `隧道通了但 TLS 握手失败：${tlsOk.error}`, failure: 'tls-handshake',
    };
  }
  try { tlsOk.socket.destroy(); } catch { /* ignore */ }
  try { raw.destroy(); } catch { /* ignore */ }

  return {
    id: transport.id, kind: 'proxy', alive: true,
    connectMs, tlsMs,
    ttfbMs: connectMs + tlsMs,
    error: null,
  };
}

/** 在已有 socket 上打一次 TLS 握手，验证隧道真的通向目标。 */
function verifyTls(socket, servername, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (payload) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(payload);
    };
    const timer = setTimeout(() => finish({ ok: false, error: `TLS 握手超时 ${timeoutMs}ms` }), timeoutMs);
    timer.unref?.();
    let secure;
    try {
      secure = tls.connect({ socket, servername });
    } catch (error) {
      finish({ ok: false, error: String(error?.message ?? error) });
      return;
    }
    secure.once('secureConnect', () => {
      if (done) { try { secure.destroy(); } catch { /* ignore */ } return; }
      finish({ ok: true, socket: secure });
    });
    secure.once('error', (error) => finish({ ok: false, error: String(error?.message ?? error) }));
  });
}

function sleep(ms) {
  return new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });
}
