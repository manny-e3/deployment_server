require('./setup');
const { after, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../index');
const prisma = require('../models/prisma');
const { env } = require('../utils/env');
const { closeConnections } = require('../utils/connections');
const { encrypt } = require('../utils/crypto');
const { csvCell } = require('../services/platformAudit.service');
const { assertNoEncFields, createPlatformUser, createUser, login, resetDb } = require('./helpers');

const app = createApp();
after(closeConnections);

const as = (session, method, url) => session.agent[method](`/api/v1/platform${url}`).set('X-CSRF-Token', session.csrf);
const reason = 'Customer asked via support ticket';

let owner;
let org;
let member;

beforeEach(async () => {
  await resetDb();
  owner = await createPlatformUser(app, 'OWNER');
  org = await prisma.organization.create({ data: { name: 'Acme', slug: 'acme' } });
  member = await createUser('ADMIN');
  member = await prisma.user.update({ where: { id: member.id }, data: { organizationId: org.id } });
});

describe('who can use the platform console', () => {
  it('turns away people without a platform role', async () => {
    const session = await login(app, member);
    const res = await as(session, 'get', '/overview').expect(403);
    assert.equal(res.body.error.code, 'PLATFORM_ROLE_REQUIRED');
  });

  it('needs two-factor sign-in turned on', async () => {
    const user = await createUser('ADMIN');
    await prisma.user.update({ where: { id: user.id }, data: { platformRole: 'OWNER', isSuperAdmin: true } });
    const session = await login(app, user);
    const res = await as(session, 'get', '/overview').expect(403);
    assert.equal(res.body.error.code, 'MFA_REQUIRED');
  });

  it('lets PLATFORM_REQUIRE_MFA=false skip the 2FA rule', async () => {
    const user = await createUser('ADMIN');
    await prisma.user.update({ where: { id: user.id }, data: { platformRole: 'READONLY', isSuperAdmin: true } });
    const session = await login(app, user);
    env.PLATFORM_REQUIRE_MFA = false;
    try {
      await as(session, 'get', '/overview').expect(200);
    } finally {
      env.PLATFORM_REQUIRE_MFA = true;
    }
  });

  it('limits each role to what it may do', async () => {
    const readonly = await createPlatformUser(app, 'READONLY');
    const support = await createPlatformUser(app, 'SUPPORT');

    await as(readonly, 'get', '/organizations').expect(200);
    await as(readonly, 'post', `/users/${member.id}/force-logout`).send({ reason }).expect(403);
    await as(support, 'post', `/users/${member.id}/force-logout`).send({ reason }).expect(200);
    const tooLow = await as(support, 'patch', `/organizations/${org.id}/status`).send({ isActive: false, reason }).expect(403);
    assert.equal(tooLow.body.error.code, 'PLATFORM_ROLE_TOO_LOW');
    await as(support, 'get', '/backups').expect(403);
  });
});

describe('workspaces', () => {
  it('lists with paging and filters', async () => {
    for (let i = 0; i < 4; i += 1) await prisma.organization.create({ data: { name: `Org ${i}`, isActive: i % 2 === 0 } });

    const first = (await as(owner, 'get', '/organizations?page=1&pageSize=2').expect(200)).body;
    assert.equal(first.organizations.length, 2);
    assert.equal(first.total, 5);
    assert.equal(first.page, 1);
    const suspended = (await as(owner, 'get', '/organizations?status=suspended').expect(200)).body;
    assert.equal(suspended.total, 2);
    await as(owner, 'get', '/organizations?pageSize=1000').expect(400);
  });

  it('shows a workspace in detail without any secrets', async () => {
    const server = await prisma.server.create({
      data: {
        organizationId: org.id,
        name: 'Web 1',
        host: '10.0.0.1',
        username: 'deploy',
        authType: 'PASSWORD',
        secretEnc: encrypt('hunter2'),
        setupToken: 'setup-token-secret',
      },
    });
    const project = await prisma.project.create({
      data: {
        organizationId: org.id,
        name: 'Shop',
        repoUrl: 'https://user:ghp_secret@github.com/acme/shop.git',
        webhookSecretEnc: encrypt('s'),
      },
    });
    await prisma.target.create({
      data: { projectId: project.id, serverId: server.id, name: 'Prod', path: '/var/www/shop', preDeploy: '', postDeploy: '' },
    });
    await prisma.notificationChannel.create({
      data: { organizationId: org.id, kind: 'SLACK', webhookUrlEnc: encrypt('https://hooks.slack.com/services/T/B/x') },
    });

    const { body } = await as(owner, 'get', `/organizations/${org.id}`).expect(200);
    assertNoEncFields(body);
    const text = JSON.stringify(body);
    for (const secret of ['hunter2', 'setup-token-secret', 'ghp_secret', 'hooks.slack.com', 'inviteToken', 'passwordHash']) {
      assert.ok(!text.includes(secret), `leaks ${secret}`);
    }
    assert.equal(body.members[0].email, member.email);
    assert.equal(body.projects[0].repoUrl, 'https://github.com/acme/shop.git');
    assert.equal(body.servers[0].targetCount, 1);
    assert.deepEqual(body.usage.notificationChannels.map((c) => c.kind), ['SLACK']);
  });

  it('suspends with a reason, signs members out and files the action under the workspace', async () => {
    const memberSession = await login(app, member);

    await as(owner, 'patch', `/organizations/${org.id}/status`).send({ isActive: false }).expect(400);
    await as(owner, 'patch', `/organizations/${org.id}/status`).send({ isActive: false, reason }).expect(200);

    await memberSession.agent.get('/api/v1/auth/me').expect(401);
    const entry = await prisma.auditLog.findFirst({ where: { action: 'platform.org_suspended' } });
    assert.equal(entry.organizationId, org.id);
    assert.equal(entry.isPlatformAction, true);
    assert.equal(entry.userId, owner.user.id);
    assert.equal(entry.details.reason, reason);
  });

  it('keeps support notes', async () => {
    const support = await createPlatformUser(app, 'SUPPORT');
    await as(support, 'post', `/organizations/${org.id}/notes`).send({ body: 'Called about billing' }).expect(201);
    const { body } = await as(owner, 'get', `/organizations/${org.id}`).expect(200);
    assert.equal(body.notes[0].body, 'Called about billing');
    assert.equal(body.notes[0].author.id, support.user.id);
  });

  it('creates a workspace, refusing a duplicate', async () => {
    await as(owner, 'post', '/organizations').send({ name: 'Globex', slug: 'globex', reason }).expect(201);
    await as(owner, 'post', '/organizations').send({ name: 'Globex', reason }).expect(409);
  });
});

describe('people', () => {
  it('lists with filters and shows detail without secrets', async () => {
    const list = (await as(owner, 'get', `/users?organizationId=${org.id}`).expect(200)).body;
    assert.deepEqual(list.users.map((u) => u.id), [member.id]);
    const staff = (await as(owner, 'get', '/users?platformRole=any').expect(200)).body;
    assert.deepEqual(staff.users.map((u) => u.id), [owner.user.id]);

    await login(app, member);
    const { body } = await as(owner, 'get', `/users/${member.id}`).expect(200);
    assertNoEncFields(body);
    assert.equal(body.user.passwordHash, undefined);
    assert.equal(body.sessions.length, 1);
    assert.deepEqual(body.user.signInMethods, ['password']);
  });

  it('sends a password reset and a new confirmation email', async () => {
    const support = await createPlatformUser(app, 'SUPPORT');
    await as(support, 'post', `/users/${member.id}/password-reset`).send({ reason }).expect(200);
    assert.equal(await prisma.passwordResetToken.count({ where: { userId: member.id } }), 1);

    const already = await as(support, 'post', `/users/${member.id}/resend-verification`).send({ reason }).expect(422);
    assert.equal(already.body.error.code, 'ALREADY_VERIFIED');
    await prisma.user.update({ where: { id: member.id }, data: { isEmailVerified: false } });
    await as(support, 'post', `/users/${member.id}/resend-verification`).send({ reason }).expect(200);
    assert.equal(await prisma.emailConfirmationToken.count({ where: { userId: member.id } }), 1);
  });

  it('signs a user out everywhere', async () => {
    const session = await login(app, member);
    await as(owner, 'post', `/users/${member.id}/force-logout`).send({ reason }).expect(200);
    await session.agent.get('/api/v1/auth/me').expect(401);
    assert.equal(await prisma.refreshToken.count({ where: { userId: member.id, revokedAt: null } }), 0);
  });

  it('revokes a user’s API tokens', async () => {
    await prisma.apiToken.create({
      data: {
        organizationId: org.id,
        createdById: member.id,
        name: 'CI',
        prefix: 'dp_live_abc',
        tokenHash: 'a'.repeat(64),
        scope: 'DEPLOY_READ',
      },
    });
    const { body } = await as(owner, 'post', `/users/${member.id}/revoke-tokens`).send({ reason }).expect(200);
    assert.equal(body.revoked, 1);
  });

  it('grants and changes platform roles, keeping isSuperAdmin in step', async () => {
    await as(owner, 'patch', `/users/${member.id}/platform-role`).send({ platformRole: 'SUPPORT', reason }).expect(200);
    let row = await prisma.user.findUnique({ where: { id: member.id } });
    assert.deepEqual([row.platformRole, row.isSuperAdmin], ['SUPPORT', true]);

    await as(owner, 'patch', `/users/${member.id}/platform-role`).send({ platformRole: null, reason }).expect(200);
    row = await prisma.user.findUnique({ where: { id: member.id } });
    assert.deepEqual([row.platformRole, row.isSuperAdmin], [null, false]);
  });

  it('never lets you change your own role', async () => {
    const res = await as(owner, 'patch', `/users/${owner.user.id}/platform-role`).send({ platformRole: null, reason }).expect(400);
    assert.equal(res.body.error.code, 'SELF_ACTION');
  });

  it('never removes or suspends the last active owner', async () => {
    const svc = require('../services/platform.service');
    const other = await createPlatformUser(app, 'OWNER');
    // Two owners: one may demote the other.
    await as(other, 'patch', `/users/${owner.user.id}/platform-role`).send({ platformRole: 'SUPPORT', reason }).expect(200);

    // Now other is the only owner left.
    const isLast = (err) => err.code === 'LAST_PLATFORM_OWNER';
    await assert.rejects(svc.setPlatformRole(other.user.id, { platformRole: 'READONLY', reason }, owner.user, '::1'), isLast);
    await assert.rejects(svc.setUserStatus(other.user.id, { isActive: false, reason }, owner.user, '::1'), isLast);
  });

  it('resets another user’s 2FA and signs them out', async () => {
    const support = await createPlatformUser(app, 'SUPPORT');
    await as(owner, 'post', `/users/${support.user.id}/mfa-reset`).send({ reason }).expect(200);
    const row = await prisma.user.findUnique({ where: { id: support.user.id } });
    assert.deepEqual([row.mfaEnabled, row.mfaSecretEnc], [false, null]);
    await support.agent.get('/api/v1/auth/me').expect(401);
  });
});

describe('audit explorer', () => {
  beforeEach(async () => {
    await as(owner, 'post', `/users/${member.id}/force-logout`).send({ reason }).expect(200);
    await prisma.auditLog.create({
      data: { action: 'deploy.started', entity: 'deployment', organizationId: org.id, actorType: 'API_TOKEN' },
    });
  });

  it('filters by workspace, action prefix, actor type and platform actions', async () => {
    const byOrg = (await as(owner, 'get', `/audit-logs?organizationId=${org.id}`).expect(200)).body;
    assert.deepEqual(byOrg.logs.map((l) => l.action).sort(), ['deploy.started', 'platform.user_logged_out']);

    const platformOnly = (await as(owner, 'get', '/audit-logs?platformOnly=true').expect(200)).body;
    assert.ok(platformOnly.logs.every((l) => l.isPlatformAction));
    assert.ok(platformOnly.total >= 1);

    const prefix = (await as(owner, 'get', '/audit-logs?action=deploy.*').expect(200)).body;
    assert.deepEqual(prefix.logs.map((l) => l.action), ['deploy.started']);
    const tokens = (await as(owner, 'get', '/audit-logs?actorType=API_TOKEN').expect(200)).body;
    assert.equal(tokens.total, 1);

    const paged = (await as(owner, 'get', '/audit-logs?pageSize=1&page=2').expect(200)).body;
    assert.equal(paged.logs.length, 1);
    assert.ok(paged.total >= 3);
  });

  it('exports CSV for SUPPORT and up, and audits the export', async () => {
    const readonly = await createPlatformUser(app, 'READONLY');
    await as(readonly, 'get', '/audit-logs/export').expect(403);

    const res = await as(owner, 'get', `/audit-logs/export?organizationId=${org.id}`).expect(200);
    assert.match(res.headers['content-type'], /^text\/csv/);
    assert.match(res.headers['content-disposition'], /attachment; filename="audit-log-/);
    const lines = res.text.trim().split('\r\n');
    assert.match(lines[0], /^id,created_at,actor_type/);
    assert.equal(lines.length, 3);
    assert.ok(await prisma.auditLog.findFirst({ where: { action: 'platform.audit_exported' } }));
  });

  it('escapes CSV cells and defuses spreadsheet formulas', () => {
    assert.equal(csvCell('a,b'), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
    assert.equal(csvCell('-1+1'), "'-1+1");
    assert.equal(csvCell({ a: 1 }), '"{""a"":1}"');
    assert.equal(csvCell(null), '');
  });
});

describe('deployments and backups', () => {
  it('pages cross-workspace deployments', async () => {
    const { body } = await as(owner, 'get', '/deployments?pageSize=10').expect(200);
    assert.deepEqual([body.deployments, body.total, body.pageSize], [[], 0, 10]);
  });

  it('needs a reason to start a backup', async () => {
    await as(owner, 'post', '/backup').send({}).expect(400);
  });
});
