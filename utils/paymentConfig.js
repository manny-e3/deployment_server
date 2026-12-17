// Where the Paystack settings come from: the platform console first, then the .env file.
//
// A platform owner can save the secret key and the Pro plan code from the console. They are kept
// in the PlatformSetting row "paystack" (the key encrypted with ENCRYPTION_KEY) and never sent
// back to anyone. Whatever the console leaves unset falls back to PAYSTACK_SECRET_KEY and
// PAYSTACK_PRO_PLAN. Each process keeps the stored row for CACHE_MS; the .env values are read on
// every call.
const prisma = require('../models/prisma');
const { env } = require('./env');
const { encrypt, decrypt } = require('./crypto');
const { logger } = require('./logger');

const KEY = 'paystack';
const CACHE_MS = 30_000;

let cache = null; // { at, row }

async function storedRow() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.row;
  try {
    const row = await prisma.platformSetting.findUnique({ where: { key: KEY } });
    cache = { at: Date.now(), row };
    return row;
  } catch (err) {
    // Billing settings must never take the API down: use the last values, or .env only.
    logger.warn({ err }, 'reading the payment settings failed');
    return cache?.row ?? null;
  }
}

const clearCache = () => {
  cache = null;
};

/**
 * The settings in force:
 * { secretKey, proPlanCode, keySource: 'console'|'env'|null, planSource: 'console'|'env'|null, updatedAt }.
 */
async function current() {
  const row = await storedRow();
  const stored = row?.value && typeof row.value === 'object' ? row.value : {};
  let secretKey = null;
  let keySource = null;
  if (stored.secretKeyEnc) {
    try {
      secretKey = decrypt(stored.secretKeyEnc);
      keySource = 'console';
    } catch (err) {
      logger.error({ err: err.message }, 'the stored Paystack key cannot be decrypted (was ENCRYPTION_KEY changed?)');
    }
  }
  if (!secretKey && env.PAYSTACK_SECRET_KEY) {
    secretKey = env.PAYSTACK_SECRET_KEY;
    keySource = 'env';
  }
  let proPlanCode = null;
  let planSource = null;
  if (stored.proPlanCode) {
    proPlanCode = stored.proPlanCode;
    planSource = 'console';
  } else if (env.PAYSTACK_PRO_PLAN) {
    proPlanCode = env.PAYSTACK_PRO_PLAN;
    planSource = 'env';
  }
  return { secretKey, proPlanCode, keySource, planSource, updatedAt: row?.updatedAt ?? null, stored };
}

/** Saves changes to the console settings. `secretKey: null` forgets the stored key. */
async function save({ secretKey, proPlanCode }, actorId) {
  const row = await prisma.platformSetting.findUnique({ where: { key: KEY } });
  const value = { ...(row?.value && typeof row.value === 'object' ? row.value : {}) };
  if (secretKey !== undefined) {
    if (secretKey === null) delete value.secretKeyEnc;
    else value.secretKeyEnc = encrypt(secretKey);
  }
  if (proPlanCode !== undefined) {
    if (proPlanCode === null) delete value.proPlanCode;
    else value.proPlanCode = proPlanCode;
  }
  if (!value.secretKeyEnc && !value.proPlanCode) {
    await prisma.platformSetting.deleteMany({ where: { key: KEY } });
  } else {
    await prisma.platformSetting.upsert({
      where: { key: KEY },
      create: { key: KEY, value, updatedById: actorId },
      update: { value, updatedById: actorId },
    });
  }
  clearCache();
}

/** "sk_live_…abcd": enough to tell keys apart, nothing more. */
const hint = (secretKey) => {
  if (!secretKey) return null;
  const prefix = (String(secretKey).match(/^sk_(live|test)_/) || ['sk_'])[0];
  return `${prefix}…${String(secretKey).slice(-4)}`;
};

const modeOf = (secretKey) => (!secretKey ? null : String(secretKey).startsWith('sk_live_') ? 'live' : 'test');

module.exports = { KEY, current, save, clearCache, hint, modeOf };
