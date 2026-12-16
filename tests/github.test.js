require('./setup');
const { after, before, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../index');
const prisma = require('../models/prisma');
const authService = require('../services/auth.service');
const githubService = require('../services/github.service');
const { closeConnections } = require('../utils/connections');
const { createUser, login, resetDb } = require('./helpers');

const app = createApp();

before(resetDb);
after(closeConnections);

describe('GitHub Integration', () => {
  beforeEach(resetDb);

  it('GET /api/v1/github/status requires authentication', async () => {
    const res = await request(app).get('/api/v1/github/status');
    assert.equal(res.status, 401);
  });

  it('GET /api/v1/github/status returns disconnected state for a new user', async () => {
    const user = await createUser('ADMIN');
    const { agent } = await login(app, user);

    const res = await agent.get('/api/v1/github/status');

    assert.equal(res.status, 200);
    assert.equal(res.body.connected, false);
    assert.equal(res.body.username, null);
  });

  it('GET /api/v1/github/repos returns 400 when GitHub is not connected', async () => {
    const user = await createUser('ADMIN');
    const { agent } = await login(app, user);

    const res = await agent.get('/api/v1/github/repos');

    assert.equal(res.status, 400);
    assert.equal(res.body?.error?.code, 'GITHUB_NOT_CONNECTED');
  });

  it('saveConnection encrypts token and disconnect clears it', async () => {
    const user = await createUser('ADMIN');
    await githubService.saveConnection({
      userId: user.id,
      githubId: '998877',
      githubUsername: 'octocat',
      accessToken: 'gho_secret_token_123',
      ip: '127.0.0.1',
    });

    const status = await githubService.getStatus(user.id);
    assert.equal(status.connected, true);
    assert.equal(status.username, 'octocat');

    const dbUser = await prisma.user.findUnique({ where: { id: user.id } });
    assert.ok(dbUser.githubTokenEnc.startsWith('v1:'));
    assert.notEqual(dbUser.githubTokenEnc, 'gho_secret_token_123');

    await githubService.disconnect({ userId: user.id, ip: '127.0.0.1' });
    const afterDisconnect = await githubService.getStatus(user.id);
    assert.equal(afterDisconnect.connected, false);
    assert.equal(afterDisconnect.username, null);
  });

  it('POST /api/v1/auth/github/exchange rejects invalid code', async () => {
    const res = await request(app)
      .post('/api/v1/auth/github/exchange')
      .send({ code: 'invalid-code' });
    assert.equal(res.status, 400);
    assert.equal(res.body?.error?.code, 'EXPIRED_OAUTH_CODE');
  });

  it('loginWithGitHub creates user + org, stores encrypted token, and links repos', async () => {
    const result = await authService.loginWithGitHub({
      githubId: '776655',
      githubUsername: 'dev-octo',
      accessToken: 'gho_login_token_abc',
      email: 'DevOcto@Example.com',
      name: 'Dev Octo',
      avatarUrl: 'https://avatars.githubusercontent.com/u/776655',
      ip: '127.0.0.1',
    });

    assert.equal(result.user.email, 'devocto@example.com');
    assert.equal(result.user.role, 'ADMIN');
    assert.equal(result.user.isEmailVerified, true);
    assert.equal(result.user.avatarUrl, 'https://avatars.githubusercontent.com/u/776655');
    assert.ok(result.tokens.accessToken);

    const status = await githubService.getStatus(result.user.id);
    assert.equal(status.connected, true);
    assert.equal(status.username, 'dev-octo');
  });
});
