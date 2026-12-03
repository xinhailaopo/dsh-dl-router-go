# dsh-download-router-go

DSH 的下载选路插件。下载之前先实测「哪条路最快」，而不是靠猜。

```
dl_probe   → 并发探测 2–4 秒，排出可用渠道；死掉的写明死因
dl_doctor  → 环境体检：npm registry 指向哪、本机代理能不能用、磁盘够不够
dl_get     → 真的下载；15 秒内没下完就返回 jobId，不占住工具调用
dl_job     → 查进度 / 取消 / 列任务
dl_config  → 读写本插件设置（镜像源 / 代理 / 行为）；设置页与它同一条写路径
```

界面：设置 → **下载与网络**（`settings.section`）；输入框工具行左侧的小闪电（`conversation.input.left`）显示当前下载状态。

> **`-go` 后缀**：这是 `dsh-download-router` 的重命名版。状态目录随之改为
> `storages/download-router-go`；首次启动会把旧目录里的 `settings.json` 搬过来
> （健康库不搬，重学一遍不痛）。两代**不能同时装**——`cordis.patch.yml` 里会
> 变成 duplicate entry id，整个 profile 的 patch 组合都会失败。

## 为什么需要它

同一条 GitHub release 资产，十分钟内可以从 181 KB/s 变成连接超时；六个常用 GitHub 中转站同时全挂，其中一个返回 378 字节的"成功"页面；本机 Clash 开着，端口在听，但走它比直连**慢 8 倍**。

这些都不是"配置对不对"的问题，是**此刻的网络状态**。所以插件做的事很简单：每次下载前真打一次目标，用实测结果决定走哪条路。

## 五个工具

### `dl_probe`

并发探测（默认上限 8 个组合、2–4 秒），返回排名、失败分类、分段方案和可直接粘的命令。

```
url="https://github.com/o/r/releases/download/v1/f.zip"
kind="npm"     target="react@18"
kind="pypi"    target="requests==2.32"
kind="hf"      target="org/model/file.bin"
kind="git"     target="git:owner/repo@tag"     ← 用 codeload 归档包替代 git clone
kind="github"  target="owner/repo@v1.0.0/file.zip"
```

探测只读前 256 KB（`Range: bytes=0-262143`），不下载整个文件。

### `dl_doctor`

```
npm registry 指向哪里、那个源现在多快
本机代理口在不在、CONNECT 能不能通（只读，不切节点、不改配置）
健康度：历史成功率与速度
下载目录可写吗、还剩多少空间
```

### `dl_get`

最多等 15 秒。没下完就返回 `jobId`（`status: "running"`），之后用 `dl_job` 跟进——不会让 agent 干等十分钟。

默认下到 `<cwd>/.dl/`。中途失败保留 `.part`，下次同样的调用自动续传。
上游有摘要（GitHub digest / npm integrity / PyPI sha256）时强制校验，不匹配就删文件报错。

### `dl_job`

`action: "status" | "cancel" | "list"`。

### `dl_config`

读写插件自己的设置（和设置页是同一份东西、同一条写路径）。

- `get`：四块配置 + 六个代理预设。
- `set {patch}`：改镜像源 / 代理 / 下载行为。**拒收 `download.dir`** —— 下载目录跟随
  agent 工作区，要换位置请给 `dl_get` 传 `dir`，或让用户在设置页里改（那是本人动作）。
- `preset {name}`：`clash-verge` / `clash-for-windows` / `v2rayn` / `v2rayn-socks` /
  `surge` / `sing-box`，等价于「切 manual + 填地址 + 选协议」。
- `reset {section?}`：只重置 `proxy` / `mirrors` / `download` / `ui` 中的一块。

写入落在 `<DSH_HOME>/storages/download-router/settings.json`，写完**立刻生效、不用重启**。
它盖在 profile `cordis.patch.yml` 那一行的 `config` 之上——那行仍作为基线（没被设置页改过的块
就由它和内置默认说了算）。

为什么不用宿主的 `configEditor.edit()`：那种"由 patch 插入的条目"改不动，实测直接抛
`Configuration for "dsh-download-router-go" is overridden by a home patch or command-line overlay`，
设置页的保存就永远失败。文件这条路也不要求宿主版本（DSH 0.1.x 没有 configEditor 照样能改）。

## 几个不那么显然的设计

**渠道 × 传输是正交的。** 「从哪拿」（GitHub 官方 / API 签名直链 / npmmirror CDN / 中转）和「走哪条网络」（直连 / 本机代理）是两个独立维度。同一条签名直链，直连 142 KB/s、走 Clash 只有 95 KB/s。所以候选空间是两者的组合，且**代理的并发上限要单独标定**（直连 8 段 3.1×，代理 4 段反而更慢）。

**端口 open ≠ 能用 ≠ 更快。** 三步分开验：TCP 能连、`CONNECT host:443` 回 200、隧道上真能完成 TLS 握手。只做第一步的话，任何一个普通 HTTP 服务都会被当成代理（实测会以 `ECONNRESET` 收场，所以这条也是判死依据）。

**`no-range` 不是死。** 服务器不认 Range 只代表"不能分段"，那 256 KB 是真的、能算速度、能单流下完。早先把它当失败，于是腾讯云 npm 镜像被记成 0% 健康度。

**假成功有四种。** 200 + HTML 错误页、200 + JSON 错误体、378 字节的"欢迎页"、以及被当成成功的资产 id 文件名 (`191354245`)。所以下载完要读文件头判内容，文件名必须由候选显式提供而不是从 URL basename 猜。

**不改你的全局配置。** 不写 `.npmrc` / `pip.ini` / `git config`，只生成一次性命令。要装到全局是你自己的事。

**中转只做兜底。** 全部标 `relay` 信任级，必然强制校验摘要。实测 6 个中转同时全挂过。

## 实测数据（2026-11-10，本机，北京时间 19:00–20:45）

**渠道排名**（`dl_probe` GitHub 2.0 MB 资产，8 渠道 × 9 组合，5 活 4 死）

| 渠道 | 速度 | TTFB | 说明 |
|---|---|---|---|
| `gh-api-asset` @直连 | **0.93 MB/s** | 749ms | API 解析 → 签名 CDN，最稳 |
| `gh-direct` @直连 | 0.76 MB/s | 556ms | github.com 原链，时通时死 |
| `relay-ghproxy` @直连 | 0.14 MB/s | 1670ms | 中转里唯一常活的 |
| `gh-direct` @Clash 7897 | 0.14 MB/s | 3857ms | **比直连慢 5.4×** |
| `relay-ghproxy-net` @直连 | 0.34 MB/s | 6158ms | 历史成功率仅 23% |

判死：`ghfast.top` / `github.moeyy.xyz` / `gh.llkk.cc` 全部 `timeout`；`kkgithub.com` `tls-cert`。

**分段提速**（34 MB node zip，同一 CDN）

| 段数 | 耗时 | 速度 | 倍数 |
|---|---|---|---|
| 1 | 4.82s | 6.77 MB/s | 1.0× |
| 4 | 3.02s | 10.78 MB/s | 1.6× |
| 8 | **1.94s** | **16.81 MB/s** | **2.5×** |
| 12 | 2.08s | 15.68 MB/s | 内部仍是 8 段（`MAX_SEGMENTS` 生效） |

**断点续传**（25.3 MB python 安装包）：下 1.2s 后 abort → state 记录 4 段进度共 14.0 MB → 再下 `resumed=true`，1.306s 完成。

**硬杀续传**（`taskkill /F /T` 在 2.2s 强杀）：state 留下 20.7 MB 分段进度；重下首帧进度即 20.7 MB（不是 0），最终文件大小正确。

**字节级对拍**（与裸 `curl -L` 比 sha256）

| 用例 | 大小 | 段数 | 结果 |
|---|---|---|---|
| npm tarball（npmmirror CDN） | 4174590 | 4 | ✅ 一致 |
| npm scoped（registry 302 → cdn） | 418808 | 1 | ✅ 一致 |
| pypi wheel（files.pythonhosted） | 73075 | 1 | ✅ 一致 |
| codeload 归档（不支持 Range） | 628196 | 1（回退） | ✅ 一致 |

**npm 镜像源实测**（元数据，并行探测）

| 源 | 速度 | 备注 |
|---|---|---|
| `registry.npmmirror.com` | 236–390 KB/s | 本机当前在用 |
| `mirrors.huaweicloud.com` | 118–125 KB/s | |
| `mirrors.cloud.tencent.com` | 45–101 KB/s | tarball 不支持 Range，但单流 3.85 MB/s |
| `registry.npmjs.org` | 27–41 KB/s | 最慢 |

**PyPI 镜像**：阿里云 220–948 KB/s 可用；官方 169–212 KB/s；**清华 TUNA 对 node 恒 403**（同一 URL `curl` 得 206）——WAF 按 TLS 指纹拦，换 TLS 版本 / ALPN / UA 均无效，所以它在这个插件里实质不可用，doctor 会如实这么写。

**代理（Clash 7897）**：CONNECT 1ms · TLS 746–1804ms（波动大，所以 TLS 超时设 6s 而不是 3s）；同一条 GitHub 签名直链，直连 142 KB/s vs 走代理 95 KB/s；代理 4 段并发聚合仅 69 KB/s（**比单路还慢**，节点级瓶颈）。

## 设置页与下载浮窗（DSH 0.2+）

装好后重启 DSH，两处会自己长出来：

**侧栏 →「下载与网络」**（`settings.section`，order 45）。六块：状态卡片、代理、镜像源
四表（npm / PyPI / GitHub 中转 / HF）、下载行为、健康度。代理默认 `auto`（扫常见端口 +
env + WinINET 注册表），卡片上永远写清**当前在用哪个口**；切 `manual` 才出现地址框，六个
预设按钮一点即填；「测试这个地址」在 8 秒内回 CONNECT / TLS 毫秒数，慢但活的口不会被判死。
镜像表的每一行都能单独测速，`no-range` 的源标「单流」徽标而不是判死。

**输入框左侧的小闪电**（`conversation.input.left`，紧挨「完全权限」）。悬停 150ms 出浮窗，
移出 250ms 关，点击可固定；有下载时闪电呼吸点亮，多任务叠数字角标。浮窗里每个任务给出
文件名、`已下 X / 共 Y · NN%`、速度、**绝对完成时间**（"预计 22:44"）、通道与是否走代理，
运行中的行列有取消（二次确认，保留 `.part` 可续传）与「打开文件夹」。拿不到 `Content-Length`
时走不确定态动画，**不编假百分比**。

两者读同 8 条本机 HTTP 路由（`/dsh-download-router-go/api/v1/*`）：`transport/test` 只允许回环
目标，`mirror/test` 必须拒私网（否则就是绕过前者的 SSRF 跳板），`reveal` 只能打开下载目录
内的东西。2 秒档的 `/downloads/summary` 压到 200 字节内，浮窗关着且没有活动下载时除它之外
**零请求**。

## 安装

在插件市场里装：**设置 → 插件 → 插件市场 → 搜索 `dsh-download-router-go` → 安装**。
这是唯一的正规入口——它走 `installGeneration`，会写进 profile 的 `.generations/desired.json`。

手动/本地开发时改 profile 的 `package.json`：

```json
"dependencies": { "dsh-download-router-go": "link:E:/plugin/dsh-download-router-go" },
"dsh": { "profile": { "bundles": [ ..., "dsh-download-router-go" ] } }
```

`cordis.patch.yml`：

```yaml
- insert:
    - id: dsh-download-router-go
      name: dsh-download-router-go
      # config: 可选，作为基线；设置页改过的块写在 settings.json 里并优先
```

`node_modules/dsh-download-router-go` 用 junction 指向本目录即可（`pnpm` 装本地包在本机会碰到
store 权限问题）：

```powershell
New-Item -ItemType Junction -Path "node_modules\dsh-download-router-go" -Target "E:\plugin\dsh-download-router-go"
```

**注意用 `link:` 不用 `file:`** —— `file:E:/...` 会被 pnpm 当成相对路径，去 `C:\...\web\E:\plugin\...` 找。

本机 pnpm store 写不了时（`ERR_PNPM_EPERM`），直接建 junction：

```js
fs.symlinkSync('E:/plugin/dsh-download-router-go', '<profile>/node_modules/dsh-download-router-go', 'junction')
```

**junction 链的插件无法 HMR**，改 `src/` 必须重启 DSH。

> ⚠ 别用 `dsh plugin --profile web add dsh-download-router-go@x.y.z` 升级已经由
> generation 管理的插件：那条路会连 generation 实体一起清掉，直接进安全模式
> （2026-11-13 踩过）。升级只走插件市场的按钮。

## 开发

```bash
node --check src/*.js
node .probe/e2e.mjs             # 24 项离线用例
node .probe/e2e.mjs --net       # 34 项（含网络与 302 跟随回归）
node .probe/curl-parity.mjs     # 与裸 curl 字节级对拍
node .probe/smoke2.mjs          # 17 项端到端
node .probe/guard2-test.mjs     # 11 项 guard 挂载点
node .probe/host-validate2.mjs  # 用宿主真 defineTool 校验 schema
node .probe/config-roundtrip.mjs # 41 项：设置页草稿 → 校验 → 归一化 全链
node .probe/routes-test.mjs      # 68 项：路由鉴权 / SSRF / 越界 / 体积
node .probe/routes-live.mjs      # 19 项：真模块跑路由
node .probe/client-test.mjs      # 48 项：假宿主里加载并渲染浏览器半边
```

工具返回值走 `register.js` 的 `toLosslessJson` 出口——宿主对返回值做严格 `isJsonValue` 检查，一个 `undefined` 属性就让整个调用报 `value is not lossless JSON`。

## 已知边界

- 不支持 Range 的源只能单流（没有分段提速）。
- 代理并发上限 4 是实测出来的，不是猜的；换节点要重新标定。
- 签名直链约 1 小时过期；`dl_get` 续传时会重解析。
- 只读代理端口，不读 Clash 控制口、不列节点、不切节点。
- `settings.section` 与 `conversation.input.left` 需要 DSH 0.2+；0.1.x 上工具照常能用，只是没有界面。
- DSH 自己的「添加插件」走宿主 pnpm，**不经过本插件** —— 想让它变快，用设置页里的
  「把最优源交给 pnpm」（写 profile 的 `.npmrc`，不动全局配置）。
- 有些源按 TLS 指纹拦 node（清华 TUNA 就是这样，curl 能过 node 不能）；这类会在 doctor 里标「实质不可用」，不是插件 bug。
- `probeSize` 必须自己跟重定向：302 跳转页的 `Content-Length` 是它自己的长度（实测 86 字节），拿它当文件大小会只下 86 字节——有摘要时被 SRI 拦住，没摘要就是静默坏文件。
- HF 的 sha256 不在 `resolve` 响应里，要去 `GET /api/models/<org>/<model>/tree/<rev>` 的 `lfs.oid` 取。官方站常年连不上，`hf-mirror.com` 能答（实测 0.5–5s，因此给两次重试 + 6 秒总预算 + 按 repo 缓存 10 分钟）。拿不到清单时下载照常，只是这单报「未校验」。
- `transport` 参数必须带端口（`proxy:127.0.0.1:7897` / `socks5://127.0.0.1:10808` / `direct`）。写错会被**拒绝并提示**，而不是静默连到 `host:8080` 上。

## 0.2.0 修掉的四个问题

都是实跑测出来的，不是看代码猜的：

1. **`dl_get` 传 `transport` 直接崩** —— 旧代码只把字符串塞进 `id`、`endpoint` 是 `undefined`，
   于是 `net.connect({port:0})` 报 `EADDRNOTAVAIL 127.0.0.1`，看起来像"代理没开"。
   现在走 `parseTransportArg()` 真正解析成 `{endpoint, proto}`。
2. **`size` 参数被宿主吞掉** —— `execute` 里在用 `args.size`，但 schema 没声明；
   宿主按 `additionalProperties: false` 校验会丢掉它。已补进 `parameters`。
   工具超时预算也随之从 60s 提到 90s（15s 等待 + 探测 + 校验）。
3. **`dl_job cancel` 对已完成的任务报"已取消"** —— `cancelLive(id) || Boolean(record)`
   只要记录存在就算成功，紧接着 `status` 又说 `completed`。现在只有真活着才算取消，
   已结束的如实回 `cancelled:false` + 当前状态。
4. **`dir` 指到文件上时抛裸 `ENOTDIR`** —— 现在是结构化失败 `bad-dir` 带提示。

另外顺手收紧的：`kind+target` 写错时不再统一报"给一个 url，或 kind+target"（hf 少一段
会被误读成"没给参数"）；镜像测试路由 `?kind=npm&id=<pypi 的 id>` 不再跨表命中拼出假 URL。

## HF 摘要与缺失文件提示（2026-11-10 补）

`expandCandidates` 展开 hf 目标时会顺手查一次 tree API：

- **有 lfs.oid** → 挂 `sha256` + `expectedSize` 到候选上，下载完成即校验（实测 `qwen2.5-0.5b-instruct-q2_k.gguf` 415MB，`verified: true`，`verifyAlgorithm: sha256`）。
- **清单里没有这个文件** → 返回空候选 + 明确提示，并把仓库里的可选文件列出来（9 个 gguf 全列名），而不是让用户下到一个 404 页面才报错。
- **清单拿不到** → 照常下载，notes 里写「这单没有上游摘要可验（不影响下载）」。

同一个 repo 换文件走缓存，实测第一次 1.8s、第二次 0ms；`dl_probe` 端到端（含 HF 元数据）14.2s，其中探测本身 8–10s。
