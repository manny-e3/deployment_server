// Platform-wide settings that owners change from the console without a redeploy:
// who may sign up, extra blocked email domains, and the sign-in and API rate limits.
//
// Values live in the PlatformSetting table; a key with no row uses its default below. Each
// process keeps them for CACHE_MS, so a change reaches every API and worker process within
// that time (at once in the process that made it).
const { z } = require('zod');
const prisma = require('../models/prisma');
const { Forbidden, NotFound, ValidationError } = require('../utils/errors');
const { logger } = require('../utils/logger');
const { recordPlatformAction: recordAction } = require('./audit.service');

const CACHE_MS = 30_000;

const domain = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(?=.{3,253}$)([a-z0-9-]+\.)+[a-z]{2,63}$/, 'must be a domain such as example.com');

const limit = (max) => z.number().int().min(1).max(max);

const DEFINITIONS = {
  registrationMode: {
    label: 'Who can sign up',
    description:
      'open: anyone can create a workspace. invite_only: only people invited to a workspace can join. closed: no new accounts.',
    default: 'open',
    schema: z.enum(['open', 'invite_only', 'closed']),
  },
  blockedEmailDomains: {
    label: 'Blocked email domains',
    description: 'Sign-ups from these domains (and their subdomains) are refused, on top of the built-in disposable-email list.',
    default: [],
    schema: z.array(domain).max(1000).transform((list) => [...new Set(list)].sort()),
  },
  rateLimits: {
    label: 'Rate limits',
    description: 'Attempts allowed per window. Sign-in, password reset, sign-up and 2FA count per 15 minutes; the API per minute.',
    default: { login: 5, forgotPassword: 5, register: 10, mfa: 20, api: 300 },
    schema: z
      .object({
        login: limit(100),
        forgotPassword: limit(100),
        register: limit(1000),
        mfa: limit(500),
        api: limit(100_000),
      })
      .strict(),
  },
};

let cache = null; // { at, values }

async function load() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.values;
  const values = Object.fromEntries(Object.entries(DEFINITIONS).map(([k, d]) => [k, d.default]));
  try {
    const rows = await prisma.platformSetting.findMany();
    for (const row of rows) {
      const def = DEFINITIONS[row.key];
      if (!def) continue;
      const parsed = def.schema.safeParse(row.value);
      if (parsed.success) values[row.key] = parsed.data;
      else logger.warn({ key: row.key }, 'stored platform setting is invalid, using its default');
    }
  } catch (err) {
    // Settings must never take sign-in down: fall back to the defaults (or the last values).
    logger.warn({ err }, 'reading platform settings failed, using defaults');
    if (cache) return cache.values;
  }
  cache = { at: Date.now(), values };
  return values;
}

const get = async (key) => (await load())[key];

const clearCache = () => {
  cache = null;
};

/** Every setting with its value, default and description, for the console. */
async function list() {
  const values = await load();
  const rows = await prisma.platformSetting.findMany({ select: { key: true, updatedAt: true, updatedById: true } });
  const meta = Object.fromEntries(rows.map((r) => [r.key, r]));
  return Object.entries(DEFINITIONS).map(([key, d]) => ({
    key,
    label: d.label,
    description: d.description,
    value: values[key],
    default: d.default,
    isDefault: !meta[key],
    updatedAt: meta[key]?.updatedAt ?? null,
  }));
}

async function set(key, { value, reason }, actor, ip) {
  const def = DEFINITIONS[key];
  if (!def) throw new NotFound('Setting');
  const parsed = def.schema.safeParse(value);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues.map((i) => ({ field: ['body', 'value', ...i.path].join('.'), message: i.message })));
  }
  const before = await get(key);
  await prisma.platformSetting.upsert({
    where: { key },
    create: { key, value: parsed.data, updatedById: actor.id },
    update: { value: parsed.data, updatedById: actor.id },
  });
  clearCache();
  await recordAction(actor, ip, {
    action: 'platform.setting_changed',
    entity: 'platform_setting',
    entityId: key,
    reason,
    details: { before, after: parsed.data },
  });
  return { key, value: parsed.data };
}

/** Throws REGISTRATION_CLOSED / REGISTRATION_INVITE_ONLY (403) when new accounts may not be made. */
async function assertCanSignUp() {
  const mode = await get('registrationMode');
  if (mode === 'closed') throw new Forbidden('New sign-ups are closed at the moment.', 'REGISTRATION_CLOSED');
  if (mode === 'invite_only') {
    throw new Forbidden('Sign-up is by invitation only. Ask a workspace admin to invite you.', 'REGISTRATION_INVITE_ONLY');
  }
}

/** Whether an email's domain (or a parent domain) is on the blocked list. */
async function isBlockedDomain(email) {
  const host = String(email ?? '').toLowerCase().split('@')[1];
  if (!host) return false;
  const blocked = new Set(await get('blockedEmailDomains'));
  const parts = host.split('.');
  return parts.some((_, i) => blocked.has(parts.slice(i).join('.')));
}

module.exports = { DEFINITIONS, get, list, set, clearCache, assertCanSignUp, isBlockedDomain };
