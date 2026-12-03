# dsh-download-router-go v2 方案：设置页调控面板 + 手动镜像源 + 下载进度浮窗

> 状态：**方案，未实施**
> 前置：M1–M3 已上线跑通，M4 打磨完成；子代理三轮验收（Round 3）**PASS**，9 条缺陷全修好。
> 已拍板（2026-11-10 22:28，用户 m03730）：
> - 代理模式默认 **auto**（扫端口，和现在一样）
> - 设置用 **独立页**（侧栏「下载与网络」），不做插件页 tab
> - 追加需求 R4：**输入框工具行加一个闪电按钮 + 悬停浮窗显示实时下载进度**

---

## 1. 需求

### 用户原话（m03366）
> 「如果装了这个插件以后，在设置里面可以出现调控他们的页面，就不如 clash 中转，其他用户可以把那些类 clash 软件开启以后，可以在哪里填写中转地址，直接接入，当然还可以手动添加许多镜像源，我目前只想到怎么多，你觉得还可以怎么完善这个插件，你先写方案，别做」

### 用户原话（m03730）
> 「代理模式默认 auto（扫端口，跟现在一样）／独立页（侧栏「下载与网络」），还有下载的时候，可以在下图弄出一个弹窗，表示现在的实时下载进度，下载的百分比多少，预计到什么时候下载成功，下载的文件分别是什么，**就在完全权限附近加一个小闪电的按钮，鼠标碰上去，就出现弹窗，出现下载的时候小闪电会亮起来**，可能还有我考虑不周的，你完善一下方案」

### 拆成五条硬需求

| # | 需求 | 本质 | 状态 |
|---|---|---|---|
| R1 | 设置里出现这个插件的调控页面 | 需要 client 半边（插件目前只有 Host 半边） | 已定：独立页 |
| R2 | 类 Clash 软件开了以后，能**填中转地址直接接入** | 传输层从"只能自动扫描"升级为"用户可指定 + 可保存" | 已定：默认 auto |
| R3 | 能**手动添加多个镜像源** | 渠道表从"内置常量"升级为"内置默认 + 用户增删" | 待做 |
| R4 | 输入框旁边闪电按钮 + 实时进度浮窗 | 插件第一次有"常驻 UI"，需要状态推送通路 | 新 |
| Q1 | 你觉得还能怎么完善 | 见 §10 | — |

### 关键约束（沿用已有拍板，不推翻）
- 代理软件**只读**：只填地址、只发 `CONNECT` 探活；不读 9090 控制口、不列节点、不切节点、不改它的配置。
- **不写全局配置文件**：不动 `~/.npmrc` / `pip.ini` / `git config`；设置页存的只是**本插件自己的**配置。
- 下载目录跟随 agent 工作区（`<cwd>/.dl`），设置页只提供"覆盖"能力。
- 插件 vendor 零 npm 依赖（现状保持）。

---

## 2. 落点：设置里放哪儿（已定独立页）

已用 `cordis_inspect_query(client / Slots / listSubTree)` 核实 `settings.section` 槽（list、root 作用域、`replaceRisk: none`），当前 14 个占用、order 有空档：

```
general(0) models(10) plugins(15) mcp-manager(16) skill-manager(17)
agent-presets(20) cost-meter(30) meow-cachebilling(30) our-free-model(35)
meow-memory(35) market(40) see-now(43) fish-soul(60) bili(100)
```

**注册 `settings.section` 一个独立页：`id: 'download-router'`、`order: 45`**（挤在 market 40 与 bili 100 之间，不与任何现有项撞号），侧栏显示「下载与网络」。

不选其他落点的理由（备查）：
- `settings.general.item` 是**单行偏好**，塞不下代理 + 三组镜像源 + 状态卡片。
- `plugins.bundle.config` / `plugins.row.config` 挂在插件卡片页里，用户根本找不到——用户要的是"在设置里能看见"。
- `plugins.tab` 是"插件设置里的一个 tab"，同样藏得深。

---

## 3. 设置页长什么样（信息架构）

一页四个分区，从上到下。

### 3.1 状态卡片（只读，进页面自动跑一次）
```
┌ 当前情况 ─────────────────────────────────────────────┐
│ 直连基线      github 1.02 MB/s · npmmirror 5.3 MB/s    │
│ 代理          127.0.0.1:7897  http-connect             │
│               可用 · CONNECT 1ms · TLS 746ms           │
│ 建议          GitHub 走直连（代理慢 5.4×）              │
│               npm/pypi 走镜像（代理无害）              │
│ 下载目录      <工作区>/.dl    可写 · 剩 52.8 GB        │
└───────────────────────────────────────────────────────┘
[ 重新检测 ]
```
- 数据来自一次轻量探测（约 1.5–4s），**不阻塞页面渲染**：先渲染骨架，探测结果异步填。
- 代理"慢多少倍"由 `health.json` 里同渠道 direct / proxy 两条 EMA 相除得出；样本不足时写"样本不足，未比较"。

### 3.2 传输（R2 的主体）

**代理模式默认 `auto`**（已拍板）：
```
代理模式   (•) 自动发现（扫常见端口）  ( ) 手动指定  ( ) 不使用
当前使用   127.0.0.1:7897（自动发现，Clash Verge mixed）
           [ 判定结果 ]  可用 · CONNECT 1ms · TLS 746ms

—— 切到「手动指定」后才出现下面这行 ——
代理地址   [ 127.0.0.1:7897        ]  协议 [ HTTP CONNECT ▾ ]
           [ 测试这个地址 ]  ← 点完就地显示"可用 · CONNECT 1ms · TLS 746ms"
预设      [ Clash Verge 7897 ] [ Clash for Windows 7890 ] [ v2rayN 10809 ]
          [ Surge 6152 ] [ sing-box 2080 ] [ SOCKS5 1080 ]
TUN 提示   ⚠ 检测到 TUN 模式（直连出口 IP 已是代理出口），再填地址会双跳
```
- **auto 模式下必须显示"我现在用的是哪个口"**——用户的困惑从来不是"有没有用代理"，而是"用了哪个、为什么慢"。所以 auto 不是黑箱。
- **协议**只有两种：`http-connect`（绝大多数"混合端口"都支持）与 `socks5`。不做 https 代理（罕见）。
- 「测试这个地址」走**插件自己的 HTTP 路由**（见 §6.3），不发工具调用——用户点按钮不该消耗一次 agent 轮次。
- SOCKS5 的探测同样必须是"真握手 + 隧道内 TLS"，只连端口不算（沿用现有纪律）。
- TUN 检测：只在点「重新检测」时各打一次出口 IP 比对（不常驻）。

### 3.3 镜像源（R3 的主体）

三张同构的表格，每行可**启停 / 上移下移 / 删除 / 测速**，底部一行「+ 添加」：

**npm**
| 启用 | 名称 | 地址 | 信任级 | 实测 |
|---|---|---|---|---|
| ☑ | 中国大陆镜像源 | `https://registry.npmmirror.com` | mirror | 5.30 MB/s |
| ☑ | 腾讯云 | `https://mirrors.cloud.tencent.com/npm` | mirror | 0.90 MB/s |
| ☐ | npm 官方 | `https://registry.npmjs.org` | official | 超时 |

**PyPI**（每行两个字段，因为简单索引和文件是两套域名）
| 启用 | 名称 | simple | files | 实测 |
|---|---|---|---|---|
| ☑ | 阿里云 | `https://mirrors.aliyun.com/pypi/simple` | `https://mirrors.aliyun.com/pypi/packages` | 1.89 MB/s |
| ☐ | 清华 TUNA | `https://pypi.tuna.tsinghua.edu.cn/simple` | `…/packages` | 🔒 WAF 拦 node |

**GitHub 中转**
| 启用 | 名称 | 前缀模板 | 实测 |
|---|---|---|---|
| ☑ | ghproxy | `https://ghproxy.net/{url}` | 0.14 MB/s |
| ☐ | ghfast | `https://ghfast.top/{url}` | 超时 ×31 |

外加一个 **HF 镜像**单行（`https://hf-mirror.com`）。

- **信任级**是必填下拉（`official / mirror / relay / local`），因为它直接进打分公式（relay ×0.45）。用户乱标成 official 会污染排名，所以要给提示文字。
- **前缀模板**必须含 `{url}`，前端校验，不合法不许保存。
- **测速**：每行一个按钮，跑一次 256KB Range 探测，就地回填"实测"列；也可"全部测速"。
- **删除内置源**是允许的（用户可能在自建镜像里没有公网）；删了在「恢复默认」里能找回。
- **`no-range` 的源不判死**（腾讯云就是），实测列旁边标一个小 `单流` 徽标——这是 M4 修过的真实教训。

### 3.4 下载与行为
```
默认下载目录   [ 跟随工作区 (.dl)          ]  或填绝对路径
分段数         跟随探测 [自动 ▾] / 固定 4 / 8 / 12
代理并发上限   2 / 4 / 6   （默认 4）
拦截器模式     (•) 提醒  ( ) 拒绝  ( ) 关闭
健康度         45 条渠道记录  [ 查看 ] [ 清空 ]
```

### 3.5 下载历史（§10 建议 1+2 的落点，第一轮就做）
```
最近下载                                          [ 全部测速 ] [ 导出 CSV ]
文件名                       大小     耗时   速度        渠道            校验   时间
qwen2.5-1.5b-instruct-q8_0  1.76 GB  170s   11.1 MB/s   hf-mirror·直连   ✓     12 分钟前
typescript-5.6.3.tgz        4.0 MB   0.5s   7.8 MB/s    npmmirror-cdn    ✓     1 小时前
scipy-1.14.0-cp310-win_amd64 42.7 MB 15.6s  2.7 MB/s    pypi-files       ✓     昨天
fake.zip                    31 KB    失败   —           npmmirror        —     not-binary
```
- 数据源就是 `jobs.json`（69 条真实记录已在库里）。
- 失败行按 `failure` 分色：`not-binary` / `verify-failed` / `timeout` / `http-404`。

### 3.6 页面底部
```
[ 导出配置 JSON ]  [ 从 JSON 导入 ]      [ 恢复默认 ]
```
- **导出/导入**是给"其他用户"用的：一个人调好了，把 JSON 发给别人粘贴即可（用户原话里"其他用户"的诉求）。

---

## 4. 下载进度浮窗（R4，新增）

### 4.1 它解决什么

现在 agent 下 1.76GB 时，用户能看到的只有聊天里一行"running"。**用户要的是随时瞥一眼就知道"下了多少、还要多久、在下哪个文件"**，而且不想切会话、不想让 agent 再跑一次 `dl_job`。

### 4.2 按钮

**座位（两选，实施时先各试一次再定）**
- 首选 `conversation.input.left`（list、session 作用域，purpose 原文：*"Compact controls at the left of the composer tool row"*）——「完全权限」就在这条工具行里，order 调高即可排在它右侧。
- 备选 `conversation.input.right`（*"Compact controls before the composer submit action"*）——贴着发送键，位置稳定但离「完全权限」远。
- 我不选 `conversation.input.permission`：那是 **single** 槽，注册会顶掉宿主自己的权限控件。

**图标与状态（四档）**

| 状态 | 外观 |
|---|---|
| 空闲 | 灰色闪电（`--dsw-alias-label-secondary`），无徽标 |
| 有活动下载 | 闪电点亮为 `--dsw-alias-state-business-primary` + 呼吸动画（`prefers-reduced-motion` 时静止）+ 右下 6px 实心点 |
| 全部完成且有未读 | 点变绿（`--dsw-alias-state-business-primary`），看过即消 |
| 有失败 | 点变橙（`--dsw-alias-label-error`），重试成功后消除 |

活动任务 >1 时，点上叠加数字（最多显示 `9+`）。

**可访问性**：`<button aria-expanded aria-controls title="下载进度">`，Tab 可达，Enter/Space 开合，Esc 关闭。

### 4.3 浮窗内容

```
┌ 下载中 · 2 个任务 ────────────────────────────── ✕ ┐
│ qwen2.5-1.5b-instruct-q8_0.gguf              86%  │
│ ▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓░░░░░░                         │
│ 1.63 GB / 1.89 GB · 11.2 MB/s                     │
│ 预计 22:44 完成（还剩 24 秒）                      │
│ hf-mirror · 直连 · 单流                            │
│ [ 取消 ]  [ 打开所在文件夹 ]                       │
│ ─────────────────────────────────────────────      │
│ typescript-5.6.3.tgz                        完成  │
│ 4.0 MB · 0.5 秒 · 7.8 MB/s · sha512 ✓             │
├ 最近 ──────────────────────────────────────────────┤
│ scipy-1.14.0-cp310-cp310-win_amd64.whl  42.7 MB   │
│ 15.6 秒 · 2.7 MB/s · sha256 ✓ · 3 分钟前          │
└────────────────────────────────────────────────────┘
```

每行必需字段（对应你的原话）：

| 你问的 | 怎么给 |
|---|---|
| 下载的百分比多少 | 大字百分比 + 进度条；**服务器没给 Content-Length 时不显示假百分比**，改不确定态条纹 + "已下 234 MB" |
| 预计到什么时候下载成功 | **绝对时间优先**（"预计 22:44 完成"），括号里给剩余时长（`<60s` 给秒、`<60min` 给分秒）。ETA 用最近 10s 的滑动窗口速度算，不用全程均值——全程均值在速度波动 6 倍时会给出荒谬估计 |
| 下载的文件分别是什么 | 每行文件名（中段省略 + `title` 全名）；渠道 · 是否走代理 · 分段数 |

### 4.4 交互

- **悬停打开**：进入 150ms 后打开（避免鼠标掠过就弹）；移出 250ms 后关闭（给指针移进浮窗留时间）。
- **点击 = 固定**：固定后移开不消失，再点按钮或 ✕ 才关——因为要边看边点「取消」。
- **滚动、切会话、切到设置页都不关闭**：任务本来就是全局的。
- **打开所在文件夹**：`POST /api/v1/reveal { path }` → 宿主 `explorer /select,<path>`；**只允许下载目录之内的路径**（防越权）。
- **取消要二次确认**（内联展开，不弹模态框）："已下 1.6 GB，取消后可续传" ［确认取消］［继续下载］。手滑的代价太大。

### 4.5 数据通路（这里有个必须说清的约束）

DSH 的 client 半边分两种：

- **静态半边**（`window.__ModuleLoader__.load({factory(require)})`，godot-bridge / dshmarket 都是这种）——普通经典脚本，**可以用 `fetch`**，但**拿不到 `host.call`**。
- **动态半边**（`cordis_run` 现场生成的 package）——`fetch` 被 teaching trap 封掉，只能用 `host.call`，Host 侧配 `harness.handle`。

我们是静态半边，所以走 **`fetch` + 宿主 HTTP 路由**（`dshmarket` 同一套）。`host.call` 在静态半边不存在，方案里不要写它。

**两条请求**

| 用途 | 路由 | 频率 | 体积 |
|---|---|---|---|
| 按钮点亮（全局常驻） | `GET /api/v1/downloads/summary` → `{activeCount, hasUnread, hasError, percent}` | **2s**，`document.hidden` 时暂停 | <200 B |
| 浮窗内容 | `GET /api/v1/downloads` → `{active:[...], recent:[...]}` | **仅在浮窗打开时 1s** | 1–4 KB |

- 浮窗关闭后**完全停止请求**（除了那条 2s 的 summary）。
- 全部 `cache: 'no-store'`；Host 侧对 `downloads` 做 500ms 结果缓存，防多标签页重复展开。
- 轮询而不是 SSE/WebSocket：宿主 `webServer` 有 `registerUpgrade` 但没必要——一个 200 字节的 GET 比一条常驻连接省心得多。

### 4.6 多任务与超长

- 活动任务最多平铺 3 条，更多折叠成「还有 N 个任务」。
- 最近完成最多 5 条，更多去设置页 §3.5 看。
- 排序：活动按开始时间倒序（新的在上），完成按结束时间倒序。

### 4.7 我补充的、你可能没考虑到的

1. ~~只有输入框里有按钮，用户在设置页/市场页就看不见了~~ → **已排除**：用户 2026-11-10 22:39 明确"输入框那边够了，不需要侧栏的小闪电"。不做侧栏入口，`sidebar.footer.action` 不注册。
2. **关掉 DSH 之后任务就没了**。但 `.part` + `.dlstate.json` 还在。→ 浮窗要能读出 store 里 `status:'running'` 却没有活句柄的记录（插件重载或进程被杀留下的），标成「**已中断 · 可续传**」，给「重续」按钮（用同一 URL 再 `dl_get` 就会命中续传）。
3. **不要用 toast / 系统通知**：会打断 agent 对话。状态只体现在闪电上那一个小点。
4. **取消必须二次确认**，理由见 4.4。
5. **进度不能造假**：拿不到总长（部分 codeload、部分中转）时显示不确定态，绝不编一个百分比。
6. **完成的那一刻要停住**：M4 已修过"进度停在 98.7%"，浮窗同样要以宿主返回值 `percent:100` 为准，不要自己用 bytes/size 反算。
7. **主题跟随**：只用 `--dsw-alias-*` / `--dsw-radius-*` token，深色模式自动生效；不硬编码颜色。
8. **`aria-live="polite"`** 播报"下载完成 / 下载失败"，屏幕阅读器用户也能收到。
9. **别让它变重**：浮窗组件不引任何第三方库，纯 `React.createElement`；样式一段 CSS，`styles.insert` 注入，随插件卸载自动移除。
10. **多标签页**：DSH web 可能开多个 tab，各自轮询同一 Host 状态（只读，无副作用），不做跨 tab 同步。

### 4.8 明确不做
- 不做 Electron 系统通知（收益小，且要碰桌面端 API）。
- 不做全局下载管理器页面（设置页 §3.5 里已经有表）。
- 不做拖拽排序任务 / 任务优先级。

---

## 5. 配置存哪儿（一处真相）

**profile 的 `cordis.patch.yml` 里那一行**，就是唯一真相：

```yaml
- insert:
    - id: dsh-download-router-go
      name: dsh-download-router-go
      config:
        proxy:    { mode: auto, endpoint: null, proto: http-connect }
        mirrors:
          npm:    [ { id: npm-npmmirror, base: 'https://registry.npmmirror.com', trust: mirror, enabled: true }, … ]
          pypi:   [ { id: pypi-aliyun, simple: '…', files: '…', trust: mirror, enabled: true }, … ]
          github: [ { id: ghproxy, template: 'https://ghproxy.net/{url}', trust: relay, enabled: true }, … ]
          hf:     [ { id: hf-mirror, endpoint: 'https://hf-mirror.com', enabled: true } ]
        download: { dir: null, segments: auto, proxyConcurrency: 4, guard: warn }
        ui:       { lightning: true, pollMs: 2000 }
```

三条写入路径**必须收敛到同一条**（照抄 `godot-bridge` 的做法）：

```
设置页表单  ─┐
             ├─→ configEditor.edit(entry, prev => ({...prev, …}))  ─→ profile patch 落盘 + 立即 reconcile
agent 工具  ─┘                                                      ─→ Config 里的 volatile 字段原地更新
```

- Host 侧 Config 用 `@deepseek-ai/schemastery`，字段标 `.volatile()`（"该字段由设置文档投影"），读时 `readField(v) = v && typeof v.get === 'function' ? v.get() : v`。
- 写入用 `ctx.inject(['configEditor'], c => c.configEditor.edit(entry, prev => ({...prev, field: v})))`，`entry = editor.entries().find(r => r === own) ?? editor.entries().find(r => r.options?.name === 'dsh-download-router-go')`。
- **`configForms` 不在 Client Service catalog 里**（是动态服务），所以**不能写进 `inject` 数组**，必须 `ctx.inject(['configForms'], …)` 惰性注入；注入不到就整页不渲染（DSH 0.1.x 上等于没有这页），而不是渲染一个存不住的表单。

**兼容性**：`config` 整个字段缺席时表示"全用内置默认 + 自动发现"，与现在的行为完全一致——老用户升级不会看到任何变化。

---

## 6. 新增的技术通路

### 6.1 client 半边（插件第一次有前端）
```
dsh-download-router-go/
  client/
    client.js          ← window.__ModuleLoader__.load({...})，照抄 dshmarket/client/client.js 的骨架
    settings.js        ← 设置页组件（四分区 + 表格 + 历史表）
    downloads.js       ← 闪电按钮 + 浮窗组件（设置页与侧栏共用）
    styles.css         ← 只用自己的 .dlr-* 类名 + 宿主 --dsw-* token
```
`package.json` 要补：
```json
"exports": { ".": "./src/index.js", "./client": "./client/client.js" },
"dsh": { "bundle": { "patch": "./cordis.patch.yml" },
         "client": { "platform": "web", "immediately": true,
                     "inject": ["@deepseek-ai/dsh-client-locale"] } },
"files": [ "src/", "client/", "cordis.patch.yml", "README.md" ]
```
`apply(ctx)` 三步：注册字典 → `styles.insert(CSS)`（`styles` 是 client 半边闭包里的符号，随插件卸载自动清） → 注册三个槽：

```js
ctx.slots.register({ name: 'settings.section',        id: 'download-router', order: 45, label: () => t('title') }, SettingsPage)
ctx.slots.register({ name: 'conversation.input.left', id: 'dlr-lightning', order: 60 }, LightningButton)
// 侧栏第二入口不做（用户已排除）
```

**样式纪律**：不 import 任何宿主 client 包（除 `react` / `react-dom` 这层 platform-seed），只用 `--dsw-alias-label-primary|-secondary|-tertiary|-error`、`--dsw-alias-bg-layer-3|-4`、`--dsw-alias-border-l4`、`--dsw-alias-state-business-primary`、`--dsw-radius-sm|-md`、`--dsw-focus-ring-*`。

### 6.2 状态共享（三个槽要看到同一份数据）
一个模块级单例 `downloadStore`：
```js
const downloadStore = {
  snapshot: { activeCount: 0, hasUnread: false, hasError: false, percent: null, active: [], recent: [] },
  listeners: new Set(),
  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn) },
  get() { return this.snapshot },
  set(next) { this.snapshot = next; for (const fn of this.listeners) fn() },
  // 引用计数：只有在有订阅者时才轮询，订阅归零就停
  poll() { … },
}
```
组件用 `React.useSyncExternalStore(downloadStore.subscribe, downloadStore.get)` 绑定。**轮询靠订阅数驱动**，不需要谁手动记得开关——浮窗关掉，订阅减一，请求就停了。

### 6.3 Host 自带 HTTP 路由

设置页的按钮与浮窗的轮询都需要"点了就等 1–3 秒拿结果"，不该走工具调用（那要开一轮 agent，还占上下文）。

用 `webServer.register({ kind:'exact', path:'/dsh-download-router-go/api/v1/…', handler })`，照抄 `dshmarket/lib/routes.js:1366` 起的写法。路由清单：

| 方法 | 路径 | 用途 | 超时 |
|---|---|---|---|
| GET  | `/api/v1/status` | 状态卡片数据（缓存 60s） | 5s |
| POST | `/api/v1/transport/test` | 测一个代理地址（CONNECT + 隧道内 TLS） | 8s |
| POST | `/api/v1/mirror/test` | 测一条镜像源（256KB Range） | 10s |
| GET  | `/api/v1/health` | 健康度表 | 即时 |
| POST | `/api/v1/health/reset` | 清空健康度 | 即时 |
| GET  | `/api/v1/downloads` | 浮窗内容（活动 + 最近） | 即时 |
| GET  | `/api/v1/downloads/summary` | 按钮点亮（<200B，2s 轮询） | 即时 |
| POST | `/api/v1/reveal` | 在资源管理器里定位文件 | 3s |

**安全边界**
- `/mirror/test` 只允许 `http/https` 且**拒绝内网地址**（`127.*`/`10.*`/`172.16-31.*`/`192.168.*`/`169.254.*`/`::1`/`localhost`）防 SSRF。
- `/transport/test` **例外**：它的用途就是连本机代理，白名单只放 `127.0.0.1` / `::1` / `localhost`。
- `/reveal` 的 `path` 必须 `resolve` 后仍在下载目录之内，否则 403。
- 所有 POST 校验 `Content-Type: application/json` 且 body < 64KB。

### 6.4 给 agent 的工具：`dl_config`
设置页给人用，agent 也要能改（"帮我把 npm 源换成腾讯云"）。

```
dl_config({ action: 'get' | 'set' | 'reset' | 'preset' })
  get    → 返回当前生效配置 + 每一项的来源（用户设置 / 内置默认 / 环境发现）
  set    → { path: 'mirrors.npm', value: [...] } 或整块 { config: {...} }，写 configEditor
  reset  → { what: 'mirrors' | 'proxy' | 'all' }
  preset → { name: 'clash-verge' | 'v2rayn' | … } 填 endpoint
```
`timeoutMs: 10_000`；`isConcurrencySafe()` 对 `set` 返回 false、`get` 返回 true。

---

## 7. 运行时怎么用这份配置（解析顺序）

```
显式工具参数（dl_probe / dl_get 的 channel / transport）
  > 设置页用户配置（config.mirrors / config.proxy）
    > 环境变量（HTTPS_PROXY…）
      > Windows 注册表 WinINET
        > 端口扫描自动发现
          > 内置默认表
```

- `discoverTransports()` 增加来源 `config:manual`（auto 模式下不覆盖扫描结果，只用于"用户指定优先"）；`mode:'off'` 时**完全不发现**（只留 direct）。
- `expandCandidates()` 的渠道表由 `channelCatalog()` 与用户配置合并：内置项按 `id` 覆盖（用户改了 base 就用用户的），用户新增项追加在后面。`enabled:false` 的**不参与探测**（省时间，也不再污染健康度）。
- 用户新增的镜像源进健康库时用 `id` 做键，与内置项同等对待（信誉税、冷却都生效）。

---

## 8. 校验与防错（用户填错会怎样）

| 输入 | 校验 | 填错时 |
|---|---|---|
| 代理地址 | `host:port` 或 `http://host:port` / `socks5://host:port` | 红字「格式应为 127.0.0.1:7897」，不许保存 |
| npm base | 必须 `http(s)://`，末尾可带 `/` | 自动 trim 尾斜杠 |
| PyPI simple / files | 同上 | 同上 |
| relay 模板 | 必须含 `{url}` | 红字提示 |
| 下载目录 | 可写 + 余量 > 100MB | 黄字警告但允许保存（用户可能想先存后插盘） |
| 信任级 | 枚举四值 | 只能选 |

**测速失败不算配置无效**——只是那一刻不通，配置照样能存（网络十分钟就翻面，这是本项目反复验证过的）。

---

## 9. 实施拆解（估算）

| 阶段 | 内容 | 工时 |
|---|---|---|
| M5.1 ✅ | `src/config.js`：**自写校验**（本机 `@deepseek-ai/schemastery` 不可解析，不能用 `Schema.object`）+ `normalizeConfig()` + 四族渠道表改为问配置（transport / channels / tools / doctor） | 3–4h |
| M5.2 ✅ | `dl_config` 工具 + `configEditor` 写入通路（`ctx.inject(['configEditor'])` 惰性接入；`edit(entry, prev => …)` 的 `prev` 是 config 本身；无 editor 回 `no-editor`） | 2–3h |
| M5.3 ✅ | `webServer` 9 条路由（status / transport/test / mirror/test / health / health/reset / downloads / downloads/summary / cancel / reveal / config / pnpm/registry） | 4–5h |
| M5.4 ✅ | client 设置页：六区（状态/代理/镜像四表/下载/健康度）+ 行内测速 + 预设按钮 | 8–10h |
| M5.5 ✅ | **闪电按钮 + 浮窗**：`downloadStore` 单例、两档轮询、四态、取消二次确认、不确定进度、`position:fixed` 不被裁切 | 6–8h |
| M5.6 ✅ | 中断任务标「已中断·可续传」 + `aria-live`/`aria-expanded`/`aria-controls` | 1–2h |
| M5.7 ◐ | 打包 `exports`/`dsh.client`/`files` 已改；**离线测试已补 4 套共 150+ 条**（config-roundtrip 41 / routes-test 68 / routes-live 19 / client-test 48 / write-test 16）；**真宿主手测未做** | 3–4h |
| | **合计** | **约 28–37h ≈ 4 个工作日** |

风险最大的三处：
- **M5.4/M5.5 前端**（第一次写 client 半边，宿主 token 与布局要靠肉眼对）→ 先做最小可跑骨架，再逐块加。
- **M5.2 的 volatile 投影**（读写不同步会出现"设置页改了但工具还用旧的"）→ 一律走 `configEditor.edit` 单一路径，改完立刻回读校验。
- **M5.5 的轮询**（写错会常驻发包）→ 订阅计数驱动，浮窗关闭即停；`document.hidden` 暂停。

**验收顺序**（重启 DSH 后逐条走）
1. 侧栏设置里出现「下载与网络」，四分区都能渲染。
2. 状态卡片自动填上数字；点「重新检测」刷新。
3. 代理换成假端口，点测试 → "不可用 + 原因"；换回 7897 → "可用 + CONNECT/TLS 数字"。
4. 加一条假 npm 源 → 测速失败有原因 → 删掉 → 导出 JSON 看结构。
5. 用 agent 跑一次 `dl_get` 下一个 100MB+ 的文件 → **闪电点亮** → 悬停出浮窗，百分比/绝对完成时间/文件名都对 → 取消 → 二次确认 → 状态变"已中断·可续传" → 点重续 → `resumed:true`。

---

## 10. 还能怎么完善（回答 Q1）

按"值得做 / 再说 / 不做"分档。带 ✅ 的是第一轮建议做的。

### 值得做（和已看到的问题直接相关）
1. ✅ **下载历史可视化**（已并入 §3.5）。`jobs.json` 已有 69 条真实记录，现在只能靠 `dl_job list` 看文本。
2. ✅ **失败原因统计**。健康库里已存 `failure`，聚合成"timeout 31 次 / tls-cert 31 次 / http-403 26 次"，用户就知道该删哪一行。
3. **凭据输入框**。GitHub token 现在从 `GITHUB_TOKEN` 读。设置页给个密码框写进宿主 `credentials`（不落 patch 明文），显示"已配置 · 前 4 位 abcd…"。把限流从 60/h 提到 5000/h。
4. ✅ **一键"把最优源交给 pnpm"**。你最初的痛点是"agent 下插件慢"，而插件安装走 DSH 自己的 pnpm，**根本不过 `dl_get`**。面板上给一个按钮：「把当前最快的 npm 源设为本次安装的源」，生成一条可粘贴的 `--registry`。这条比其它所有优化都更贴近原始诉求。
5. **暂停/继续**。现在只有 `cancel`。加 `dl_job pause` → 保留 `.part` + state、状态记 `paused`，`resume` 从断点起。配合浮窗的按钮正好。

### 再说（有价值但优先级低）
6. **内容寻址缓存**。按 sha256 去重，同一文件跨项目复用。省流量，但要处理"缓存多大、什么时候清"。
7. **限速与时段**。夜里挂机下 20GB 时给个"不超过 5MB/s"的闸。实现简单（令牌桶），但容易和分段并发打架。
8. **社区镜像清单**。从远端拉别人维护的镜像表（带 trust 标注），本地可覆盖。好处是清单不随插件腐烂；坏处是要托管文件 + 防投毒，**必须先有签名校验**。
9. **速度曲线落盘**。每次下载的 speed timeline 存 CSV，用来判断"是被限速还是本来就这样"。

### 不做（明确劝退）
10. **自动切 Clash 节点**。已拍板「只读」边界。技术上能做（9090 API），但那是在改用户的代理软件状态，出问题用户第一反应是"这插件把我网络搞坏了"。
11. **内置代理 / VPN**。那是另一个产品。
12. **替代 aria2**。已用 Node 实现分段 + 续传 + 校验，多一个外部二进制只是多一个安装失败点（aria2 是 GPLv2，打包还有许可问题）。

---

## 11. 风险

| 风险 | 影响 | 对策 |
|---|---|---|
| client 半边写错样式，污染宿主 UI | 中 | 全部 `.dlr-*` 前缀 + 只用宿主 token；出问题删掉 `<style>` 即恢复 |
| `configForms` 在 0.1.x 不存在 | 低（整页不渲染） | 惰性注入，缺服务就不注册槽 |
| volatile 投影读写不同步 | 中 | 一律走 `configEditor.edit` 单一路径；改完立刻回读校验 |
| 用户把 relay 标成 official | 中（污染排名） | 信任级旁给一句话说明它进打分公式 |
| 用户填内网地址做镜像源 | 低 | 前后端双重拒绝私网（`/transport/test` 例外） |
| 轮询写漏，常驻发包 | 中 | 订阅计数驱动 + `document.hidden` 暂停 + e2e 断言"关闭后 0 请求" |
| 前端工作量超预期 | 高 | M5.4 先只做"只读展示 + 代理表单"，镜像表增删放 M5.4b |
| 浮窗挡住编辑器 | 低 | 浮窗在输入框**上方**展开，`pointer-events` 只在自身；不覆盖发送键 |
| 老配置缺席 | 无 | `config` 缺席 = 全默认，与现状一致 |

---

## 11.5 实施状态（2026-11-10 23:0x）

M5.1–M5.6 已实现，`node --check` 全过，离线四套测试全绿；**尚未在真宿主里跑过** ——
预期原因是 junction 链接的插件无法 HMR，必须重启 DSH。

已落地的文件：`src/config.js`（新建）、`src/routes.js`（新建）、`src/tools/config.js`（新建）、
`client/client.js`（新建），改造 `src/channels.js`、`src/transport.js`、`src/tools/{get,doctor}.js`、
`src/index.js`、`src/register.js`、`package.json`。

两个实现层面的偏离，已写进代码注释：

- **没有 `export const Config`**：本机任何位置都 `ERR_MODULE_NOT_FOUND: @deepseek-ai/schemastery`，
  照 godot-bridge 那样写 `Schema.object()` 会让插件起不来。改为 `normalizeConfig()` 自写校验，
  坏字段一律退回默认、不抛。
- **写配置用 `ctx.inject(['configEditor'], …)` 而不是 `ctx.get('configEditor')`**，且
  `editor.edit(entry, previous => next)` 的 `previous` 是**那一行的 config 对象本身**
  （不是 `{id,name,config}`）—— 这两点都曾写错，`writeConfig` 里已按宿主真签名修正。

## 12. 拍板记录（全部已定，2026-11-10 22:36）

| # | 项 | 结论 |
|---|---|---|
| 1 | 落点 | ✅ **独立页**（`settings.section`，order 45，侧栏「下载与网络」） |
| 2 | 代理模式 | ✅ 默认 **`auto`**（扫端口），但必须显示"当前用哪个口" |
| 3 | `dl_config` 工具 | ✅ **要**。`set` 只允许改「镜像源 / 代理地址 / 行为开关」三块，不许改下载目录之外的路径类配置 |
| 4 | 第一轮做哪些建议 | ✅ **§10 的 1、2、4**：下载历史可视化、失败原因统计、**一键把最优源交给 pnpm**。3（GitHub token）与 5（暂停/继续）放第二轮 |
| 5 | 闪电位置 | ✅ **左侧贴「完全权限」**（`conversation.input.left`）。右侧 `conversation.input.right` 只在左侧撞墙时作退路 |
| 6 | 浮窗内容 | ✅ 显示 **已下载字节 / 总字节**（比百分比更有实感） |
| 7 | 侧栏第二入口 | ❌ **不做**（用户 2026-11-10 22:39 明确："输入框那边够了，不需要侧栏的小闪电"） |

**因此 M5 的增量**（相对上一版估算）
- M5.6 只做中断恢复与可访问性（+1–2h）；侧栏入口已排除，总工时约 **27–35h**
- ⚠️ 副作用提醒（必须写进实现注释）：闪电在输入框里，**用户在设置页/市场页看不到下载进度**。这是用户明确接受的范围——但不代表可以在后台静默失败；`dl_job` 与浮窗都要留痕，失败状态下次打开对话时仍然可见。
- M5.4 的 §3.5 下载历史表与失败原因分布是**第一轮必做**，不是可选
- M5.3 多一条路由：`POST /api/v1/pnpm/registry`（把最优 npm 源生成可粘贴命令；见 §10 第 4 条）

**第一次交付目标（M5.1→M5.5 走通即算可用）**：设置页能改代理与镜像源、闪电点亮、浮窗给百分比/绝对完成时间/文件列表/已下与总字节、取消与重续可用。

---

*更新于 2026-11-10 22:4x。子代理 Round 3 已 PASS；等 §12 拍板后进 M5。*
