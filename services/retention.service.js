// Nightly clean-up: deploy log lines older than LOG_RETENTION_DAYS are deleted, or sooner for
// workspaces whose admins chose a shorter retention.
// Website analytics visits (with their IP addresses and page views) older than
// ANALYTICS_RETENTION_DAYS are deleted too.
// Deployment records and the audit log are kept forever.
const { Prisma } = require('@prisma/client');
const prisma = require('../models/prisma');
const { logger } = require('../utils/logger');

const BATCH = 5000;

/** Deletes old log lines in batches, so the table is never locked for long. Returns the count. */
async function purgeOldLogs(days, now = new Date()) {
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  let total = 0;
  for (;;) {
    const deleted = await prisma.$executeRaw`
      DELETE FROM \`DeploymentLog\` WHERE createdAt < ${cutoff} LIMIT ${BATCH}`;
    total += deleted;
    if (deleted < BATCH) break;
  }
  logger.info({ deleted: total, olderThan: cutoff.toISOString() }, 'old deploy logs deleted');
  return total;
}

/** Workspaces that keep deploy logs for less time than the server does. Returns lines deleted. */
async function purgeWorkspaceLogs(serverDays, now = new Date()) {
  const { resolve } = require('../utils/workspaceSettings');
  const orgs = await prisma.organization.findMany({ where: { settings: { not: Prisma.DbNull } }, select: { id: true, settings: true } });
  let total = 0;
  for (const org of orgs) {
    const days = resolve(org.settings).logRetentionDays;
    if (days === null || days >= serverDays) continue;
    const cutoff = new Date(now.getTime() - days * 86_400_000);
    for (;;) {
      const deleted = await prisma.$executeRaw`
        DELETE FROM \`DeploymentLog\` WHERE id IN (
          SELECT id FROM (
            SELECT dl.id FROM \`DeploymentLog\` dl
            JOIN \`Deployment\` d ON d.id = dl.deploymentId
            JOIN \`Target\` t ON t.id = d.targetId
            JOIN \`Project\` p ON p.id = t.projectId
            WHERE p.organizationId = ${org.id} AND dl.createdAt < ${cutoff}
            LIMIT ${BATCH}
          ) AS old
        )`;
      total += deleted;
      if (deleted < BATCH) break;
    }
  }
  if (total) logger.info({ deleted: total }, 'deploy logs deleted for workspaces with shorter retention');
  return total;
}

/** Deletes website visits (and, by cascade, their page views) started before the cutoff. */
async function purgeOldVisits(days, now = new Date()) {
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  let total = 0;
  for (;;) {
    const deleted = await prisma.$executeRaw`
      DELETE FROM \`AnalyticsSession\` WHERE startedAt < ${cutoff} LIMIT ${BATCH}`;
    total += deleted;
    if (deleted < BATCH) break;
  }
  if (total) logger.info({ deleted: total, olderThan: cutoff.toISOString() }, 'old website visits deleted');
  return total;
}

module.exports = { purgeOldLogs, purgeWorkspaceLogs, purgeOldVisits };
