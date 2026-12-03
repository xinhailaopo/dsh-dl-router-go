/**
 * guard.js —— 拦"用 10 分钟超时干等慢下载"这件事。
 *
 * ## 为什么要有它
 *
 * DSH 的 shell 工具默认超时 120s、上限 600s。agent 想下个大文件时最自然的动作是
 * `bash("curl ...", timeout_ms: 600000)` —— 然后干等 10 分钟，中途既没进度也没法取消，
 * 最后还是超时。本次实测里同一个 GitHub URL 十分钟就能从 180 KB/s 变成连接超时，
 * 干等几乎必然是浪费。
 *
 * ## 两档
 *
 * - `warn`（默认）：**放行**，但在结果末尾追加一句提示，告诉模型有更快的方式。
 * - `strict`：直接拒绝，要求改用 dl_get 或带上 `--max-time`。
 *
 * 为什么不默认 strict：`curl -O`、`git clone`、`pip install` 这些日常命令都符合模式，
 * 一上来就拒绝会把正常活儿也堵住。
 *
 * ## 只认命令，不改命令
 *
 * 这里**绝不改写用户/agent 的命令**。改写命令的活儿在 dl_probe 的 bashHint 里做，
 * 由调用方自己决定用不用。
 */

const SLOW_TIMEOUT_MS = 180_000;

/** 值得提醒的下载型命令。 */
const PATTERNS = [
  { re: /\bcurl\b[^|;]*\s(-o|--output|-O|--remote-name)\b/, label: 'curl 下载' },
  { re: /\bwget\b/, label: 'wget 下载' },
  { re: /\bgit\s+clone\b/, label: 'git clone' },
  { re: /\b(pip|pip3)\s+install\b/, label: 'pip install' },
  { re: /\b(npm|pnpm|yarn)\s+(i|install|add)\b/, label: 'npm/pnpm 安装' },
  { re: /\bhuggingface-cli\s+download\b|\bhf\s+download\b/, label: 'HF 模型下载' },
];

function commandOf(exec) {
  const args = exec?.arguments;
  if (!args || typeof args !== 'object') return '';
  // shell / bash / pwsh 工具的参数名不止一种写法
  for (const key of ['command', 'cmd', 'script', 'commandLine', 'input']) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

function timeoutOf(exec) {
  const args = exec?.arguments;
  if (!args || typeof args !== 'object') return null;
  for (const key of ['timeout_ms', 'timeoutMs', 'timeout']) {
    const n = Number(args[key]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

/**
 * 命令自己限的时长（秒）。`--max-time N` / `--timeout N` / `-m N` 都算。
 * 返回 null 表示命令行没自我约束。
 */
function maxTimeSeconds(command) {
  const patterns = [
    /--max-time[= ]+(\d+(?:\.\d+)?)/i,
    /--timeout[= ]+(\d+(?:\.\d+)?)/i,
    /(?:^|\s)-m[= ]*(\d+)(?:\s|$)/,
  ];
  for (const re of patterns) {
    const match = re.exec(command);
    if (match) {
      const sec = Number(match[1]);
      if (Number.isFinite(sec) && sec > 0) return sec;
    }
  }
  return null;
}

/**
 * 这条调用是不是某个 shell / 命令执行工具。
 *
 * **不要写死工具名白名单**：DSH 的 shell 工具在不同环境下叫不同名字，
 * 本机实测就是 `ops_bash`（OPS 插件提供），而最早只认 `bash|shell|pwsh…`
 * 的精确匹配 → guard 一次都没触发过，属于"看起来装了其实没装"。
 * 这里改成：名字里带明确的命令执行词就算（`_bash`、`-shell`、`run_command` 等）。
 */
const SHELL_NAME_RE = /(^|[_\-.])bash\b|\b(bash|shell|pwsh|powershell|terminal|run_command|execute_command)\b|\bexec\b/i;
const NOT_SHELL_RE = /^(dl_|ig5_|android_|godot_|mcp__|acp_)/i;

function isShellTool(name) {
  if (typeof name !== 'string') return false;
  if (NOT_SHELL_RE.test(name)) return false;
  return SHELL_NAME_RE.test(name);
}

/** 判断这条调用是不是"慢下载干等"。 */
export function inspectCall(exec) {
  if (!exec || !isShellTool(exec.name)) return null;

  const command = commandOf(exec);
  if (!command) return null;

  const hit = PATTERNS.find((p) => p.re.test(command));
  if (!hit) return null;

  const timeoutMs = timeoutOf(exec);
  const hasMaxTime = /--max-time|--timeout\b|--retry\b|--connect-timeout/.test(command);
  /**
   * 命令行自己限了时长就不会真的干等 —— 此时工具超时给多大都无所谓。
   * `curl --max-time 30` 30 秒必回，哪怕外层 timeout_ms 是 600000。
   */
  const selfCappedSec = maxTimeSeconds(command);
  const longWait = !selfCappedSec && timeoutMs != null && timeoutMs > SLOW_TIMEOUT_MS;

  return {
    label: hit.label,
    command: command.length > 300 ? `${command.slice(0, 300)}…` : command,
    timeoutMs,
    hasMaxTime,
    selfCappedSec,
    longWait,
    // 干等 = 明确要等很久，或者干脆没设超时上限
    isWaitingGame: longWait || (!hasMaxTime && /git\s+clone|curl[^|;]*\s(-o|--output)/.test(command)),
  };
}

const HINT = [
  '',
  '',
  '---',
  '[dsh-download-router-go] 这条命令会长时间干等下载。',
  '建议：先 `dl_probe` 拿当前最优渠道与分段方案（2–4 秒），再 `dl_get` 下载',
  '（它 15 秒内没下完就返回 jobId，之后用 `dl_job` 看进度，不占工具超时）。',
  '如果坚持用 curl/git，至少加 `--connect-timeout 5 --max-time 180`，并准备好换镜像。',
].join('\n');

/**
 * 装中间件。
 * @param {object} ctx cordis 上下文
 * @param {{mode?:'warn'|'strict'|'off'}} [options]
 */
export function installGuard(ctx, options = {}) {
  const mode = options.mode ?? 'warn';
  if (mode === 'off') return () => {};

  const disposers = [];

  if (mode === 'strict') {
    // strict：在 pre-execute 直接拒绝（这是唯一能"阻止"调用的地方）
    const dispose = ctx.on('tools/pre-execute', async (exec, next) => {
      const verdict = inspectCall(exec);
      if (verdict?.isWaitingGame) {
        return {
          kind: 'deny',
          reason: `[dsh-download-router-go] 拒绝长时间干等下载（${verdict.label}）。改用 dl_probe 选路 + dl_get 下载，或至少加 --connect-timeout 5 --max-time 180。`,
        };
      }
      return next();
    });
    if (typeof dispose === 'function') disposers.push(dispose);
    return () => { for (const d of disposers) { try { d(); } catch { /* ignore */ } } };
  }

  // warn：放行，在结果里追加提示
  //
  // ⚠ 必须挂在 `tools/post-execute`，**不能挂 `tools/execute`**。
  // 宿主的 `dispatchScheduledExecution()` 拿到 around-dispatch 的返回值后，
  // 会走 `normalizeDispatchResult()` → `createSuccessResult(exec, tool, result.value)`
  // 把 content **重新渲染一遍**，只保留 `value` 和 `additionalContexts`。
  // 所以包在 tools/execute 里往 result.content 追加的文本会被静默丢弃
  // ——实测：guard 装上了、单元测试里也"追加成功"，但模型侧一次都没看见。
  // post-execute 才可以返回 `{ content }` 覆盖最终结果（见 postExecute()）。
  const dispose = ctx.on('tools/post-execute', async (exec, result, next) => {
    const downstream = await next();
    // 已经 block 或已被别人改成错误结果时不再插话
    if (!result || result.isError) return downstream;
    const verdict = inspectCall(exec);
    if (!verdict?.isWaitingGame) return downstream;
    const content = withNote(result.content, HINT);
    if (!content) return downstream;
    return { ...downstream, content };
  });
  if (typeof dispose === 'function') disposers.push(dispose);

  return () => { for (const d of disposers) { try { d(); } catch { /* ignore */ } } };
}

/**
 * 往 content 里安全地追加一段文本；认不出来就返回 null（表示"别动"）。
 *
 * 宁可少一条提示，也不要弄坏别人的结果。
 */
function withNote(content, text) {
  if (Array.isArray(content)) {
    // 已经加过就别重复加（多轮 waterfall 可能被调两次）
    if (content.some((block) => block?.type === 'text' && String(block.text ?? '').includes('[dsh-download-router-go]'))) return null;
    return [...content, { type: 'text', text }];
  }
  if (typeof content === 'string') return `${content}${text}`;
  return null;
}
