/**
 * dl_job —— 后台下载的进度 / 取消 / 列表。
 *
 * dl_get 15 秒没下完就返回 jobId，之后靠这个工具。
 *
 * 关键设计：**状态以持久化记录为准，内存句柄只补实时进度**。
 *   - store.js 的 jobs.json：跨进程快照，插件重载后还查得到。
 *   - jobs.js 的内存句柄：带 AbortController 与实时进度。
 * 早期版本反过来（活句柄无条件把 status 覆写成 running），导致已完成的任务
 * 只要句柄还在内存里就永远显示「进行中 0%」，与同一工具的 list 结论矛盾。
 */

import { getJob, listJobs, putJob } from '../store.js';
import { liveJob, cancelLive, liveIds } from '../jobs.js';
import { bytes, rate, ms } from '../shared.js';

const DEFAULT_LIST = 20;

export const spec = {
  name: 'dl_job',
  description: [
    '查看/取消后台下载任务。dl_get 15 秒内没下完时返回 jobId，用这个工具跟进。',
    '',
    'action="status"：看某个任务的进度（不传 jobId 就列全部）',
    'action="cancel"：取消（会保留 .part，下次 dl_get 自动续传）',
    'action="list"：列所有任务（含已完成的），默认 20 条，可传 limit 或 all:true',
  ].join('\n'),
  parameters: {
    action: { type: 'string', description: 'status | cancel | list', required: true },
    jobId: { type: 'string', description: '任务 id（status/cancel 时用）' },
    limit: { type: 'number', description: 'list 时最多返回几条，默认 20' },
    all: { type: 'boolean', description: 'list 时返回全部（忽略 limit）' },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        action: { type: 'string' },
        jobs: { type: 'array', items: { type: 'json' } },
        job: { type: 'object', additionalProperties: true },
      },
    },
    render(args, value) {
      return [{ type: 'text', text: format(value) }];
    },
  },
  timeoutMs: 10_000,
  isConcurrencySafe() { return true; },
};

/**
 * 把持久化记录与内存句柄合成一条"当前事实"。
 *
 * 规则：**status 只认 store**；句柄活着且 store 说 running 时，才用句柄的实时进度
 * 覆盖 percent/bytes/speed（这些是会比 5 秒落盘间隔更新的数字）。
 */
function mergeJob(record, live) {
  if (!record) {
    return live
      ? { id: live.id, status: 'running', percent: 0, bytes: 0, speed: 0, size: live.size ?? null, dest: live.dest }
      : null;
  }
  const finished = record.status && record.status !== 'running';
  if (finished || !live) return record;
  const progress = live.progress ?? {};
  return {
    ...record,
    percent: progress.percent ?? record.percent ?? 0,
    bytes: progress.bytes ?? record.bytes ?? 0,
    speed: Math.round(progress.speed ?? record.speed ?? 0),
    size: progress.size ?? record.size ?? null,
    etaSec: progress.etaSec ?? record.etaSec ?? null,
    segments: progress.segments ?? record.segments ?? null,
  };
}

function formatOne(job, hasLive) {
  const lines = [];
  const statusText = {
    running: '进行中', completed: '已完成', failed: '失败', cancelled: '已取消',
  }[job.status] ?? job.status;

  lines.push(`${job.id}：${statusText}`);
  if (job.dest) lines.push(`  文件：${job.dest}`);

  if (job.status === 'running') {
    const percent = job.percent ?? 0;
    const speed = job.speed ?? 0;
    const etaSec = job.etaSec ?? null;
    lines.push(`  进度：${percent}%${job.size ? `（${bytes(job.bytes ?? 0)} / ${bytes(job.size)}）` : ''}`);
    if (speed) lines.push(`  速度：${rate(speed)}${etaSec ? `｜剩余约 ${ms(etaSec * 1000)}` : ''}`);
    if (!hasLive) lines.push('  ⚠ 这个任务在本进程里没有活句柄（插件重载过或已结束），进度停在最后记录');
  } else if (job.status === 'completed') {
    const bits = [bytes(job.bytes ?? 0)];
    if (job.speed) bits.push(rate(job.speed));
    bits.push(job.verified ? '校验通过' : '未校验');
    if (job.resumed) bits.push(`续传（本次新下 ${bytes(job.freshBytes ?? 0)}）`);
    lines.push(`  ${bits.join('｜')}`);
    if (job.elapsedMs) lines.push(`  耗时：${ms(job.elapsedMs)}`);
  } else if (job.error) {
    lines.push(`  原因：${job.error}${job.failure ? `（${job.failure}）` : ''}`);
  }

  if (job.channel) lines.push(`  渠道：${job.channel}${job.transport && job.transport !== 'direct' ? ` · ${job.transport}` : ''}`);
  return lines.join('\n');
}

function format(value) {
  if (!value || typeof value !== 'object') return '没有结果。';

  if (value.action === 'cancel') {
    if (value.cancelled) {
      return `${value.note ?? '已取消'}（${value.jobId}）`;
    }
    return `没有取消任何东西：${value.note ?? `任务 ${value.jobId} 未在运行`}`;
  }

  if (value.job) {
    return formatOne(value.job, Boolean(value.live));
  }

  const jobs = value.jobs ?? [];
  if (jobs.length === 0) return '没有下载任务。';

  const running = jobs.filter((j) => j.status === 'running');
  const done = jobs.filter((j) => j.status !== 'running');
  const lines = [];
  if (running.length) {
    lines.push(`进行中 ${running.length} 个：`);
    for (const job of running) lines.push(formatOne(job, value.liveIds?.includes(job.id)));
  }
  if (done.length) {
    if (lines.length) lines.push('');
    lines.push(`已结束 ${done.length} 个：`);
    for (const job of done) lines.push(formatOne(job, false));
  }
  // 以前固定只显示 20 条、超出的静默丢掉，用户会以为任务没了。现在明说。
  if (value.truncated) {
    lines.push('');
    lines.push(`（共 ${value.total} 条，这里显示 ${value.shown} 条。要看全部传 all:true，或加大 limit）`);
  }
  return lines.join('\n');
}

export async function execute(ctx, args) {
  const action = String(args?.action ?? 'status').toLowerCase();

  if (action === 'cancel') {
    const jobId = String(args?.jobId ?? '');
    if (!jobId) throw Object.assign(new Error('cancel 需要 jobId'), { code: 'DL_JOB_NO_ID' });
    const record = getJob(jobId);
    // 只有**真的还活着**才算取消成功。
    //
    // 早期写的是 `cancelled: cancelled || Boolean(record)` —— 只要 store 里有记录就
    // 报"已取消"，于是取消一个三天前就下完的任务也回 `cancelled:true`，紧接着
    // `dl_job status` 又说 `status: completed`，两个工具自相矛盾。用户会以为按钮坏了。
    const wasLive = cancelLive(jobId);
    const wasRunning = record?.status === 'running';
    if (wasRunning) {
      // 句柄可能已经不在（插件重载过）：把快照也改成"已取消"，别让它永远显示进行中
      putJob({ ...record, status: 'cancelled', finishedAt: Date.now() });
    }
    return {
      action: 'cancel',
      jobId,
      cancelled: wasLive || wasRunning,
      // 已经结束的任务如实说清楚它现在到底是什么状态，而不是含糊地报"已取消"
      previousStatus: record?.status ?? null,
      status: wasRunning ? 'cancelled' : (record?.status ?? null),
      note: wasRunning
        ? (wasLive ? '已中止，保留了 .part，下次同样的 dl_get 会续传' : '这条任务在本进程里已没有活句柄（插件重载过），已把记录标为已取消')
        : record
          ? `这个任务已经结束了（${record.status}），没有可取消的东西`
          : '没有这个任务',
    };
  }

  if (action === 'list') {
    const all = listJobs();
    const requested = Number(args?.limit);
    const limit = args?.all ? all.length : (requested > 0 ? requested : DEFAULT_LIST);
    const shown = all.slice(0, limit);
    const merged = shown.map((job) => mergeJob(job, liveJob(job.id)));
    return {
      action: 'list',
      jobs: merged,
      liveIds: liveIds(),
      total: all.length,
      shown: merged.length,
      truncated: all.length > merged.length,
    };
  }

  // status
  const jobId = typeof args?.jobId === 'string' ? args.jobId : '';
  if (!jobId) {
    const all = listJobs();
    const merged = all.map((job) => mergeJob(job, liveJob(job.id)));
    return {
      action: 'status', jobs: merged, liveIds: liveIds(),
      total: merged.length, shown: merged.length, truncated: false,
    };
  }

  const record = getJob(jobId);
  const live = liveJob(jobId);
  const merged = mergeJob(record, live);
  if (!merged) {
    throw Object.assign(new Error(`没有任务 ${jobId}`), { code: 'DL_JOB_NOT_FOUND' });
  }
  return { action: 'status', job: merged, live: Boolean(live) };
}
