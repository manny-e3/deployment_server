// Banners from the platform team, shown in the app to everyone or to chosen workspaces or plans
// between startsAt and endsAt (e.g. "maintenance on Saturday 02:00-04:00 UTC").
const { Prisma } = require('@prisma/client');
const prisma = require('../models/prisma');
const { NotFound, ValidationError } = require('../utils/errors');
const { effectivePlan } = require('../utils/plans');
const { recordPlatformAction } = require('./audit.service');

const authorSelect = { select: { id: true, name: true, email: true } };

/** Checks an audience and returns it cleaned: workspace ids that exist, or plan names. */
async function cleanAudience(audienceType, audience) {
  if (audienceType === 'ALL') return Prisma.DbNull;
  const list = [...new Set(audience ?? [])];
  if (!list.length) throw new ValidationError([{ field: 'body.audience', message: 'pick at least one' }]);
  if (audienceType === 'WORKSPACES') {
    const found = await prisma.organization.count({ where: { id: { in: list } } });
    if (found !== list.length) throw new ValidationError([{ field: 'body.audience', message: 'contains an unknown workspace' }]);
  }
  return list;
}

/** Whether a workspace is in an audience. Without a workspace, only "everyone" applies. */
function inAudience({ audienceType, audience }, org) {
  if (audienceType === 'ALL') return true;
  if (!org) return false;
  const list = Array.isArray(audience) ? audience : [];
  if (audienceType === 'WORKSPACES') return list.includes(org.id);
  if (audienceType === 'PLANS') return list.includes(effectivePlan(org).plan);
  return false;
}

const activeWhere = (now = new Date()) => ({
  archivedAt: null,
  startsAt: { lte: now },
  OR: [{ endsAt: null }, { endsAt: { gt: now } }],
});

const SEVERITY_ORDER = { CRITICAL: 0, WARNING: 1, INFO: 2 };

/** The banners a signed-in person should see now (not dismissed), most severe first. */
async function forUser(user) {
  const [items, org] = await Promise.all([
    prisma.announcement.findMany({
      where: { ...activeWhere(), dismissals: { none: { userId: user.id } } },
      orderBy: { startsAt: 'desc' },
      take: 50,
    }),
    user.organizationId
      ? prisma.organization.findUnique({ where: { id: user.organizationId }, select: { id: true, plan: true, trialEndsAt: true } })
      : null,
  ]);
  return items
    .filter((a) => inAudience(a, org))
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    .slice(0, 5)
    .map(({ id, title, body, severity, dismissible, startsAt, endsAt }) => ({ id, title, body, severity, dismissible, startsAt, endsAt }));
}

async function dismiss(id, user) {
  const a = await prisma.announcement.findUnique({ where: { id }, select: { id: true, dismissible: true } });
  if (!a) throw new NotFound('Announcement');
  if (!a.dismissible) throw new ValidationError([{ field: 'params.id', message: 'this announcement cannot be dismissed' }]);
  await prisma.announcementDismissal.upsert({
    where: { announcementId_userId: { announcementId: id, userId: user.id } },
    create: { announcementId: id, userId: user.id },
    update: {},
  });
  return { ok: true };
}

// ---- Platform console

function statusOf(a, now = new Date()) {
  if (a.archivedAt) return 'archived';
  if (a.startsAt > now) return 'scheduled';
  if (a.endsAt && a.endsAt <= now) return 'ended';
  return 'live';
}

async function list({ status, page, pageSize }) {
  const now = new Date();
  const where = {
    live: activeWhere(now),
    scheduled: { archivedAt: null, startsAt: { gt: now } },
    ended: { archivedAt: null, endsAt: { lte: now } },
    archived: { archivedAt: { not: null } },
  }[status] ?? {};
  const [total, rows] = await Promise.all([
    prisma.announcement.count({ where }),
    prisma.announcement.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: { createdBy: authorSelect, _count: { select: { dismissals: true } } },
    }),
  ]);
  const items = rows.map(({ _count, ...a }) => ({ ...a, status: statusOf(a, now), dismissals: _count.dismissals }));
  return { items, page, pageSize, total };
}

function checkWindow(startsAt, endsAt) {
  if (endsAt && startsAt && endsAt <= startsAt) {
    throw new ValidationError([{ field: 'body.endsAt', message: 'must be after the start' }]);
  }
}

async function create({ reason, audienceType = 'ALL', audience, startsAt, ...fields }, actor, ip) {
  const start = startsAt ?? new Date();
  checkWindow(start, fields.endsAt);
  const created = await prisma.announcement.create({
    data: { ...fields, startsAt: start, audienceType, audience: await cleanAudience(audienceType, audience), createdById: actor.id },
  });
  await recordPlatformAction(actor, ip, {
    action: 'platform.announcement_created',
    entity: 'announcement',
    entityId: created.id,
    reason,
    details: { title: created.title, severity: created.severity, audienceType, startsAt: created.startsAt, endsAt: created.endsAt },
  });
  return { ...created, status: statusOf(created) };
}

async function update(id, { reason, audienceType, audience, ...fields }, actor, ip) {
  const existing = await prisma.announcement.findUnique({ where: { id } });
  if (!existing) throw new NotFound('Announcement');
  if (existing.archivedAt) throw new ValidationError([{ field: 'params.id', message: 'archived announcements cannot be edited' }]);

  const data = { ...fields };
  if (audienceType !== undefined) {
    data.audienceType = audienceType;
    data.audience = await cleanAudience(audienceType, audience);
  }
  checkWindow(data.startsAt ?? existing.startsAt, data.endsAt === undefined ? existing.endsAt : data.endsAt);
  const updated = await prisma.announcement.update({ where: { id }, data });
  await recordPlatformAction(actor, ip, {
    action: 'platform.announcement_updated',
    entity: 'announcement',
    entityId: id,
    reason,
    details: { title: updated.title, changed: Object.keys(data) },
  });
  return { ...updated, status: statusOf(updated) };
}

async function archive(id, { reason }, actor, ip) {
  const existing = await prisma.announcement.findUnique({ where: { id } });
  if (!existing) throw new NotFound('Announcement');
  if (existing.archivedAt) return { ...existing, status: 'archived' };
  const updated = await prisma.announcement.update({ where: { id }, data: { archivedAt: new Date() } });
  await recordPlatformAction(actor, ip, {
    action: 'platform.announcement_archived',
    entity: 'announcement',
    entityId: id,
    reason,
    details: { title: existing.title },
  });
  return { ...updated, status: 'archived' };
}

module.exports = { forUser, dismiss, list, create, update, archive, inAudience, cleanAudience };
