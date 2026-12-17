require('./setup');
const { after, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../index');
const prisma = require('../models/prisma');
const { closeConnections } = require('../utils/connections');
const totp = require('../utils/totp');
const authService = require('../services/auth.service');
const { saveOAuthExchange } = require('../utils/oauthExchange');
const { PASSWORD, createUser, currentCode, enableMfa, login, loginWithMfa, resetDb } = require('./helpers');

const app = createApp();
after(closeConnections);
beforeEach(resetDb);

const as = (session, method, url) => session.agent[method](`/api/v1${url}`).set('X-CSRF-Token', session.csrf);

describe('TOTP codes', () => {
  it('matches the RFC 6238 test vectors (SHA-1)', () => {
    const secret = totp.base32Encode(Buffer.from('12345678901234567890'));
    assert.equal(totp.codeAt(secret, totp.stepAt(59 * 1000)), '287082');
    assert.equal(totp.codeAt(secret, totp.stepAt(1111111109 * 1000)), '081804');
  });

  it('accepts the step before and after, and nothing further', () => {
    const secret = totp.generateSecret();
    const now = Date.now();
    const step = totp.stepAt(now);
    assert.equal(totp.matchStep(secret, totp.codeAt(secret, step - 1), { now }), step - 1);
    assert.equal(totp.matchStep(secret, totp.codeAt(secret, step + 1), { now }), step + 1);
    assert.equal(totp.matchStep(secret, totp.codeAt(secret, step - 3), { now }), null);
    assert.equal(totp.matchStep(secret, 'abcdef', { now }), null);
  });
});

describe('turning 2FA on and off', () => {
  it('sets up with a first code, returns 10 recovery codes once and stores secrets encrypted', async () => {
    const user = await createUser('VIEWER');
    const session = await login(app, user);

    const setup = (await as(session, 'post', '/auth/mfa/setup').expect(200)).body;
    assert.match(setup.secret, /^[A-Z2-7]{32}$/);
    assert.match(setup.otpauthUrl, /^otpauth:\/\/totp\//);

    await as(session, 'post', '/auth/mfa/enable').send({ code: '000000' }).expect(422);
    const code = totp.codeAt(setup.secret, totp.stepAt());
    const enabled = (await as(session, 'post', '/auth/mfa/enable').send({ code }).expect(200)).body;
    assert.equal(enabled.recoveryCodes.length, 10);

    const row = await prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(row.mfaEnabled, true);
    assert.notEqual(row.mfaSecretEnc, setup.secret);
    assert.equal(row.mfaPendingSecretEnc, null);
    assert.ok(!JSON.stringify(row.mfaRecoveryCodes).includes(enabled.recoveryCodes[0]));

    const status = (await as(session, 'get', '/auth/mfa').expect(200)).body;
    assert.deepEqual([status.enabled, status.recoveryCodesLeft], [true, 10]);
    assert.equal((await as(session, 'get', '/auth/me').expect(200)).body.mfaEnabled, true);
  });

  it('needs a valid code to turn 2FA off', async () => {
    const user = await createUser('VIEWER');
    const secret = await enableMfa(user);
    const session = await loginWithMfa(app, user, secret);

    await as(session, 'post', '/auth/mfa/disable').send({ code: '123456' }).expect(422);
    await as(session, 'post', '/auth/mfa/disable').send({ code: await currentCode(user, secret) }).expect(200);
    assert.equal((await prisma.user.findUnique({ where: { id: user.id } })).mfaEnabled, false);
  });
});

describe('signing in with 2FA', () => {
  it('gives a challenge instead of a session, then signs in with a code', async () => {
    const user = await createUser('VIEWER');
    const secret = await enableMfa(user);

    const agent = request.agent(app);
    const first = await agent.post('/api/v1/auth/login').send({ email: user.email, password: PASSWORD }).expect(200);
    assert.equal(first.body.mfaRequired, true);
    assert.equal(first.body.accessToken, undefined);
    assert.equal(first.headers['set-cookie'], undefined);
    await agent.get('/api/v1/auth/me').expect(401);

    const res = await agent
      .post('/api/v1/auth/mfa/verify')
      .send({ mfaToken: first.body.mfaToken, code: await currentCode(user, secret) })
      .expect(200);
    assert.equal(res.body.email, user.email);
    await agent.get('/api/v1/auth/me').expect(200);

    const entry = await prisma.auditLog.findFirst({ where: { userId: user.id, action: 'auth.login' } });
    assert.equal(entry.details.secondFactor, 'totp');
  });

  it('refuses a code that was already used', async () => {
    const user = await createUser('VIEWER');
    const secret = await enableMfa(user);
    const code = await currentCode(user, secret);

    const challenge = async () =>
      (await request(app).post('/api/v1/auth/login').send({ email: user.email, password: PASSWORD })).body.mfaToken;
    await request(app).post('/api/v1/auth/mfa/verify').send({ mfaToken: await challenge(), code }).expect(200);
    const replay = await request(app).post('/api/v1/auth/mfa/verify').send({ mfaToken: await challenge(), code }).expect(401);
    assert.equal(replay.body.error.code, 'MFA_CODE_INVALID');
  });

  it('accepts a recovery code once', async () => {
    const user = await createUser('VIEWER');
    const session = await login(app, user);
    const { secret } = (await as(session, 'post', '/auth/mfa/setup')).body;
    const { recoveryCodes } = (
      await as(session, 'post', '/auth/mfa/enable').send({ code: totp.codeAt(secret, totp.stepAt()) })
    ).body;

    const challenge = async () =>
      (await request(app).post('/api/v1/auth/login').send({ email: user.email, password: PASSWORD })).body.mfaToken;
    const code = recoveryCodes[3].toUpperCase(); // case and dash don't matter
    await request(app).post('/api/v1/auth/mfa/verify').send({ mfaToken: await challenge(), code }).expect(200);
    await request(app).post('/api/v1/auth/mfa/verify').send({ mfaToken: await challenge(), code }).expect(401);

    const row = await prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(row.mfaRecoveryCodes.length, 9);
  });

  it('drops the challenge after 5 wrong codes', async () => {
    const user = await createUser('VIEWER');
    const secret = await enableMfa(user);
    const { mfaToken } = (await request(app).post('/api/v1/auth/login').send({ email: user.email, password: PASSWORD })).body;

    for (let i = 0; i < 4; i += 1) {
      await request(app).post('/api/v1/auth/mfa/verify').send({ mfaToken, code: '000000' }).expect(401);
    }
    await request(app).post('/api/v1/auth/mfa/verify').send({ mfaToken, code: '000000' }).expect(429);
    const gone = await request(app)
      .post('/api/v1/auth/mfa/verify')
      .send({ mfaToken, code: await currentCode(user, secret) })
      .expect(401);
    assert.equal(gone.body.error.code, 'MFA_CHALLENGE_EXPIRED');
  });

  it('asks Google sign-ins for a code too', async () => {
    const user = await createUser('VIEWER');
    await enableMfa(user);

    const result = await authService.loginWithGoogle({ googleId: 'g-123', email: user.email, name: user.name, ip: '127.0.0.1' });
    assert.ok(result.mfa?.mfaToken);
    assert.equal(result.tokens, undefined);

    await saveOAuthExchange('exchange-code-1', { mfa: result.mfa });
    const res = await request(app).post('/api/v1/auth/google/exchange').send({ code: 'exchange-code-1' }).expect(200);
    assert.deepEqual(res.body, { mfaRequired: true, mfaToken: result.mfa.mfaToken });
  });
});

describe('audit log scoping', () => {
  it('shows a workspace admin only their own workspace', async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({ data: { name: 'A' } }),
      prisma.organization.create({ data: { name: 'B' } }),
    ]);
    const adminA = await createUser('ADMIN');
    const adminB = await createUser('ADMIN');
    await prisma.user.update({ where: { id: adminA.id }, data: { organizationId: orgA.id } });
    await prisma.user.update({ where: { id: adminB.id }, data: { organizationId: orgB.id } });

    const sessionA = await login(app, adminA);
    await login(app, adminB);

    const { body } = await as(sessionA, 'get', '/audit-logs').expect(200);
    const entries = body.entries ?? body.logs ?? body.items ?? body;
    assert.ok(entries.length > 0);
    assert.ok(entries.every((e) => e.userId !== adminB.id && e.user?.id !== adminB.id));

    const rowB = await prisma.auditLog.findFirst({ where: { userId: adminB.id, action: 'auth.login' } });
    assert.equal(rowB.organizationId, orgB.id);
    assert.equal(rowB.actorType, 'USER');
  });
});
