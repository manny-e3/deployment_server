// Deploy alerts to chat: Slack, Microsoft Teams and Discord incoming webhooks.
//
// Webhook URLs are secrets (anyone holding one can post to the channel), so they are stored
// encrypted and only shown masked. The server POSTs to them, so to prevent server-side request
// forgery only HTTPS URLs on each service's official webhook hosts are accepted.
const prisma = require('../models/prisma');
const featureFlags = require('./featureFlag.service');
const audit = require('./audit.service');
const { encrypt, decrypt } = require('../utils/crypto');
const { env } = require('../utils/env');
const { logger } = require('../utils/logger');
const { BusinessRuleError, NotFound, ValidationError } = require('../utils/errors');

const KINDS = ['SLACK', 'TEAMS', 'DISCORD'];
const SEND_TIMEOUT_MS = 8000;

// Which hosts each kind may post to.
const ALLOWED_HOSTS = {
  SLACK: (h) => h === 'hooks.slack.com',
  DISCORD: (h) => ['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com'].includes(h),
  // Classic Office 365 connectors and the Power Automate "Workflows" that replace them.
  TEAMS: (h) =>
    h.endsWith('.webhook.office.com') ||
    h.endsWith('.logic.azure.com') ||
    h.endsWith('.api.powerplatform.com'),
};

const HINTS = {
  SLACK: 'https://hooks.slack.com/services/…',
  DISCORD: 'https://discord.com/api/webhooks/…',
  TEAMS: 'a Teams Workflows URL (…logic.azure.com or …api.powerplatform.com) or …webhook.office.com',
};

/** Throws a field error unless url is an HTTPS webhook on the kind's official hosts. */
function assertWebhookUrl(kind, url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new ValidationError([{ field: 'body.webhookUrl', message: 'is not a valid URL' }]);
  }
  const host = parsed.hostname.toLowerCase();
  const pathOk = kind !== 'DISCORD' || parsed.pathname.startsWith('/api/webhooks/');
  if (parsed.protocol !== 'https:' || parsed.port || parsed.username || !ALLOWED_HOSTS[kind](host) || !pathOk) {
    throw new ValidationError([{ field: 'body.webhookUrl', message: `must be ${HINTS[kind]}` }]);
  }
}

// "https://hooks.slack.com/services/T00/B00/xxxx" -> "https://hooks.slack.com/…xxxx"
const maskUrl = (url) => {
  try {
    const u = new URL(url);
    return `${u.origin}/…${url.slice(-4)}`;
  } catch {
    return '…';
  }
};

const present = (row) => {
  let url = '';
  try {
    url = decrypt(row.webhookUrlEnc);
  } catch {
    // A URL encrypted with an old key: shown as unreadable, must be entered again.
  }
  return {
    kind: row.kind,
    configured: true,
    webhookUrlMasked: url ? maskUrl(url) : null,
    enabled: row.enabled,
    onStart: row.onStart,
    onSuccess: row.onSuccess,
    onFailure: row.onFailure,
    lastDeliveryAt: row.lastDeliveryAt,
    lastDeliveryStatus: row.lastDeliveryStatus,
    updatedAt: row.updatedAt,
  };
};

const orgWhere = (organizationId) => ({ organizationId: organizationId ?? null });

/** All three kinds, configured or not. */
async function list(actor) {
  const rows = await prisma.notificationChannel.findMany({ where: orgWhere(actor.organizationId) });
  return {
    items: KINDS.map(
      (kind) =>
        (rows.find((r) => r.kind === kind) && present(rows.find((r) => r.kind === kind))) || {
          kind,
          configured: false,
          enabled: false,
          onStart: false,
          onSuccess: true,
          onFailure: true,
        },
    ),
  };
}

const findChannel = (organizationId, kind) =>
  prisma.notificationChannel.findFirst({ where: { ...orgWhere(organizationId), kind } });

/** Creates or updates one kind. webhookUrl may be left out to keep the stored one. */
async function save(kind, { webhookUrl, enabled, onStart, onSuccess, onFailure }, actor, ip) {
  await featureFlags.assertEnabled('chat_notifications', actor.organizationId ?? null);
  const existing = await findChannel(actor.organizationId, kind);
  if (!existing && !webhookUrl) throw new ValidationError([{ field: 'body.webhookUrl', message: 'is required' }]);
  if (webhookUrl) assertWebhookUrl(kind, webhookUrl);

  const data = {
    ...(webhookUrl && { webhookUrlEnc: encrypt(webhookUrl) }),
    ...(enabled !== undefined && { enabled }),
    ...(onStart !== undefined && { onStart }),
    ...(onSuccess !== undefined && { onSuccess }),
    ...(onFailure !== undefined && { onFailure }),
    updatedById: actor.id,
  };
  const row = existing
    ? await prisma.notificationChannel.update({ where: { id: existing.id }, data })
    : await prisma.notificationChannel.create({
        data: { organizationId: actor.organizationId ?? null, kind, ...data },
      });

  await audit.record({
    userId: actor.id,
    action: existing ? 'notification_channel.updated' : 'notification_channel.created',
    entity: 'notification_channel',
    entityId: row.id,
    details: { kind, enabled: row.enabled, onStart: row.onStart, onSuccess: row.onSuccess, onFailure: row.onFailure, urlChanged: Boolean(webhookUrl) },
    ip,
  });
  return present(row);
}

async function remove(kind, actor, ip) {
  const existing = await findChannel(actor.organizationId, kind);
  if (!existing) throw new NotFound('Notification channel');
  await prisma.notificationChannel.delete({ where: { id: existing.id } });
  await audit.record({
    userId: actor.id,
    action: 'notification_channel.deleted',
    entity: 'notification_channel',
    entityId: existing.id,
    details: { kind },
    ip,
  });
}

// ---- Messages

const STATUS = {
  started: { title: 'Deploy started', emoji: '🚀', color: 0x3b82f6, teams: 'accent' },
  SUCCESS: { title: 'Deploy succeeded', emoji: '✅', color: 0x16a34a, teams: 'good' },
  FAILED: { title: 'Deploy failed', emoji: '❌', color: 0xdc2626, teams: 'attention' },
};

// Slack treats &, < and > as control characters in text.
const slackEscape = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const truncate = (s, n) => {
  const str = String(s ?? '');
  return str.length > n ? `${str.slice(0, n - 1)}…` : str;
};

/** The facts every message shows, as [label, value] pairs. */
function facts(e) {
  return [
    ['Project', e.projectName],
    ['Target', e.serverHost ? `${e.targetName} (${e.serverHost})` : e.targetName],
    ['Branch', e.branch],
    ['Commit', e.commitSha ? `${e.commitSha.slice(0, 8)}${e.commitMessage ? ` ${truncate(e.commitMessage.split('\n')[0], 80)}` : ''}` : null],
    ['Triggered by', e.triggeredBy],
    ['Duration', e.durationSec ? `${e.durationSec}s` : null],
    ['Error', e.error ? truncate(e.error, 300) : null],
  ].filter(([, v]) => v);
}

function buildPayload(kind, e) {
  const s = STATUS[e.event];
  const heading = `${s.title}: ${e.projectName} → ${e.targetName}${e.number ? ` (#${e.number})` : ''}`;
  const rows = facts(e);

  if (kind === 'SLACK') {
    return {
      text: `${s.emoji} ${heading}`,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: `${s.emoji} *${slackEscape(heading)}*` } },
        {
          type: 'section',
          fields: rows.slice(0, 10).map(([k, v]) => ({ type: 'mrkdwn', text: `*${slackEscape(k)}*\n${slackEscape(v)}` })),
        },
        ...(e.url
          ? [{ type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Open deployment' }, url: e.url }] }]
          : []),
      ],
    };
  }

  if (kind === 'DISCORD') {
    return {
      username: 'PortalOps',
      // Never ping @everyone or roles because of text in a commit message.
      allowed_mentions: { parse: [] },
      embeds: [
        {
          title: truncate(`${s.emoji} ${heading}`, 256),
          url: e.url || undefined,
          color: s.color,
          fields: rows.map(([k, v]) => ({ name: k, value: truncate(v, 1024), inline: k !== 'Error' && k !== 'Commit' })),
          timestamp: new Date().toISOString(),
        },
      ],
    };
  }

  // Teams: an Adaptive Card, which both Workflows and classic connectors accept.
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          body: [
            { type: 'TextBlock', text: `${s.emoji} ${heading}`, weight: 'Bolder', size: 'Medium', color: s.teams, wrap: true },
            { type: 'FactSet', facts: rows.map(([title, value]) => ({ title, value: String(value) })) },
          ],
          ...(e.url && { actions: [{ type: 'Action.OpenUrl', title: 'Open deployment', url: e.url }] }),
        },
      },
    ],
  };
}

/** POSTs one message. Returns "ok" or a short description of what went wrong. */
async function post(kind, url, payload) {
  try {
    assertWebhookUrl(kind, url); // the allowlist may have changed since the URL was saved
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error', // a webhook never needs a redirect; following one could leave the allowlist
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    return res.ok ? 'ok' : `HTTP ${res.status}`;
  } catch (err) {
    if (err instanceof ValidationError) return 'URL no longer allowed';
    return err.name === 'TimeoutError' ? 'timed out' : truncate(err.message || 'request failed', 120);
  }
}

async function deliver(channel, payload) {
  let url;
  try {
    url = decrypt(channel.webhookUrlEnc);
  } catch {
    url = null;
  }
  const status = url ? await post(channel.kind, url, payload) : 'stored URL unreadable; enter it again';
  await prisma.notificationChannel
    .update({ where: { id: channel.id }, data: { lastDeliveryAt: new Date(), lastDeliveryStatus: status } })
    .catch(() => {});
  if (status !== 'ok') logger.warn({ kind: channel.kind, channelId: channel.id, status }, 'chat notification failed');
  return status;
}

/** Sends a sample message to one configured kind, whether enabled or not. */
async function test(kind, actor) {
  await featureFlags.assertEnabled('chat_notifications', actor.organizationId ?? null);
  const channel = await findChannel(actor.organizationId, kind);
  if (!channel) throw new BusinessRuleError('NOT_CONFIGURED', 'Save a webhook URL for this channel first');
  const status = await deliver(
    channel,
    buildPayload(kind, {
      event: 'SUCCESS',
      projectName: 'Test message',
      targetName: 'PortalOps',
      branch: 'main',
      triggeredBy: actor.name,
      url: appUrl('/settings'),
    }),
  );
  return { ok: status === 'ok', status };
}

const appUrl = (path) => (env.FRONTEND_URL || env.APP_URL || 'http://localhost:5173').replace(/\/+$/, '') + path;

/**
 * Sends a deploy event to the workspace's enabled channels that want it. Never throws: a chat
 * outage must not affect the deploy. event is 'started', 'SUCCESS' or 'FAILED'.
 */
async function notifyDeployment(event, { organizationId, ...details }) {
  const flag = { started: 'onStart', SUCCESS: 'onSuccess', FAILED: 'onFailure' }[event];
  if (!flag) return;
  try {
    if (!(await featureFlags.isEnabled('chat_notifications', organizationId ?? null))) return;
    const channels = await prisma.notificationChannel.findMany({
      where: { ...orgWhere(organizationId), enabled: true, [flag]: true },
    });
    const url = appUrl('/deployments');
    await Promise.all(channels.map((c) => deliver(c, buildPayload(c.kind, { ...details, event, url }))));
  } catch (err) {
    logger.warn({ err, event }, 'sending chat notifications failed');
  }
}

module.exports = { KINDS, assertWebhookUrl, buildPayload, list, save, remove, test, notifyDeployment };
