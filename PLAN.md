# dsh-download-router-go —— 下载选路与切片加速插件 · 可行性方案

> 版本：v0.1（研究稿，未写代码）
> 日期：2026-11-09 23:20（Asia/Shanghai）
> 结论一句话：**可行，而且真问题不在"没有镜像"，在于"agent 在渠道健康未知的情况下启动了长时间不可观测的任务"。本机能做的两件硬事——分段提速 5.4×、官方宿主分层绕开死掉的 github.com——已经实测成立。**

---

## 0. 先把结论摆出来

| 问题 | 判定 | 依据 |
|---|---|---|
| 能不能做到"下载前先测速再选渠道"？ | **能**，成本 ~2–4 秒、~2MB 流量 | 本次实测 15 个端点，3.5–8s 内全部给出可判定的结果 |
| 分段（多连接）能不能真的提速？ | **能，且不是线性打折** | release-assets 宿主：单连接 181 KB/s → 4 路 459 KB/s（2.5×）→ 8 路 972 KB/s（**5.4×**） |
| github.com 挂了就彻底没救？ | **不是**，官方有 3 个独立宿主 | 23:12 github.com 全部 21s 连接超时，但 `api.github.com` 200/0.23s、`release-assets.githubusercontent.com` 206/181KB/s、`codeload.github.com` 200 全部照常工作 |
| agent 干等 10 分钟这件事能治吗？ | **能，分三层治，其中一层是硬约束** | DSH 的工具超时是"合作式"的：只有声明了 `timeoutMs` 的工具才会被宿主计时（贴在下面 §4.6） |
| 能不能校验中转渠道没投毒？ | **能，大部分场景有官方摘要** | GitHub API 每个资产带 `digest: sha256:...`（实测 yt-dlp.exe = `sha256:f5389d3…`），npm 有 integrity，PyPI 有 digests.sha256 |
| 本机开着 Clash 之类的加速器，能不能直接借用？ | **能，但必须和直连一起测** | 7897 端口 open、CONNECT 通，但同资产直连 142 KB/s vs 代理 95 KB/s（TTFB 7.4s），且代理 4 路并发反而降到 69 KB/s（§2.4） |
| 值不值得做成插件（而不是一个命令行脚本）？ | **值得** | 只有插件能①在 agent 动手前给结论②拦截"又要设 600 秒超时"的 bash 调用③把下载变成可轮询的后台任务 |

**不建议做的事**：内置打包 aria2c。它是 GPLv2，塞进 MIT 插件会污染许可，且 5MB 二进制对"零依赖"没意义。改为**运行时探测**：有 aria2c 就用它当可选后端，没有就用 Node 原生实现。

---

## 1. 你描述的问题，拆成三层

1. **信息层**：agent 启动下载前，对"官方源此刻能不能通、哪条路快"零信息。它只有先验（"GitHub 一般能连"）。
2. **工具层**：agent 手里只有 `curl` / `git clone` / `npm i` 这类**单渠道、无自愈、无进度**的工具。失败只能在超时后才知道，且失败原因常常是 `curl: (28) Connection timed out` 这种没有下文的信息。
3. **习惯层**：遇到大文件，agent 会把 `timeout_ms` 拉满（DSH shell 工具默认 120000ms、上限 600000ms），于是"失败"这个事件最早也要 10 分钟后才发生。这就是你说的"空等脚本时间"。

三层的修法完全不同：第一层靠**探测**，第二层靠**下载器**，第三层靠**守门 + 工具契约**。只做其中一层都会漏。

---

## 2. 实测数据（2026-11-09 23:03–23:16，本机）

> 方法：`curl -r 0-1MB`（或 2MB）取样本，`--max-time 8~10`，单线程串行/受控并发；数值是**当时的快照**，不是长期基准。命令原文见附录 A。
> 环境：Windows，Node v20.19.5，系统代理指向 `127.0.0.1:7897`（端口 open、CONNECT 可用、HTTP 明文路径 0 字节，见 §2.4）。

### 2.1 渠道体检（同一时刻，同一 URL）

| 渠道 | 结果 | TTFB | 速度 | 判定 |
|---|---|---|---|---|
| `github.com/.../releases/download/...`（23:03） | 206 | 0.92s | 170–181 KB/s | 通，但慢 |
| `github.com/.../releases/download/...`（23:12） | ✗ | — | 0 | **三次全部 21s 连接超时 + Connection reset** |
| `api.github.com` | 200 | 0.23s | — | 通（与 github.com 不同路由） |
| `release-assets.githubusercontent.com`（API 302 后的签名地址） | 206 | 0.35s | **181 KB/s**，支持 Range | 通，是当前唯一能拉 release 资产的路 |
| `raw.githubusercontent.com` | 200 | 0.31s | 56 KB/s | 通 |
| `codeload.github.com`（tar.gz） | 200 | 0.54s | 10.9s 拉完整包 | 通 |
| `gh-proxy.com/<github url>` | ✗ | — | 8s 只到 569KB（≈70KB/s） | 不稳定，不能当主路 |
| `ghfast.top` / `github.moeyy.xyz` / `gh.llkk.cc` / `ghproxy.net` / `hub.gitmirror.com` / `bgithub.xyz` | ✗ | — | 5s 连接/DNS 超时 | **已死** |
| `ghproxy.cc` / `kkgithub.com` | ✗ | — | `SEC_E_CERT_EXPIRED` | 证书过期，不能用 |
| `ghps.cc` | 200 | 1.55s | 378 B | **假成功**：返回的是错误页，必须按内容判定 |
| `registry.npmjs.org` | 206 | 0.98s | 46 KB/s | 通 |
| `mirrors.cloud.tencent.com/npm` | 200 | 0.62s | 98 KB/s | 通，比官方快 |
| `registry.npmmirror.com` | **HTTP 500** | 6.1s | 12 B | **挂了——而你的 `npm config get registry` 正指向它** |
| `mirrors.huaweicloud.com/repository/npm` | ✗ | — | 16.8s 超时 | 当前不可用 |
| `files.pythonhosted.org`（wheel） | 206 | 0.81s | 56 KB/s | 通 |
| `mirrors.aliyun.com/pypi` | 206 | 0.39s | 115–243 KB/s | 通，最快 |
| `pypi.tuna.tsinghua.edu.cn` | 206（UA=pip/24.0） | 0.21s | 160 KB/s | 通；**但浏览器 UA 直接 403** |
| `mirrors.ustc.edu.cn/pypi` | 403 | 1.39s | — | 拒绝 |
| `huggingface.co` | ✗ | — | 4s 连接超时 | 不通 |
| `hf-mirror.com` | 200 | 1.52s | — | 通（你的 `HF_ENDPOINT` 已指向它） |

**这张表本身就是产品需求文档**：真实世界里渠道是"半死不活"的混合态，而且**同一 URL 十分钟内会由通变死**。任何"先验假设"都会翻车。

### 2.2 分段提速（release-assets 签名地址，同一文件不同 Range）

| 方案 | 字节 | 用时 | 聚合速度 | 单路速度 |
|---|---|---|---|---|
| 单连接 4MB | 4.19 MB | 23.2s | 181 KB/s | 181 KB/s |
| 4 路 × 1MB | 4.19 MB | 8.9s | **459 KB/s** | 115 KB/s |
| 8 路 × 512KB | 4.19 MB | 4.2s | **972 KB/s** | 122 KB/s |

结论：该宿主对**单连接**有明显限速（~120–180 KB/s），但**不限制总带宽**。8 路已经把 5.4× 拿到手。这也解释了为什么"换镜像"未必有用、"分段"却一定有用——这是两种不同的瓶颈。

### 2.3 两个必须写进设计的细节

- **UA 会改变结果**：tuna 对浏览器 UA 返回 403，对 `pip/24.0` 返回 206。渠道定义里必须带 `headers`，且探测与实际下载用同一套。
- **代理"启用"不等于"可用"，"可用"也不等于"更快"**：Windows 注册表 `ProxyEnable=1, ProxyServer=127.0.0.1:7897`。端口扫描显示 7897 是 open，但通过它访问 `http://www.gstatic.com/generate_204` 8s 零字节（HTTP 明文路径被规则丢弃），而 `CONNECT github.com:443` 是 200/2.07s。对同一条资产 URL：直连 142 KB/s，走代理 95 KB/s（TTFB **7.4s**），代理 4 路并发反而降到 **69 KB/s**。→ 代理必须进测速矩阵，且**单独调并发**。

---

### 2.4 本机加速器（Clash 类）实测：开着 ≠ 能用，能用 ≠ 更快

你补的这条很关键，但结论不是"有代理就用代理"，而是**代理必须和直连同台测，而且它的最优策略和直连相反**。2026-11-09 23:2x 同一分钟内测的：

| 测试 | 结果 | 含义 |
|---|---|---|
| 扫 12 个常见代理口 | 只有 `127.0.0.1:7897` open | 7890/7891/1080/10808/10809/2080/8888/9090 全 ECONNREFUSED |
| 经 7897 访问 `http://www.gstatic.com/generate_204` | 8s / 0 字节 | HTTP 明文路径被规则丢弃 → **代理"活着"但这条路径是死的** |
| 经 7897 `CONNECT github.com:443` | 200 / 2.07s | 隧道路径是活的 |
| 经 7897 `CONNECT api.github.com` | 200 / TTFB **3.63s** | 节点本身慢 |
| 同资产 Range 2MB，直连 | 206 / TTFB 0.33s / **142 KB/s** | 基线 |
| 同资产 Range 2MB，走 7897 | 206 / TTFB **7.41s** / 95 KB/s | 比直连慢 33% |
| 同资产 4×512KB，走 7897 | 聚合 **69 KB/s**（29.5s） | 代理下并发**反而更慢**：4 路 < 1 路 |

两条硬结论：
1. **代理是"传输层"，不是"渠道"**。它不改变"去哪拿"，只改变"怎么走"。所以候选空间是 `渠道 × 传输`，不是"代理渠道"排一行。
2. **代理的并发模型要独立标定**。直连这条链路是"限单连接不限总量"（8 路 5.4×），代理这条链路显然有节点级瓶颈（4 路比 1 路还慢）。把 8 路直接套到代理上，就是亲手制造一次"越下越慢还占满带宽"。

## 3. 方案总览

```
                   ┌──────────────────────────────────────────┐
   agent 想下载 ──▶ │ dl_probe   选路（2–4s，返回计划+命令）      │
                   └──────────────┬───────────────────────────┘
                                  │ 推荐渠道 + 分段数 + 预计耗时
                                  ▼
                   ┌──────────────────────────────────────────┐
                   │ dl_get     启动（≤15s 必返回）             │
                   │   完成 → 文件路径 + 校验结果               │
                   │   未完成 → jobId + 实时速度/ETA            │
                   └──────────────┬───────────────────────────┘
                                  ▼
                   ┌──────────────────────────────────────────┐
                   │ dl_job     status / cancel / list         │
                   └──────────────────────────────────────────┘

   横切：渠道健康库（落盘，带 TTL）· 传输矩阵（direct / 本机代理）· 超时守门（tools/execute 中间件）· 完整性校验
```

**只用 3 个工具**（不是 6 个）：工具 schema 是每轮都要进上下文的固定成本，3 个约 900–1100 token，能接受。

---

## 4. 详细设计

### 4.1 渠道模型（核心数据结构）

```js
Channel = {
  id: 'gh-api-asset',
  kind: 'github',                 // github | npm | pypi | hf | generic
  match: /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/(.+)$/,
  adapt: 'githubAssetApi',        // 适配器：把 URL 变成"该渠道上能下的 URL"
  headers: { 'User-Agent': 'curl/8.2' },
  trust: 'official',              // official | mirror | relay   ← 决定排序时的信任分
  caps: { range: true, maxBytes: null },
  health: { ok: 12, fail: 3, speedEma: 972, lastOkAt: 1699550000, cooldownUntil: 0 }
}
```

- **适配器**而不是"前缀拼接"：GitHub release 需要 `githubAssetApi`（先查 API 拿 302 签名地址），npm 需要 `pathRewrite`（`registry.npmjs.org/react/-/react-18.2.0.tgz` → `registry.npmmirror.com/react/-/react-18.2.0.tgz`），PyPI 需要 `pypiMirror`（把 `files.pythonhosted.org/packages/...` 的路径挂到 `mirrors.aliyun.com/pypi/packages/...`）。
- **健康库**：`<DSH_HOME>/storages/download-router/health.json`，每次探测/下载更新；连续失败 2 次 → 冷却 10 分钟；速度用 EMA（α=0.3）。跨会话保留，所以第二次用会越来越准。
- **传输（transport）是渠道之外的第二个维度**：同一条渠道 URL 既可以直连，也可以走本机代理口。候选 = `渠道 × {direct, proxy}`，见 §4.4；排行榜每个结果都带 `transport` 字段，健康库按组合分别记速度与最优并发。
- **渠道清单可从远端拉**（可选）：中转域名死亡率极高，硬编码必然腐烂。设计上允许 `channels.remoteUrl` 每周拉一次社区清单，但**拉不到就用本地内置的、带 trust 标记的集合**，且所有中转默认 `trust: relay`。

### 4.2 `dl_probe` —— 探测与选路

输入：`url` 或 `{kind, target}`（target 可以是 `owner/repo@tag/file`、`npm:react@18.2.0`、`pypi:requests==2.32.3`、`hf:org/model/file`）。
流程：

1. 按 kind 展开候选渠道（2–8 条），去重；再与前 4 条渠道各自组合 `direct` 与可用代理（§4.4），总组合上限 8。
2. 并发探测（上限 8），每条：`Range: bytes=0-262143`，**连接超时 3.5s / 首字节 6s / 总 8s**。
3. 判定失败类型（这个分类要原样返回，agent 才能理解为什么）：
   `dns` / `tcp-timeout` / `tls-cert-expired` / `tls-handshake` / `http-4xx` / `http-5xx` / `not-binary`（前 512 字节是 HTML → 假成功）/ `no-range` / `empty`。
4. 打分：`0.45×速度分 + 0.20×TTFB分 + 0.20×历史成功率 + 0.15×信任分`；同分官方优先。
5. 输出（也是给 agent 的"计划"）：

```json
{
  "url": "...", "size": 23575744,
  "ranking": [{"channel":"gh-api-asset","transport":"direct","speed":972000,"ttfb":0.35,"range":true,"trust":"official"},
              {"channel":"gh-api-asset","transport":"proxy:127.0.0.1:7897","speed":95000,"ttfb":7.41,"range":true,
               "note":"节点慢，仅建议大文件"},
              {"channel":"gh-direct","transport":"direct","speed":181000,"ttfb":0.92,"range":true,"trust":"official"}],
  "transportPlan": {"chosen":"direct","maxConcurrency":8,"proxyMaxConcurrency":2},
  "plan": {"segments": 8, "chunkBytes": 3145728, "etaSec": 25, "verify":"sha256:f5389d3…"},
  "advice": "用 dl_get；不要自己 curl。若要手跑：timeout_ms≤120000，命令带 --max-time 110 --retry 3 -C -",
  "bashHint": "curl -L -C - --retry 3 --max-time 110 -o yt-dlp.exe '<签名地址>'"
}
```

`bashHint` 是关键：**agent 不一定会用我们的下载器**（比如它要跑 `git clone`）。所以 probe 必须同时给出"如果坚持用命令行，这条命令怎么写、超时设多少"。

### 4.3 `dl_get` —— 下载器

状态机：`probing → downloading → verifying → done | failed | cancelled`

- **分段**：预分配文件（`fs.promises.open` + `ftruncate`），N 个 worker 各自 `Range` 拉取、`write(buffer, 0, len, offset)` 落位。默认 `N=4`、段 4MB；probe 显示单路被限速时 `N=8`。
- **自适应**：每 10s 评估一次；平均 < 30 KB/s 且 Range 可用 → 升段（4→8→12，上限 12）；升段后 10s 无 ≥15% 提升 → 回退并锁定，避免"越并越慢"。
- **自愈**：单段 8s 无字节 → 判 stall → 指数退避（0.5/1/2/4s）重连；连续 2 次失败 → **该段换渠道**（此时必须换整条 URL，因为签名地址是按文件的，换渠道=换适配器输出）。
- **断点续传**：sidecar `<file>.dlstate.json` 记录每个已完成段与 hash 状态；进程被杀/插件重载后，`dl_get` 带 `resumeOf` 可续（实测 GitHub 侧 `-C -` 与 Range 都成立）。
- **签名过期**：GitHub 签名地址 1 小时过期（实测 `se=…T15:49:01Z`）。超过 50 分钟或收到 403/AuthenticationFailed → 重新走 `api.github.com` 换一条新地址，**不从头下**，靠段表续。
- **校验**：GitHub 资产用 API `digest`；npm 用包元数据 `integrity`（sha512）；PyPI 用 JSON `digests.sha256`；都没有就用用户传入的 `sha256`。**校验不过 → 删临时文件、返回 isError、不落最终文件名**。
- **不可阻塞**：`dl_get` 声明 `waitMs`（默认 15000，上限 60000）。到点没下完就返回 `jobId + 进度快照`，agent 去轮询 `dl_job`。**任何一次调用都不会超过 60 秒。**

### 4.4 本机加速器通道（Clash / Mihomo / v2ray / sing-box）

**模型**：`Transport = { id, kind: 'direct'|'proxy', endpoint, proto: 'http-connect'|'socks5', alive, ttfb, speedEma, maxConcurrency }`。
候选矩阵 = 前 4 个渠道 × `{direct} ∪ 可用代理`，上限 8 个组合并发探测。排行榜里每条结果带 `transport` 字段，`dl_get` 按"渠道 + 传输"一起用。

**发现顺序（可信度递减，逐个短路）**：
1. `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` 环境变量（agent 自己起进程时常常带）；
2. WinINET 注册表 `ProxyEnable/ProxyServer`（本机就是从这里拿到 7897 的）；
3. 端口扫描 12 个常见口：`7890`（Clash mixed）/ `7891` / `7897`（Clash Verge）/ `1080` / `10808`+`10809`（v2ray SOCKS/HTTP）/ `2080` / `8080` / `8888` / `9090`（控制口，不当传输）。
   - 每个口先 TCP 连接（300ms 超时），再用 `CONNECT <真实目标>:443` 确认（2.5s）。**只连端口不算数**——本次 7897 端口 open 但 HTTP 路径 0 字节。

**两种传输实现（零依赖，约 140 行）**：
- `http-connect`：`CONNECT host:443` → 拿到 200 后把 socket 交给 `tls.connect`（Clash mixed 口、绝大多数 HTTP 代理）。
- `socks5`：握手 `05 01 00` → 请求 `05 01 00 03 <域名>`（v2ray 的 10808 是纯 SOCKS）。
- 统一封装成 `https.Agent` 子类（`createConnection` 里走隧道），上层下载器代码完全不用知道有没有代理。

**探测与打分**：
- 每个组合发 `Range: bytes=0-262143`，记录 `ttfb / speed / range / httpCode`。
- 打分在 §4.2 公式上加一项**传输惩罚**：代理组合额外乘 `0.85`，并且 **TTFB > 3000ms 直接降级到"仅小文件可用"**（本机 7.4s 的 TTFB 意味着下 1MB 要等 8 秒，下 5GB 只多等 7 秒——大小文件结论完全不同）。
- 输出里明确写 `"proxy: {endpoint:'127.0.0.1:7897', ttfb:7.4, note:'CONNECT 可用但节点慢，仅建议 >100MB 文件'}"`。

**并发标定（每个 transport 独立）**：
- `direct`：4 起步 → 8 → 12（沿用 §4.3 的自适应）。
- `proxy`：**2 起步** → 4 上限；升段后若聚合速度无 ≥15% 提升立即回退并把这个 transport 的 `maxConcurrency` 降为实测最优值，写进健康库（跨会话记住）。
- 代理 + 分段下载时，段数不超过 `maxConcurrency`，因为瓶颈在节点不在连接数。

**命令生成也要带代理**（否则 agent 手跑的命令又绕回死路）：
```
HTTPS_PROXY=http://127.0.0.1:7897 git clone --depth 1 …
pip install --proxy http://127.0.0.1:7897 --timeout 30 --retries 3 …
npm i --proxy http://127.0.0.1:7897 --fetch-timeout=60000 …
```
`dl_probe` 的 `bashHint` 在"代理组合胜出"时自动加前缀；未胜出则明确写"不要加 `-x`，实测代理慢 33%"。

**TUN / 透明代理的识别**（Clash 开 TUN 时端口可能不监听，但全局都走代理）：
比较"直连请求看到的出口 IP"与"经代理请求看到的出口 IP"，一致说明透明代理已生效 → 这时把 `direct` 标成 `tun-detected`，不再叠加代理层（否则双跳更慢）。探测只在 `dl_doctor` 里做一次，不放进每次 probe（多一次外部请求）。

**权限边界（2026-11-10 已定：只读）**：
- 只做两件事：①**发现**可用的代理口（env / 注册表 / 端口扫描 + CONNECT 真实目标探活）；②把它当作一条**可测速、可并发**的传输路径参战。
- **不做**：读 Clash 控制口 9090 的 `/proxies`、不做节点延迟查询、不实现 `dl_fix --switch`。绝不改动用户的代理软件状态。
- 若代理慢，`dl_probe` / `dl_doctor` 只输出诊断事实（"7897 CONNECT 可用但 TTFB 7.4s，建议直连"），**换节点由用户自己在 Clash 里操作**。

### 4.5 `dl_job` —— 状态 / 取消 / 列表

`status` 返回：`state / bytes / total / percent / speedEma / etaSec / segments{done,total,retrying} / stalls / channelHistogram / lastError`。
`cancel` 置 signal，worker 停写并保留 `.dlstate.json`（可续）。
`list` 列出本会话任务（含已完成的校验结果）。

### 4.6 超时守门（三层，这是"防止干等"的正解）

**L1 硬约束 —— 工具自己声明超时。**
DSH 的工具超时是**合作式**的。宿主的 `dsh-tool-call-timeout-policy` 源码（`app.asar` 内，已读）：

```js
const timeoutMs = ctx.tools.get(exec.name, exec.agent)?.timeoutMs;
if (timeoutMs === void 0) return next();          // 没声明 = 不设防，永远等下去
const d = deadline(exec.signal, timeoutMs, TOOL_TIMEOUT);
...
if (timeoutOf(d.signal, "TOOL_TIMEOUT") !== void 0) return toolTimeoutResult(timeoutMs);
// 超时文案："tool call timed out after ${timeoutMs}ms"
```

含义：**只要我们不声明 `timeoutMs`，宿主一辈子不会打断我们**；声明了就一定在到点时返回结构化 `TOOL_TIMEOUT`。所以 `dl_probe` 声明 30000、`dl_get` 声明 20000、`dl_job` 声明 10000。这三个数字本身就是"不会干等"的保证。

**L2 契约 —— 让"等待"这个动作消失。**
`dl_get` 的语义是"我最多看你 15 秒，之后给你 jobId"。agent 永远不需要"设一个 10 分钟的超时然后祈祷"。

**L3 拦截 —— 管住 agent 的手。**
插件在 `tools/execute` 事件上挂一个中间件（宿主的超时策略插件用的就是这个事件：`ctx.on("tools/execute", async (exec, next) => …)`），检查 shell 类工具（`bash`/`ops_bash`）的参数：

- 命中下载模式（`git clone`、`curl -O`/`-o`、`wget`、`pip install`、`npm i`、`hf download`、`docker pull`）
- 且 `timeout_ms > 180000` 或缺 `--max-time`/`--retry`

默认 `warn`：**放行，但在返回结果前插一句**"这条命令容易空等：先跑 dl_probe，或把 timeout 降到 120000 并加 `--retry 3 --max-time 110`"。
`strict` 模式：直接拒绝并返回替代命令（需要用户显式开启，默认不开，避免打断正常流程）。
> 可行性：事件名与 `next()` 语义已从宿主源码确认；外部插件能否注册同一事件，M1 阶段用一个 20 行的探针插件验证（若被隔离，降级为"只靠工具描述 + 提示词"，L1/L2 仍然成立）。

### 4.7 各类下载的改写规则（不进下载器，直接给命令）

| 场景 | 规则 | 备注 |
|---|---|---|
| GitHub release 资产 | ①`gh-api-asset`（API 换签名地址）②`github.com` 直链 ③中转前缀 | 实测 ① 在 github.com 挂掉时仍可用 |
| GitHub 仓库源码 | `codeload.github.com/<o>/<r>/tar.gz/refs/tags/<tag>`；或 `git clone --depth 1 --single-branch --filter=blob:none` | 源码别用 release 通道 |
| git clone | 先浅克隆+单分支+blob 过滤；再不行换 `gh-proxy.com/` 前缀；最后 tarball | 全量 clone 是最大的时间黑洞 |
| npm / pnpm | `--registry=<probe 胜者>` `--fetch-timeout=60000 --fetch-retries=3` | 你的 registry 现指向已 500 的 npmmirror |
| pip | `-i <probe 胜者>` `--timeout 30 --retries 3` | 注意 UA：部分镜像拒绝浏览器 UA |
| HuggingFace | `HF_ENDPOINT=https://hf-mirror.com`；大模型 `hf_transfer`（Rust 多线程） | 已是你的现状 |
| 通用 URL | `dl_get` 分段 + 校验 | 唯一需要自建下载器的场景 |

**代理前缀**：若传输矩阵判出 `proxy:127.0.0.1:7897` 胜出（§4.4），上表每条命令都自动带 `HTTPS_PROXY=http://127.0.0.1:7897`（pip 用 `--proxy`，npm 用 `--proxy`，git 用 `-c http.proxy=` + `-c https.proxy=`）。若直连胜出，`bashHint` 会明写"不要加代理：实测代理慢 33%"。

**原则：插件默认不改全局配置**（不动 `.npmrc`、`pip.ini`、`git config`），只生成一次性命令；改配置必须显式 `dl_fix --apply` 并由用户点确认（你的习惯也是改前先备份）。

### 4.8 目录结构与安装

```
E:\plugin\dsh-download-router-go\
├── package.json            # type:module, dsh.bundle.patch
├── cordis.patch.yml        # - insert: id: dsh-download-router-go
├── src/
│   ├── index.js            # apply(): 注册工具 + 挂 tools/execute 中间件（带 try/catch + 5s 超时）
│   ├── define-tool.js      # 照抄 dsh-video-watch-plus 的三跳加载（真包 → DSH_TOOLS_PATH → 兜底）
│   ├── register.js         # buildTools(defineTool, ctx)
│   ├── channels.js         # 注册表 + 适配器 + 健康库
│   ├── transport.js        # 代理发现（env/注册表/端口扫描）+ HTTP CONNECT / SOCKS5 agent
│   ├── probe.js            # 并发探测、失败分类、打分（含 transport 维度）
│   ├── downloader.js       # 分段/续传/自适应/自愈
│   ├── verify.js           # sha256 / integrity
│   ├── guard.js            # tools/execute 中间件
│   ├── store.js            # 健康库 + job 状态落盘
│   └── tools/{probe,get,job}.js
└── test/                   # 真素材 e2e（照 video-watch-plus 的路子）
```

安装（和你现有插件同一套路）：
`profiles/web/package.json` 的 `dependencies` 加 `"dsh-download-router-go": "file:E:/plugin/dsh-download-router-go"`，`bundles` 加同名；`cordis.patch.yml` 加 insert 块；重启后跑 `dl_job doctor`。
回滚：删这两行 + 删目录 + 重启。

### 4.9 依赖与体积

- **零 npm 依赖**：`node:https` / `node:fs` / `node:crypto` / `node:zlib` / `node:net` / `node:tls`。代理支持自己写 HTTP CONNECT 隧道（约 60 行）+ SOCKS5 握手（约 80 行），不引 `https-proxy-agent` / `socks-proxy-agent`。
- 体积目标 < 100KB。启动时不做任何网络请求（只在工具调用时探测）。

---

## 5. 风险与对策

| 风险 | 级别 | 对策 |
|---|---|---|
| **镜像/中转投毒**（返回被替换的二进制） | 高 | 强制校验：GitHub digest / npm integrity / PyPI digests；无摘要时标注"未验证"并要求 `sha256` 参数；校验失败删文件 |
| 中转渠道记录/篡改请求 | 中 | `trust: relay` 渠道只用于"官方全挂"的兜底，且必然校验；文档明示 |
| Range 不被支持 | 中 | probe 记 `no-range`，自动退化单连接（不报错） |
| 并发被 WAF 限流/封 IP | 中 | 上限 12；升段后无提升即回退；冷却机制 |
| 代理"端口开着但不能用"（本次 7897：HTTP 路径 8s 零字节、CONNECT 正常） | 高 | 只认 `CONNECT 真实目标` 的成功，不认端口握手；失败 2.5s 内丢弃 |
| 代理节点劣化 / 代理下并发反而更慢（实测 4 路 69 KB/s < 单路 95 KB/s） | 高 | 每个 transport 独立标定并发（代理 2→4 上限）；升段无提升即回退并写入健康库 |
| Clash 开 TUN 时的双跳（端口不监听但全流量已代理） | 中 | doctor 比对直连/代理出口 IP，识别到 TUN 就只走 direct，不再叠代理层 |
| 误改用户代理软件状态 | 已消除 | 传输层只读：不读 9090 控制口、不切节点、不写配置，只发现端口 + 测速 |
| 长任务跨插件重载丢失 | 中 | `.dlstate.json` 落盘，重启可续；job 状态写 JSON |
| 5GB 文件磁盘不足 / 写坏 | 中 | 预检剩余空间（E: 现 230G 可用）、预分配、写入后 sha256 对拍 |
| 镜像元数据与官方不一致（npm/pip） | 低 | 只是 URL 改写，包管理器的 integrity 仍生效 |
| 插件改动 `tools/execute` 引入回归 | 中 | 默认 warn 纯旁路；出现异常就 `ctx.on` 返回 `next()` 原样 |
| 渠道清单腐烂 | 高（长期） | 内置清单带 `addedAt` + 健康库自淘汰；可选远端清单；每个渠道可单独禁用 |

---

## 6. 分期实施与验收

| 阶段 | 内容 | 估时 | 验收（可实测） |
|---|---|---|---|
| **M0**（已完成） | 渠道探测脚本 + 分段实验 | 2h | 本文 §2 的三张表 |
| **M1** | 插件骨架 + `dl_probe` + 健康库 + 传输矩阵（direct/代理）+ `tools/execute` 探针 | 4–5h | 对 6 类 URL 出排名；死渠道 8s 内判死；代理口"假活"能被 `CONNECT 目标` 判出；中间件能拦到 `git clone` |
| **M2** | `dl_get` + `dl_job`：分段/续传/自愈/校验 | 8–10h | ① 500MB 真文件 sha256 对拍 ② 下到 40% `kill` 插件进程后续传成功 ③ 注入死渠道后 ≤10s 换路 ④ 8 路聚合 ≥3× 单路 |
| **M3** | 各生态改写规则（git/npm/pip/hf）+ 超时建议 | 4–5h | clone 一个中型仓库，命令由 `dl_probe` 生成，全程无 600s 超时 |
| **M4** | 打磨：doctor、并发上限调优、文档、e2e 用例 | 3–4h | 与裸 `curl` 结果字节级对拍；e2e ≥20 用例 |

合计约 **3.5 个工作日**（按我的实际产出速度，M2 可能超）。

---

## 7. 需要你拍板的 7 件事

> **✅ 已定（2026-11-10）第 7 件**：本机加速器**只把代理口当传输通道**（只读）。不做 Clash 控制口 9090 的节点列举/延迟测试，不实现 `dl_fix --switch`。传输层只做两件事：发现可用的 HTTP CONNECT / SOCKS5 代理口，把它作为一个可测速、可并发的传输路径参战。

1. **拦截器默认行为**：`warn`（只提示）/ `strict`（直接拒绝 600s 的下载命令带替代方案）？我建议 warn 起步。
2. **要不要动全局配置**：`dl_fix --apply` 是否允许写 `.npmrc` / `pip.ini` / `git config`（带备份）？我建议默认只读+只给命令。
3. **中转清单**：预置哪些（gh-proxy/ghps/moeyy/…）？还是完全靠运行时探测 + 远端清单？我建议内置但全部标 `relay` 且默认只作兜底。
4. **下载目录**：默认 `<cwd>/.dl/` 还是 `D:\Downloads\dsh`？（5GB 文件会明显占地）
5. **优先级**：GitHub 优先，还是 npm/pip 也要同等对待？我建议 GitHub（release/git clone）优先，npm/pip 只做"选路 + 命令生成"（它们的包管理器本身够健壮）。
6. **是否要一个 `dl_doctor` 体检命令**：输出"你当前 npm registry 指向的 npmmirror 现在 500、HF 镜像可用、7897 代理口 HTTP 路径不通但 CONNECT 可用"。这个我认为应该有，成本很低。
7. ~~**本机加速器的权限边界**~~ —— **已定：只读代理口**（见上）。

---

## 附录 A：本次实测的原始命令（可复现）

```bash
# 单渠道测速（1MB 样本，8s 上限）
curl -sS -L --max-time 8 --connect-timeout 5 -r 0-1048576 -o /dev/null \
  -A 'Mozilla/5.0' -w '%{http_code} %{time_starttransfer} %{speed_download} %{size_download}\n' "$URL"

# GitHub 资产 → 官方签名地址（github.com 死时仍可用）
ID=<asset_id>
curl -sS -D - -o /dev/null -H 'Accept: application/octet-stream' \
  "https://api.github.com/repos/<o>/<r>/releases/assets/$ID" | grep -i location

# 8 路分段（聚合 972 KB/s）
for i in $(seq 0 7); do S=$((i*524288)); E=$((S+524287)); \
  curl -sS -L -m 40 -r $S-$E -o e$i.bin "$SIGNED_URL" & done; wait
```

**注意**：上面这些数是 23:03–23:16 的快照；同一 URL 在 23:03 是 206/170KB/s，23:12 就变成 21s 连接超时。这恰恰是插件的立论依据，而不是它的反例。