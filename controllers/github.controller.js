const githubService = require('../services/github.service');
const authService = require('../services/auth.service');
const { env } = require('../utils/env');
const { randomToken } = require('../utils/tokens');
const { setSessionCookies } = require('../utils/cookies');
const { saveOAuthExchange } = require('../utils/oauthExchange');
const { saveGitHubState, consumeGitHubState } = require('../utils/githubState');
const { BadRequest } = require('../utils/errors');

const getDefaultFrontendUrl = () =>
  (env.FRONTEND_URL || env.APP_URL || 'http://localhost:5173').replace(/\/+$/, '');

const getCallbackUrl = (req) =>
  env.GITHUB_CALLBACK_URL || `${req.protocol}://${req.get('host')}/api/v1/github/callback`;

exports.status = async (req, res) => {
  const result = await githubService.getStatus(req.user.id);
  res.json(result);
};

exports.connectUrl = async (req, res) => {
  if (!githubService.isConfigured()) {
    throw new BadRequest(
      'GITHUB_NOT_CONFIGURED',
      'GitHub OAuth is not configured on the server (missing GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET).',
    );
  }

  let origin = getDefaultFrontendUrl();
  const reqOrigin = req.get('origin');
  if (env.NODE_ENV !== 'production' && reqOrigin && /^http:\/\/localhost:\d+$/.test(reqOrigin)) {
    origin = reqOrigin;
  }

  const returnTo = typeof req.body?.returnTo === 'string' && req.body.returnTo.startsWith('/')
    ? req.body.returnTo
    : '/projects/new';

  const state = randomToken();
  await saveGitHubState(state, { mode: 'connect', userId: req.user.id, origin, returnTo });

  const params = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: getCallbackUrl(req),
    scope: 'repo read:user',
    state,
  });

  res.json({ url: `https://github.com/login/oauth/authorize?${params.toString()}` });
};

exports.callback = async (req, res) => {
  const { code, state, error } = req.query;
  const saved = state ? await consumeGitHubState(String(state)) : null;
  const isLoginMode = saved?.mode === 'login';
  const frontendUrl = saved?.origin || getDefaultFrontendUrl();
  const returnTo = saved?.returnTo || '/projects/new';
  const sep = returnTo.includes('?') ? '&' : '?';
  const redirectError = (msg) =>
    isLoginMode
      ? res.redirect(`${frontendUrl}/login?error=${encodeURIComponent(msg)}`)
      : res.redirect(`${frontendUrl}${returnTo}${sep}github_error=${encodeURIComponent(msg)}`);

  if (error || !code || !saved || (!isLoginMode && !saved.userId)) {
    return redirectError('GitHub authorization was cancelled or expired.');
  }

  try {
    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        code: String(code),
        redirect_uri: getCallbackUrl(req),
      }),
    });

    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) {
      return redirectError(tokenData.error_description || 'Failed to exchange GitHub code.');
    }

    const userRes = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'PortalOps-DeployPortal',
      },
    });

    if (!userRes.ok) {
      return redirectError('Failed to fetch GitHub user profile.');
    }

    const ghUser = await userRes.json();

    if (isLoginMode) {
      let email = ghUser.email;
      if (!email) {
        const emailsRes = await fetch('https://api.github.com/user/emails', {
          headers: {
            Authorization: `Bearer ${tokenData.access_token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'PortalOps-DeployPortal',
          },
        });
        if (emailsRes.ok) {
          const emails = await emailsRes.json();
          const primary =
            emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified);
          email = primary?.email || null;
        }
      }

      if (!email) {
        return redirectError('A verified email address on your GitHub account is required.');
      }

      const { user, tokens, mfa } = await authService.loginWithGitHub({
        githubId: ghUser.id,
        githubUsername: ghUser.login,
        accessToken: tokenData.access_token,
        email,
        name: ghUser.name,
        avatarUrl: ghUser.avatar_url || null,
        ip: req.ip,
      });

      const exchangeCode = randomToken();
      if (mfa) {
        await saveOAuthExchange(exchangeCode, { mfa });
      } else {
        const csrfToken = setSessionCookies(res, tokens);
        await saveOAuthExchange(exchangeCode, { user, tokens, csrfToken });
      }

      return res.redirect(
        `${frontendUrl}/auth/callback?provider=github&code=${encodeURIComponent(exchangeCode)}`,
      );
    }

    await githubService.saveConnection({
      userId: saved.userId,
      githubId: ghUser.id,
      githubUsername: ghUser.login,
      accessToken: tokenData.access_token,
      ip: req.ip,
    });

    return res.redirect(`${frontendUrl}${returnTo}${sep}github=connected`);
  } catch (err) {
    return redirectError(err?.message || 'GitHub connection failed.');
  }
};

exports.repos = async (req, res) => {
  const items = await githubService.listRepos(req.user.id);
  res.json({ items });
};

exports.disconnect = async (req, res) => {
  await githubService.disconnect({ userId: req.user.id, ip: req.ip });
  res.status(204).end();
};
