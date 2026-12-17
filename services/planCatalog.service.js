// What each plan allows, and how long the trial lasts, as platform owners set them in the console.
//
// The defaults are in utils/plans.js. A platform owner's changes are kept in the PlatformSetting row
// "planCatalog" and laid over those defaults. A workspace's own overrides (Organization.limits) still
// win over its plan. Each process keeps the catalog for CACHE_MS, so a change reaches every API and
// worker process within that time (at once in the process that made it).
const { z } = require('zod');
const prisma = require('../models/prisma');
const { PLANS, PLAN_NAMES, TRIAL_DAYS, trialEnd: trialEndFrom } = require('../utils/plans');
const { ValidationError } = require('../utils/errors');
const { logger } = require('../utils/logger');
const { recordPlatformAction } = require('./audit.service');

const KEY = 'planCatalog';
const CACHE_MS = 30_000;

// null means no limit.
const count = (min, max) => z.number().int().min(min).max(max).nullable();
const planSchema = z
  .object({
    projects: count(0, 100_000),
    servers: count(0, 100_000),
    members: count(1, 100_000),
    concurrentDeploys: count(1, 1000),
    aiFeatures: z.boolean(),
  })
  .strict();

const catalogSchema = z
  .object({
    trialDays: z.number().int().min(1).max(90),
    plans: z.object(Object.fromEntries(PLAN_NAMES.map((p) => [p, planSchema]))).strict(),
  })
  .strict();

const DEFAULTS = { trialDays: TRIAL_DAYS, plans: PLANS };

let cache = null; // { at, value, updatedAt }

async function load() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache;
  let value = DEFAULTS;
  let updatedAt = null;
  try {
    const row = await prisma.platformSetting.findUnique({ where: { key: KEY } });
    if (row) {
      const merged = {
        trialDays: row.value?.trialDays ?? TRIAL_DAYS,
        plans: Object.fromEntries(PLAN_NAMES.map((p) => [p, { ...PLANS[p], ...(row.value?.plans?.[p] ?? {}) }])),
      };
      const parsed = catalogSchema.safeParse(merged);
      if (parsed.success) {
        value = parsed.data;
        updatedAt = row.updatedAt;
      } else {
        logger.warn('the stored plan catalog is invalid, using the defaults');
      }
    }
  } catch (err) {
    // Plan limits must never take the API down: use the last values, or the defaults.
    logger.warn({ err }, 'reading the plan catalog failed');
    if (cache) return cache;
  }
  cache = { at: Date.now(), value, updatedAt };
  return cache;
}

const clearCache = () => {
  cache = null;
};

/** { trialDays, plans: { FREE: {...}, TRIAL, PRO, ENTERPRISE } } */
const get = async () => (await load()).value;
const plans = async () => (await get()).plans;
const trialDays = async () => (await get()).trialDays;

/** When a trial that starts now ends. */
const trialEnd = async (from = new Date()) => trialEndFrom(from, await trialDays());

/** The catalog for the console, with the defaults to compare against. */
async function describe() {
  const { value, updatedAt } = await load();
  return { ...value, defaults: DEFAULTS, isDefault: !updatedAt, updatedAt };
}

async function set({ value, reason }, actor, ip) {
  const parsed = catalogSchema.safeParse(value);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues.map((i) => ({ field: ['body', 'value', ...i.path].join('.'), message: i.message })));
  }
  const before = await get();
  await prisma.platformSetting.upsert({
    where: { key: KEY },
    create: { key: KEY, value: parsed.data, updatedById: actor.id },
    update: { value: parsed.data, updatedById: actor.id },
  });
  clearCache();
  await recordPlatformAction(actor, ip, {
    action: 'platform.plans_changed',
    entity: 'platform_setting',
    entityId: KEY,
    reason,
    details: { before, after: parsed.data },
  });
  return describe();
}

async function reset({ reason }, actor, ip) {
  const before = await get();
  await prisma.platformSetting.deleteMany({ where: { key: KEY } });
  clearCache();
  await recordPlatformAction(actor, ip, {
    action: 'platform.plans_reset',
    entity: 'platform_setting',
    entityId: KEY,
    reason,
    details: { before, after: DEFAULTS },
  });
  return describe();
}

module.exports = { get, plans, trialDays, trialEnd, describe, set, reset, clearCache, catalogSchema };
