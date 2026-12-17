// Platform operations: the deploy queue and workers, stuck deploys and target locks, extended
// health checks, and the platform tools to unstick things. Every tool needs a reason.
const fs = require('node:fs');
const path = require('node:path');
const prisma = require('../models/prisma');
const deploymentModel = require('../models/deployment.model');
const targetModel = require('../models/target.model');
const { recordAction } = require('./platform.service');
const { checkSmtp } = require('./email.service');
const { listAvailableBackups } = require('./backup.service');
const { lastVerify, verifyAndRemember } = require('./maintenance.service');
const heartbeat = require('../utils/workerHeartbeat');
const slots = require('../utils/slots');
const { env } = require('../utils/env');
const { cancelKey, publishStatus } = require('../utils/events');
const { deployQueue, maintenanceQueue } = require('../utils/queue');
const { redis } = require('../utils/redis');
const { BusinessRuleError, NotFound } = require('../utils/errors');

const MIN = 60 * 1000;
const OPEN = ['QUEUED', 'RUNNING'];
// A deploy counts as stuck when queued this long, or running past its timeout plus this margin.
const QUEUED_STUCK_MIN = 15;
const RUNNING_MARGIN_MIN = 5;

const deploySelect = {
  id: true,
  number: true,
  status: true,
  queuedAt: true,
  startedAt: true,
  targetId: true,
  target: {
    select: {
      id: true,
      name: true,
      projectId: true,
      project: { select: { name: true, organizationId: true, organization: { select: { name: true } } } },
    },
  },
};

const toStuck = (d, now) => ({
  id: d.id,
  number: d.number,
  status: d.status,
  queuedAt: d.queuedAt,
  startedAt: d.startedAt,
  minutes: Math.round((now - new Date(d.startedAt ?? d.queuedAt)) / MIN),
  targetId: d.targetId,
  targetName: d.target?.name,
  projectName: d.target?.project?.name,
  organizationId: d.target?.project?.organizationId ?? null,
  organizationName: d.target?.project?.organization?.name ?? null,
});

async function stuckDeployments(now = Date.now()) {
  const rows = await prisma.deployment.findMany({
    where: {
      OR: [
        { status: 'QUEUED', queuedAt: { lt: new Date(now - QUEUED_STUCK_MIN * MIN) } },
        { status: 'RUNNING', startedAt: { lt: new Date(now - (env.DEPLOY_TIMEOUT_MIN + RUNNING_MARGIN_MIN) * MIN) } },
      ],
    },
    orderBy: { queuedAt: 'asc' },
    take: 100,
    select: deploySelect,
  });
  return rows.map((d) => toStuck(d, now));
}

/** Targets locked by a deploy that has finished or no longer exists. */
async function staleLocks() {
  const locked = await prisma.target.findMany({
    where: { activeDeploymentId: { not: null } },
    select: {
      id: true,
      name: true,
      activeDeploymentId: true,
      project: { select: { name: true, organizationId: true, organization: { select: { name: true } } } },
    },
  });
  if (!locked.length) return [];
  const open = new Set(
    (
      await prisma.deployment.findMany({
        where: { id: { in: locked.map((t) => t.activeDeploymentId) }, status: { in: OPEN } },
        select: { id: true },
      })
    ).map((d) => d.id),
  );
  return locked
    .filter((t) => !open.has(t.activeDeploymentId))
    .map((t) => ({
      targetId: t.id,
      targetName: t.name,
      deploymentId: t.activeDeploymentId,
      projectName: t.project.name,
      organizationId: t.project.organizationId ?? null,
      organizationName: t.project.organization?.name ?? null,
    }));
}

async function queueSummary(queue) {
  const counts = await queue.getJobCounts('waiting', 'prioritized', 'active', 'delayed', 'failed', 'completed');
  const [oldest] = await queue.getJobs(['waiting', 'prioritized'], 0, 0, true);
  return { counts, oldestWaitingSec: oldest ? Math.round((Date.now() - oldest.timestamp) / 1000) : null };
}

/** Queue, workers, schedules, stuck deploys and stale locks, for the Operations tab. */
async function operations() {
  const now = Date.now();
  const [deploys, maintenance, workers, failedJobs, schedules, stuck, locks] = await Promise.all([
    queueSummary(deployQueue),
    queueSummary(maintenanceQueue),
    heartbeat.list(),
    deployQueue.getJobs(['failed'], 0, 19, false),
    maintenanceQueue.getJobSchedulers(0, 20, true),
    stuckDeployments(now),
    staleLocks(),
  ]);
  return {
    queues: { deploys, maintenance },
    workers,
    failedJobs: failedJobs.map((j) => ({
      id: j.id,
      deploymentId: j.data?.deploymentId ?? null,
      failedReason: j.failedReason ? String(j.failedReason).slice(0, 300) : null,
      finishedAt: j.finishedOn ? new Date(j.finishedOn).toISOString() : null,
    })),
    schedules: schedules.map((sch) => ({
      name: sch.name ?? sch.key,
      pattern: sch.pattern,
      next: sch.next ? new Date(sch.next).toISOString() : null,
    })),
    stuckDeployments: stuck,
    staleLocks: locks,
    thresholds: { queuedStuckMin: QUEUED_STUCK_MIN, runningStuckMin: env.DEPLOY_TIMEOUT_MIN + RUNNING_MARGIN_MIN },
  };
}

/**
 * Stops a deploy for platform staff. A queued one is cancelled. A running one is asked to stop
 * (the worker checks for that); with force, it is marked FAILED at once and its target unlocked,
 * for a deploy whose worker is gone.
 */
async function cancelDeployment(id, { reason, force = false }, actor, ip) {
  const d = await prisma.deployment.findUnique({ where: { id }, select: deploySelect });
  if (!d) throw new NotFound('Deployment');
  const organizationId = d.target?.project?.organizationId ?? null;
  const projectId = d.target?.projectId;
  const record = (action, details = {}) =>
    recordAction(actor, ip, { action, entity: 'deployment', entityId: id, organizationId, reason, details: { number: d.number, ...details } });

  if (d.status === 'QUEUED' && (await deploymentModel.cancelIfQueued(id))) {
    await targetModel.releaseLock(id);
    await deployQueue.remove(id).catch(() => {});
    await publishStatus({ id, status: 'CANCELLED', finishedAt: new Date(), projectId, targetId: d.targetId });
    await record('platform.deploy_cancelled');
    return { status: 'CANCELLED' };
  }

  const fresh = await prisma.deployment.findUnique({ where: { id }, select: { status: true } });
  if (!OPEN.includes(fresh.status)) {
    throw new BusinessRuleError('NOT_CANCELLABLE', `This deploy has already finished (${fresh.status})`);
  }

  await redis.set(cancelKey(id), actor.id, 'EX', 3600);
  if (!force) {
    await record('platform.deploy_cancel_requested');
    return { status: 'CANCELLING' };
  }

  const finishedAt = new Date();
  const { count } = await prisma.deployment.updateMany({
    where: { id, status: { in: OPEN } },
    data: { status: 'FAILED', error: 'STOPPED_BY_PLATFORM', finishedAt },
  });
  if (!count) throw new BusinessRuleError('NOT_CANCELLABLE', 'This deploy finished while you were stopping it');
  await targetModel.releaseLock(id);
  if (projectId) await slots.release(projectId, id);
  await deployQueue.remove(id).catch(() => {});
  await publishStatus({ id, status: 'FAILED', finishedAt, projectId, targetId: d.targetId });
  await record('platform.deploy_force_failed', { was: fresh.status });
  return { status: 'FAILED' };
}

/** Frees a target whose lock points at a deploy that is no longer queued or running. */
async function releaseTargetLock(targetId, { reason }, actor, ip) {
  const target = await prisma.target.findUnique({
    where: { id: targetId },
    select: { id: true, name: true, activeDeploymentId: true, project: { select: { organizationId: true } } },
  });
  if (!target) throw new NotFound('Target');
  if (!target.activeDeploymentId) throw new BusinessRuleError('NOT_LOCKED', 'This target is not locked');

  const holder = await prisma.deployment.findUnique({ where: { id: target.activeDeploymentId }, select: { status: true } });
  if (holder && OPEN.includes(holder.status)) {
    throw new BusinessRuleError('LOCK_IN_USE', `The deploy holding this lock is still ${holder.status.toLowerCase()}. Stop that deploy instead.`);
  }

  const { count } = await prisma.target.updateMany({
    where: { id: targetId, activeDeploymentId: target.activeDeploymentId },
    data: { activeDeploymentId: null },
  });
  await recordAction(actor, ip, {
    action: 'platform.target_lock_released',
    entity: 'target',
    entityId: targetId,
    organizationId: target.project?.organizationId ?? null,
    reason,
    details: { target: target.name, deploymentId: target.activeDeploymentId, deploymentStatus: holder?.status ?? 'missing' },
  });
  return { released: count === 1 };
}

// ---- Extended health (platform only; the public /health stays small)

async function folderSize(dir) {
  let total = 0;
  let files = 0;
  try {
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      total += (await fs.promises.stat(path.join(dir, entry.name))).size;
      files += 1;
    }
  } catch {
    return null;
  }
  return { bytes: total, files };
}

async function diskCheck() {
  try {
    const st = await fs.promises.statfs(process.cwd());
    const total = st.blocks * st.bsize;
    const free = st.bavail * st.bsize;
    const freePct = total ? Math.round((free / total) * 100) : null;
    return { status: freePct !== null && freePct < 10 ? 'warn' : 'up', freeBytes: free, totalBytes: total, freePct };
  } catch (err) {
    return { status: 'unknown', error: err.message };
  }
}

function backupCheck(verify) {
  const backups = listAvailableBackups();
  const latest = backups[0] ?? null;
  const ageHours = latest ? Math.round(((Date.now() - new Date(latest.createdAt)) / (60 * MIN)) * 10) / 10 : null;
  const scheduled = env.BACKUP_SCHEDULE !== 'off';
  let status = 'up';
  if (!latest) status = scheduled ? 'warn' : 'unconfigured';
  else if (scheduled && ageHours > 26) status = 'warn';
  if (verify && verify.filename === latest?.filename && !verify.ok) status = 'down';
  return { status, count: backups.length, latest: latest?.filename ?? null, ageHours, schedule: env.BACKUP_SCHEDULE, keep: env.BACKUP_KEEP, lastVerify: verify };
}

async function extendedHealth() {
  const [workers, smtp, disk, logs, verify] = await Promise.all([
    heartbeat.list(),
    checkSmtp(),
    diskCheck(),
    folderSize(path.resolve('logs')),
    lastVerify(),
  ]);
  return {
    worker: { status: workers.length ? 'up' : 'down', count: workers.length },
    smtp,
    disk,
    logs: logs ? { status: 'up', ...logs } : { status: 'unknown' },
    backups: backupCheck(verify),
  };
}

async function verifyBackupFile(filename, actor, ip) {
  if (!listAvailableBackups().some((b) => b.filename === filename)) throw new NotFound('Backup');
  const result = await verifyAndRemember(filename);
  await recordAction(actor, ip, {
    action: 'platform.backup_verified',
    entity: 'system',
    entityId: 'database',
    details: { filename, ok: result.ok, ...(result.error && { error: result.error }) },
  });
  return result;
}

/**
 * Things platform staff should look at, most serious first:
 * no worker, stuck deploys, stale locks, backups, trials ending, suspended workspaces.
 */
async function attention() {
  const now = new Date();
  const soon = new Date(now.getTime() + 3 * 24 * 60 * MIN);
  const [workers, stuck, locks, verify, trialsEnding, trialsExpired, suspended, openSupport] = await Promise.all([
    heartbeat.list(),
    stuckDeployments(now.getTime()),
    staleLocks(),
    lastVerify(),
    prisma.organization.count({ where: { plan: 'TRIAL', isActive: true, trialEndsAt: { gt: now, lte: soon } } }),
    prisma.organization.count({ where: { plan: 'TRIAL', isActive: true, trialEndsAt: { lte: now } } }),
    prisma.organization.count({ where: { isActive: false } }),
    prisma.supportMessage.count({ where: { status: 'OPEN' } }),
  ]);
  const backups = backupCheck(verify);
  const items = [];
  const add = (severity, kind, message, tab) => items.push({ severity, kind, message, tab });

  if (!workers.length) add('critical', 'no_worker', 'No deploy worker has reported in the last 45 seconds. Deploys will wait in the queue.', 'operations');
  if (stuck.length) add('critical', 'stuck_deploys', `${stuck.length} deploy${stuck.length === 1 ? ' looks' : 's look'} stuck.`, 'operations');
  if (backups.status === 'down') add('critical', 'backup_failed_check', `The latest backup (${backups.latest}) failed its integrity check.`, 'system');
  if (locks.length) add('warning', 'stale_locks', `${locks.length} target${locks.length === 1 ? ' is' : 's are'} locked by a finished deploy.`, 'operations');
  if (backups.status === 'warn') {
    add('warning', 'backup_stale', backups.latest ? `The newest backup is ${backups.ageHours} hours old.` : 'There are no backups yet.', 'system');
  }
  if (openSupport) add('warning', 'support_open', `${openSupport} support message${openSupport === 1 ? ' is' : 's are'} waiting for an answer.`, 'support');
  if (trialsEnding) add('info', 'trials_ending', `${trialsEnding} trial${trialsEnding === 1 ? ' ends' : 's end'} in the next 3 days.`, 'workspaces');
  if (trialsExpired) add('info', 'trials_expired', `${trialsExpired} workspace${trialsExpired === 1 ? ' is' : 's are'} on Free limits after the trial ended.`, 'workspaces');
  if (suspended) add('info', 'suspended', `${suspended} workspace${suspended === 1 ? ' is' : 's are'} suspended.`, 'workspaces');
  return items;
}

module.exports = { attention, operations, stuckDeployments, staleLocks, cancelDeployment, releaseTargetLock, extendedHealth, verifyBackupFile };
