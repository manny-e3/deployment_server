// Workspace settings (Settings > General and Security): the workspace name and the options in
// utils/workspaceSettings.js. Everyone in the workspace can read them; only admins change them.
const prisma = require('../models/prisma');
const audit = require('./audit.service');
const authCache = require('../utils/authCache');
const { env } = require('../utils/env');
const planCatalog = require('./planCatalog.service');
const { limitsFor } = require('../utils/plans');
const { resolve, schema } = require('../utils/workspaceSettings');
const { BusinessRuleError, NotFound, ValidationError } = require('../utils/errors');

async function loadOrg(organizationId) {
  if (!organizationId) throw new BusinessRuleError('NO_WORKSPACE', 'Settings are per workspace, and you are not in one.');
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { id: true, name: true, slug: true, plan: true, trialEndsAt: true, limits: true, settings: true, createdAt: true },
  });
  if (!org) throw new NotFound('Organization');
  return org;
}

/** The ceilings the workspace's choices sit under. */
async function ceilingsOf(org) {
  const planMax = limitsFor(org, new Date(), await planCatalog.plans()).concurrentDeploys;
  const serverMax = Number(env.MAX_CONCURRENT_ORG_DEPLOYS) || 8;
  return {
    maxConcurrentDeploys: planMax === null || planMax === undefined ? serverMax : Math.min(planMax, serverMax),
    deployTimeoutMin: env.DEPLOY_TIMEOUT_MIN,
    logRetentionDays: env.LOG_RETENTION_DAYS,
    refreshTokenTtl: env.REFRESH_TOKEN_TTL,
  };
}

const present = async (org) => ({
  workspace: { id: org.id, name: org.name, slug: org.slug, plan: org.plan, createdAt: org.createdAt },
  settings: resolve(org.settings),
  ceilings: await ceilingsOf(org),
});

const get = async (organizationId) => present(await loadOrg(organizationId));

/** Saves the name and/or settings. body: { name?, settings?: { ...partial } }. */
async function update(organizationId, { name, settings = {} }, actor, ip) {
  const org = await loadOrg(organizationId);
  const parsed = schema.safeParse(settings);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues.map((i) => ({ field: ['body', 'settings', ...i.path].join('.'), message: i.message })));
  }
  const ceilings = await ceilingsOf(org);
  const next = { ...resolve(org.settings), ...parsed.data };
  const errors = [];
  if (next.maxConcurrentDeploys !== null && next.maxConcurrentDeploys > ceilings.maxConcurrentDeploys) {
    errors.push({ field: 'body.settings.maxConcurrentDeploys', message: `your plan allows at most ${ceilings.maxConcurrentDeploys}` });
  }
  if (next.deployTimeoutMin !== null && next.deployTimeoutMin > ceilings.deployTimeoutMin) {
    errors.push({ field: 'body.settings.deployTimeoutMin', message: `the server allows at most ${ceilings.deployTimeoutMin} minutes` });
  }
  if (next.logRetentionDays !== null && next.logRetentionDays > ceilings.logRetentionDays) {
    errors.push({ field: 'body.settings.logRetentionDays', message: `logs are kept at most ${ceilings.logRetentionDays} days on this server` });
  }
  // Turning on required 2FA without having it would lock the admin out of everything but their profile.
  if (parsed.data.requireMfa && !resolve(org.settings).requireMfa && !actor.mfaEnabled) {
    errors.push({ field: 'body.settings.requireMfa', message: 'turn on two-factor sign-in for yourself first' });
  }
  if (errors.length) throw new ValidationError(errors);

  const before = resolve(org.settings);
  const changed = Object.keys(parsed.data).filter((k) => parsed.data[k] !== before[k]);
  const newName = name !== undefined && name !== org.name ? name : undefined;
  if (!changed.length && newName === undefined) return present(org);

  const updated = await prisma.organization.update({
    where: { id: organizationId },
    data: { ...(newName !== undefined && { name: newName }), settings: next },
    select: { id: true, name: true, slug: true, plan: true, trialEndsAt: true, limits: true, settings: true, createdAt: true },
  });

  // Sign-in checks read these settings from the cached auth state: refresh it for every member.
  if (changed.some((k) => k === 'requireMfa' || k === 'sessionIdleMinutes')) {
    const members = await prisma.user.findMany({ where: { organizationId }, select: { id: true } });
    await Promise.all(members.map((m) => authCache.invalidate(m.id)));
  }

  await audit.record({
    ...audit.actorOf(actor),
    action: 'workspace.settings_updated',
    entity: 'organization',
    entityId: organizationId,
    details: {
      ...(newName !== undefined && { name: { from: org.name, to: newName } }),
      ...Object.fromEntries(changed.map((k) => [k, { from: before[k], to: next[k] }])),
    },
    ip,
  });
  return present(updated);
}

module.exports = { get, update };
