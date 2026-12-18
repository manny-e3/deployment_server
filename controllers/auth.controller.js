const authService = require('../services/auth.service');
const emailService = require('../services/email.service');
const mfaService = require('../services/mfa.service');
const userModel = require('../models/user.model');
const { loginLimiter, registerLimiter } = require('../middlewares/rateLimit');
const { REFRESH_COOKIE, clearSessionCookies, setSessionCookies } = require('../utils/cookies');
const { env } = require('../utils/env');
const { randomToken } = require('../utils/tokens');
const { BadRequest } = require('../utils/errors');
const { saveOAuthExchange, consumeOAuthExchange } = require('../utils/oauthExchange');
const { saveGitHubState } = require('../utils/githubState');

const OAUTH_STATE_COOKIE = 'oauth_state';
const OAUTH_ORIGIN_COOKIE = 'oauth_origin';

const getFrontendUrl = (req) => {
  const savedOrigin = req?.cookies?.[OAUTH_ORIGIN_COOKIE];
  if (
    env.NODE_ENV !== 'production' &&
    savedOrigin &&
    /^http:\/\/localhost:\d+$/.test(savedOrigin)
  ) {
    return savedOrigin;
  }
  return (env.FRONTEND_URL || env.APP_URL || 'http://localhost:5173').replace(/\/+$/, '');
};

const getGoogleCallbackUrl = (req) =>
  env.GOOGLE_CALLBACK_URL || `${req.protocol}://${req.get('host')}/api/v1/auth/google/callback`;

exports.register = async (req, res) => {
  const { name, email, password, organizationName, role } = req.body;
  const { user, tokens, emailSent } = await authService.register({
    name,
    email,
    password,
    organizationName,
    role,
    ip: req.ip,
  });
  await registerLimiter.reset(req);
  if (req.body.visitId) await require('../services/analytics.service').markSignup(req.body.visitId);
  const csrfToken = setSessionCookies(res, tokens);
  res.status(201).json({
    ...user,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    csrfToken,
    emailSent,
  });
};

/** The answer when a sign-in still needs a 2FA code: no cookies, no tokens. */
const mfaRequiredBody = (mfa) => ({ mfaRequired: true, mfaToken: mfa.mfaToken });

exports.login = async (req, res) => {
  const { email, password } = req.body;
  const { user, tokens, mfa } = await authService.login({ email, password, ip: req.ip });
  await loginLimiter.reset(req);
  if (mfa) return res.json(mfaRequiredBody(mfa));
  const csrfToken = setSessionCookies(res, tokens);
  res.json({
    ...user,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    csrfToken,
  });
};

// Second step of a 2FA sign-in.
exports.verifyMfa = async (req, res) => {
  const { user, tokens } = await authService.completeMfaLogin({ mfaToken: req.body.mfaToken, code: req.body.code, ip: req.ip });
  const csrfToken = setSessionCookies(res, tokens);
  res.json({ ...user, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, csrfToken });
};

exports.mfaStatus = async (req, res) => {
  res.json(await mfaService.status(req.user.id));
};

exports.mfaSetup = async (req, res) => {
  res.json(await mfaService.startSetup(req.user));
};

exports.mfaEnable = async (req, res) => {
  res.json(await mfaService.enable(req.user, req.body.code, req.ip));
};

exports.mfaDisable = async (req, res) => {
  res.json(await mfaService.disable(req.user, req.body.code, req.ip));
};

exports.mfaRecoveryCodes = async (req, res) => {
  res.json(await mfaService.regenerateRecoveryCodes(req.user, req.body.code, req.ip));
};

exports.refresh = async (req, res) => {
  try {
    const refreshToken = req.body?.refreshToken || req.cookies?.[REFRESH_COOKIE];
    const { user, tokens } = await authService.refresh({
      refreshToken,
      ip: req.ip,
    });
    const csrfToken = setSessionCookies(res, tokens);
    res.json({
      ...user,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      csrfToken,
    });
  } catch (err) {
    clearSessionCookies(res);
    throw err;
  }
};

exports.logout = async (req, res) => {
  const refreshToken = req.body?.refreshToken || req.cookies?.[REFRESH_COOKIE];
  await authService.logout({ refreshToken, ip: req.ip });
  clearSessionCookies(res);
  res.status(204).end();
};

exports.me = async (req, res) => {
  const user = await userModel.findById(req.user.id);
  if (!user) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'User not found' } });
  const view = req.user.supportSession;
  if (view) {
    // Support staff viewing a workspace: show them as a viewer of it.
    return res.json({
      ...user,
      organizationId: view.organizationId,
      organization: { id: view.organizationId, name: view.organizationName },
      organizationName: view.organizationName,
      role: 'VIEWER',
      isSuperAdmin: false,
      platformRole: null,
      supportSession: view,
    });
  }
  res.json({
    ...user,
    organizationName: user.organization?.name || 'Primary Workspace',
    mfaRequiredByWorkspace: Boolean(req.user.mfaRequiredByWorkspace),
  });
};

exports.changePassword = async (req, res) => {
  const tokens = await authService.changePassword({
    userId: req.user.id,
    currentPassword: req.body.currentPassword,
    newPassword: req.body.newPassword,
    ip: req.ip,
  });
  const csrfToken = setSessionCookies(res, tokens);
  res.json({
    message: 'Password updated successfully.',
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    csrfToken,
  });
};

exports.updateProfile = async (req, res) => {
  const updated = await authService.updateProfile({
    userId: req.user.id,
    name: req.body.name,
    roleTitle: req.body.roleTitle,
    notifyDeployFailures: req.body.notifyDeployFailures,
    notifyDeploySuccess: req.body.notifyDeploySuccess,
    notifyTeamChanges: req.body.notifyTeamChanges,
    ip: req.ip,
  });
  res.json(updated);
};

exports.forgotPassword = async (req, res) => {
  const result = await authService.forgotPassword({
    email: req.body.email,
    ip: req.ip,
  });
  res.json(result);
};

exports.verifyResetToken = async (req, res) => {
  const result = await authService.verifyResetToken({
    token: req.query.token,
  });
  res.json(result);
};

exports.resetPassword = async (req, res) => {
  const result = await authService.resetPassword({
    token: req.body.token,
    newPassword: req.body.newPassword,
    ip: req.ip,
  });
  res.json(result);
};

exports.confirmEmail = async (req, res) => {
  const token = req.body?.token || req.query?.token;
  const result = await authService.confirmEmail({
    token,
    ip: req.ip,
  });
  const csrfToken = setSessionCookies(res, result.tokens);
  res.json({
    ...result.user,
    accessToken: result.tokens.accessToken,
    refreshToken: result.tokens.refreshToken,
    csrfToken,
    message: result.message,
  });
};

exports.resendConfirmation = async (req, res) => {
  const result = await authService.resendConfirmationEmail({
    email: req.body.email,
    ip: req.ip,
  });
  res.json(result);
};

exports.acceptInvite = async (req, res) => {
  const result = await authService.acceptInvite({
    token: req.body.token,
    name: req.body.name,
    password: req.body.password,
    ip: req.ip,
  });
  const csrfToken = setSessionCookies(res, result.tokens);
  res.json({
    ...result.user,
    accessToken: result.tokens.accessToken,
    refreshToken: result.tokens.refreshToken,
    csrfToken,
    message: 'Invitation accepted successfully.',
  });
};

exports.sendTestAlert = async (req, res) => {
  const { alertType = 'DEPLOYMENT_SUCCESS' } = req.body || {};
  const user = req.user;

  if (alertType === 'DEPLOYMENT_FAILURE') {
    await emailService.sendDeploymentStatusEmail({
      to: user.email,
      userName: user.name,
      projectName: 'demo-api-service',
      targetName: 'Production Target (H Server)',
      serverHost: '62.72.37.221',
      status: 'FAILED',
      branch: 'main',
      commitSha: '9f0bb85a1b2c3d4e5f67890123456789abcdef12',
      commitMessage: 'fix(api): Test failure alert dispatch',
      error: 'Health check probe timeout: HTTP 504 Gateway Timeout after 5 attempts',
      durationSec: 42,
    });
  } else if (alertType === 'TEAM_JOINED') {
    await emailService.sendColleagueJoinedEmail({
      to: user.email,
      userName: user.name,
      newMemberName: 'Sarah Connor',
      newMemberEmail: 'sarah.connor@example.com',
      newMemberRole: 'DEPLOYER',
      newMemberTitle: 'DevOps Specialist',
      organizationName: user.organizationName || 'Primary Workspace',
    });
  } else {
    await emailService.sendDeploymentStatusEmail({
      to: user.email,
      userName: user.name,
      projectName: 'portalops-web',
      targetName: 'Production Target (H Server)',
      serverHost: '62.72.37.221',
      status: 'SUCCESS',
      branch: 'main',
      commitSha: 'dc67938a1b2c3d4e5f67890123456789abcdef12',
      commitMessage: 'feat(release): Verified production deployment',
      durationSec: 28,
    });
  }

  res.json({ message: `Test ${alertType} email dispatched to ${user.email}. Check your inbox!` });
};

exports.googleAuth = async (req, res) => {
  const referer = req.get('referer');
  let devOrigin = null;
  if (env.NODE_ENV !== 'production' && referer) {
    try {
      const parsed = new URL(referer);
      if (parsed.hostname === 'localhost' && parsed.port) {
        devOrigin = `${parsed.protocol}//${parsed.host}`;
      }
    } catch {
      // ignore invalid referer
    }
  }

  const frontendUrl = devOrigin || getFrontendUrl(req);
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return res.redirect(`${frontendUrl}/login?error=${encodeURIComponent('Google login is not configured.')}`);
  }

  const state = randomToken();
  const isHttps = (env.APP_URL || '').startsWith('https://') || process.env.NODE_ENV === 'production';
  res.cookie(OAUTH_STATE_COOKIE, state, {
    httpOnly: true,
    secure: isHttps,
    sameSite: 'lax',
    maxAge: 10 * 60 * 1000,
    path: '/',
  });
  if (devOrigin) {
    res.cookie(OAUTH_ORIGIN_COOKIE, devOrigin, {
      httpOnly: true,
      secure: isHttps,
      sameSite: 'lax',
      maxAge: 10 * 60 * 1000,
      path: '/',
    });
  }

  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: getGoogleCallbackUrl(req),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
  });

  return res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
};

exports.googleCallback = async (req, res) => {
  const frontendUrl = getFrontendUrl(req);
  const { code, state, error } = req.query;
  const savedState = req.cookies?.[OAUTH_STATE_COOKIE];
  res.clearCookie(OAUTH_STATE_COOKIE, { path: '/' });
  res.clearCookie(OAUTH_ORIGIN_COOKIE, { path: '/' });

  if (error || !code || !state || !savedState || state !== savedState) {
    return res.redirect(`${frontendUrl}/login?error=${encodeURIComponent('Google sign-in was cancelled or failed.')}`);
  }

  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(code),
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: getGoogleCallbackUrl(req),
        grant_type: 'authorization_code',
      }),
    });

    if (!tokenRes.ok) {
      return res.redirect(`${frontendUrl}/login?error=${encodeURIComponent('Failed to authenticate with Google.')}`);
    }

    const tokenData = await tokenRes.json();
    const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });

    if (!userRes.ok) {
      return res.redirect(`${frontendUrl}/login?error=${encodeURIComponent('Failed to retrieve Google profile.')}`);
    }

    const profile = await userRes.json();
    if (!profile?.sub || !profile?.email || !profile.email_verified) {
      return res.redirect(`${frontendUrl}/login?error=${encodeURIComponent('A verified Google email address is required.')}`);
    }

    const { user, tokens, mfa } = await authService.loginWithGoogle({
      googleId: profile.sub,
      email: profile.email,
      name: profile.name,
      avatarUrl: profile.picture || null,
      ip: req.ip,
    });

    const exchangeCode = randomToken();
    if (mfa) {
      await saveOAuthExchange(exchangeCode, { mfa });
    } else {
      const csrfToken = setSessionCookies(res, tokens);
      await saveOAuthExchange(exchangeCode, { user, tokens, csrfToken });
    }

    return res.redirect(`${frontendUrl}/auth/callback?code=${encodeURIComponent(exchangeCode)}`);
  } catch (err) {
    const message = err?.message || 'Google sign-in failed.';
    return res.redirect(`${frontendUrl}/login?error=${encodeURIComponent(message)}`);
  }
};

exports.googleExchange = async (req, res) => {
  const { code } = req.body || {};
  if (!code || typeof code !== 'string') {
    throw new BadRequest('INVALID_OAUTH_CODE', 'Missing OAuth exchange code.');
  }

  const data = await consumeOAuthExchange(code);
  if (!data) {
    throw new BadRequest('EXPIRED_OAUTH_CODE', 'This sign-in session has expired. Please try again.');
  }
  if (data.mfa) return res.json(mfaRequiredBody(data.mfa));

  const csrfToken = setSessionCookies(res, data.tokens);
  res.json({
    ...data.user,
    accessToken: data.tokens.accessToken,
    refreshToken: data.tokens.refreshToken,
    csrfToken,
  });
};

exports.githubAuth = async (req, res) => {
  const referer = req.get('referer');
  let origin = (env.FRONTEND_URL || env.APP_URL || 'http://localhost:5173').replace(/\/+$/, '');
  if (env.NODE_ENV !== 'production' && referer) {
    try {
      const parsed = new URL(referer);
      if (parsed.hostname === 'localhost' && parsed.port) {
        origin = `${parsed.protocol}//${parsed.host}`;
      }
    } catch {
      // ignore invalid referer
    }
  }

  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    return res.redirect(`${origin}/login?error=${encodeURIComponent('GitHub login is not configured.')}`);
  }

  const callbackUrl =
    env.GITHUB_CALLBACK_URL || `${req.protocol}://${req.get('host')}/api/v1/github/callback`;
  const state = randomToken();
  await saveGitHubState(state, { mode: 'login', origin });

  const params = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: callbackUrl,
    scope: 'repo read:user user:email',
    state,
  });

  return res.redirect(`https://github.com/login/oauth/authorize?${params.toString()}`);
};

exports.githubExchange = exports.googleExchange;
