// Read-only "view as workspace" for platform support staff.
//
// A SUPPORT or OWNER staff member opens a session with a reason, for 15 minutes to 2 hours; the
// workspace's admins are emailed and it is in the workspace's audit log. The browser tab sends the
// session token in the X-Support-Session header next to the staff member's own sign-in. For those
// requests the staff member acts as a VIEWER of that workspace: viewers can't reach env values,
// SSH keys, webhook URLs or API tokens, and every write is refused.
const crypto = require('node:crypto');
const prisma = require('../models/prisma');
const emailService = require('./email.service');
const { recordPlatformAction } = require('./audit.service');
const { env } = require('../utils/env');
const { logger } = require('../utils/logger');
const { Forbidden, NotFound, Unauthorized } = require('../utils/errors');

const TOKEN_PREFIX = 'dpss_';
const STAFF_ROLES = ['SUPPORT', 'OWNER'];
const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');

const sessionInclude = {
  organization: { select: { id: true, name: true } },
  staff: { select: { id: true, name: true, email: true } },
};

const present = (s, now = new Date()) => ({
  id: s.id,
  organization: s.organization,
  staff: s.staff,
  reason: s.reason,
  startedAt: s.startedAt,
  expiresAt: s.expiresAt,
  endedAt: s.endedAt,
  active: !s.endedAt && s.expiresAt > now,
});

async function start(organizationId, { reason, minutes = 60 }, actor, ip) {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { id: true, name: true } });
  if (!org) throw new NotFound('Organization');

  // One open session per staff member: opening another ends the previous one.
  await prisma.supportSession.updateMany({ where: { staffId: actor.id, endedAt: null }, data: { endedAt: new Date() } });

  const token = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
  const session = await prisma.supportSession.create({
    data: { staffId: actor.id, organizationId, reason, tokenHash: hash(token), expiresAt: new Date(Date.now() + minutes * 60_000) },
    include: sessionInclude,
  });
  await recordPlatformAction(actor, ip, {
    action: 'platform.support_session_started',
    entity: 'support_session',
    entityId: session.id,
    organizationId,
    reason,
    details: { minutes, expiresAt: session.expiresAt },
  });

  const admins = await prisma.user.findMany({
    where: { organizationId, role: 'ADMIN', isActive: true },
    select: { name: true, email: true },
  });
  for (const admin of admins) {
    emailService
      .sendSupportAccessEmail({
        to: admin.email,
        userName: admin.name,
        organizationName: org.name,
        staffName: actor.name || 'A support engineer',
        reason,
        expiresAt: session.expiresAt,
      })
      .catch(() => logger.warn({ sessionId: session.id }, 'support access email not sent'));
  }
  return { session: present(session), token };
}

/**
 * For authenticate: turns the signed-in staff member into a read-only viewer of the session's
 * workspace. Throws SUPPORT_SESSION_ENDED (401) when the token is unknown, someone else's,
 * ended or expired, or the person no longer has the platform role or 2FA it needs.
 */
async function applyToUser(user, token) {
  const ended = () => new Unauthorized('This support session has ended', 'SUPPORT_SESSION_ENDED');
  if (typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX) || token.length > 100) throw ended();
  if (!STAFF_ROLES.includes(user.platformRole)) throw ended();
  if (env.PLATFORM_REQUIRE_MFA && !user.mfaEnabled) throw ended();

  const session = await prisma.supportSession.findUnique({ where: { tokenHash: hash(token) }, include: sessionInclude });
  if (!session || session.staffId !== user.id || session.endedAt || session.expiresAt <= new Date()) throw ended();

  return {
    ...user,
    organizationId: session.organizationId,
    role: 'VIEWER',
    isSuperAdmin: false,
    platformRole: null,
    supportSession: {
      id: session.id,
      organizationId: session.organizationId,
      organizationName: session.organization.name,
      reason: session.reason,
      expiresAt: session.expiresAt,
      staffPlatformRole: user.platformRole,
    },
  };
}

// While viewing, only reads are allowed, plus ending the session and signing out.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const WRITE_ALLOWED = new Set(['/api/v1/support-session/end', '/api/v1/auth/logout']);

function assertReadOnly(req) {
  if (SAFE_METHODS.has(req.method)) return;
  const path = (req.originalUrl || '').split('?')[0];
  if (WRITE_ALLOWED.has(path)) return;
  throw new Forbidden('Support sessions are read-only', 'SUPPORT_SESSION_READ_ONLY');
}

async function end(id, actor, ip) {
  const session = await prisma.supportSession.findUnique({ where: { id }, include: sessionInclude });
  if (!session) throw new NotFound('Support session');
  // Staff end their own; only platform owners end someone else's.
  if (session.staffId !== actor.id && actor.platformRole !== 'OWNER') {
    throw new Forbidden('Only the staff member or a platform owner can end this session', 'NOT_YOUR_SESSION');
  }
  if (session.endedAt || session.expiresAt <= new Date()) return present(session);
  const updated = await prisma.supportSession.update({ where: { id }, data: { endedAt: new Date() }, include: sessionInclude });
  await recordPlatformAction(actor, ip, {
    action: 'platform.support_session_ended',
    entity: 'support_session',
    entityId: id,
    organizationId: session.organizationId,
    details: { endedBy: actor.id === session.staffId ? 'staff' : 'owner' },
  });
  return present(updated);
}

async function list({ organizationId, staffId, active, page, pageSize }) {
  const now = new Date();
  const where = {
    ...(organizationId && { organizationId }),
    ...(staffId && { staffId }),
    ...(active === false && { OR: [{ endedAt: { not: null } }, { expiresAt: { lte: now } }] }),
    ...(active === true && { endedAt: null, expiresAt: { gt: now } }),
  };
  const [total, rows] = await Promise.all([
    prisma.supportSession.count({ where }),
    prisma.supportSession.findMany({ where, orderBy: { startedAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize, include: sessionInclude }),
  ]);
  return { items: rows.map((r) => present(r, now)), page, pageSize, total };
}

module.exports = { start, applyToUser, assertReadOnly, end, list, TOKEN_PREFIX };
