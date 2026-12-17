// DORA metrics from the deployments table, for the dashboard.
const prisma = require('../models/prisma');

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const WINDOWS = { '7d': 7, '30d': 30, '90d': 90 };

function formatDuration(ms) {
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  if (sec < 86400) return `${(sec / 3600).toFixed(1)}h`;
  return `${(sec / 86400).toFixed(1)}d`;
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

// Bands follow the DORA report: elite, high, medium, low.
const rateFrequency = (perWeek) => (perWeek >= 7 ? 'ELITE' : perWeek >= 1 ? 'HIGH' : perWeek >= 0.25 ? 'MEDIUM' : 'LOW');
const rateDuration = (ms) => (ms < HOUR ? 'ELITE' : ms < DAY ? 'HIGH' : ms < 7 * DAY ? 'MEDIUM' : 'LOW');
const rateFailureRate = (pct) => (pct <= 5 ? 'ELITE' : pct <= 15 ? 'HIGH' : pct <= 30 ? 'MEDIUM' : 'LOW');

/**
 * The four DORA metrics over the last 7, 30 or 90 days, for the actor's workspace
 * (optionally one project):
 * - Deployment frequency: successful deploys per week.
 * - Lead time: median time from trigger to live for successful deploys. Commit times are not
 *   recorded, so this measures the pipeline, not commit-to-production.
 * - Change failure rate: failed deploys plus rollbacks, over all finished changes. Cancelled
 *   deploys are not failures.
 * - Time to recovery: mean time from a failed deploy to the next successful one on that target.
 */
async function dora({ timeframe = '30d', projectId } = {}, actor) {
  const days = WINDOWS[timeframe] ?? 30;
  const since = new Date(Date.now() - days * DAY);

  const where = {
    queuedAt: { gte: since },
    status: { in: ['SUCCESS', 'FAILED'] },
    target: {
      ...(projectId ? { projectId } : {}),
      ...(actor?.organizationId ? { project: { organizationId: actor.organizationId } } : {}),
    },
  };
  const rows = await prisma.deployment.findMany({
    where,
    select: { targetId: true, status: true, trigger: true, queuedAt: true, finishedAt: true },
    orderBy: { queuedAt: 'asc' },
  });

  const successes = rows.filter((d) => d.status === 'SUCCESS');
  const rollbacks = rows.filter((d) => d.trigger === 'ROLLBACK');
  const changes = rows.filter((d) => d.trigger !== 'ROLLBACK');
  const failedChanges = changes.filter((d) => d.status === 'FAILED');

  // Deployment frequency
  const perWeek = successes.length / (days / 7);
  const deploymentFrequency = {
    value: perWeek.toFixed(1),
    unit: 'deploys/wk',
    rating: successes.length === 0 ? 'INITIAL' : rateFrequency(perWeek),
    benchmark:
      successes.length === 0
        ? 'No successful deploys in this window'
        : `${successes.length} successful deploy(s) in ${days} days`,
  };

  // Lead time (trigger to live)
  const leadTimes = successes
    .filter((d) => d.finishedAt)
    .map((d) => d.finishedAt.getTime() - d.queuedAt.getTime())
    .filter((ms) => ms >= 0);
  const leadMedian = leadTimes.length ? median(leadTimes) : null;
  const leadTimeForChanges = {
    value: leadMedian === null ? '--' : formatDuration(leadMedian),
    rating: leadMedian === null ? 'N/A' : rateDuration(leadMedian),
    benchmark:
      leadMedian === null
        ? 'No completed deploys yet'
        : `Median trigger-to-live time across ${leadTimes.length} deploy(s)`,
  };

  // Change failure rate
  const failures = failedChanges.length + rollbacks.length;
  const cfr = changes.length ? Math.min(100, (failures / changes.length) * 100) : 0;
  const changeFailureRate = {
    value: `${cfr.toFixed(1)}%`,
    rating: changes.length === 0 ? 'INITIAL' : rateFailureRate(cfr),
    benchmark:
      changes.length === 0
        ? 'No deploys in this window'
        : `${failedChanges.length} failed and ${rollbacks.length} rolled back, of ${changes.length} change(s)`,
  };

  // Time to recovery: per target, each run of failures ends at the next success.
  const recoveries = [];
  const firstFailure = new Map();
  for (const d of rows) {
    if (d.status === 'FAILED') {
      if (!firstFailure.has(d.targetId)) firstFailure.set(d.targetId, d.finishedAt ?? d.queuedAt);
    } else if (firstFailure.has(d.targetId) && d.finishedAt) {
      recoveries.push(d.finishedAt.getTime() - firstFailure.get(d.targetId).getTime());
      firstFailure.delete(d.targetId);
    }
  }
  const unrecovered = firstFailure.size;
  const mttr = recoveries.length ? recoveries.reduce((a, b) => a + b, 0) / recoveries.length : null;
  const meanTimeToRecovery = {
    value: mttr !== null ? formatDuration(mttr) : unrecovered ? '--' : '0 incidents',
    rating: mttr !== null ? rateDuration(mttr) : unrecovered ? 'LOW' : 'ELITE',
    benchmark:
      mttr !== null
        ? `${recoveries.length} recovery(ies)${unrecovered ? `, ${unrecovered} target(s) still failing` : ''}`
        : unrecovered
          ? `${unrecovered} target(s) failed and have not recovered yet`
          : 'No failed deploys in this window',
  };

  const ratings = [deploymentFrequency, leadTimeForChanges, changeFailureRate, meanTimeToRecovery]
    .map((m) => m.rating)
    .filter((r) => ['ELITE', 'HIGH', 'MEDIUM', 'LOW'].includes(r));
  const order = ['LOW', 'MEDIUM', 'HIGH', 'ELITE'];
  const overallRating = ratings.length
    ? order[Math.round(ratings.reduce((n, r) => n + order.indexOf(r), 0) / ratings.length)]
    : 'INITIAL';

  return {
    timeframe: `${days}d`,
    since,
    deploymentFrequency,
    leadTimeForChanges,
    changeFailureRate,
    meanTimeToRecovery,
    overallRating,
    totalCount: rows.length,
  };
}

module.exports = { dora, formatDuration };
