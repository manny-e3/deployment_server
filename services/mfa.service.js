// Two-factor sign-in with an authenticator app (TOTP), plus one-time recovery codes.
//
// Setup: startSetup() stores a pending secret; enable() switches 2FA on once the user proves
// their app works with a first code, and returns 10 recovery codes (shown once, stored hashed).
// Sign-in: a user with 2FA gets a short-lived challenge instead of a session (createChallenge);
// auth.service finishes the sign-in once a code checks out (consumeChallenge + verifyCode).
const crypto = require('node:crypto');
const prisma = require('../models/prisma');
const audit = require('./audit.service');
const authCache = require('../utils/authCache');
const { encrypt, decrypt } = require('../utils/crypto');
const { redis } = require('../utils/redis');
const totp = require('../utils/totp');
const { BusinessRuleError, Conflict, TooManyRequests, Unauthorized } = require('../utils/errors');

const ISSUER = 'PortalOps';
const CHALLENGE_TTL_SEC = 5 * 60;
const CHALLENGE_MAX_ATTEMPTS = 5;
const RECOVERY_CODE_COUNT = 10;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const normalizeRecovery = (code) => String(code ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

function newRecoveryCodes() {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const raw = totp.base32Encode(crypto.randomBytes(7)).slice(0, 10).toLowerCase();
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
  return { codes, hashes: codes.map((c) => sha256(normalizeRecovery(c))) };
}

const mfaFields = {
  id: true,
  email: true,
  mfaEnabled: true,
  mfaSecretEnc: true,
  mfaPendingSecretEnc: true,
  mfaLastUsedStep: true,
  mfaRecoveryCodes: true,
  mfaEnabledAt: true,
};
const loadUser = (userId) => prisma.user.findUnique({ where: { id: userId }, select: mfaFields });

async function status(userId) {
  const user = await loadUser(userId);
  return {
    enabled: Boolean(user?.mfaEnabled),
    enabledAt: user?.mfaEnabledAt ?? null,
    recoveryCodesLeft: Array.isArray(user?.mfaRecoveryCodes) ? user.mfaRecoveryCodes.length : 0,
  };
}

/**
 * Checks a 6-digit app code or a recovery code for a user with 2FA on.
 * An app code is accepted once (no replay within its time window); a recovery code is used up.
 * Returns 'totp', 'recovery' or null.
 */
async function verifyCode(user, code) {
  if (!user?.mfaEnabled || !user.mfaSecretEnc) return null;
  const given = String(code ?? '').trim();

  if (/^\d{3}\s?\d{3}$/.test(given)) {
    const step = totp.matchStep(decrypt(user.mfaSecretEnc), given.replace(/\s/g, ''));
    if (step === null) return null;
    // Accept each step once: the update only succeeds when this step is newer than the last.
    const { count } = await prisma.user.updateMany({
      where: { id: user.id, OR: [{ mfaLastUsedStep: null }, { mfaLastUsedStep: { lt: step } }] },
      data: { mfaLastUsedStep: step },
    });
    return count === 1 ? 'totp' : null;
  }

  const hash = sha256(normalizeRecovery(given));
  const remaining = Array.isArray(user.mfaRecoveryCodes) ? user.mfaRecoveryCodes : [];
  if (!remaining.includes(hash)) return null;
  await prisma.user.update({
    where: { id: user.id },
    data: { mfaRecoveryCodes: remaining.filter((h) => h !== hash) },
  });
  return 'recovery';
}

/** Starts setup: a new pending secret and the otpauth:// link for the authenticator app. */
async function startSetup(actor) {
  const user = await loadUser(actor.id);
  if (user.mfaEnabled) throw new Conflict('MFA_ALREADY_ENABLED', 'Two-factor sign-in is already on');
  const secret = totp.generateSecret();
  await prisma.user.update({ where: { id: actor.id }, data: { mfaPendingSecretEnc: encrypt(secret) } });
  return { secret, otpauthUrl: totp.otpauthUrl({ secret, account: user.email, issuer: ISSUER }) };
}

/** Finishes setup with a first code from the app. Returns the recovery codes, shown only now. */
async function enable(actor, code, ip) {
  const user = await loadUser(actor.id);
  if (user.mfaEnabled) throw new Conflict('MFA_ALREADY_ENABLED', 'Two-factor sign-in is already on');
  if (!user.mfaPendingSecretEnc) throw new BusinessRuleError('MFA_SETUP_NOT_STARTED', 'Start the setup first');

  const secret = decrypt(user.mfaPendingSecretEnc);
  const step = totp.matchStep(secret, code);
  if (step === null) throw new BusinessRuleError('MFA_CODE_INVALID', 'That code is not right. Check the time on your phone and try again.');

  const { codes, hashes } = newRecoveryCodes();
  await prisma.user.update({
    where: { id: actor.id },
    data: {
      mfaEnabled: true,
      mfaSecretEnc: encrypt(secret),
      mfaPendingSecretEnc: null,
      mfaLastUsedStep: step,
      mfaRecoveryCodes: hashes,
      mfaEnabledAt: new Date(),
    },
  });
  await authCache.invalidate(actor.id);
  await audit.record({ userId: actor.id, action: 'auth.mfa_enabled', entity: 'user', entityId: actor.id, ip });
  return { enabled: true, recoveryCodes: codes };
}

async function disable(actor, code, ip) {
  const user = await loadUser(actor.id);
  if (!user.mfaEnabled) return { enabled: false };
  if (!(await verifyCode(user, code))) throw new BusinessRuleError('MFA_CODE_INVALID', 'That code is not right');
  await clear(actor.id);
  await audit.record({ userId: actor.id, action: 'auth.mfa_disabled', entity: 'user', entityId: actor.id, ip });
  return { enabled: false };
}

/** New recovery codes (the old ones stop working). Needs a current code. */
async function regenerateRecoveryCodes(actor, code, ip) {
  const user = await loadUser(actor.id);
  if (!user.mfaEnabled) throw new BusinessRuleError('MFA_NOT_ENABLED', 'Two-factor sign-in is off');
  if (!(await verifyCode(user, code))) throw new BusinessRuleError('MFA_CODE_INVALID', 'That code is not right');
  const { codes, hashes } = newRecoveryCodes();
  await prisma.user.update({ where: { id: actor.id }, data: { mfaRecoveryCodes: hashes } });
  await audit.record({ userId: actor.id, action: 'auth.mfa_recovery_codes_regenerated', entity: 'user', entityId: actor.id, ip });
  return { recoveryCodes: codes };
}

/** Turns 2FA off without a code (platform owners helping a locked-out user). */
async function clear(userId) {
  await prisma.user.update({
    where: { id: userId },
    data: {
      mfaEnabled: false,
      mfaSecretEnc: null,
      mfaPendingSecretEnc: null,
      mfaLastUsedStep: null,
      mfaRecoveryCodes: null,
      mfaEnabledAt: null,
    },
  });
  await authCache.invalidate(userId);
}

// ---- Sign-in challenges (kept in Redis for 5 minutes)

const challengeKey = (token) => `mfa:challenge:${sha256(token)}`;

async function createChallenge(userId, method) {
  const token = crypto.randomBytes(32).toString('base64url');
  await redis.set(challengeKey(token), JSON.stringify({ userId, method, attempts: 0 }), 'EX', CHALLENGE_TTL_SEC);
  return token;
}

/**
 * Checks a code against a challenge. On success the challenge is used up and the user returned
 * with their 2FA fields; after 5 wrong codes the challenge is dropped and sign-in starts over.
 */
async function consumeChallenge(token, code) {
  const key = challengeKey(String(token ?? ''));
  const raw = await redis.get(key);
  if (!raw) throw new Unauthorized('This sign-in has expired. Please sign in again.', 'MFA_CHALLENGE_EXPIRED');
  const challenge = JSON.parse(raw);

  const user = await loadUser(challenge.userId);
  const method = await verifyCode(user, code);
  if (!method) {
    challenge.attempts += 1;
    if (challenge.attempts >= CHALLENGE_MAX_ATTEMPTS) {
      await redis.del(key);
      throw new TooManyRequests('Too many wrong codes. Please sign in again.');
    }
    await redis.set(key, JSON.stringify(challenge), 'KEEPTTL');
    throw new Unauthorized('That code is not right', 'MFA_CODE_INVALID');
  }
  // Only one request can use a challenge.
  if ((await redis.del(key)) !== 1) throw new Unauthorized('This sign-in has expired. Please sign in again.', 'MFA_CHALLENGE_EXPIRED');
  return { userId: challenge.userId, method: challenge.method, codeType: method };
}

module.exports = {
  status,
  verifyCode,
  startSetup,
  enable,
  disable,
  regenerateRecoveryCodes,
  clear,
  createChallenge,
  consumeChallenge,
};
