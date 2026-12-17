// Personal access tokens for CI pipelines and scripts.
//
// A token looks like "dp_live_<43 random characters>". Only its SHA-256 hash is stored, so a
// leaked database can't be used to call the API. A token acts as the user who created it, but:
// - it never has more than Deployer rights (DEPLOY_WRITE) or Viewer rights (DEPLOY_READ),
// - it never has more than its creator has today (a creator demoted to Viewer limits it too),
// - it stops working when revoked, expired, or when its creator is deactivated or leaves the
//   workspace, with no caching, so revocation is immediate.
const crypto = require('node:crypto');
const prisma = require('../models/prisma');
const featureFlags = require('./featureFlag.service');
const audit = require('./audit.service');
const { BusinessRuleError, NotFound, Unauthorized } = require('../utils/errors');

const TOKEN_PREFIX = 'dp_live_';
const SCOPES = { 'deploy:read': 'DEPLOY_READ', 'deploy:write': 'DEPLOY_WRITE' };
const SCOPE_NAMES = Object.fromEntries(Object.entries(SCOPES).map(([k, v]) => [v, k]));
const MAX_ACTIVE_TOKENS = 50;
// lastUsedAt is written at most once a minute per token.
const LAST_USED_EVERY_MS = 60_000;

const isApiToken = (value) => typeof value === 'string' && value.startsWith(TOKEN_PREFIX);
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

const publicFields = {
  id: true,
  name: true,
  prefix: true,
  scope: true,
  expiresAt: true,
  lastUsedAt: true,
  lastUsedIp: true,
  revokedAt: true,
  createdAt: true,
  createdBy: { select: { id: true, name: true, email: true } },
};

const present = (t) => ({ ...t, scope: SCOPE_NAMES[t.scope] });

/** Active and recently revoked tokens of the actor's workspace, newest first. */
async function list(actor) {
  const tokens = await prisma.apiToken.findMany({
    where: { organizationId: actor.organizationId ?? null },
    select: publicFields,
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  return { items: tokens.map(present) };
}

/** Creates a token. The returned `token` is the only time the full value is ever shown. */
async function create({ name, scope, expiresInDays }, actor, ip) {
  await featureFlags.assertEnabled('api_tokens', actor.organizationId ?? null);
  const active = await prisma.apiToken.count({
    where: { organizationId: actor.organizationId ?? null, revokedAt: null },
  });
  if (active >= MAX_ACTIVE_TOKENS) {
    throw new BusinessRuleError('TOO_MANY_TOKENS', `A workspace can have at most ${MAX_ACTIVE_TOKENS} active tokens`);
  }

  const token = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
  const created = await prisma.apiToken.create({
    data: {
      organizationId: actor.organizationId ?? null,
      createdById: actor.id,
      name,
      prefix: token.slice(0, TOKEN_PREFIX.length + 6),
      tokenHash: hashToken(token),
      scope: SCOPES[scope],
      expiresAt: expiresInDays ? new Date(Date.now() + expiresInDays * 86_400_000) : null,
    },
    select: publicFields,
  });
  await audit.record({
    userId: actor.id,
    action: 'api_token.created',
    entity: 'api_token',
    entityId: created.id,
    details: { name, scope, expiresAt: created.expiresAt },
    ip,
  });
  return { ...present(created), token };
}

async function revoke(id, actor, ip) {
  const token = await prisma.apiToken.findUnique({ where: { id }, select: { id: true, name: true, organizationId: true, revokedAt: true } });
  if (!token || (token.organizationId ?? null) !== (actor.organizationId ?? null)) throw new NotFound('Token');
  if (!token.revokedAt) {
    await prisma.apiToken.update({ where: { id }, data: { revokedAt: new Date() } });
    await audit.record({
      userId: actor.id,
      action: 'api_token.revoked',
      entity: 'api_token',
      entityId: id,
      details: { name: token.name },
      ip,
    });
  }
}

/**
 * The req.user for a request carrying an API token, or Unauthorized.
 * role is the token's effective role; apiToken says which token it was.
 */
async function resolve(rawToken, ip) {
  const token = await prisma.apiToken.findUnique({
    where: { tokenHash: hashToken(rawToken) },
    select: {
      id: true,
      name: true,
      scope: true,
      organizationId: true,
      expiresAt: true,
      revokedAt: true,
      lastUsedAt: true,
      createdBy: {
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          isActive: true,
          organizationId: true,
          organization: { select: { isActive: true } },
        },
      },
    },
  });

  if (!token || token.revokedAt) throw new Unauthorized('This API token is not valid', 'API_TOKEN_INVALID');
  if (token.expiresAt && token.expiresAt <= new Date()) {
    throw new Unauthorized('This API token has expired', 'API_TOKEN_EXPIRED');
  }
  const owner = token.createdBy;
  if (!owner?.isActive || (owner.organizationId ?? null) !== (token.organizationId ?? null)) {
    throw new Unauthorized('The user who created this API token no longer has access', 'API_TOKEN_INVALID');
  }
  if (owner.organization && owner.organization.isActive === false) {
    throw new Unauthorized('Your workspace is currently suspended', 'WORKSPACE_SUSPENDED');
  }

  if (!token.lastUsedAt || Date.now() - token.lastUsedAt.getTime() > LAST_USED_EVERY_MS) {
    prisma.apiToken
      .update({ where: { id: token.id }, data: { lastUsedAt: new Date(), lastUsedIp: ip ?? null } })
      .catch(() => {});
  }

  const canWrite = token.scope === 'DEPLOY_WRITE' && ['ADMIN', 'DEPLOYER'].includes(owner.role);
  return {
    id: owner.id,
    name: owner.name,
    email: owner.email,
    role: canWrite ? 'DEPLOYER' : 'VIEWER',
    isSuperAdmin: false,
    platformRole: null,
    mfaEnabled: false,
    organizationId: token.organizationId ?? null,
    apiToken: { id: token.id, name: token.name, scope: SCOPE_NAMES[token.scope] },
  };
}

module.exports = { TOKEN_PREFIX, SCOPES, isApiToken, hashToken, list, create, revoke, resolve };
