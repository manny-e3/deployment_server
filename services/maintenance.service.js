// Jobs on the worker's "maintenance" queue: nightly log clean-up, usage snapshots and backups,
// and platform email broadcasts.
const audit = require('./audit.service');
const { createDatabaseBackup, verifyBackup } = require('./backup.service');
const { purgeOldLogs, purgeWorkspaceLogs, purgeOldVisits } = require('./retention.service');
const { snapshotAll } = require('./usage.service');
const broadcastService = require('./broadcast.service');
const billingService = require('./billing.service');
const { env } = require('../utils/env');
const { redis } = require('../utils/redis');
const { logger } = require('../utils/logger');

const LAST_VERIFY_KEY = 'backup:last-verify';

const system = (action, details) =>
  audit.record({ action, entity: 'system', entityId: 'database', actorType: 'SYSTEM', isPlatformAction: true, organizationId: null, details });

/** Checks a backup and remembers the result for the platform console. */
async function verifyAndRemember(filename) {
  const result = await verifyBackup(filename);
  await redis.set(LAST_VERIFY_KEY, JSON.stringify(result));
  return result;
}

const lastVerify = async () => JSON.parse((await redis.get(LAST_VERIFY_KEY)) ?? 'null');

async function scheduledBackup() {
  try {
    const backup = await createDatabaseBackup();
    const check = await verifyAndRemember(backup.filename);
    await system(check.ok ? 'system.backup_created' : 'system.backup_unverified', {
      filename: backup.filename,
      size: backup.sizeFormatted,
      verified: check.ok,
      ...(check.error && { error: check.error }),
    });
    if (!check.ok) logger.error({ check }, 'scheduled backup failed its integrity check');
    return { filename: backup.filename, verified: check.ok };
  } catch (err) {
    await system('system.backup_failed', { error: err.message });
    throw err;
  }
}

async function run(job) {
  switch (job.name) {
    case 'log-retention':
      return {
        deleted: await purgeOldLogs(env.LOG_RETENTION_DAYS),
        deletedForWorkspaces: await purgeWorkspaceLogs(env.LOG_RETENTION_DAYS),
        websiteVisitsDeleted: await purgeOldVisits(env.ANALYTICS_RETENTION_DAYS),
      };
    case 'usage-snapshot':
      // Also daily: workspaces whose paid period is over move to Free.
      return { ...(await snapshotAll()), ...(await billingService.expireLapsed()) };
    case 'db-backup':
      return scheduledBackup();
    case 'broadcast-send':
      return broadcastService.send(job.data.broadcastId);
    default:
      return null;
  }
}

module.exports = { run, scheduledBackup, verifyAndRemember, lastVerify };
