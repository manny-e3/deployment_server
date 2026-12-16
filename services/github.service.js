const prisma = require('../models/prisma');
const { encrypt, decrypt } = require('../utils/crypto');
const { env } = require('../utils/env');
const authCache = require('../utils/authCache');
const audit = require('./audit.service');
const { BadRequest, Unauthorized } = require('../utils/errors');

const isConfigured = () => Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET);

async function getStatus(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { githubId: true, githubUsername: true, githubTokenEnc: true },
  });
  return {
    configured: isConfigured(),
    connected: Boolean(user?.githubId && user?.githubTokenEnc),
    username: user?.githubUsername || null,
  };
}

async function saveConnection({ userId, githubId, githubUsername, accessToken, ip }) {
  const githubTokenEnc = encrypt(accessToken);
  await prisma.user.update({
    where: { id: userId },
    data: {
      githubId: String(githubId),
      githubUsername,
      githubTokenEnc,
    },
  });
  await authCache.invalidate(userId);
  await audit.record({
    userId,
    action: 'github.connected',
    entity: 'user',
    entityId: userId,
    details: { githubUsername },
    ip,
  });
}

async function disconnect({ userId, ip }) {
  await prisma.user.update({
    where: { id: userId },
    data: {
      githubId: null,
      githubUsername: null,
      githubTokenEnc: null,
    },
  });
  await authCache.invalidate(userId);
  await audit.record({
    userId,
    action: 'github.disconnected',
    entity: 'user',
    entityId: userId,
    ip,
  });
}

async function listRepos(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { githubTokenEnc: true },
  });

  if (!user?.githubTokenEnc) {
    throw new BadRequest('GITHUB_NOT_CONNECTED', 'Connect your GitHub account first.');
  }

  let token;
  try {
    token = decrypt(user.githubTokenEnc);
  } catch {
    throw new BadRequest('GITHUB_TOKEN_INVALID', 'Stored GitHub token is invalid. Please reconnect GitHub.');
  }

  const res = await fetch(
    'https://api.github.com/user/repos?sort=updated&per_page=100&affiliation=owner,collaborator,organization_member',
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'PortalOps-DeployPortal',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    },
  );

  if (res.status === 401) {
    await prisma.user.update({
      where: { id: userId },
      data: { githubId: null, githubUsername: null, githubTokenEnc: null },
    });
    throw new Unauthorized('GitHub access was revoked. Please reconnect your GitHub account.', 'GITHUB_TOKEN_REVOKED');
  }

  if (!res.ok) {
    throw new BadRequest('GITHUB_API_ERROR', 'Failed to fetch repositories from GitHub.');
  }

  const repos = await res.json();
  return repos.map((repo) => ({
    id: repo.id,
    name: repo.name,
    fullName: repo.full_name,
    private: Boolean(repo.private),
    defaultBranch: repo.default_branch || 'main',
    cloneUrl: repo.clone_url,
    sshUrl: repo.ssh_url,
    htmlUrl: repo.html_url,
    description: repo.description || null,
    language: repo.language || null,
    updatedAt: repo.updated_at,
  }));
}

module.exports = {
  isConfigured,
  getStatus,
  saveConnection,
  disconnect,
  listRepos,
};
