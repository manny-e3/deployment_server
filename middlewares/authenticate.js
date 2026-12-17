const userModel = require('../models/user.model');
const authCache = require('../utils/authCache');
const { ACCESS_COOKIE } = require('../utils/cookies');
const apiTokenService = require('../services/apiToken.service');
const supportAccess = require('../services/supportAccess.service');
const { Forbidden, Unauthorized } = require('../utils/errors');
const { verifyAccessToken } = require('../utils/tokens');
const workspaceSettings = require('../utils/workspaceSettings');

/**
 * Checks an access token and returns { id, name, email, role }, or throws Unauthorized.
 * The token's tokenVersion must match the user row (cached up to 60 s), so a deactivated user
 * or a changed role takes effect within a minute, and at once when the cache is cleared.
 * Also used by the Socket.IO server.
 */
async function resolveSession(token) {
  if (!token) throw new Unauthorized();

  let payload;
  try {
    payload = verifyAccessToken(token);
  } catch {
    throw new Unauthorized('Your session has expired', 'SESSION_EXPIRED');
  }

  let state = await authCache.get(payload.sub);
  if (!state) {
    state = await userModel.findAuthState(payload.sub);
    if (state) await authCache.set(payload.sub, state);
  }

  if (!state || !state.isActive || state.tokenVersion !== payload.tv) {
    throw new Unauthorized('Your session has ended, please log in again');
  }

  // If organization is suspended, block access for non-super-admins
  if (state.organization && state.organization.isActive === false && !state.isSuperAdmin) {
    throw new Unauthorized('Your workspace is currently suspended. Please contact platform administration.', 'WORKSPACE_SUSPENDED');
  }

  return {
    id: state.id,
    name: state.name,
    email: state.email,
    role: state.role,
    isSuperAdmin: Boolean(state.isSuperAdmin),
    platformRole: state.platformRole ?? null,
    mfaEnabled: Boolean(state.mfaEnabled),
    organizationId: state.organizationId ?? null,
    // The workspace requires two-factor sign-in and this person hasn't turned it on yet.
    mfaRequiredByWorkspace: Boolean(state.organization && !state.mfaEnabled && workspaceSettings.resolve(state.organization.settings).requireMfa),
  };
}

// Until they turn on 2FA, people in a workspace that requires it may only use their account
// routes (profile, 2FA setup, sign-out).
function assertWorkspaceMfa(req) {
  if (!req.user.mfaRequiredByWorkspace) return;
  const path = (req.originalUrl || '').split('?')[0];
  if (path.startsWith('/api/v1/auth/')) return;
  throw new Forbidden('Your workspace requires two-factor sign-in. Turn it on in your profile to continue.', 'WORKSPACE_MFA_REQUIRED');
}

// API areas a personal API token may call. Everything else (account, users, platform admin,
// GitHub connection, tokens and notification settings) needs a signed-in user.
const API_TOKEN_AREAS = new Set(['/projects', '/servers', '/deployments', '/telemetry', '/governance']);

/**
 * Reads the access token (Bearer header or cookie) and sets req.user. A Bearer token starting
 * with "dp_live_" is a personal API token instead; req.user.apiToken is then set.
 * With an X-Support-Session header, platform support staff act as a read-only viewer of the
 * session's workspace (req.user.supportSession is set; writes are refused).
 */
async function authenticate(req, _res, next) {
  const authHeader = req.get('authorization');
  let bearerToken;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    bearerToken = authHeader.slice(7).trim();
  }

  if (apiTokenService.isApiToken(bearerToken)) {
    const area = (req.baseUrl || '').replace(/^\/api\/v\d+/, '');
    if (!API_TOKEN_AREAS.has(area)) {
      throw new Forbidden('API tokens cannot be used for this endpoint', 'API_TOKEN_NOT_ALLOWED');
    }
    req.user = await apiTokenService.resolve(bearerToken, req.ip);
    return next();
  }

  const token = bearerToken || req.cookies?.[ACCESS_COOKIE];
  req.user = await resolveSession(token);
  assertWorkspaceMfa(req);
  const supportToken = req.get('x-support-session');
  if (supportToken) {
    req.user = await supportAccess.applyToUser(req.user, supportToken);
    supportAccess.assertReadOnly(req);
  }
  next();
}

module.exports = authenticate;
module.exports.resolveSession = resolveSession;
