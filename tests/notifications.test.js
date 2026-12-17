require('./setup');
const { after, afterEach, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../index');
const prisma = require('../models/prisma');
const { closeConnections } = require('../utils/connections');
const { decrypt } = require('../utils/crypto');
const notificationService = require('../services/notification.service');
const { createUser, login, resetDb } = require('./helpers');

const app = createApp();
const SLACK = 'https://hooks.slack.com/services/T000/B000/abcdefghijklmnop';
const DISCORD = 'https://discord.com/api/webhooks/123/secret-token-wxyz';
const TEAMS = 'https://prod-01.westeurope.logic.azure.com/workflows/abc/triggers/manual/paths/invoke?sig=xyz9';

let admin;
let viewer;
const realFetch = global.fetch;
let sent;

after(closeConnections);
afterEach(() => {
  global.fetch = realFetch;
});

const as = (session, method, url) => session.agent[method](`/api/v1${url}`).set('X-CSRF-Token', session.csrf);

function stubChat(status = 200) {
  sent = [];
  global.fetch = async (url, opts) => {
    sent.push({ url: String(url), body: JSON.parse(opts.body), redirect: opts.redirect });
    return new Response('ok', { status });
  };
}

beforeEach(async () => {
  await resetDb();
  admin = await login(app, await createUser('ADMIN'));
  viewer = await login(app, await createUser('VIEWER'));
});

describe('notification channel settings', () => {
  it('saves a webhook encrypted and only shows it masked', async () => {
    const { body } = await as(admin, 'put', '/notifications/channels/slack')
      .send({ webhookUrl: SLACK, enabled: true, onStart: true })
      .expect(200);

    assert.equal(body.kind, 'SLACK');
    assert.equal(body.webhookUrlMasked, 'https://hooks.slack.com/…mnop');
    assert.equal(body.onStart, true);
    assert.ok(!JSON.stringify(body).includes('B000'));

    const row = await prisma.notificationChannel.findFirst();
    assert.ok(!row.webhookUrlEnc.includes('hooks.slack.com'));
    assert.equal(decrypt(row.webhookUrlEnc), SLACK);

    const list = (await as(admin, 'get', '/notifications/channels').expect(200)).body.items;
    assert.deepEqual(list.map((c) => [c.kind, c.configured]), [['SLACK', true], ['TEAMS', false], ['DISCORD', false]]);
  });

  it('keeps the stored URL when only the events change', async () => {
    await as(admin, 'put', '/notifications/channels/discord').send({ webhookUrl: DISCORD }).expect(200);
    await as(admin, 'put', '/notifications/channels/discord').send({ onSuccess: false }).expect(200);
    const row = await prisma.notificationChannel.findFirst();
    assert.equal(decrypt(row.webhookUrlEnc), DISCORD);
    assert.equal(row.onSuccess, false);
  });

  it("only accepts HTTPS URLs on each service's webhook hosts", async () => {
    const bad = [
      ['slack', 'http://hooks.slack.com/services/x'],
      ['slack', 'https://evil.test/services/x'],
      ['slack', 'https://hooks.slack.com.evil.test/x'],
      ['slack', 'https://hooks.slack.com:8443/x'],
      ['discord', 'https://discord.com/not-a-webhook'],
      ['teams', 'https://169.254.169.254/latest/meta-data'],
      ['teams', 'https://localhost/x'],
    ];
    for (const [kind, webhookUrl] of bad) {
      const res = await as(admin, 'put', `/notifications/channels/${kind}`).send({ webhookUrl });
      assert.equal(res.status, 400, `${kind} ${webhookUrl}`);
    }
    await as(admin, 'put', '/notifications/channels/teams').send({ webhookUrl: TEAMS }).expect(200);
    await as(admin, 'put', '/notifications/channels/teams')
      .send({ webhookUrl: 'https://acme.webhook.office.com/webhookb2/x' })
      .expect(200);
  });

  it('requires a URL the first time and rejects unknown kinds', async () => {
    await as(admin, 'put', '/notifications/channels/slack').send({ enabled: true }).expect(400);
    await as(admin, 'put', '/notifications/channels/email').send({ webhookUrl: SLACK }).expect(400);
  });

  it('is for admins only', async () => {
    await as(viewer, 'get', '/notifications/channels').expect(403);
    await as(viewer, 'put', '/notifications/channels/slack').send({ webhookUrl: SLACK }).expect(403);
  });

  it('removes a channel', async () => {
    await as(admin, 'put', '/notifications/channels/slack').send({ webhookUrl: SLACK }).expect(200);
    await as(admin, 'delete', '/notifications/channels/slack').expect(204);
    assert.equal(await prisma.notificationChannel.count(), 0);
    await as(admin, 'delete', '/notifications/channels/slack').expect(404);
  });
});

describe('sending', () => {
  it('sends a test message and records the delivery', async () => {
    await as(admin, 'put', '/notifications/channels/slack').send({ webhookUrl: SLACK }).expect(200);
    stubChat();
    const { body } = await as(admin, 'post', '/notifications/channels/slack/test').expect(200);
    assert.deepEqual(body, { ok: true, status: 'ok' });
    assert.equal(sent[0].url, SLACK);
    assert.equal(sent[0].redirect, 'error');
    const row = await prisma.notificationChannel.findFirst();
    assert.equal(row.lastDeliveryStatus, 'ok');
  });

  it('reports a failed test message', async () => {
    await as(admin, 'put', '/notifications/channels/slack').send({ webhookUrl: SLACK }).expect(200);
    stubChat(404);
    const { body } = await as(admin, 'post', '/notifications/channels/slack/test').expect(200);
    assert.deepEqual(body, { ok: false, status: 'HTTP 404' });
  });

  it('sends deploy events only to enabled channels that want them', async () => {
    await as(admin, 'put', '/notifications/channels/slack').send({ webhookUrl: SLACK, onStart: true }).expect(200);
    await as(admin, 'put', '/notifications/channels/discord').send({ webhookUrl: DISCORD, onSuccess: false }).expect(200);
    await as(admin, 'put', '/notifications/channels/teams').send({ webhookUrl: TEAMS, enabled: false }).expect(200);
    const details = { organizationId: null, projectName: 'Shop', targetName: 'Production', branch: 'main' };

    stubChat();
    await notificationService.notifyDeployment('started', details);
    assert.deepEqual(sent.map((s) => s.url), [SLACK]);

    stubChat();
    await notificationService.notifyDeployment('SUCCESS', details);
    assert.deepEqual(sent.map((s) => s.url), [SLACK]);

    stubChat();
    await notificationService.notifyDeployment('FAILED', { ...details, error: 'exit 1' });
    assert.deepEqual(sent.map((s) => s.url).sort(), [DISCORD, SLACK].sort());
  });

  it('never throws when a chat service is down', async () => {
    await as(admin, 'put', '/notifications/channels/slack').send({ webhookUrl: SLACK }).expect(200);
    global.fetch = async () => {
      throw new Error('ECONNRESET');
    };
    await notificationService.notifyDeployment('SUCCESS', { organizationId: null, projectName: 'Shop', targetName: 'P', branch: 'main' });
    const row = await prisma.notificationChannel.findFirst();
    assert.equal(row.lastDeliveryStatus, 'ECONNRESET');
  });
});

describe('message formats', () => {
  const event = {
    event: 'FAILED',
    projectName: 'Shop <b>',
    targetName: 'Production',
    branch: 'main',
    commitSha: 'a'.repeat(40),
    commitMessage: 'fix: @everyone <!channel> hi',
    error: 'boom',
    url: 'https://app.test/deployments',
  };

  it('Slack: escapes control characters', () => {
    const json = JSON.stringify(notificationService.buildPayload('SLACK', event));
    assert.ok(!json.includes('<!channel>'));
    assert.ok(json.includes('&lt;!channel&gt;'));
  });

  it('Discord: disables mentions', () => {
    const p = notificationService.buildPayload('DISCORD', event);
    assert.deepEqual(p.allowed_mentions, { parse: [] });
    assert.equal(p.embeds[0].color, 0xdc2626);
  });

  it('Teams: an Adaptive Card with the facts and a link', () => {
    const card = notificationService.buildPayload('TEAMS', event).attachments[0].content;
    assert.equal(card.type, 'AdaptiveCard');
    assert.ok(card.body[1].facts.some((f) => f.title === 'Error' && f.value === 'boom'));
    assert.equal(card.actions[0].url, event.url);
  });
});
