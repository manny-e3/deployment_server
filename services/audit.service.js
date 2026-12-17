const prisma = require('../models/prisma');
const auditLogModel = require('../models/auditLog.model');
const { logger } = require('../utils/logger');

/**
 * Writes one audit entry, e.g.
 * record({ userId, action: 'user.created', entity: 'user', entityId, details, ip }).
 *
 * organizationId is the workspace the entry belongs to. Left out, it is the acting user's
 * workspace. Platform actions pass the workspace they acted on, so the workspace's own history
 * shows them. actorType defaults to USER, or SYSTEM when there is no user.
 *
 * A failed write is logged as an error but never undoes the action it describes.
 */
async function record({
  userId = null,
  action,
  entity,
  entityId = null,
  details,
  ip = null,
  organizationId,
  actorType,
  isPlatformAction = false,
}) {
  try {
    let orgId = organizationId;
    if (orgId === undefined) {
      orgId = userId
        ? ((await prisma.user.findUnique({ where: { id: userId }, select: { organizationId: true } }))?.organizationId ?? null)
        : null;
    }
    await auditLogModel.create({
      userId,
      action,
      entity,
      entityId,
      details,
      ip,
      organizationId: orgId,
      actorType: actorType ?? (userId ? 'USER' : 'SYSTEM'),
      isPlatformAction,
    });
  } catch (err) {
    logger.error({ err, action, entity, entityId }, 'audit write failed');
  }
}

/** The actor part of an entry for a request's req.user (a person or an API token). */
const actorOf = (user) => ({
  userId: user?.id ?? null,
  organizationId: user ? (user.organizationId ?? null) : undefined,
  actorType: user?.apiToken ? 'API_TOKEN' : user ? 'USER' : 'SYSTEM',
});

/** A platform staff action: needs the reason, filed under the workspace it touched (if any). */
function recordPlatformAction(actor, ip, { action, entity, entityId, organizationId = null, reason, details }) {
  return record({
    userId: actor.id,
    actorType: 'USER',
    isPlatformAction: true,
    organizationId,
    action,
    entity,
    entityId,
    details: { ...details, ...(reason && { reason }) },
    ip,
  });
}

module.exports = { record, actorOf, recordPlatformAction };
