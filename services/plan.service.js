// Plan limits: what a workspace may add, and what it has used.
// People without a workspace (single-tenant installs from before workspaces) have no limits.
const prisma = require('../models/prisma');
const { env } = require('../utils/env');
const { BusinessRuleError } = require('../utils/errors');
const { LABELS, effectivePlan, limitsFor } = require('../utils/plans');
const workspaceSettings = require('../utils/workspaceSettings');
const featureFlags = require('./featureFlag.service');
const planCatalog = require('./planCatalog.service');

/** The limits in force for a workspace, with the platform's current plan catalog. */
const limitsOf = async (org) => limitsFor(org, new Date(), await planCatalog.plans());

const orgFields = { id: true, name: true, plan: true, trialEndsAt: true, limits: true, settings: true };

async function loadOrg(organizationId) {
  if (!organizationId) return null;
  return prisma.organization.findUnique({ where: { id: organizationId }, select: orgFields });
}

const OPEN = ['QUEUED', 'RUNNING'];

/** What a workspace uses now, for each counted limit. */
async function usageOf(organizationId) {
  const [projects, servers, members, concurrentDeploys] = await Promise.all([
    prisma.project.count({ where: { organizationId } }),
    prisma.server.count({ where: { organizationId } }),
    prisma.user.count({ where: { organizationId, isActive: true } }),
    prisma.deployment.count({ where: { status: { in: OPEN }, target: { project: { organizationId } } } }),
  ]);
  return { projects, servers, members, concurrentDeploys };
}

/** Plan, limits and usage, as the workspace (and platform staff) see them. */
async function summary(organizationId) {
  const org = await loadOrg(organizationId);
  if (!org) return null;
  const { plan, trialExpired } = effectivePlan(org);
  const now = Date.now();
  return {
    plan: org.plan,
    effectivePlan: plan,
    trialEndsAt: org.trialEndsAt,
    trialExpired,
    trialDaysLeft:
      org.plan === 'TRIAL' && org.trialEndsAt && !trialExpired
        ? Math.ceil((new Date(org.trialEndsAt).getTime() - now) / (24 * 60 * 60 * 1000))
        : null,
    limits: await limitsOf(org),
    overrides: org.limits ?? null,
    usage: await usageOf(organizationId),
  };
}

function limitError(key, max, org) {
  const { plan, trialExpired } = effectivePlan(org);
  const why = trialExpired ? 'Your trial has ended, and the Free plan' : `The ${plan[0]}${plan.slice(1).toLowerCase()} plan`;
  return new BusinessRuleError(
    'PLAN_LIMIT_REACHED',
    `${why} allows ${max} ${LABELS[key]}. Remove one, or ask us about a bigger plan.`,
    { limit: key, max, plan },
  );
}

/**
 * Throws PLAN_LIMIT_REACHED (422) when adding `adding` more of `key` (projects, servers, members)
 * would go over the workspace's limit.
 */
async function assertCanAdd(organizationId, key, adding = 1) {
  const org = await loadOrg(organizationId);
  if (!org) return;
  const max = (await limitsOf(org))[key];
  if (max === null || max === undefined) return;
  const used = (await usageOf(organizationId))[key];
  if (used + adding > max) throw limitError(key, max, org);
}

/**
 * How many deploys may be queued or running at once in a workspace: the plan's limit, capped by the
 * server setting, and lower still if the workspace's admins chose less.
 */
async function concurrentDeployLimit(organizationId) {
  const serverMax = Number(env.MAX_CONCURRENT_ORG_DEPLOYS) || 8;
  const org = await loadOrg(organizationId);
  const planMax = org ? (await limitsOf(org)).concurrentDeploys : null;
  let max = planMax === null || planMax === undefined ? serverMax : Math.min(planMax, serverMax);
  const own = org ? workspaceSettings.resolve(org.settings).maxConcurrentDeploys : null;
  if (own !== null) max = Math.min(max, own);
  return { max, org };
}

// Plan features that a platform feature flag can also switch off.
const FEATURE_FLAGS = { aiFeatures: 'ai_assistant' };

/**
 * Throws FEATURE_DISABLED (422) when a platform flag has the feature off for the workspace, and
 * PLAN_FEATURE_UNAVAILABLE (422) when the workspace's plan doesn't include it.
 */
async function assertFeature(organizationId, feature) {
  if (FEATURE_FLAGS[feature]) await featureFlags.assertEnabled(FEATURE_FLAGS[feature], organizationId ?? null);
  const org = await loadOrg(organizationId);
  if (!org || (await limitsOf(org))[feature] !== false) return;
  throw new BusinessRuleError('PLAN_FEATURE_UNAVAILABLE', `${LABELS[feature]} are not part of your plan.`, {
    feature,
    plan: effectivePlan(org).plan,
  });
}

module.exports = { limitsOf, summary, usageOf, assertCanAdd, assertFeature, concurrentDeployLimit, limitError };
