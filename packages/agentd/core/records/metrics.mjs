import { readAudits, readReceipts } from './receipts.mjs';

const escProm = (v) => String(v ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

export function computeMetrics({ windowSec, queues = [] } = {}) {
  const winMs = Math.max(10, Number(windowSec) || 300) * 1000;
  const cutoff = Date.now() - winMs;
  const allReceipts = readReceipts(500);
  const allAudits = readAudits(500);

  const invCounts = new Map();
  const durations = [];
  let recentRuns = 0;
  let recentFailed = 0;

  for (const r of allReceipts) {
    const agent = r.agent || 'unknown';
    const status = r.status || 'done';
    const key = `${agent}|${status}`;
    invCounts.set(key, (invCounts.get(key) ?? 0) + 1);
    if (Number.isFinite(r.durationMs) && r.durationMs >= 0) durations.push(r.durationMs);
    const ts = Date.parse(r.ts || '');
    if (ts >= cutoff) {
      recentRuns++;
      if (status === 'failed' || status === 'timeout') recentFailed++;
    }
  }
  durations.sort((a, b) => a - b);
  const p95Ms = durations.length ? durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))] : 0;

  const recentDenied = allAudits.filter((a) => a.status === 'denied' && Date.parse(a.ts || '') >= cutoff).length;
  const recentErrRate = recentRuns > 0 ? recentFailed / recentRuns : 0;

  const alertFiring = recentDenied >= 3 || (recentRuns >= 5 && recentErrRate > 0.05);
  const alert = {
    rule: '5 分钟窗口内越权拒绝 >= 3 次 或 任务错误率 > 5%（样本 >= 5） -> 标记 FIRING 并写入告警通知记录（附 /api/metrics 与 /api/audits 排查入口）',
    state: alertFiring ? 'FIRING' : 'OK',
    windowSec: winMs / 1000,
    recentDenied,
    recentRuns,
    recentFailed,
    action: alertFiring ? 'notify-maintainer: inspect /api/audits and /api/receipts' : 'none',
  };

  const promLines = [
    '# HELP agent_invocations_total Total executor invocations partitioned by agent and status.',
    '# TYPE agent_invocations_total counter',
    ...[...invCounts.entries()].map(([k, v]) => {
      const [ag, st] = k.split('|');
      return `agent_invocations_total{agent="${escProm(ag)}",status="${escProm(st)}"} ${v}`;
    }),
    '# HELP agent_invocation_p95_ms 95th percentile invocation duration in milliseconds.',
    '# TYPE agent_invocation_p95_ms gauge',
    `agent_invocation_p95_ms ${p95Ms}`,
    '# HELP agent_queue_depth Current waiting + inflight tasks per executor.',
    '# TYPE agent_queue_depth gauge',
    ...queues.map((q) => `agent_queue_depth{agent="${escProm(q.agent)}"} ${q.inflight}`),
    '# HELP security_audit_denied_recent Rejected unauthorized calls within the alert window.',
    '# TYPE security_audit_denied_recent gauge',
    `security_audit_denied_recent ${recentDenied}`,
    '# HELP system_alert_firing 1 when the 3-part alert rule is firing, else 0.',
    '# TYPE system_alert_firing gauge',
    `system_alert_firing ${alertFiring ? 1 : 0}`,
  ];

  return {
    invocations: Object.fromEntries(invCounts),
    p95DurationMs: p95Ms,
    queues,
    alert,
    prometheus: promLines.join('\n') + '\n',
  };
}
