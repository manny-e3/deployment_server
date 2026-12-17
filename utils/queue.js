const { Queue } = require('bullmq');
const { createRedisConnection } = require('./redis');

const DEPLOY_QUEUE = 'deploys';
const MAINTENANCE_QUEUE = 'maintenance';

// BullMQ does not close a connection it was given, so keep them to close on shutdown.
const queueConnection = createRedisConnection('queue');
const deployQueue = new Queue(DEPLOY_QUEUE, { connection: queueConnection });
const maintenanceQueue = new Queue(MAINTENANCE_QUEUE, { connection: queueConnection });

/**
 * Queues one deploy. jobId = deployment id, so it can never be queued twice, and attempts: 1,
 * because a failed deploy is never retried automatically.
 */
const enqueueDeploy = (deploymentId) =>
  deployQueue.add(
    'deploy',
    { deploymentId },
    { jobId: deploymentId, attempts: 1, removeOnComplete: 1000, removeOnFail: 1000 },
  );

/**
 * Schedules the maintenance jobs (safe to call on every start), all in UTC:
 * log clean-up 03:00, usage snapshot 00:15, database backup per BACKUP_SCHEDULE ("off" = none).
 */
async function scheduleMaintenance(backupSchedule = 'off') {
  const opts = { removeOnComplete: 30, removeOnFail: 30 };
  const upsert = (name, pattern) => maintenanceQueue.upsertJobScheduler(name, { pattern, tz: 'UTC' }, { name, opts });
  await upsert('log-retention', '0 3 * * *');
  await upsert('usage-snapshot', '15 0 * * *');
  if (backupSchedule && backupSchedule !== 'off') await upsert('db-backup', backupSchedule);
  else await maintenanceQueue.removeJobScheduler('db-backup');
}

module.exports = {
  DEPLOY_QUEUE,
  MAINTENANCE_QUEUE,
  deployQueue,
  maintenanceQueue,
  queueConnection,
  enqueueDeploy,
  scheduleMaintenance,
};
