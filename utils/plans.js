// Workspace plans and what each allows by default. null means no limit. Platform owners can change
// these and the trial length from the console (services/planCatalog.service.js).
// A workspace's own `limits` JSON overrides single values (set by platform owners).
// An expired trial gets the FREE limits until a platform owner changes the plan.

const TRIAL_DAYS = 14;

const PLANS = {
  FREE: { projects: 3, servers: 2, members: 3, concurrentDeploys: 2, aiFeatures: false },
  TRIAL: { projects: 10, servers: 10, members: 10, concurrentDeploys: 5, aiFeatures: true },
  PRO: { projects: 50, servers: 50, members: 50, concurrentDeploys: 8, aiFeatures: true },
  ENTERPRISE: { projects: null, servers: null, members: null, concurrentDeploys: null, aiFeatures: true },
};

const PLAN_NAMES = Object.keys(PLANS);
const COUNT_LIMITS = ['projects', 'servers', 'members', 'concurrentDeploys'];
const FEATURES = ['aiFeatures'];

const LABELS = {
  projects: 'projects',
  servers: 'servers',
  members: 'members',
  concurrentDeploys: 'deploys running at once',
  aiFeatures: 'AI features',
};

const trialEnd = (from = new Date(), days = TRIAL_DAYS) => new Date(from.getTime() + days * 24 * 60 * 60 * 1000);

/** The plan in force: an expired trial counts as FREE. */
function effectivePlan(org, now = new Date()) {
  const trialExpired = org.plan === 'TRIAL' && Boolean(org.trialEndsAt) && new Date(org.trialEndsAt) <= now;
  return { plan: trialExpired ? 'FREE' : org.plan, trialExpired };
}

/**
 * The limits in force for a workspace: its plan's, with its own overrides on top. `plans` is the
 * catalog in force (services/planCatalog.service.js); the defaults above when left out.
 */
function limitsFor(org, now = new Date(), plans = PLANS) {
  const { plan } = effectivePlan(org, now);
  const overrides = org.limits && typeof org.limits === 'object' ? org.limits : {};
  const limits = { ...(plans[plan] ?? PLANS[plan]) };
  for (const key of [...COUNT_LIMITS, ...FEATURES]) {
    if (key in overrides) limits[key] = overrides[key];
  }
  return limits;
}

module.exports = { PLANS, PLAN_NAMES, COUNT_LIMITS, FEATURES, LABELS, TRIAL_DAYS, trialEnd, effectivePlan, limitsFor };
