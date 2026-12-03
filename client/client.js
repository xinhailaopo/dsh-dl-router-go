/**
 * dsh-download-router-go — 浏览器半边（DSH web client）。
 *
 * ## 这个文件里有什么
 *
 *   1. 设置页「下载与网络」（`settings.section`，独立一页）
 *   2. 输入框工具行左侧的小闪电 + 悬停浮窗（`conversation.input.left`）
 *
 * ## 为什么数据走 HTTP 而不用 `host.call`
 *
 * 我们是**静态 client 半边**（`window.__ModuleLoader__.load({factory(require)})`）。
 * `host.call` 只存在于 `cordis_run` 生成的**动态半边**；静态半边能用的只有
 * `fetch`。所以所有数据都走 Host 侧 `src/routes.js` 注册的
 * `/dsh-download-router-go/api/v1/*`。
 *
 * ## 必须守的约定（dsh-client-modules）
 *
 *   - 通过 `window.__ModuleLoader__.load()` 作为普通脚本加载，`id` = 包名；
 *   - 只 require platform-seed（react / react-dom），**不加载任何宿主 client 包**；
 *   - 样式只用自己的前缀类名 + 宿主 `--dsw-alias-*` token，主题变化只影响外观；
 *   - 卸载时把所有副作用（样式、定时器、订阅）收干净。
 */
window.__ModuleLoader__.load({
  id: 'dsh-download-router-go',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const LOCALE_NS = 'downloadRouter';
    /** Host 侧路由前缀（与 src/routes.js 的 PREFIX 一致）。 */
    const API = '/dsh-download-router-go/api/v1';

    /* ------------------------------------------------------------ 文案 */

    const en = {
      sectionLabel: 'Downloads & network',
      title: 'Downloads & network',
      subtitle:
        'Pick the fastest mirror for each ecosystem, point the plugin at your own proxy, and watch downloads run.',

      statusTitle: 'Status',
      statusLoading: 'Checking…',
      statusFailed: 'Could not read the host status.',

      transportTitle: 'Proxy transport',
      transportHint:
        'A proxy is a transport, not a channel: it can be slower than direct. The plugin only finds your local proxy port and tests it — it never changes your proxy software.',
      modeAuto: 'Auto (scan local ports)',
      modeManual: 'Manual (I will type the address)',
      modeOff: 'Off (direct only)',
      endpointLabel: 'Proxy address',
      endpointPlaceholder: '127.0.0.1:7897',
      protoLabel: 'Protocol',
      test: 'Test',
      testing: 'Testing…',
      testOk: 'Works · CONNECT {connect} · TLS {tls}',
      testFail: 'Not usable · {failure}',
      presets: 'Common apps',
      currentPort: 'Currently usable',

      mirrorsTitle: 'Mirror sources',
      mirrorsHint:
        'Lists are exactly what you set — removing a built-in source keeps it removed. Speed measurement never marks a source invalid by itself.',
      add: 'Add',
      remove: 'Remove',
      enabled: 'On',
      measure: 'Measure',
      measuring: '…',
      singleStream: 'single-stream',
      filesBase: 'files base (wheel/archive links)',
      trustOfficial: 'official',
      trustMirror: 'mirror',
      trustRelay: 'relay',

      downloadTitle: 'Download behaviour',
      segmentsLabel: 'Segments',
      segmentsAuto: 'auto',
      proxyConcurrencyLabel: 'Proxy concurrency',
      guardLabel: 'Guarding long shell downloads',
      guardWarn: 'Warn only',
      guardStrict: 'Refuse',
      guardOff: 'Off',
      dirLabel: 'Download directory',
      dirHint: 'Empty means “follow the agent workspace (.dl)”.',

      healthTitle: 'Channel health',
      healthHint: 'Exponential moving average of real download speeds. A channel that keeps failing cools down for 10 minutes.',
      resetHealth: 'Reset health data',
      healthEmpty: 'No measurements yet.',

      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved and applied.',
      saveFailed: 'Not saved · {reason}',
      revert: 'Revert changes',
      unsaved: 'Unsaved changes',
      readOnly: 'This deployment stores settings read-only.',
      unreachable: 'Cannot reach the plugin (is it loaded?).',

      lightningIdle: 'Downloads',
      lightningActive: '{n} downloading',
      lightningDone: 'Download finished',
      lightningFailed: 'Download failed',
      popoverTitle: 'Downloads',
      popoverEmpty: 'No downloads yet.',
      popoverActive: 'In progress',
      popoverRecent: 'Recent',
      etaAt: 'done by {time}',
      etaRemaining: 'about {sec}s left',
      speedLabel: 'speed',
      viaProxy: 'via proxy',
      direct: 'direct',
      cancel: 'Cancel',
      keep: 'Keep going',
      noPath: 'path unknown',
      cancelConfirm: 'Cancel it? Keep the .part file for resuming.',
      cancelled: 'Cancelled',
      reveal: 'Show in folder',
      resumedTag: 'resumed',
      verifiedTag: 'verified',
      statusRunning: 'in progress',
      statusCompleted: 'done',
      statusFailed: 'failed',
      statusCancelled: 'cancelled',
      interrupted: 'interrupted · resumable',
      ofTotal: '{done} of {total}',
    };

    const zh = {
      sectionLabel: '下载与网络',
      title: '下载与网络',
      subtitle: '给每个生态挑最快的镜像源，把你本机的代理告诉插件，并看着下载跑完。',

      statusTitle: '状态',
      statusLoading: '检查中…',
      statusFailed: '读不到宿主状态。',

      transportTitle: '代理通道',
      transportHint:
        '代理是“传输层”不是“渠道”：它可能比直连更慢。插件只负责发现本机代理端口并测通不通，不会去改动你的代理软件。',
      modeAuto: '自动（扫描本机端口）',
      modeManual: '手动（我自己填地址）',
      modeOff: '关闭（只走直连）',
      endpointLabel: '代理地址',
      endpointPlaceholder: '127.0.0.1:7897',
      protoLabel: '协议',
      test: '测试',
      testing: '测试中…',
      testOk: '可用 · CONNECT {connect} · TLS {tls}',
      testFail: '不可用 · {failure}',
      presets: '常见软件',
      currentPort: '当前可用',

      mirrorsTitle: '镜像源',
      mirrorsHint:
        '列表以你填的为准（删掉的内置源不会被“恢复默认”悄悄加回来）。测速失败本身不算配置无效。',
      add: '添加',
      remove: '删除',
      enabled: '启用',
      measure: '测速',
      measuring: '…',
      singleStream: '单流',
      filesBase: 'files 基址（wheel/源码包直链）',
      trustOfficial: '官方',
      trustMirror: '镜像',
      trustRelay: '中转',

      downloadTitle: '下载行为',
      segmentsLabel: '分段数',
      segmentsAuto: '自动',
      proxyConcurrencyLabel: '代理并发',
      guardLabel: '拦 shell 里的长时间下载',
      guardWarn: '只提示',
      guardStrict: '拒绝',
      guardOff: '关闭',
      dirLabel: '下载目录',
      dirHint: '留空表示“跟随 agent 工作区（.dl）”。',

      healthTitle: '渠道健康度',
      healthHint: '真实下载速度的指数滑动平均。连续失败的渠道会冷却 10 分钟。',
      resetHealth: '清空健康度',
      healthEmpty: '还没有测过。',

      save: '保存',
      saving: '保存中…',
      saved: '已保存并生效。',
      saveFailed: '没保存 · {reason}',
      revert: '撤销修改',
      unsaved: '有未保存的修改',
      readOnly: '本部署的设置为只读。',
      unreachable: '连不上插件（它加载了吗？）',

      lightningIdle: '下载',
      lightningActive: '{n} 个下载中',
      lightningDone: '下载已完成',
      lightningFailed: '下载失败',
      popoverTitle: '下载',
      popoverEmpty: '还没有下载记录。',
      popoverActive: '进行中',
      popoverRecent: '最近',
      etaAt: '预计 {time} 完成',
      etaRemaining: '还剩约 {sec} 秒',
      speedLabel: '速度',
      viaProxy: '走代理',
      direct: '直连',
      cancel: '取消',
      keep: '继续下载',
      noPath: '路径未知',
      cancelConfirm: '确定取消？会保留 .part 文件，下次能续传。',
      cancelled: '已取消',
      reveal: '打开文件夹',
      resumedTag: '续传',
      verifiedTag: '已校验',
      statusRunning: '下载中',
      statusCompleted: '已完成',
      statusFailed: '失败',
      statusCancelled: '已取消',
      interrupted: '已中断 · 可续传',
      ofTotal: '已下 {done} / 共 {total}',
    };

    /* ------------------------------------------------------------ 样式 */

    const CSS = [
      '.dlr-settings{display:flex;flex-direction:column;gap:24px;padding:4px 0 48px;max-width:860px}',
      '.dlr-h{font-size:15px;font-weight:600;line-height:1.5;color:var(--dsw-alias-label-primary);margin:0}',
      '.dlr-sub{font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-tertiary);margin:6px 0 0}',
      '.dlr-card{border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);padding:14px 16px;background:var(--dsw-alias-bg-layer-3);display:flex;flex-direction:column;gap:12px}',
      '.dlr-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.dlr-row-between{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.dlr-label{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary);min-width:96px}',
      '.dlr-hint{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary);margin:0}',
      '.dlr-input,.dlr-select{height:32px;padding:0 10px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-4);color:var(--dsw-alias-label-primary);font-size:13px;outline:none}',
      '.dlr-input:focus,.dlr-select:focus{box-shadow:0 0 0 var(--dsw-focus-ring-width) var(--dsw-focus-ring-color)}',
      '.dlr-input-wide{flex:1;min-width:220px}',
      '.dlr-input-num{width:76px}',
      '.dlr-btn{height:30px;padding:0 12px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font-size:12.5px;cursor:pointer}',
      '.dlr-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-4)}',
      '.dlr-btn:disabled{opacity:.45;cursor:default}',
      '.dlr-btn-primary{background:var(--dsw-alias-state-business-primary);border-color:transparent;color:#fff}',
      '.dlr-btn-danger{color:var(--dsw-alias-label-error)}',
      '.dlr-radio{display:flex;align-items:center;gap:6px;font-size:13px;color:var(--dsw-alias-label-primary);cursor:pointer}',
      // 镜像源每一行：地址独占一行，动作与测速结果降到第二行——
      // 窄面板（设置页中间栏只有 ~440px）下这样才不会把 URL 截成半截。
      '.dlr-mrow{display:flex;flex-direction:column;gap:6px;padding:9px 0;border-top:0.5px solid var(--dsw-alias-border-l4)}',
      '.dlr-mrow:first-child{border-top:0}',
      '.dlr-mrow-head{display:flex;align-items:flex-start;gap:8px}',
      '.dlr-check{margin:7px 0 0;flex:none}',
      '.dlr-mrow-addr{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}',
      '.dlr-input-addr{width:100%;font-size:11.5px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;text-overflow:ellipsis}',
      '.dlr-mrow-foot{display:flex;align-items:center;gap:6px;padding-left:22px;flex-wrap:wrap;row-gap:4px}',
      '.dlr-grow{flex:1 1 auto}',
      '.dlr-btn-sm{height:24px;padding:0 8px;font-size:11.5px}',
      '.dlr-msg-tiny{font-size:11px}',
      '.dlr-mirror{display:grid;grid-template-columns:1fr 96px 64px 76px;align-items:center;gap:8px;padding:5px 0;border-top:0.5px solid var(--dsw-alias-border-l4)}',
      '.dlr-mirror:first-child{border-top:0}',
      '.dlr-mono{font-size:12px;color:var(--dsw-alias-label-secondary);word-break:break-all;font-variant-numeric:tabular-nums}',
      '.dlr-tag{font-size:11px;line-height:1.5;padding:1px 6px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-4);color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.dlr-tag-warn{color:var(--dsw-alias-label-error)}',
      '.dlr-msg{font-size:12.5px;line-height:1.6}',
      '.dlr-msg-ok{color:var(--dsw-alias-state-business-primary)}',
      '.dlr-msg-err{color:var(--dsw-alias-label-error)}',
      '.dlr-muted{font-size:12px;color:var(--dsw-alias-label-tertiary)}',

      /* ---- 闪电按钮 ---- */
      '.dlr-lightning{position:relative;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;line-height:0}',
      '.dlr-lightning:hover{background:var(--dsw-alias-bg-layer-4);color:var(--dsw-alias-label-secondary)}',
      '.dlr-lightning[data-state="running"]{color:var(--dsw-alias-state-business-primary)}',
      '.dlr-lightning[data-state="done"]{color:var(--dsw-alias-state-business-primary)}',
      '.dlr-lightning[data-state="failed"]{color:var(--dsw-alias-label-error)}',
      '.dlr-lightning[data-state="running"] .dlr-bolt{animation:dlr-breathe 1.6s ease-in-out infinite}',
      '@keyframes dlr-breathe{0%,100%{opacity:.55}50%{opacity:1}}',
      '.dlr-dot{position:absolute;top:2px;right:2px;min-width:13px;height:13px;padding:0 3px;border-radius:7px;background:var(--dsw-alias-state-business-primary);color:#fff;font-size:9px;line-height:13px;text-align:center;font-variant-numeric:tabular-nums}',

      /* ---- 浮窗（fixed 定位，不会被输入框的 overflow 裁掉） ---- */
      '.dlr-pop{position:fixed;z-index:2147483000;width:392px;max-height:min(62vh,520px);overflow:auto;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);box-shadow:0 12px 32px rgba(0,0,0,.18);padding:12px 14px;display:flex;flex-direction:column;gap:10px}',
      '.dlr-pop-head{display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.dlr-pop-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.dlr-job{display:flex;flex-direction:column;gap:6px;padding:8px 0;border-top:0.5px solid var(--dsw-alias-border-l4)}',
      '.dlr-job:first-of-type{border-top:0}',
      '.dlr-job-name{font-size:12.5px;color:var(--dsw-alias-label-primary);word-break:break-all;display:flex;align-items:center;gap:6px}',
      '.dlr-bar{height:5px;border-radius:3px;background:var(--dsw-alias-bg-layer-4);overflow:hidden}',
      '.dlr-bar-fill{height:100%;border-radius:3px;background:var(--dsw-alias-state-business-primary);transition:width .3s linear}',
      '.dlr-bar-indet{height:100%;width:40%;border-radius:3px;background:var(--dsw-alias-state-business-primary);opacity:.5;animation:dlr-indet 1.4s ease-in-out infinite}',
      '@keyframes dlr-indet{0%{transform:translateX(-100%)}100%{transform:translateX(250%)}}',
      '.dlr-job-meta{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
      '.dlr-job-actions{display:flex;justify-content:flex-end;align-items:center;gap:10px;min-height:16px}',
      '.dlr-job-file{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}',
      '.dlr-job-note{font-size:11px;line-height:1.5;color:var(--dsw-alias-label-error);word-break:break-word}',
      '.dlr-confirm{display:flex;align-items:center;gap:8px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
      '.dlr-linklike{background:none;border:0;padding:0;font-size:11.5px;color:var(--dsw-alias-label-secondary);cursor:pointer;text-decoration:underline}',
      '.dlr-linklike:hover{color:var(--dsw-alias-label-primary)}',
    ].join('');

    /* ------------------------------------------------------ 取数（HTTP） */

    /** 统一的 fetch：同源、no-store、超时、错误归一。 */
    async function api(path, options = {}) {
      const { method = 'GET', body, timeoutMs = 12_000, signal } = options;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true });
      try {
        const response = await fetch(`${API}${path}`, {
          method,
          credentials: 'same-origin',
          cache: 'no-store',
          headers: body === undefined ? undefined : { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
        const text = await response.text();
        let payload = null;
        try { payload = text ? JSON.parse(text) : null; } catch { payload = { error: text }; }
        if (!response.ok) {
          const reason = payload?.error ?? `HTTP ${response.status}`;
          const error = new Error(reason);
          error.payload = payload;
          error.status = response.status;
          throw error;
        }
        return payload ?? {};
      } finally {
        clearTimeout(timer);
      }
    }

    /* --------------------------------------------------- 下载状态单例 */

    /**
     * 模块级单例：所有挂载点（闪电按钮、设置页）共享同一份快照与同一条轮询。
     *
     * 为什么不用每个组件各拉各的：浮窗开着的时候会有好几处同时要数据，
     * 各自 setInterval 就是重复发包。这里用引用计数：第一个订阅者启动轮询，
     * 最后一个退订时停；页面隐藏（`document.hidden`）时也暂停，回来再补一帧。
     */
    const downloadStore = (() => {
      const listeners = new Set();
      let snapshot = { summary: null, jobs: null, error: null, loadedAt: 0 };
      let timer = null;
      let inFlight = false;
      let wantDetail = false;

      function emit() {
        for (const listener of listeners) {
          try { listener(); } catch { /* 单个组件出错不该拖垮别的 */ }
        }
      }

      async function tick() {
        if (inFlight) return;
        if (typeof document !== 'undefined' && document.hidden) return;
        inFlight = true;
        try {
          const summary = await api('/downloads/summary', { timeoutMs: 6000 });
          // 有活动下载、或浮窗开着，才拉详细列表（这是两档轮询的"贵"那一档）
          let jobs = snapshot.jobs;
          if (wantDetail || (summary?.active ?? 0) > 0) {
            jobs = await api('/downloads?limit=12', { timeoutMs: 8000 });
          }
          snapshot = { summary, jobs, error: null, loadedAt: Date.now() };
        } catch (error) {
          snapshot = { ...snapshot, error: error?.message ?? 'unreachable' };
        } finally {
          inFlight = false;
          emit();
        }
      }

      function ensureTimer() {
        if (timer != null) return;
        timer = setInterval(() => { void tick(); }, 2000);
      }

      function stopTimerIfIdle() {
        if (listeners.size > 0 || timer == null) return;
        clearInterval(timer);
        timer = null;
      }

      function onVisibility() {
        if (typeof document !== 'undefined' && !document.hidden && listeners.size > 0) void tick();
      }
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);

      return {
        subscribe(listener) {
          listeners.add(listener);
          if (listeners.size === 1) {
            ensureTimer();
            void tick();
          }
          return () => {
            listeners.delete(listener);
            stopTimerIfIdle();
          };
        },
        get() { return snapshot; },
        /** 浮窗打开/关闭：打开时立刻补一帧并开详细档。 */
        setDetail(on) {
          wantDetail = Boolean(on);
          if (wantDetail) void tick();
        },
        refresh() { return tick(); },
      };
    })();

    /** 把 store 绑成 React 可订阅的钩子。 */
    function useDownloads() {
      const read = React.useCallback(() => downloadStore.get(), []);
      return React.useSyncExternalStore(
        React.useCallback((listener) => downloadStore.subscribe(listener), []),
        read,
        read,
      );
    }

    /* ------------------------------------------------------------ 工具 */

    const pad2 = (n) => String(n).padStart(2, '0');
    /** 秒数 → "22:44" / "还剩 24 秒"，两者都要给（用户先想知道几点完事）。 */
    function etaText(iso, sec, t) {
      if (sec == null) return null;
      if (iso) {
        const d = new Date(iso);
        if (!Number.isNaN(d.getTime())) {
          const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
          return t('etaAt', { time: hhmm });
        }
      }
      return t('etaRemaining', { sec });
    }

    function statusKey(job) {
      if (job.status === 'running') return 'statusRunning';
      if (job.status === 'completed') return 'statusCompleted';
      if (job.status === 'failed') return 'statusFailed';
      if (job.status === 'cancelled') return 'statusCancelled';
      return 'interrupted';
    }

    /* ------------------------------------------------ 闪电按钮 + 浮窗 */

    function LightningButton(props) {
      const t = props.t;
      const snapshot = useDownloads();
      const summary = snapshot.summary ?? {};
      const state = summary.state ?? 'idle';
      const count = summary.active ?? 0;

      const [open, setOpen] = React.useState(false);
      const [pinned, setPinned] = React.useState(false);
      const [rect, setRect] = React.useState(null);
      const buttonRef = React.useRef(null);
      const hoverTimer = React.useRef(0);
      const closeTimer = React.useRef(0);

      const measure = React.useCallback(() => {
        const node = buttonRef.current;
        if (!node) return;
        const box = node.getBoundingClientRect();
        setRect({ left: box.left, top: box.top, bottom: box.bottom, width: box.width });
      }, []);

      // 打开浮窗时告诉 store 该拉详细数据了
      React.useEffect(() => {
        downloadStore.setDetail(open || pinned);
        return () => downloadStore.setDetail(false);
      }, [open, pinned]);

      // 跟着按钮走：滚动的容器不会发 scroll 到 window，所以用 capture 监听全部
      React.useEffect(() => {
        if (!open && !pinned) return undefined;
        measure();
        const onMove = () => measure();
        window.addEventListener('scroll', onMove, true);
        window.addEventListener('resize', onMove);
        return () => {
          window.removeEventListener('scroll', onMove, true);
          window.removeEventListener('resize', onMove);
        };
      }, [open, pinned, measure]);

      // Esc 关闭
      React.useEffect(() => {
        if (!open && !pinned) return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape') { setOpen(false); setPinned(false); }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [open, pinned]);

      const show = () => {
        window.clearTimeout(closeTimer.current);
        window.clearTimeout(hoverTimer.current);
        hoverTimer.current = window.setTimeout(() => setOpen(true), 150);
      };
      const hide = () => {
        window.clearTimeout(hoverTimer.current);
        if (pinned) return;           // 点开固定时，移开鼠标不关
        window.clearTimeout(closeTimer.current);
        closeTimer.current = window.setTimeout(() => setOpen(false), 250);
      };

      const label = state === 'running'
        ? t('lightningActive', { n: count })
        : state === 'done'
          ? t('lightningDone')
          : state === 'failed'
            ? t('lightningFailed')
            : t('lightningIdle');

      const visible = open || pinned;

      return h(
        'div',
        {
          style: { position: 'relative', display: 'inline-flex' },
          onMouseEnter: show,
          onMouseLeave: hide,
        },
        h(
          'button',
          {
            ref: buttonRef,
            type: 'button',
            className: 'dlr-lightning',
            'data-state': state,
            'aria-label': label,
            'aria-expanded': visible ? 'true' : 'false',
            'aria-controls': 'dlr-popover',
            title: label,
            onClick: (event) => {
              event.stopPropagation();
              const next = !pinned;
              setPinned(next);
              setOpen(next);
            },
          },
          h(
            'svg',
            {
              className: 'dlr-bolt',
              width: 15,
              height: 15,
              viewBox: '0 0 16 16',
              fill: 'currentColor',
              'aria-hidden': 'true',
            },
            h('path', { d: 'M9.2 1 3 9.1h3.4L6.2 15 13 6.6H9.4L9.2 1Z' }),
          ),
          count > 1 ? h('span', { className: 'dlr-dot' }, String(count)) : null,
        ),
        visible
          ? h(DownloadsPopover, {
            t,
            snapshot,
            pinned,
            rect,
            onPin: () => setPinned(true),
            onClose: () => { setPinned(false); setOpen(false); },
            onHoverIn: () => window.clearTimeout(closeTimer.current),
            onHoverOut: hide,
          })
          : null,
      );
    }

    function DownloadsPopover(props) {
      const { t, snapshot, rect, onHoverIn, onHoverOut, pinned, onClose } = props;
      const jobs = snapshot.jobs ?? { active: [], recent: [], total: 0 };
      const summary = snapshot.summary ?? {};
      const [confirmId, setConfirmId] = React.useState(null);
      const [busyId, setBusyId] = React.useState(null);
      const [note, setNote] = React.useState(null);

      // 定位：优先把浮窗放在按钮上方，空间不够就放下方
      const style = { width: 392 };
      if (rect) {
        const margin = 8;
        const width = Math.min(392, Math.max(280, window.innerWidth - margin * 2));
        style.width = width;
        style.left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
        // 估算高度：低于 260px 就翻到下方
        if (rect.top > 300) style.bottom = Math.max(margin, window.innerHeight - rect.top + 6);
        else style.top = Math.min(window.innerHeight - 120, rect.bottom + 6);
      } else {
        style.left = 16;
        style.bottom = 80;
      }

      const cancel = async (job) => {
        setBusyId(job.id);
        setNote(null);
        try {
          await api('/cancel', { method: 'POST', body: { jobId: job.id }, timeoutMs: 8000 })
            .catch(async () => {
              // Host 侧没有 /cancel 时退回工具语义：直接调用 job 工具不可行，
              // 所以这里如实告知，而不是假装成功。
              throw new Error('host has no cancel route');
            });
          setNote({ ok: true, text: t('cancelled') });
          await downloadStore.refresh();
        } catch (error) {
          setNote({ ok: false, text: String(error?.message ?? error) });
        } finally {
          setBusyId(null);
          setConfirmId(null);
        }
      };

      const reveal = async (job) => {
        if (!job?.path) return;
        try {
          const result = await api('/reveal', { method: 'POST', body: { path: job.path }, timeoutMs: 6000 });
          if (!result?.ok) setNote({ ok: false, text: result?.error ?? t('unreachable') });
        } catch (error) {
          setNote({ ok: false, text: String(error?.message ?? error) });
        }
      };

      // 错误信息可能是一整段 JSON 错误页（镜像挂了常回 200 + JSON 正文）：
      // 取首行、压掉多余空白、去掉开头的花括号，超长截断——浮窗里不该摆垃圾。
      const errorText = (raw) => {
        const text = String(raw ?? '')
          .split(/\r?\n/)[0]
          .replace(/\s+/g, ' ')
          .replace(/^[{[]+/, '')
          .trim();
        if (!text) return '';
        return text.length > 90 ? `${text.slice(0, 88)}…` : text;
      };

      const row = (job) => {
        const pct = job.percent;
        const problem = job.error ? errorText(job.error) : '';
        // 「打开文件夹」只在**文件真的在**的时候出现：失败时下载器已把它删了，
        // 点了只会回一句"文件不存在"；取消留下的是 .part，也不是目标文件。
        const canReveal = Boolean(job.path) && job.status === 'completed';
        const indeterminate = pct == null || !Number.isFinite(pct);
        const eta = etaText(job.etaAt, job.etaSec, t);
        // 失败/取消的任务没有"进度"可言：画一条 0% 的空槽只会让人以为在跑。
        const showBar = job.status === 'running' || job.status === 'completed';
        return h(
          'div',
          { className: 'dlr-job', key: job.id },
          h(
            'div',
            { className: 'dlr-job-name', title: job.path ?? job.filename ?? job.id },
            h('span', { className: 'dlr-job-file' }, job.filename ?? job.id),
            job.resumed ? h('span', { className: 'dlr-tag' }, t('resumedTag')) : null,
            job.verified === true ? h('span', { className: 'dlr-tag' }, t('verifiedTag')) : null,
            job.status !== 'running'
              ? h('span', { className: `dlr-tag${job.status === 'failed' ? ' dlr-tag-warn' : ''}` }, t(statusKey(job)))
              : null,
          ),
          showBar
            ? h(
              'div',
              { className: 'dlr-bar', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, ...(indeterminate ? {} : { 'aria-valuenow': Math.round(pct) }) },
              indeterminate
                ? h('div', { className: 'dlr-bar-indet' })
                : h('div', { className: 'dlr-bar-fill', style: { width: `${Math.max(0, Math.min(100, pct))}%` } }),
            )
            : null,
          h(
            'div',
            { className: 'dlr-job-meta' },
            h(
              'span',
              null,
              job.total > 0
                ? t('ofTotal', { done: job.bytesText ?? '0', total: job.totalText ?? '' })
                : (job.bytesText ?? ''),
              !indeterminate ? ` · ${pct}%` : '',
            ),
            h('span', null, [
              job.speedText ? `${job.speedText}/s` : null,
              eta,
              job.viaProxy ? t('viaProxy') : t('direct'),
            ].filter(Boolean).join(' · ')),
          ),
          // 有错误就把原因摆出来（"失败"两个字本身不构成信息）
          problem && job.status !== 'running'
            ? h('div', { className: 'dlr-job-note', title: job.error }, problem)
            : null,
          // 「打开文件夹」只在**知道文件路径**时出现：
          // 老记录没有 path、或文件已被删，点了也只会回一句"文件不存在"。
          h(
            'div',
            { className: 'dlr-job-actions' },
            job.status === 'running'
              ? (confirmId === job.id
                ? h(
                  'span',
                  { className: 'dlr-confirm' },
                  t('cancelConfirm'),
                  h(
                    'button',
                    { type: 'button', className: 'dlr-linklike', onClick: () => void cancel(job), disabled: busyId === job.id },
                    t('cancel'),
                  ),
                  h('button', { type: 'button', className: 'dlr-linklike', onClick: () => setConfirmId(null) }, t('keep')),
                )
                : h(
                  'button',
                  { type: 'button', className: 'dlr-linklike', onClick: () => setConfirmId(job.id) },
                  t('cancel'),
                ))
              : null,
            canReveal
              ? h('button', { type: 'button', className: 'dlr-linklike', onClick: () => void reveal(job) }, t('reveal'))
              : h('span', { className: 'dlr-muted dlr-msg-tiny' }, t('noPath')),
          ),
        );
      };

      const active = jobs.active ?? [];
      const recent = jobs.recent ?? [];

      return h(
        'div',
        {
          id: 'dlr-popover',
          className: 'dlr-pop',
          role: 'dialog',
          'aria-label': t('popoverTitle'),
          style,
          onMouseEnter: onHoverIn,
          onMouseLeave: onHoverOut,
          // 点击浮窗内部不要冒泡去触发输入框
          onClick: (event) => event.stopPropagation(),
        },
        h(
          'div',
          { className: 'dlr-pop-head' },
          h('span', { className: 'dlr-pop-title' }, t('popoverTitle')),
          h(
            'span',
            { className: 'dlr-job-meta' },
            summary.state === 'running'
              ? h('span', null, `${summary.active ?? 0} · ${summary.pct != null ? `${summary.pct}%` : '…'}`)
              : null,
            pinned ? h('button', { type: 'button', className: 'dlr-linklike', onClick: onClose }, '×') : null,
          ),
        ),
        snapshot.error
          ? h('p', { className: 'dlr-msg dlr-msg-err' }, `${t('unreachable')}（${snapshot.error}）`)
          : null,
        note ? h('p', { className: note.ok ? 'dlr-msg dlr-msg-ok' : 'dlr-msg dlr-msg-err' }, note.text) : null,
        active.length > 0
          ? h('div', null, h('div', { className: 'dlr-muted' }, t('popoverActive')), active.map(row))
          : null,
        recent.length > 0
          ? h('div', null, h('div', { className: 'dlr-muted' }, t('popoverRecent')), recent.slice(0, 4).map(row))
          : null,
        active.length === 0 && recent.length === 0
          ? h('p', { className: 'dlr-hint' }, t('popoverEmpty'))
          : null,
      );
    }

    /* ------------------------------------------------------- 设置页 */

    function SettingsSection(props) {
      const t = props.t;

      const [status, setStatus] = React.useState(null);
      const [statusError, setStatusError] = React.useState(null);
      const [draft, setDraft] = React.useState(null);      // 编辑中的配置（null = 跟服务端一致）
      const [saving, setSaving] = React.useState(false);
      const [outcome, setOutcome] = React.useState(null);
      const [testing, setTesting] = React.useState(false);
      const [testResult, setTestResult] = React.useState(null);
      const [measuring, setMeasuring] = React.useState({});
      const [mirrorResults, setMirrorResults] = React.useState({});

      const load = React.useCallback(async () => {
        try {
          const payload = await api('/status', { timeoutMs: 15_000 });
          if (payload?.error) throw new Error(payload.error);
          setStatus(payload);
          setDraft((prev) => prev ?? flatten(payload.settings));
          setStatusError(null);
        } catch (error) {
          setStatusError(String(error?.message ?? error));
        }
      }, []);

      React.useEffect(() => { void load(); }, [load]);

      const settings = status?.settings ?? null;
      const writable = settings?.writable !== false;
      const dirty = draft != null;
      const current = draft ?? flatten(settings);

      /* ---------- 改一个字段 ---------- */
      const patch = (updater) => {
        setOutcome(null);
        setDraft((prev) => {
          const base = prev ?? flatten(settings);
          return updater({ ...base, proxy: { ...base.proxy }, mirrors: { ...base.mirrors }, download: { ...base.download }, ui: { ...base.ui } });
        });
      };

      const save = async () => {
        if (!draft) return;
        setSaving(true);
        setOutcome(null);
        try {
          const body = toPatch(draft);
          const result = await api('/config', { method: 'POST', body, timeoutMs: 15_000 });
          setOutcome({ ok: true, text: t('saved') });
          setDraft(null);
          setStatus((prev) => (prev ? { ...prev, settings: result.settings ?? prev.settings } : prev));
          await load();
        } catch (error) {
          const payload = error?.payload;
          const detail = Array.isArray(payload?.errors) && payload.errors.length
            ? payload.errors.join('；')
            : (error?.message ?? 'unknown');
          setOutcome({ ok: false, text: t('saveFailed', { reason: detail }) });
        } finally {
          setSaving(false);
        }
      };

      /* ---------- 代理测试 ---------- */
      const testProxy = async () => {
        setTesting(true);
        setTestResult(null);
        try {
          const endpoint = current.proxy.endpoint ?? '';
          const result = await api('/transport/test', {
            method: 'POST',
            body: { endpoint, proto: current.proxy.proto },
            timeoutMs: 12_000,
          });
          setTestResult(result);
        } catch (error) {
          setTestResult({ alive: false, error: error?.message ?? 'unknown', failure: 'error' });
        } finally {
          setTesting(false);
        }
      };

      /* ---------- 单个镜像测速 ---------- */
      const measureMirror = async (kind, item) => {
        const key = `${kind}:${item.id}`;
        const probeUrl = mirrorProbeUrl(kind, item);
        if (!probeUrl) {
          setMirrorResults((prev) => ({ ...prev, [key]: { ok: false, error: '先填地址' } }));
          return;
        }
        setMeasuring((prev) => ({ ...prev, [key]: true }));
        try {
          const result = await api('/mirror/test', {
            method: 'POST',
            body: { kind, id: item.id, url: probeUrl, allowHtml: kind === 'pypi' },
            timeoutMs: 14_000,
          });
          setMirrorResults((prev) => ({ ...prev, [key]: result }));
        } catch (error) {
          setMirrorResults((prev) => ({ ...prev, [key]: { ok: false, error: error?.message ?? 'failed' } }));
        } finally {
          setMeasuring((prev) => { const next = { ...prev }; delete next[key]; return next; });
        }
      };

      const resetHealth = async () => {
        try {
          await api('/health/reset', { method: 'POST', body: {}, timeoutMs: 10_000 });
          await load();
        } catch { /* 报错不阻塞页面 */ }
      };

      if (statusError) {
        return h('div', { className: 'dlr-settings' },
          h('h2', { className: 'dlr-h' }, t('title')),
          h('p', { className: 'dlr-msg dlr-msg-err' }, `${t('statusFailed')}（${statusError}）`));
      }
      if (!status) {
        return h('div', { className: 'dlr-settings' },
          h('h2', { className: 'dlr-h' }, t('title')),
          h('p', { className: 'dlr-hint' }, t('statusLoading')));
      }

      const transports = status.transports ?? [];
      const usable = transports.filter((x) => x.kind === 'proxy');

      return h('div', { className: 'dlr-settings' },
        h('div', null,
          h('h2', { className: 'dlr-h' }, t('title')),
          h('p', { className: 'dlr-sub' }, t('subtitle'))),

        /* ---- 保存条 ---- */
        h('div', { className: 'dlr-card' },
          h('div', { className: 'dlr-row-between' },
            h('div', null,
              h('div', { className: 'dlr-label' }, t('statusTitle')),
              h('p', { className: 'dlr-hint' },
                `${status.host?.platform ?? ''} ${status.host?.arch ?? ''} · node ${status.host?.node ?? ''}`),
              h('p', { className: 'dlr-hint' }, status.downloadDir ?? '')),
            h('div', { className: 'dlr-row' },
              dirty ? h('span', { className: 'dlr-tag dlr-tag-warn' }, t('unsaved')) : null,
              h('button', {
                type: 'button', className: 'dlr-btn dlr-btn-primary',
                disabled: !dirty || saving || !writable, onClick: () => void save(),
              }, saving ? t('saving') : t('save')),
              h('button', {
                type: 'button', className: 'dlr-btn', disabled: !dirty || saving,
                onClick: () => { setDraft(null); setOutcome(null); },
              }, t('revert')))),
          !writable ? h('p', { className: 'dlr-msg dlr-msg-err' }, t('readOnly')) : null,
          outcome ? h('p', { className: outcome.ok ? 'dlr-msg dlr-msg-ok' : 'dlr-msg dlr-msg-err' }, outcome.text) : null),

        /* ---- 代理 ---- */
        h('div', { className: 'dlr-card' },
          h('h3', { className: 'dlr-h' }, t('transportTitle')),
          h('p', { className: 'dlr-hint' }, t('transportHint')),
          h('div', { className: 'dlr-row' },
            ['auto', 'manual', 'off'].map((mode) => h('label', { className: 'dlr-radio', key: mode },
              h('input', {
                type: 'radio', name: 'dlr-proxy-mode', checked: current.proxy.mode === mode,
                disabled: !writable, onChange: () => patch((d) => { d.proxy.mode = mode; return d; }),
              }),
              t(mode === 'auto' ? 'modeAuto' : mode === 'manual' ? 'modeManual' : 'modeOff')))),
          current.proxy.mode === 'manual'
            ? h('div', { className: 'dlr-row' },
              h('span', { className: 'dlr-label' }, t('endpointLabel')),
              h('input', {
                className: 'dlr-input dlr-input-wide', type: 'text',
                placeholder: t('endpointPlaceholder'),
                value: current.proxy.endpoint ?? '',
                disabled: !writable,
                spellCheck: false,
                onChange: (event) => patch((d) => { d.proxy.endpoint = event.target.value; return d; }),
              }),
              h('select', {
                className: 'dlr-select', value: current.proxy.proto ?? 'http-connect',
                disabled: !writable,
                onChange: (event) => patch((d) => { d.proxy.proto = event.target.value; return d; }),
              },
              h('option', { value: 'http-connect' }, 'HTTP CONNECT'),
              h('option', { value: 'socks5' }, 'SOCKS5')),
              h('button', {
                type: 'button', className: 'dlr-btn', disabled: testing || !current.proxy.endpoint,
                onClick: () => void testProxy(),
              }, testing ? t('testing') : t('test')))
            : null,
          testResult
            ? h('p', { className: testResult.alive ? 'dlr-msg dlr-msg-ok' : 'dlr-msg dlr-msg-err' },
              testResult.alive
                ? t('testOk', { connect: `${testResult.connectMs ?? '?'}ms`, tls: `${testResult.tlsMs ?? '?'}ms` })
                : `${t('testFail', { failure: testResult.failure ?? testResult.error ?? 'unknown' })}${testResult.hint ? ` — ${testResult.hint}` : ''}`)
            : null,
          usable.length
            ? h('p', { className: 'dlr-hint' }, `${t('currentPort')}：${usable.map((x) => `${x.endpoint}（${x.proto}${x.source ? ` · ${x.source}` : ''}）`).join('、')}`)
            : h('p', { className: 'dlr-hint' }, t('currentPort') + '：—'),
          h('div', { className: 'dlr-row' },
            h('span', { className: 'dlr-label' }, t('presets')),
            ...(statusPresets().map((preset) => h('button', {
              key: preset.name, type: 'button', className: 'dlr-btn', disabled: !writable,
              onClick: () => patch((d) => {
                d.proxy.mode = 'manual';
                d.proxy.endpoint = preset.endpoint;
                d.proxy.proto = preset.proto;
                return d;
              }),
            }, preset.label))))),

        /* ---- 镜像源 ---- */
        h('div', { className: 'dlr-card' },
          h('h3', { className: 'dlr-h' }, t('mirrorsTitle')),
          h('p', { className: 'dlr-hint' }, t('mirrorsHint')),
          ...(['npm', 'pypi', 'github', 'hf'].map((kind) => mirrorTable({
            kind, t, current, writable, patch, measuring, mirrorResults, measureMirror,
          })))),

        /* ---- 下载行为 ---- */
        h('div', { className: 'dlr-card' },
          h('h3', { className: 'dlr-h' }, t('downloadTitle')),
          h('div', { className: 'dlr-row' },
            h('span', { className: 'dlr-label' }, t('segmentsLabel')),
            h('input', {
              className: 'dlr-input dlr-input-num', type: 'text',
              value: current.download.segments ?? 'auto', disabled: !writable,
              onChange: (event) => patch((d) => { d.download.segments = event.target.value; return d; }),
            }),
            h('span', { className: 'dlr-muted' }, `1–12 / ${t('segmentsAuto')}`),
            h('span', { className: 'dlr-label' }, t('proxyConcurrencyLabel')),
            h('input', {
              className: 'dlr-input dlr-input-num', type: 'number', min: 1, max: 8,
              value: current.download.proxyConcurrency ?? 4, disabled: !writable,
              onChange: (event) => patch((d) => { d.download.proxyConcurrency = Number(event.target.value); return d; }),
            })),
          h('div', { className: 'dlr-row' },
            h('span', { className: 'dlr-label' }, t('guardLabel')),
            h('select', {
              className: 'dlr-select', value: current.download.guard ?? 'warn', disabled: !writable,
              onChange: (event) => patch((d) => { d.download.guard = event.target.value; return d; }),
            },
            h('option', { value: 'warn' }, t('guardWarn')),
            h('option', { value: 'strict' }, t('guardStrict')),
            h('option', { value: 'off' }, t('guardOff')))),
          h('div', { className: 'dlr-row' },
            h('span', { className: 'dlr-label' }, t('dirLabel')),
            h('input', {
              className: 'dlr-input dlr-input-wide', type: 'text',
              value: current.download.dir ?? '', disabled: !writable,
              placeholder: '.dl',
              onChange: (event) => patch((d) => { d.download.dir = event.target.value; return d; }),
            })),
          h('p', { className: 'dlr-hint' }, t('dirHint'))),

        /* ---- 健康度 ---- */
        h('div', { className: 'dlr-card' },
          h('div', { className: 'dlr-row-between' },
            h('h3', { className: 'dlr-h' }, t('healthTitle')),
            h('button', { type: 'button', className: 'dlr-btn dlr-btn-danger', onClick: () => void resetHealth() }, t('resetHealth'))),
          h('p', { className: 'dlr-hint' }, t('healthHint')),
          (status.health ?? []).length === 0
            ? h('p', { className: 'dlr-muted' }, t('healthEmpty'))
            : h('div', null, (status.health ?? []).slice(0, 14).map((entry, index) => h('div', { className: 'dlr-mirror', key: `${entry.channel ?? ''}@${entry.transport ?? ''}:${index}` },
              h('span', null),
              h('span', { className: 'dlr-mono' }, `${entry.channel ?? '?'}@${entry.transport ?? '?'}`),
              h('span', { className: 'dlr-mono' },
                entry.samples ? `${Math.round((entry.okRate ?? 0) * 100)}% / ${entry.samples}` : '—'),
              h('span', { className: 'dlr-mono' }, entry.speedBps ? `${Math.round(entry.speedBps / 1024)} KB/s` : '—'),
              h('span', { className: 'dlr-mono' }, entry.coolingDownSec > 0 ? `❄ ${entry.coolingDownSec}s` : ''))))),
      );
    }

    /** 设置页默认展示的代理预设（与 src/config.js 的 PROXY_PRESETS 保持同步）。 */
    function statusPresets() {
      return [
        { name: 'clash-verge', label: 'Clash Verge', endpoint: '127.0.0.1:7897', proto: 'http-connect' },
        { name: 'clash-for-windows', label: 'Clash for Windows', endpoint: '127.0.0.1:7890', proto: 'http-connect' },
        { name: 'v2rayn', label: 'v2rayN HTTP', endpoint: '127.0.0.1:10809', proto: 'http-connect' },
        { name: 'v2rayn-socks', label: 'v2rayN SOCKS', endpoint: '127.0.0.1:10808', proto: 'socks5' },
        { name: 'sing-box', label: 'sing-box', endpoint: '127.0.0.1:2080', proto: 'http-connect' },
      ];
    }

    /** 把服务端的 describeSettings() 折成可编辑的扁平结构。 */
    function flatten(settings) {
      if (!settings) {
        return {
          proxy: { mode: 'auto', endpoint: null, proto: 'http-connect' },
          mirrors: { npm: [], pypi: [], github: [], hf: [] },
          download: { dir: null, segments: 'auto', proxyConcurrency: 4, guard: 'warn' },
          ui: { lightning: true, pollMs: 2000 },
        };
      }
      const mirrors = {};
      for (const kind of ['npm', 'pypi', 'github', 'hf']) {
        mirrors[kind] = (settings.mirrors?.[kind]?.items ?? []).map((item) => ({ ...item }));
      }
      return {
        proxy: { ...(settings.proxy ?? {}) },
        mirrors,
        download: { ...(settings.download ?? {}) },
        ui: { ...(settings.ui ?? {}) },
      };
    }

    /**
     * 把编辑态折成提交给 Host 的 patch。
     *
     * 关键点：`/config` 的 `mirrors` 是**逐表全量覆盖**（删掉的源不许被默认值复活），
     * 所以四张表都要带；而 `proxy/download/ui` 是浅合并，只带改过的块就行——
     * 但带着也不会有害，反而让"用户清空某个字段"能真的清空（比如把 proxy.endpoint 删掉）。
     * `source` 是 describeSettings() 附带的展示字段，写回去会被校验器判为未知字段，剔掉。
     */
    function toPatch(draft) {
      const clean = (obj) => {
        const out = {};
        for (const [key, value] of Object.entries(obj ?? {})) {
          if (key === 'source') continue;
          out[key] = value;
        }
        return out;
      };
      const mirrors = {};
      for (const kind of ['npm', 'pypi', 'github', 'hf']) {
        mirrors[kind] = (draft.mirrors?.[kind] ?? []).map((item) => {
          const row = clean(item);
          if (row.enabled === undefined) row.enabled = true;
          return row;
        });
      }
      return {
        proxy: clean(draft.proxy),
        mirrors,
        download: clean(draft.download),
      };
    }

    /**
     * 给 /mirror/test 拼一个"小文件"探测地址。
     *
     * 这里给的是**还没保存**的行也能测的地址（用户一边敲一边想试一下）；
     * 保存过的行由 Host 侧按 id 自己拼，两边规则一致。
     */
    function mirrorProbeUrl(kind, item) {
      const trim = (value) => String(value ?? '').replace(/\/+$/, '');
      if (kind === 'npm') return item.base ? `${trim(item.base)}/is-number` : null;
      if (kind === 'pypi') return item.simple ? `${trim(item.simple)}/is-number/` : null;
      if (kind === 'hf') return item.endpoint ? `${trim(item.endpoint)}/api/models/gpt2/tree/main` : null;
      if (kind === 'github') {
        const raw = 'https://raw.githubusercontent.com/BurntSushi/ripgrep/14.1.1/LICENSE-MIT';
        const prefix = String(item.prefix ?? '');
        if (!prefix) return null;
        if (item.replaceHost) {
          return raw.replace('raw.githubusercontent.com', trim(prefix).replace(/^https?:\/\//, ''));
        }
        if (prefix.includes('{url}')) return prefix.replace('{url}', encodeURIComponent(raw));
        return `${trim(prefix)}/${raw}`;
      }
      return null;
    }

    function mirrorTable(args) {
      const { kind, t, current, writable, patch, measuring, mirrorResults, measureMirror } = args;
      const list = current.mirrors[kind] ?? [];
      const columns = kind === 'npm'
        ? { first: 'base', second: null }
        : kind === 'pypi'
          ? { first: 'simple', second: 'files' }
          : kind === 'hf'
            ? { first: 'endpoint', second: null }
            : { first: 'prefix', second: null };

      const update = (index, field, value) => patch((d) => {
        const items = [...(d.mirrors[kind] ?? [])];
        items[index] = { ...items[index], [field]: value };
        d.mirrors[kind] = items;
        return d;
      });
      const removeAt = (index) => patch((d) => {
        d.mirrors[kind] = (d.mirrors[kind] ?? []).filter((_, i) => i !== index);
        return d;
      });
      const addRow = () => patch((d) => {
        const id = `custom-${Date.now().toString(36)}`;
        const base = kind === 'pypi'
          ? { id, simple: '', files: '', trust: 'mirror', enabled: true, note: '' }
          : kind === 'npm'
            ? { id, base: '', trust: 'mirror', enabled: true, note: '' }
            : kind === 'hf'
              ? { id, endpoint: '', trust: 'mirror', enabled: true, note: '' }
              : { id, prefix: '', trust: 'relay', enabled: true, note: '' };
        d.mirrors[kind] = [...(d.mirrors[kind] ?? []), base];
        return d;
      });

      return h('div', { key: kind, style: { marginTop: 6 } },
        h('div', { className: 'dlr-row-between' },
          h('span', { className: 'dlr-label' }, kind.toUpperCase()),
          h('button', { type: 'button', className: 'dlr-btn', disabled: !writable, onClick: addRow }, `+ ${t('add')}`)),
        list.map((item, index) => {
          const key = `${kind}:${item.id}`;
          const result = mirrorResults[key];
          const busy = measuring[key];
          return h('div', { className: 'dlr-mrow', key: item.id ?? index },
            // 第一行：勾选 + 地址（占满剩余宽度）。以前地址、tag、按钮挤在同一行，
            // 窄面板下地址被截成 `.../pypi/packag`、tag 还压到第二行地址上（m04519）。
            h('div', { className: 'dlr-mrow-head' },
              h('input', {
                type: 'checkbox', className: 'dlr-check', checked: item.enabled !== false, disabled: !writable,
                title: t('enabled'),
                onChange: (event) => update(index, 'enabled', event.target.checked),
              }),
              h('div', { className: 'dlr-mrow-addr' },
                h('input', {
                  className: 'dlr-input dlr-input-addr', type: 'text',
                  value: item[columns.first] ?? '', disabled: !writable, spellCheck: false,
                  title: item[columns.first] ?? '',
                  onChange: (event) => update(index, columns.first, event.target.value),
                }),
                columns.second
                  ? h('input', {
                    className: 'dlr-input dlr-input-addr', type: 'text',
                    value: item[columns.second] ?? '', disabled: !writable, spellCheck: false,
                    placeholder: t('filesBase'),
                    title: item[columns.second] ?? '',
                    onChange: (event) => update(index, columns.second, event.target.value),
                  })
                  : null)),
            // 第二行：信任级 + 单流标记 + 两个动作 + 上次测速结果
            h('div', { className: 'dlr-mrow-foot' },
              h('span', { className: 'dlr-tag' }, t(item.trust === 'official' ? 'trustOfficial' : item.trust === 'relay' ? 'trustRelay' : 'trustMirror')),
              item.noRange ? h('span', { className: 'dlr-tag' }, t('singleStream')) : null,
              h('button', {
                type: 'button', className: 'dlr-btn dlr-btn-sm', disabled: busy || !writable,
                onClick: () => void measureMirror(kind, item),
              }, busy ? t('measuring') : t('measure')),
              h('button', {
                type: 'button', className: 'dlr-btn dlr-btn-sm dlr-btn-danger', disabled: !writable,
                onClick: () => removeAt(index),
              }, t('remove')),
              h('span', { className: 'dlr-grow' }),
              result
                ? h('span', { className: result.ok ? 'dlr-msg dlr-msg-ok dlr-msg-tiny' : 'dlr-msg dlr-msg-err dlr-msg-tiny' },
                  result.ok ? `${result.speedText ?? '—'}/s · ${result.ttfbMs ?? '?'}ms` : (result.error ?? result.failure ?? ''))
                : null));
        }),
        list.length === 0 ? h('p', { className: 'dlr-muted' }, '—') : null);
    }

    /* ------------------------------------------------------- 注册 */

    return {
      /** 这个浏览器半边需要的 cordis 服务；`slots` 是硬依赖。 */
      inject: ['slots', 'locale'],

      apply(ctx) {
        // 1. 文案：注册成宿主 locale 的一个命名空间，随语言切换
        ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'dsh-download-router-go: dictionaries');

        // 2. 样式：插一个带 data-plugin 标记的 <style>，卸载时移除
        ctx.effect(() => {
          const style = document.createElement('style');
          style.setAttribute('data-plugin', 'dsh-download-router-go');
          style.textContent = CSS;
          document.head.appendChild(style);
          return () => style.remove();
        }, 'dsh-download-router-go: styles');

        // 3. 设置页「下载与网络」
        ctx.slots.inject('settings.section', () => ctx.slots.register(
          // label 必须是 thunk：宿主每次投影重读，语言切换才跟得上。
          // 少了它，左侧导航栏只有图标、文字是空白（m04519 第一张图）。
          { name: 'settings.section', id: 'download-router-go', order: 45, label: () => translate('sectionLabel'), locale: LOCALE_NS },
          () => h(SettingsSection, { t: translate }),
        ));

        // 4. 输入框工具行左侧的小闪电（贴"完全权限"那一带）
        //
        //    刻意**不用** `conversation.input.permission`：那是 single 槽，
        //    注册上去会把宿主自己的权限控件顶掉。
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register(
          { name: 'conversation.input.left', id: 'download-router-go-lightning', locale: LOCALE_NS },
          () => h(LightningButton, { t: translate }),
        ));
      },
    };

    /* --------------------------------------------------------- 翻译 */

    /**
     * 极简翻译：从当前 locale 字典取，缺了退回中文，再缺退回 key。
     * 不想依赖宿主的 t 钩子（不同版本形状不一样），自己维护一份就够了。
     */
    function translate(key, vars) {
      let dict = zh;
      try {
        if (typeof window !== 'undefined') {
          const lang = String(window.navigator?.language ?? '').toLowerCase();
          if (!lang.startsWith('zh')) dict = en;
        }
      } catch { /* 用中文 */ }
      const template = dict[key] ?? zh[key] ?? key;
      if (!vars) return template;
      let out = template;
      for (const [name, value] of Object.entries(vars)) {
        out = out.replaceAll(`{${name}}`, String(value));
      }
      return out;
    }
  },
});

