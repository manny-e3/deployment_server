// Feature switches: a platform-wide value per flag, and per-workspace overrides on top.
// The value for a workspace is its override if it has one, else the platform value, else the
// flag's default in utils/featureFlags.js. Kept in memory for CACHE_MS in each process.
const prisma = require('../models/prisma');
const { FLAGS, isKnown } = require('../utils/featureFlags');
const { BusinessRuleError, NotFound } = require('../utils/errors');
const { logger } = require('../utils/logger');
const { recordPlatformAction } = require('./audit.service');

const CACHE_MS = 30_000;
let cache = null; // { at, globals: Map(key -> bool), overrides: Map(`${key}:${orgId}` -> bool) }

async function load() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache;
  try {
    const [flags, overrides] = await Promise.all([prisma.featureFlag.findMany(), prisma.featureFlagOverride.findMany()]);
    cache = {
      at: Date.now(),
      globals: new Map(flags.map((f) => [f.key, f.enabled])),
      overrides: new Map(overrides.map((o) => [`${o.flagKey}:${o.organizationId}`, o.enabled])),
    };
  } catch (err) {
    // A database blip must not switch features off: keep the last values, else the defaults.
    logger.warn({ err }, 'reading feature flags failed');
    if (!cache) return { at: 0, globals: new Map(), overrides: new Map() };
  }
  return cache;
}

const clearCache = () => {
  cache = null;
};

function resolve(state, key, organizationId) {
  if (organizationId) {
    const o = state.overrides.get(`${key}:${organizationId}`);
    if (o !== undefined) return o;
  }
  const g = state.globals.get(key);
  return g !== undefined ? g : FLAGS[key].default;
}

/** Whether a flag is on for a workspace (null = no workspace: the platform value). */
async function isEnabled(key, organizationId = null) {
  if (!isKnown(key)) throw new Error(`unknown feature flag: ${key}`);
  return resolve(await load(), key, organizationId);
}

/** Throws FEATURE_DISABLED (422) when the flag is off for the workspace. */
async function assertEnabled(key, organizationId = null) {
  if (await isEnabled(key, organizationId)) return;
  throw new BusinessRuleError('FEATURE_DISABLED', `${FLAGS[key].label} is turned off for this workspace.`, { feature: key });
}

/** Every flag's value for one workspace: { key: bool }. */
async function forWorkspace(organizationId) {
  const state = await load();
  return Object.fromEntries(Object.keys(FLAGS).map((k) => [k, resolve(state, k, organizationId)]));
}

/** The console view: each flag, its platform value and the workspaces that override it. */
async function list() {
  const [flags, overrides] = await Promise.all([
    prisma.featureFlag.findMany(),
    prisma.featureFlagOverride.findMany({
      include: { organization: { select: { id: true, name: true, slug: true } } },
      orderBy: { updatedAt: 'desc' },
    }),
  ]);
  const byKey = new Map(flags.map((f) => [f.key, f]));
  return Object.entries(FLAGS).map(([key, def]) => {
    const row = byKey.get(key);
    return {
      key,
      label: def.label,
      description: def.description,
      default: def.default,
      enabled: row ? row.enabled : def.default,
      isDefault: !row,
      updatedAt: row?.updatedAt ?? null,
      overrides: overrides
        .filter((o) => o.flagKey === key)
        .map((o) => ({ organizationId: o.organizationId, organization: o.organization, enabled: o.enabled, updatedAt: o.updatedAt })),
    };
  });
}

const assertKnown = (key) => {
  if (!isKnown(key)) throw new NotFound('Feature flag');
};

// The platform row has to exist before an override can point at it.
const ensureRow = (key, actorId) =>
  prisma.featureFlag.upsert({
    where: { key },
    create: { key, enabled: FLAGS[key].default, updatedById: actorId },
    update: {},
  });

async function setGlobal(key, { enabled, reason }, actor, ip) {
  assertKnown(key);
  const before = await isEnabled(key);
  await prisma.featureFlag.upsert({
    where: { key },
    create: { key, enabled, updatedById: actor.id },
    update: { enabled, updatedById: actor.id },
  });
  clearCache();
  await recordPlatformAction(actor, ip, {
    action: 'platform.flag_changed',
    entity: 'feature_flag',
    entityId: key,
    reason,
    details: { before, after: enabled },
  });
  return { key, enabled };
}

/** Sets a workspace's override; enabled null removes it (back to the platform value). */
async function setOverride(key, organizationId, { enabled, reason }, actor, ip) {
  assertKnown(key);
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { id: true } });
  if (!org) throw new NotFound('Organization');
  const id = { flagKey_organizationId: { flagKey: key, organizationId } };
  const before = await prisma.featureFlagOverride.findUnique({ where: id });

  if (enabled === null) {
    if (before) await prisma.featureFlagOverride.delete({ where: id });
  } else {
    await ensureRow(key, actor.id);
    await prisma.featureFlagOverride.upsert({
      where: id,
      create: { flagKey: key, organizationId, enabled },
      update: { enabled },
    });
  }
  clearCache();
  await recordPlatformAction(actor, ip, {
    action: enabled === null ? 'platform.flag_override_removed' : 'platform.flag_override_set',
    entity: 'feature_flag',
    entityId: key,
    organizationId,
    reason,
    details: { before: before?.enabled ?? null, after: enabled },
  });
  return { key, organizationId, enabled, effective: await isEnabled(key, organizationId) };
}

module.exports = { isEnabled, assertEnabled, forWorkspace, list, setGlobal, setOverride, clearCache };
