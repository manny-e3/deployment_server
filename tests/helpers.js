// Shared helpers for tests that need users and logged-in sessions.
const argon2 = require('argon2');
const request = require('supertest');
const prisma = require('../models/prisma');
const { redis } = require('../utils/redis');

const PASSWORD = 'correct-horse-battery';
let counter = 0;

/** Empties the auth tables and test Redis (db 1), so each test file starts clean. */
async function resetDb() {
  const dbUrl = process.env.DATABASE_URL || '';
  if (process.env.NODE_ENV !== 'test' || !dbUrl.includes('test')) {
    throw new Error(`Refusing to run resetDb() against non-test database: ${dbUrl}`);
  }
  await prisma.auditLog.deleteMany();
  await prisma.supportMessage.deleteMany(); // and their events
  await prisma.announcement.deleteMany(); // and dismissals
  await prisma.broadcast.deleteMany();
  await prisma.featureFlag.deleteMany(); // and overrides
  await prisma.platformSetting.deleteMany();
  await prisma.analyticsSession.deleteMany(); // and their page views
  await prisma.billingEvent.deleteMany(); // subscriptions, payments and support sessions go with their workspace
  require('../services/featureFlag.service').clearCache();
  require('../services/platformSettings.service').clearCache();
  await prisma.apiToken.deleteMany();
  await prisma.notificationChannel.deleteMany();
  await prisma.refreshToken.deleteMany();
  await prisma.target.deleteMany(); // also removes their env vars and deployments
  await prisma.project.deleteMany();
  await prisma.server.deleteMany();
  await prisma.user.deleteMany();
  await prisma.organization.deleteMany();
  await redis.flushdb();
}

async function createUser(role = 'VIEWER', overrides = {}) {
  counter += 1;
  return prisma.user.create({
    data: {
      name: `${role} ${counter}`,
      email: `${role.toLowerCase()}${counter}@test.local`,
      passwordHash: await argon2.hash(overrides.password ?? PASSWORD, { type: argon2.argon2id }),
      role,
      ...(overrides.isActive !== undefined && { isActive: overrides.isActive }),
    },
  });
}

/** Value of one cookie from a response's Set-Cookie headers. */
function cookieFrom(res, name) {
  const header = (res.headers['set-cookie'] ?? []).find((c) => c.startsWith(`${name}=`));
  return header ? decodeURIComponent(header.split(';')[0].slice(name.length + 1)) : undefined;
}

/** Logs a user in. Returns a cookie-keeping agent and the CSRF token to send on writes. */
async function login(app, user, password = PASSWORD) {
  const agent = request.agent(app);
  const res = await agent
    .post('/api/v1/auth/login')
    .send({ email: user.email, password })
    .expect(200);
  return { agent, csrf: cookieFrom(res, 'csrf_token'), res };
}

/** Fails if any key anywhere in the response body ends in "Enc" (an encrypted column). */
function assertNoEncFields(body, path = 'body') {
  if (Array.isArray(body)) return body.forEach((item, i) => assertNoEncFields(item, `${path}[${i}]`));
  if (body && typeof body === 'object') {
    for (const [key, value] of Object.entries(body)) {
      if (key.endsWith('Enc')) throw new Error(`Response leaks encrypted field ${path}.${key}`);
      assertNoEncFields(value, `${path}.${key}`);
    }
  }
}

module.exports = { PASSWORD, resetDb, createUser, cookieFrom, login, assertNoEncFields };

// ---- Two-factor sign-in and platform staff

/** Turns 2FA on for a user directly in the database. Returns the TOTP secret. */
async function enableMfa(user) {
  const totp = require('../utils/totp');
  const { encrypt } = require('../utils/crypto');
  const authCache = require('../utils/authCache');
  const secret = totp.generateSecret();
  await prisma.user.update({
    where: { id: user.id },
    data: { mfaEnabled: true, mfaSecretEnc: encrypt(secret), mfaEnabledAt: new Date(), mfaRecoveryCodes: [] },
  });
  await authCache.invalidate(user.id);
  return secret;
}

/** Current code for a secret, freeing the replay guard so the same user can sign in again. */
async function currentCode(user, secret) {
  const totp = require('../utils/totp');
  await prisma.user.update({ where: { id: user.id }, data: { mfaLastUsedStep: null } });
  return totp.codeAt(secret, totp.stepAt());
}

/** Signs in a user who has 2FA on: password, then a code. Same shape as login(). */
async function loginWithMfa(app, user, secret) {
  const agent = request.agent(app);
  const first = await agent.post('/api/v1/auth/login').send({ email: user.email, password: PASSWORD }).expect(200);
  if (!first.body.mfaRequired) throw new Error('expected a 2FA challenge');
  const res = await agent
    .post('/api/v1/auth/mfa/verify')
    .send({ mfaToken: first.body.mfaToken, code: await currentCode(user, secret) })
    .expect(200);
  return { agent, csrf: cookieFrom(res, 'csrf_token'), res };
}

/** A platform staff member with 2FA on, signed in. */
async function createPlatformUser(app, platformRole = 'OWNER', role = 'ADMIN') {
  let user = await createUser(role);
  user = await prisma.user.update({ where: { id: user.id }, data: { platformRole, isSuperAdmin: true } });
  const secret = await enableMfa(user);
  const session = await loginWithMfa(app, user, secret);
  return { user, secret, ...session };
}

module.exports.enableMfa = enableMfa;
module.exports.currentCode = currentCode;
module.exports.loginWithMfa = loginWithMfa;
module.exports.createPlatformUser = createPlatformUser;
