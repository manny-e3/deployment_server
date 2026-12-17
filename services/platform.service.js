// Platform console: oversight and control across every workspace.
//
// Platform staff see workspaces, people, deployments and history, but never secrets: no env var
// values, SSH keys, webhook URLs, API token values or invite links leave this service.
// Every change needs a reason and is written to the audit log as a platform action, filed under
// the workspace it touched so that workspace's own history shows it too.
const { Prisma } = require('@prisma/client');
const prisma = require('../models/prisma');
const audit = require('./audit.service');
const authService = require('./auth.service');
const mfaService = require('./mfa.service');
const planService = require('./plan.service');
const planCatalog = require('./planCatalog.service');
const authCache = require('../utils/authCache');
const { getHealth } = require('./health.service');
const { createDatabaseBackup, listAvailableBackups } = require('./backup.service');
const { NotFound, BadRequest, Conflict, BusinessRuleError } = require('../utils/errors');
const { logger } = require('../utils/logger');

const DAY_MS = 24 * 60 * 60 * 1000;

/** Writes a platform action to the audit log. */
const recordAction = audit.recordPlatformAction;

const paged = async (model, { where, page, pageSize, ...rest }) => {
  const [total, items] = await Promise.all([
    prisma[model].count({ where }),
    prisma[model].findMany({ where, skip: (page - 1) * pageSize, take: pageSize, ...rest }),
  ]);
  return { items, page, pageSize, total };
};

/** A repository URL without any user:password@ part. */
function safeRepoUrl(url) {
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return String(url ?? '').replace(/\/\/[^/@]*@/, '//');
  }
}

// What platform staff may see of a user (no invite token, password or 2FA secrets).
const userSummary = {
  id: true,
  name: true,
  email: true,
  avatarUrl: true,
  role: true,
  roleTitle: true,
  platformRole: true,
  mfaEnabled: true,
  isActive: true,
  isEmailVerified: true,
  lastLoginAt: true,
  createdAt: true,
  organizationId: true,
  organization: { select: { id: true, name: true, isActive: true } },
};

const deploymentSelect = {
  id: true,
  number: true,
  status: true,
  trigger: true,
  branch: true,
  commitSha: true,
  commitMessage: true,
  exitCode: true,
  error: true,
  queuedAt: true,
  startedAt: true,
  finishedAt: true,
  target: {
    select: {
      id: true,
      name: true,
      project: { select: { id: true, name: true, organization: { select: { id: true, name: true } } } },
      server: { select: { id: true, name: true, host: true } },
    },
  },
  triggeredBy: { select: { id: true, name: true, email: true } },
};

const toDeployment = (d) => ({
  id: d.id,
  number: d.number,
  status: d.status,
  trigger: d.trigger,
  branch: d.branch,
  commitSha: d.commitSha,
  commitMessage: d.commitMessage,
  exitCode: d.exitCode,
  error: d.error,
  queuedAt: d.queuedAt,
  startedAt: d.startedAt,
  finishedAt: d.finishedAt,
  durationSec: d.finishedAt && d.startedAt ? Math.round((new Date(d.finishedAt) - new Date(d.startedAt)) / 1000) : null,
  projectId: d.target?.project?.id ?? null,
  projectName: d.target?.project?.name ?? 'Unknown project',
  organizationId: d.target?.project?.organization?.id ?? null,
  organizationName: d.target?.project?.organization?.name ?? 'No workspace',
  targetId: d.target?.id ?? null,
  targetName: d.target?.name ?? 'Unknown target',
  serverName: d.target?.server?.name ?? null,
  serverHost: d.target?.server?.host ?? null,
  triggeredByName: d.triggeredBy?.name ?? 'System / webhook',
  triggeredByEmail: d.triggeredBy?.email ?? null,
});

const auditInclude = {
  user: { select: { id: true, name: true, email: true } },
  organization: { select: { id: true, name: true } },
};

const toAuditEntry = (l) => ({
  id: l.id.toString(),
  action: l.action,
  entity: l.entity,
  entityId: l.entityId,
  details: l.details,
  ip: l.ip,
  actorType: l.actorType,
  isPlatformAction: l.isPlatformAction,
  createdAt: l.createdAt,
  user: l.user ? { id: l.user.id, name: l.user.name, email: l.user.email } : null,
  organization: l.organization ? { id: l.organization.id, name: l.organization.name } : null,
});

// ---- Overview

async function getOverview() {
  const since = new Date(Date.now() - DAY_MS);
  const [
    totalOrganizations,
    activeOrganizations,
    totalUsers,
    activeUsers,
    totalProjects,
    totalServers,
    totalDeployments,
    runningOrQueuedDeployments,
    deploys24h,
    success24h,
    failed24h,
    recentDeployments,
    recentOrganizations,
  ] = await Promise.all([
    prisma.organization.count(),
    prisma.organization.count({ where: { isActive: true } }),
    prisma.user.count(),
    prisma.user.count({ where: { isActive: true } }),
    prisma.project.count(),
    prisma.server.count(),
    prisma.deployment.count(),
    prisma.deployment.count({ where: { status: { in: ['QUEUED', 'RUNNING'] } } }),
    prisma.deployment.count({ where: { queuedAt: { gte: since } } }),
    prisma.deployment.count({ where: { queuedAt: { gte: since }, status: 'SUCCESS' } }),
    prisma.deployment.count({ where: { queuedAt: { gte: since }, status: 'FAILED' } }),
    prisma.deployment.findMany({ take: 6, orderBy: { queuedAt: 'desc' }, select: deploymentSelect }),
    prisma.organization.findMany({
      take: 5,
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { users: true, projects: true, servers: true } } },
    }),
  ]);

  const finished24h = success24h + failed24h;
  const trends = await overviewTrends();
  return {
    trends,
    metrics: {
      totalOrganizations,
      activeOrganizations,
      suspendedOrganizations: totalOrganizations - activeOrganizations,
      totalUsers,
      activeUsers,
      suspendedUsers: totalUsers - activeUsers,
      totalProjects,
      totalServers,
      totalDeployments,
      runningOrQueuedDeployments,
      deploys24h,
      success24h,
      failed24h,
      // Of the deploys that finished; null when none did.
      successRate24h: finished24h > 0 ? Math.round((success24h / finished24h) * 100) : null,
    },
    recentDeployments: recentDeployments.map(toDeployment),
    recentOrganizations,
  };
}

/** Sign-ups per week (8 weeks), deploys per day (14 days) and active people (7 days). */
async function overviewTrends(now = new Date()) {
  const WEEK_MS = 7 * DAY_MS;
  const since8w = new Date(now.getTime() - 8 * WEEK_MS);
  const since14d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 13 * DAY_MS);
  const [orgs, users, deployRows, activeUsers7d] = await Promise.all([
    prisma.organization.findMany({ where: { createdAt: { gte: since8w } }, select: { createdAt: true } }),
    prisma.user.findMany({ where: { createdAt: { gte: since8w } }, select: { createdAt: true } }),
    prisma.$queryRaw`
      SELECT DATE(queuedAt) AS day, status, COUNT(*) AS n
      FROM Deployment WHERE queuedAt >= ${since14d}
      GROUP BY DATE(queuedAt), status`,
    prisma.user.count({ where: { lastLoginAt: { gte: new Date(now.getTime() - 7 * DAY_MS) } } }),
  ]);

  const weeks = Array.from({ length: 8 }, (_, i) => {
    const start = new Date(now.getTime() - (8 - i) * WEEK_MS);
    return { weekStart: start.toISOString().slice(0, 10), workspaces: 0, people: 0 };
  });
  const weekIndex = (d) => Math.min(7, Math.floor((new Date(d) - since8w) / WEEK_MS));
  for (const o of orgs) weeks[weekIndex(o.createdAt)].workspaces += 1;
  for (const u of users) weeks[weekIndex(u.createdAt)].people += 1;

  const days = Array.from({ length: 14 }, (_, i) => ({
    day: new Date(since14d.getTime() + i * DAY_MS).toISOString().slice(0, 10),
    total: 0,
    success: 0,
    failed: 0,
  }));
  const byDay = new Map(days.map((d) => [d.day, d]));
  for (const r of deployRows) {
    const key = r.day instanceof Date ? r.day.toISOString().slice(0, 10) : String(r.day).slice(0, 10);
    const bucket = byDay.get(key);
    if (!bucket) continue;
    const n = Number(r.n);
    bucket.total += n;
    if (r.status === 'SUCCESS') bucket.success += n;
    if (r.status === 'FAILED') bucket.failed += n;
  }
  return { signupsPerWeek: weeks, deploysPerDay: days, activeUsers7d };
}

// ---- Workspaces

const ORG_SORTS = {
  newest: { createdAt: 'desc' },
  oldest: { createdAt: 'asc' },
  name: { name: 'asc' },
};

async function listOrganizations({ search, status, plan, sort = 'newest', page, pageSize }) {
  const where = {};
  if (plan) where.plan = plan;
  if (status === 'active') where.isActive = true;
  if (status === 'suspended') where.isActive = false;
  if (search) where.OR = [{ name: { contains: search } }, { slug: { contains: search } }];

  return paged('organization', {
    where,
    page,
    pageSize,
    orderBy: ORG_SORTS[sort] ?? ORG_SORTS.newest,
    include: { _count: { select: { users: true, projects: true, servers: true } } },
  });
}

async function getOrganization(id) {
  const org = await prisma.organization.findUnique({
    where: { id },
    include: { _count: { select: { users: true, projects: true, servers: true, apiTokens: true } } },
  });
  if (!org) throw new NotFound('Organization');

  const since30d = new Date(Date.now() - 30 * DAY_MS);
  const inOrg = { target: { project: { organizationId: id } } };
  const [members, projects, servers, recentDeployments, recentAudit, notes, deployCounts, activeApiTokens, channels] =
    await Promise.all([
      prisma.user.findMany({ where: { organizationId: id }, orderBy: { createdAt: 'asc' }, take: 200, select: userSummary }),
      prisma.project.findMany({
        where: { organizationId: id },
        orderBy: { name: 'asc' },
        select: {
          id: true,
          name: true,
          repoUrl: true,
          defaultBranch: true,
          autoDeploy: true,
          createdAt: true,
          _count: { select: { targets: true } },
        },
      }),
      prisma.server.findMany({
        where: { organizationId: id },
        orderBy: { name: 'asc' },
        select: {
          id: true,
          name: true,
          host: true,
          port: true,
          username: true,
          authType: true,
          hostFingerprint: true,
          setupCompletedAt: true,
          lastCheckAt: true,
          lastCheckOk: true,
          createdAt: true,
          _count: { select: { targets: true } },
        },
      }),
      prisma.deployment.findMany({ where: inOrg, take: 20, orderBy: { queuedAt: 'desc' }, select: deploymentSelect }),
      prisma.auditLog.findMany({
        where: { organizationId: id },
        take: 25,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: auditInclude,
      }),
      prisma.platformNote.findMany({
        where: { organizationId: id },
        take: 50,
        orderBy: { createdAt: 'desc' },
        include: { author: { select: { id: true, name: true, email: true } } },
      }),
      prisma.deployment.groupBy({ by: ['status'], where: { ...inOrg, queuedAt: { gte: since30d } }, _count: { _all: true } }),
      prisma.apiToken.count({
        where: { organizationId: id, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      }),
      prisma.notificationChannel.findMany({
        where: { organizationId: id },
        select: { kind: true, enabled: true, lastDeliveryAt: true, lastDeliveryStatus: true },
      }),
    ]);

  const deploys30d = Object.fromEntries(deployCounts.map((g) => [g.status, g._count._all]));
  const [plan, usageHistory] = await Promise.all([
    planService.summary(id),
    prisma.usageSnapshot.findMany({
      where: { organizationId: id },
      orderBy: { day: 'desc' },
      take: 30,
      select: { day: true, members: true, projects: true, servers: true, deploys: true, deploysFailed: true },
    }),
  ]);
  return {
    organization: org,
    plan,
    usageHistory: usageHistory.reverse(),
    members,
    projects: projects.map((p) => ({ ...p, repoUrl: safeRepoUrl(p.repoUrl), targetCount: p._count.targets, _count: undefined })),
    servers: servers.map((s) => ({ ...s, targetCount: s._count.targets, _count: undefined })),
    recentDeployments: recentDeployments.map(toDeployment),
    recentAudit: recentAudit.map(toAuditEntry),
    notes,
    usage: {
      deploys30d: { total: Object.values(deploys30d).reduce((a, b) => a + b, 0), ...deploys30d },
      activeApiTokens,
      notificationChannels: channels,
    },
  };
}

async function createOrganization({ name, slug, reason }, actor, ip) {
  const existing = await prisma.organization.findFirst({
    where: { OR: [{ name }, ...(slug ? [{ slug }] : [])] },
    select: { id: true },
  });
  if (existing) throw new Conflict('ORG_EXISTS', 'A workspace with this name or slug already exists');

  const org = await prisma.organization.create({
    data: { name, slug: slug ?? null, isActive: true, plan: 'TRIAL', trialEndsAt: await planCatalog.trialEnd() },
  });
  await recordAction(actor, ip, {
    action: 'platform.org_created',
    entity: 'organization',
    entityId: org.id,
    organizationId: org.id,
    reason,
    details: { name, slug: slug ?? null },
  });
  return org;
}

async function setOrganizationStatus(id, { isActive, reason }, actor, ip) {
  const org = await prisma.organization.findUnique({ where: { id } });
  if (!org) throw new NotFound('Organization');
  if (org.isActive === isActive) return org;

  const updated = await prisma.organization.update({
    where: { id },
    data: isActive ? { isActive, suspendedAt: null, suspendedReason: null } : { isActive, suspendedAt: new Date(), suspendedReason: reason },
  });

  if (!isActive) {
    // Sign every member out now; platform staff in the workspace keep access (see authenticate).
    const members = await prisma.user.findMany({ where: { organizationId: id }, select: { id: true } });
    await prisma.user.updateMany({ where: { organizationId: id }, data: { tokenVersion: { increment: 1 } } });
    await prisma.refreshToken.updateMany({
      where: { userId: { in: members.map((m) => m.id) }, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await Promise.all(members.map((m) => authCache.invalidate(m.id)));
  }

  await recordAction(actor, ip, {
    action: isActive ? 'platform.org_activated' : 'platform.org_suspended',
    entity: 'organization',
    entityId: id,
    organizationId: id,
    reason,
    details: { name: org.name },
  });
  return updated;
}

/**
 * Changes a workspace's plan, trial end and limit overrides. Moving to TRIAL without an end date
 * starts a fresh 14-day trial. limits: null clears the overrides; leaving it out keeps them.
 */
async function setOrganizationPlan(id, { plan, trialEndsAt, limits, reason }, actor, ip) {
  const org = await prisma.organization.findUnique({ where: { id }, select: { id: true, name: true, plan: true, trialEndsAt: true, limits: true } });
  if (!org) throw new NotFound('Organization');

  const data = { plan };
  if (plan === 'TRIAL') data.trialEndsAt = trialEndsAt ?? (org.plan === 'TRIAL' && org.trialEndsAt > new Date() ? org.trialEndsAt : await planCatalog.trialEnd());
  else if (trialEndsAt !== undefined) data.trialEndsAt = trialEndsAt;
  if (limits !== undefined) data.limits = limits === null ? Prisma.DbNull : limits;

  await prisma.organization.update({ where: { id }, data });
  await recordAction(actor, ip, {
    action: 'platform.org_plan_changed',
    entity: 'organization',
    entityId: id,
    organizationId: id,
    reason,
    details: {
      name: org.name,
      from: { plan: org.plan, trialEndsAt: org.trialEndsAt, limits: org.limits },
      to: { plan, trialEndsAt: data.trialEndsAt ?? org.trialEndsAt, limits: limits === undefined ? org.limits : limits },
    },
  });
  return planService.summary(id);
}

async function addOrganizationNote(id, { body }, actor, ip) {
  const org = await prisma.organization.findUnique({ where: { id }, select: { id: true } });
  if (!org) throw new NotFound('Organization');

  const note = await prisma.platformNote.create({
    data: { organizationId: id, authorId: actor.id, body },
    include: { author: { select: { id: true, name: true, email: true } } },
  });
  await recordAction(actor, ip, {
    action: 'platform.org_note_added',
    entity: 'organization',
    entityId: id,
    organizationId: id,
    details: { noteId: note.id },
  });
  return note;
}

// ---- People

async function listUsers({ search, organizationId, role, status, platformRole, page, pageSize }) {
  const where = {};
  if (organizationId) where.organizationId = organizationId;
  if (role) where.role = role;
  if (status === 'active') where.isActive = true;
  if (status === 'suspended') where.isActive = false;
  if (platformRole === 'any') where.platformRole = { not: null };
  else if (platformRole === 'none') where.platformRole = null;
  else if (platformRole) where.platformRole = platformRole;
  if (search) where.OR = [{ name: { contains: search } }, { email: { contains: search } }];

  return paged('user', { where, page, pageSize, orderBy: { createdAt: 'desc' }, select: userSummary });
}

async function loadUser(id) {
  const user = await prisma.user.findUnique({
    where: { id },
    select: {
      ...userSummary,
      mfaEnabledAt: true,
      invitedAt: true,
      inviteAcceptedAt: true,
      googleId: true,
      githubUsername: true,
      passwordHash: true,
    },
  });
  if (!user) throw new NotFound('User');
  return user;
}

async function getUser(id) {
  const { googleId, passwordHash, ...user } = await loadUser(id);
  const now = new Date();
  const [sessions, apiTokens, recentAudit] = await Promise.all([
    prisma.refreshToken.findMany({
      where: { userId: id, revokedAt: null, expiresAt: { gt: now } },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { id: true, createdAt: true, expiresAt: true },
    }),
    prisma.apiToken.findMany({
      where: { createdById: id },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: {
        id: true,
        name: true,
        prefix: true,
        scope: true,
        expiresAt: true,
        lastUsedAt: true,
        revokedAt: true,
        createdAt: true,
      },
    }),
    prisma.auditLog.findMany({
      where: { OR: [{ userId: id }, { entity: 'user', entityId: id }] },
      take: 25,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: auditInclude,
    }),
  ]);

  return {
    user: {
      ...user,
      signInMethods: [passwordHash && 'password', googleId && 'google', user.githubUsername && 'github'].filter(Boolean),
      invitePending: Boolean(user.invitedAt && !user.inviteAcceptedAt),
    },
    sessions,
    apiTokens,
    recentAudit: recentAudit.map(toAuditEntry),
  };
}

/** Refuses a change that would leave no active platform OWNER. */
async function assertAnotherOwner(user) {
  if (user.platformRole !== 'OWNER' || !user.isActive) return;
  const owners = await prisma.user.count({ where: { platformRole: 'OWNER', isActive: true } });
  if (owners <= 1) {
    throw new BusinessRuleError('LAST_PLATFORM_OWNER', 'This is the last active platform owner. Make someone else an owner first.');
  }
}

const userAction = (user) => ({ entity: 'user', entityId: user.id, organizationId: user.organizationId ?? null });

async function setUserStatus(id, { isActive, reason }, actor, ip) {
  if (id === actor.id) throw new BadRequest('SELF_ACTION', 'You cannot change the status of your own account');
  const user = await loadUser(id);
  if (user.isActive === isActive) return user;
  if (!isActive) await assertAnotherOwner(user);

  await prisma.user.update({ where: { id }, data: { isActive } });
  if (!isActive) await authService.endAllSessions(id);
  else await authCache.invalidate(id);

  await recordAction(actor, ip, {
    action: isActive ? 'platform.user_activated' : 'platform.user_suspended',
    ...userAction(user),
    reason,
    details: { email: user.email },
  });
  const { googleId, passwordHash, ...updated } = await loadUser(id);
  return updated;
}

async function setPlatformRole(id, { platformRole, reason }, actor, ip) {
  if (id === actor.id) throw new BadRequest('SELF_ACTION', 'You cannot change your own platform role');
  const user = await loadUser(id);
  if (user.platformRole === platformRole) return { ...user, googleId: undefined, passwordHash: undefined };
  if (platformRole !== 'OWNER') await assertAnotherOwner(user);
  if (platformRole && !user.isActive) {
    throw new BusinessRuleError('USER_SUSPENDED', 'Reactivate this account before giving it a platform role');
  }

  await prisma.user.update({ where: { id }, data: { platformRole, isSuperAdmin: platformRole !== null } });
  await authCache.invalidate(id);

  await recordAction(actor, ip, {
    action: platformRole ? 'platform.role_granted' : 'platform.role_revoked',
    ...userAction(user),
    reason,
    details: { email: user.email, from: user.platformRole, to: platformRole },
  });
  const { googleId, passwordHash, ...updated } = await loadUser(id);
  return updated;
}

async function forceLogout(id, { reason }, actor, ip) {
  const user = await loadUser(id);
  await authService.endAllSessions(id);
  await recordAction(actor, ip, { action: 'platform.user_logged_out', ...userAction(user), reason, details: { email: user.email } });
  return { message: `${user.email} has been signed out everywhere.` };
}

async function sendPasswordReset(id, { reason }, actor, ip) {
  const user = await loadUser(id);
  if (!user.isActive) throw new BusinessRuleError('USER_SUSPENDED', 'This account is suspended');
  await authService.forgotPassword({ email: user.email, ip });
  await recordAction(actor, ip, { action: 'platform.password_reset_sent', ...userAction(user), reason, details: { email: user.email } });
  return { message: `A password reset link was sent to ${user.email}.` };
}

async function resendVerification(id, { reason }, actor, ip) {
  const user = await loadUser(id);
  if (user.isEmailVerified) throw new BusinessRuleError('ALREADY_VERIFIED', 'This email address is already confirmed');
  if (!user.isActive) throw new BusinessRuleError('USER_SUSPENDED', 'This account is suspended');
  await authService.resendConfirmationEmail({ email: user.email, ip });
  await recordAction(actor, ip, { action: 'platform.verification_resent', ...userAction(user), reason, details: { email: user.email } });
  return { message: `A new confirmation email was sent to ${user.email}.` };
}

async function revokeApiTokens(id, { reason }, actor, ip) {
  const user = await loadUser(id);
  const { count } = await prisma.apiToken.updateMany({
    where: { createdById: id, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  await recordAction(actor, ip, {
    action: 'platform.api_tokens_revoked',
    ...userAction(user),
    reason,
    details: { email: user.email, count },
  });
  return { revoked: count, message: `${count} API token${count === 1 ? '' : 's'} revoked.` };
}

async function resetMfa(id, { reason }, actor, ip) {
  if (id === actor.id) throw new BadRequest('SELF_ACTION', 'Use your profile to change your own two-factor sign-in');
  const user = await loadUser(id);
  if (!user.mfaEnabled) throw new BusinessRuleError('MFA_NOT_ENABLED', 'Two-factor sign-in is not on for this account');
  await mfaService.clear(id);
  await authService.endAllSessions(id);
  await recordAction(actor, ip, { action: 'platform.mfa_reset', ...userAction(user), reason, details: { email: user.email } });
  return { message: `Two-factor sign-in was turned off for ${user.email} and they were signed out.` };
}

// ---- Deployments, health, backups

async function listDeployments({ status, organizationId, page, pageSize }) {
  const where = {};
  if (status) where.status = status;
  if (organizationId) where.target = { project: { organizationId } };
  const result = await paged('deployment', { where, page, pageSize, orderBy: { queuedAt: 'desc' }, select: deploymentSelect });
  return { ...result, items: result.items.map(toDeployment) };
}

async function getSystemHealthTelemetry() {
  const baseHealth = await getHealth();
  const mem = process.memoryUsage();
  const mb = (n) => Math.round(n / (1024 * 1024));
  return {
    ...baseHealth,
    environment: process.env.NODE_ENV || 'development',
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
    memory: { rssMb: mb(mem.rss), heapUsedMb: mb(mem.heapUsed), heapTotalMb: mb(mem.heapTotal), externalMb: mb(mem.external) },
  };
}

async function triggerDatabaseBackup({ reason }, actor, ip) {
  let backup;
  try {
    backup = await createDatabaseBackup();
  } catch (err) {
    logger.error({ err }, 'Platform backup failed');
    throw new BusinessRuleError('BACKUP_FAILED', `Backup failed: ${err.message}`);
  }
  await recordAction(actor, ip, {
    action: 'platform.backup_triggered',
    entity: 'system',
    entityId: 'database',
    reason,
    details: { filename: backup.filename, size: backup.sizeFormatted, sha256: backup.sha256 },
  });
  return { success: true, message: 'Database snapshot created and verified', latest: backup };
}

module.exports = {
  recordAction,
  toAuditEntry,
  auditInclude,
  getOverview,
  listOrganizations,
  getOrganization,
  createOrganization,
  setOrganizationStatus,
  setOrganizationPlan,
  addOrganizationNote,
  listUsers,
  getUser,
  setUserStatus,
  setPlatformRole,
  forceLogout,
  sendPasswordReset,
  resendVerification,
  revokeApiTokens,
  resetMfa,
  listDeployments,
  getSystemHealthTelemetry,
  triggerDatabaseBackup,
  listAvailableBackups,
};
