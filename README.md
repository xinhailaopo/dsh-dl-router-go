# dsh-download-router-go

DSH 的下载插件。下载之前先实测「哪条路最快」，然后**切成多段并发去拿**——不是猜，也不是一条连接硬等。

```
dl_probe   → 并发探测各渠道此刻的速度，排出排名与分段方案；死掉的写明死因
dl_get     → 真的下载：分段并发 + 断点续传 + 摘要校验
dl_job     → 查进度 / 取消 / 列任务
dl_doctor  → 环境体检：registry 指向哪、本机代理能不能用、磁盘够不够
dl_config  → 读写本插件设置（镜像源 / 代理 / 行为）
```

装好之后界面上还有两处：设置 → **下载与网络**，以及输入框左侧的小闪电（显示当前下载状态）。

## 为什么要分段

这条是插件的核心，值得单说。

**同一条 URL、同一时刻，单连接和多连接是完全两个速度。** 很多 CDN 和镜像限的是**单连接**带宽，不是总带宽。实测本机下一个 34 MB 的 node zip（同一个 CDN）：

| 段数 | 耗时 | 速度 | 相对单流 |
|---|---|---|---|
| 1 | 4.82s | 6.77 MB/s | 1.0× |
| 4 | 3.02s | 10.78 MB/s | 1.6× |
| **8** | **1.94s** | **16.81 MB/s** | **2.5×** |

所以"下得慢"很多时候不是网差，是只用了一条连接。`dl_get` 默认就分段，不用你操心。

### 它是怎么切的

1. 先发一个 `Range: bytes=0-0` 问出文件总长与是否支持 Range。
   必须**自己跟 302**——跳转页的 `Content-Length` 是它自己的长度（实测 86 字节），拿它当文件大小会只下 86 字节，落盘一个 86 字节的"zip"。
2. 按总长切块，每段一个请求，写进同一个文件的**自己的偏移**（`FileHandle.write(buf, 0, len, offset)`），各段互不干扰。
3. 边下边把每段进度写进 `<文件>.dlstate.json`，每 2 秒一次。
4. 全部完成后核对 `临时文件大小 === 总长`，再校验摘要，最后 rename 成正式文件。

### 段数怎么定

不是固定值，看三件事：

- **大小**：小于 1 MB 不分段（握手开销比省下的还多）。
- **传输**：直连默认 4 段、上限 8；**代理压到 2–4 段**。代理是节点级瓶颈——实测同一资产走 Clash，单路 95 KB/s，4 路并发只有 69 KB/s，比单路还慢。所以分段不是越多越好，方向搞反就是负优化。
- **实测速度**：探到某个源明显慢（< 400 KB/s）且文件够大（≥ 16 MB），会往上加到 8 段。

显式指定也行：`segments: 8`。

### 断点续传

分段状态跟着文件走，所以续传是**按段**续的，不是从头再来：

- 主动取消、网络断、工具超时 → 保留 `.part` 和 state，下次同样的调用自动接上。
- 插件被宿主硬杀（连 `finally` 都跑不到）→ state 每 2 秒落盘一次，最多丢 2 秒进度。实测 2.2s 时 `taskkill /F` 强杀，重下首帧进度就是 20.7 MB，不是 0。

进度里的速度只算**本次新下的字节**，不把历史进度算进分子——不然续传会报出 45 MB/s 这种不可能的数字。

### 不支持 Range 的源怎么办

自动退回单流下载，不报错。这类源只是"不能提速"，不是"坏了"——探测阶段会标成「单流」而不是判死（腾讯云 npm 镜像就是这样）。

## `dl_probe` 怎么用

```js
url="https://github.com/o/r/releases/download/v1/f.zip"

kind="npm"    target="react@18"
kind="pypi"   target="requests==2.32"
kind="hf"     target="org/model/file.bin"
kind="git"    target="git:owner/repo@tag"          // 用 codeload 归档包替代 git clone
kind="github" target="owner/repo@v1.0.0/file.zip"
```

并发探测最多 8 个「渠道 × 传输」组合，2–4 秒。每条只读前 256 KB（`Range: bytes=0-262143`）用来算速度，不下载整个文件。

返回：可用通路排名（含速度、TTFB、能否分段）、失败分类（`dns` / `tcp-timeout` / `http-403` / `not-binary`…）、分段方案与 ETA、以及可直接粘的命令。

## `dl_get` 的 15 秒约定

最多等 15 秒。下完就返回结果；没下完就返回 `jobId`（`status: "running"`），后台继续跑，之后用 `dl_job` 看——**不会让 agent 干等十分钟**。

默认下到 `<cwd>/.dl/`。要换位置传 `dir`。

校验用上游给的摘要：GitHub 的 `digest`、npm 的 `integrity`（SRI）、PyPI 的 `sha256`、HF 的 `lfs.oid`。有摘要却不匹配 → **删文件报错**，绝不留一个"看起来下好了"的坏文件。没有摘要 → 标 `verified: false` 但保留文件，由你决定。

## `dl_job`

`action: "status" | "cancel" | "list"`。

取消只对真在跑的任务有效；已经结束的会如实告诉你它现在是什么状态，不会假装"取消成功"。

## `dl_config`

和设置页是同一份配置、同一条写路径。

- `get`：四块配置 + 六个代理预设。
- `set {patch}`：改镜像源 / 代理 / 下载行为。**拒收 `download.dir`**——下载目录跟随 agent 工作区，要换给 `dl_get` 传 `dir`，或让用户在设置页里改。
- `preset {name}`：`clash-verge` / `clash-for-windows` / `v2rayn` / `v2rayn-socks` / `surge` / `sing-box`，等价于「切 manual + 填地址 + 选协议」。
- `reset {section?}`：只重置 `proxy` / `mirrors` / `download` / `ui` 中的一块。

写入落在 `<DSH_HOME>/storages/download-router-go/settings.json`，**立刻生效、不用重启**。它盖在 `cordis.patch.yml` 那行的 `config` 之上，那行仍作为基线。

## 几个不那么显然的地方

**渠道 × 传输是正交的。**「从哪拿」（GitHub 官方 / 签名直链 / npmmirror CDN / 中转）和「走哪条网络」（直连 / 本机代理）是两个独立维度。同一条签名直链，直连 142 KB/s，走 Clash 只有 95 KB/s。

**端口 open ≠ 能用 ≠ 更快。** 三步分开验：TCP 能连、`CONNECT host:443` 回 200、隧道上真能完成 TLS 握手。只做第一步的话，任何一个普通 HTTP 服务都会被当成代理。

**假成功有好几种。** 200 + HTML 错误页、200 + JSON 错误体、378 字节的"欢迎页"、以及把资产 id 当文件名。所以下载完要读文件头判内容，文件名必须由候选显式提供而不是从 URL basename 猜。

**不改你的全局配置。** 不写 `.npmrc` / `pip.ini` / `git config`，只生成一次性命令。

**中转只做兜底。** 全部标 `relay` 信任级，必然强制校验摘要。实测 6 个中转同时全挂过。

## 安装

在插件市场里装：**设置 → 插件 → 插件市场 → 搜索 `dsh-download-router-go` → 安装**。

这是唯一的正规入口——它走 `installGeneration`，会写进 profile 的 `.generations/desired.json`。

> ⚠ 别用 `dsh plugin --profile <name> add dsh-download-router-go@x.y.z` 升级。那条路会把 generation 实体一起清空，下次启动直接进安全模式。升级只走插件市场的按钮。

## 已知边界

- 不支持 Range 的源只能单流，没有分段提速。
- 代理的分段上限 4 是实测出来的；换节点要重新标定。
- 签名直链约 1 小时过期；`dl_get` 续传时会重解析。
- 只读代理端口，不读 Clash 控制口、不列节点、不切节点。
- 界面（设置页与浮窗）需要 DSH 0.2+；0.1.x 上工具照常能用，只是没有界面。
- 有些源按 TLS 指纹拦 node（清华 TUNA 就是这样，curl 能过 node 不能），doctor 会如实标「实质不可用」。
- `transport` 参数必须带端口：`proxy:127.0.0.1:7897` / `socks5://127.0.0.1:10808` / `direct`。写错会被拒绝并提示，不会静默连到 `host:8080`。

## License

MIT
