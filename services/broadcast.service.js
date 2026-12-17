// Email from the platform team to the admins of every workspace, or of chosen workspaces or plans.
// The console creates a broadcast; the worker sends it (maintenance job "broadcast-send"), one
// email per admin, and records how many went out. Recipient addresses are not stored.
const { Prisma } = require('@prisma/client');
const prisma = require('../models/prisma');
const emailService = require('./email.service');
const { recordPlatformAction } = require('./audit.service');
const { cleanAudience, inAudience } = require('./announcement.service');
const { NotFound, ValidationError } = require('../utils/errors');
const { logger } = require('../utils/logger');

const MAX_RECIPIENTS = 5000;

/** Active, verified admins of active workspaces in the audience. */
async function recipientsFor(audienceType, audience) {
  const orgs = await prisma.organization.findMany({
    where: {
      isActive: true,
      ...(audienceType === 'WORKSPACES' && { id: { in: Array.isArray(audience) ? audience : [] } }),
    },
    select: { id: true, name: true, plan: true, trialEndsAt: true },
  });
  const chosen = orgs.filter((o) => inAudience({ audienceType, audience }, o));
  const names = new Map(chosen.map((o) => [o.id, o.name]));
  const admins = await prisma.user.findMany({
    where: { organizationId: { in: [...names.keys()] }, role: 'ADMIN', isActive: true, isEmailVerified: true },
    select: { id: true, name: true, email: true, organizationId: true },
    orderBy: { createdAt: 'asc' },
  });
  return { workspaces: chosen.length, admins: admins.map((a) => ({ ...a, organizationName: names.get(a.organizationId) })) };
}

/** How many workspaces and admins a broadcast would reach, without sending anything. */
async function preview({ audienceType, audience }) {
  const clean = await cleanAudience(audienceType, audience);
  const { workspaces, admins } = await recipientsFor(audienceType, clean === Prisma.DbNull ? null : clean);
  return { workspaces, recipients: admins.length, max: MAX_RECIPIENTS };
}

async function list({ page, pageSize }) {
  const [total, items] = await Promise.all([
    prisma.broadcast.count(),
    prisma.broadcast.findMany({
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: { createdBy: { select: { id: true, name: true, email: true } } },
    }),
  ]);
  return { items, page, pageSize, total };
}

/** Saves a broadcast and queues it for the worker. enqueue is swappable for tests. */
async function create({ subject, body, audienceType = 'ALL', audience, reason }, actor, ip, enqueue = defaultEnqueue) {
  const clean = await cleanAudience(audienceType, audience);
  const { recipients } = await preview({ audienceType, audience });
  if (recipients === 0) throw new ValidationError([{ field: 'body.audience', message: 'no workspace admins to send to' }]);
  if (recipients > MAX_RECIPIENTS) {
    throw new ValidationError([{ field: 'body.audience', message: `reaches ${recipients} people; the most is ${MAX_RECIPIENTS}` }]);
  }
  const broadcast = await prisma.broadcast.create({
    data: { subject, body, audienceType, audience: clean, recipients, createdById: actor.id },
  });
  await recordPlatformAction(actor, ip, {
    action: 'platform.broadcast_created',
    entity: 'broadcast',
    entityId: broadcast.id,
    reason,
    details: { subject, audienceType, recipients },
  });
  try {
    await enqueue(broadcast.id);
  } catch (err) {
    logger.error({ err, broadcastId: broadcast.id }, 'queueing a broadcast failed');
    await prisma.broadcast.update({
      where: { id: broadcast.id },
      data: { status: 'FAILED', error: 'Could not queue the broadcast. Is Redis up?', finishedAt: new Date() },
    });
    throw err;
  }
  return broadcast;
}

function defaultEnqueue(broadcastId) {
  const { maintenanceQueue } = require('../utils/queue');
  return maintenanceQueue.add(
    'broadcast-send',
    { broadcastId },
    { jobId: `broadcast-${broadcastId}`, attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
  );
}

/**
 * Sends a queued broadcast (worker). Only a QUEUED broadcast is sent, and it is claimed first,
 * so a duplicate job can never send it twice.
 */
async function send(broadcastId) {
  const claimed = await prisma.broadcast.updateMany({ where: { id: broadcastId, status: 'QUEUED' }, data: { status: 'SENDING' } });
  if (claimed.count === 0) {
    logger.warn({ broadcastId }, 'broadcast is not queued, not sending');
    return { skipped: true };
  }
  const b = await prisma.broadcast.findUnique({ where: { id: broadcastId } });
  try {
    const { admins } = await recipientsFor(b.audienceType, b.audience);
    let sent = 0;
    let failed = 0;
    for (const admin of admins.slice(0, MAX_RECIPIENTS)) {
      try {
        await emailService.sendPlatformBroadcastEmail({
          to: admin.email,
          subject: b.subject,
          body: b.body,
          userName: admin.name,
          organizationName: admin.organizationName,
          broadcastId,
        });
        sent += 1;
      } catch {
        failed += 1; // logged by the email service
      }
      if ((sent + failed) % 25 === 0) await prisma.broadcast.update({ where: { id: broadcastId }, data: { sent, failed } });
    }
    const status = sent === 0 && failed > 0 ? 'FAILED' : 'SENT';
    await prisma.broadcast.update({
      where: { id: broadcastId },
      data: {
        status,
        sent,
        failed,
        recipients: admins.length,
        finishedAt: new Date(),
        ...(status === 'FAILED' && { error: 'No email could be sent. Check the SMTP settings on the System tab.' }),
      },
    });
    return { sent, failed };
  } catch (err) {
    await prisma.broadcast.update({
      where: { id: broadcastId },
      data: { status: 'FAILED', error: String(err.message).slice(0, 500), finishedAt: new Date() },
    });
    throw err;
  }
}

async function get(id) {
  const b = await prisma.broadcast.findUnique({ where: { id }, include: { createdBy: { select: { id: true, name: true, email: true } } } });
  if (!b) throw new NotFound('Broadcast');
  return b;
}

module.exports = { preview, list, create, send, get, recipientsFor, MAX_RECIPIENTS };
