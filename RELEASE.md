# 发布流程（给作者自己看的）

这个插件在 `awesome-dsh-plugin` 收录列表里的条目文件。**不要改 README**——两个 README 都是脚本从 `data/plugins/*.yml` 生成的。

## 顺序

1. **推 npm**（可选，但推荐）。发了 npm，市场能显示下载量，用户装的时候也跳过 `allowBuilds` 构建授权。包名 `dsh-download-router-go` 在 npmjs 上目前是空的。
   - `package.json` 里的 `repository` 已指向 GitHub 仓库，这一条是硬要求：没指回来，npm 包和列表条目不会关联。
2. **建 GitHub 仓库并推代码**。仓库名 `dsh-download-router-go`。
3. **给仓库加 `dsh-plugin` topic**。
4. **满 1 天**（CI 自动检查，这是硬门槛，不给过）。刚建的仓库当天提交会红叉。
5. **提 PR** 到 `awesome-dsh-plugin/awesome-dsh-plugin`，加**一个**文件：
   `data/plugins/xinhailaopo__dsh-download-router-go.yml`

   ```yaml
   url: https://github.com/xinhailaopo/dsh-download-router-go
   name: xinhailaopo/dsh-download-router-go
   category: tools
   description:
     en: Probes GitHub, npm, PyPI and Hugging Face mirrors plus your local proxy port before a download, then fetches with segmented concurrency, resume and checksum verification.
     zh: 下载前先并发实测 GitHub 官方、npm/PyPI/HuggingFace 镜像与本机代理口，再按选出的通路分段并发下载，支持断点续传与摘要校验。
   ```

   - `category` 只能是：agi / ui / usage / theme / model / identity / session / memory / tools / wsl / browser / vision / voice / docs / skill / workflow / git / notify / dev / security / remote / market / fun。这个插件是工具类，用 `tools`。
   - 描述里**不要出现 `: `**（冒号加空格），YAML 会当成嵌套键。中文全角冒号没这个问题。
   - 不能写营销词，只能写功能。描述会被拿去跟代码对照，写「五个工具」就得真是五个（`dl_probe`/`dl_doctor`/`dl_get`/`dl_job`/`dl_config`）。
   - 不要手写 `npm:` 字段，会被校验拒绝；npm 映射自动采集。
   - **一个 PR 最多 3 条**。

6. 想加图标：`icon:` 必须是 GitHub 托管的**位图**（png/jpg/jpeg/webp），SVG 不收。仓库里现在是 `icon.svg`，要用得导一张 png 出来。

## CI 会卡的点（都踩过或核对过）

- `dsh.bundle` 必须声明，只有 `dsh.client` 不算可安装 → 本仓库有。
- 仓库年龄 ≥ 1 天 → 新仓库当天必挂。
- peerDependencies 里 `@deepseek-ai/*` 必须带显式预发布分支。写成 `>=0.1.0-rc.7` 会静默排除所有 `0.2.x-rc`，用户装的时候撞 ERESOLVE。现在是：
  `">=0.1.0-rc.7 <0.2.0-0 || >=0.2.0-rc.1 <0.3.0-0"`
- 新包名 `npm publish` 返回成功不等于能装。要等 `registry.npmjs.org/dsh-download-router-go` 的 `dist-tags.latest` 等于你的版本、**且** `dist.tarball` 能下载，再去提 PR。
- 国内走的是 npmmirror，它可能长时间停在 `0.0.0-stage` 占位版。要让它重抓：
  `curl -X PUT https://registry.npmmirror.com/dsh-download-router-go/sync`
  然后用干净 profile 真装一遍验证：`dsh plugin --profile <name> add dsh-download-router-go`

## 安装侧注意

这个插件由 generation 机制管理（装了之后写进 `.generations/desired.json`）。升级**只能**点插件市场的「安装/更新」按钮，走 `installGeneration`。用 `dsh plugin add <pkg>@新版` 会把 generation 实体一起清空，下次启动直接进安全模式。
