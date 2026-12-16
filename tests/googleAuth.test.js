require('./setup');
const { after, before, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../index');
const prisma = require('../models/prisma');
const authService = require('../services/auth.service');
const { closeConnections } = require('../utils/connections');
const { resetDb } = require('./helpers');

const app = createApp();

before(resetDb);
after(closeConnections);

describe('Google OAuth', () => {
  beforeEach(resetDb);

  it('GET /api/v1/auth/google redirects to Google OAuth with state cookie', async () => {
    const res = await request(app).get('/api/v1/auth/google');
    assert.equal(res.status, 302);
    assert.match(res.headers.location, /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
    assert.match(res.headers.location, /scope=openid\+email\+profile/);
    const setCookies = res.headers['set-cookie'] || [];
    assert.ok(setCookies.some((c) => c.startsWith('oauth_state=')));
  });

  it('GET /api/v1/auth/google/callback rejects missing or mismatched state', async () => {
    const res = await request(app)
      .get('/api/v1/auth/google/callback?code=fake&state=wrong')
      .set('Cookie', 'oauth_state=expected');
    assert.equal(res.status, 302);
    assert.match(res.headers.location, /\/login\?error=/);
  });

  it('POST /api/v1/auth/google/exchange rejects invalid code', async () => {
    const res = await request(app)
      .post('/api/v1/auth/google/exchange')
      .send({ code: 'non-existent-code' });
    assert.equal(res.status, 400);
    assert.equal(res.body?.error?.code, 'EXPIRED_OAUTH_CODE');
  });

  it('loginWithGoogle creates a new user + org on first login and links on subsequent logins', async () => {
    const first = await authService.loginWithGoogle({
      googleId: 'google-sub-123',
      email: 'OAuthUser@Example.com',
      name: 'OAuth User',
      avatarUrl: 'https://lh3.googleusercontent.com/a/example',
      ip: '127.0.0.1',
    });

    assert.equal(first.user.email, 'oauthuser@example.com');
    assert.equal(first.user.role, 'ADMIN');
    assert.equal(first.user.isEmailVerified, true);
    assert.equal(first.user.avatarUrl, 'https://lh3.googleusercontent.com/a/example');
    assert.ok(first.user.organizationId);
    assert.ok(first.tokens.accessToken);
    assert.ok(first.tokens.refreshToken);

    const dbUser = await prisma.user.findUnique({ where: { id: first.user.id } });
    assert.equal(dbUser.googleId, 'google-sub-123');
    assert.equal(dbUser.passwordHash, null);

    // Second login with same googleId reuses the same user
    const second = await authService.loginWithGoogle({
      googleId: 'google-sub-123',
      email: 'oauthuser@example.com',
      name: 'OAuth User',
      ip: '127.0.0.1',
    });
    assert.equal(second.user.id, first.user.id);
  });
});
