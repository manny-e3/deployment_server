const prisma = require('../models/prisma');
const { encrypt, decrypt } = require('../utils/crypto');
const { env } = require('../utils/env');
const authCache = require('../utils/authCache');
const audit = require('./audit.service');
const { BadRequest, BusinessRuleError, Unauthorized } = require('../utils/errors');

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

/**
 * owner/repo from a GitHub clone URL (https://github.com/o/r(.git) or git@github.com:o/r.git),
 * or null when the repository is not on github.com.
 */
function parseGitHubRepo(repoUrl) {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(
    String(repoUrl || '').trim(),
  );
  return m ? { owner: m[1], repo: m[2] } : null;
}

// Conventional-commit type ("feat", "fix", ...) and whether the commit declares a breaking change.
function classifyCommit(message) {
  const firstLine = message.split('\n')[0];
  const m = /^(\w+)(?:\([^)]*\))?(!)?:/.exec(firstLine);
  return {
    type: m ? m[1].toLowerCase() : null,
    isBreaking: Boolean(m?.[2]) || /^BREAKING[ -]CHANGE:/m.test(message),
  };
}

const mapCommit = (c) => {
  const message = c.commit?.message || '';
  return {
    sha: c.sha,
    shortSha: c.sha.slice(0, 7),
    message: message.split('\n')[0],
    ...classifyCommit(message),
    author: {
      name: c.commit?.author?.name || c.author?.login || 'Unknown',
      login: c.author?.login || null,
      avatarUrl: c.author?.avatar_url || null,
    },
    timestamp: c.commit?.author?.date || null,
    url: c.html_url || null,
  };
};

/**
 * Commits and files between base and head, from GitHub's compare API.
 * Without a base (a target's first deploy) it lists the latest commits on head instead.
 * Uses the user's connected GitHub token when there is one; public repositories work without it.
 */
async function compareCommits({ userId, repoUrl, base, head }) {
  const repo = parseGitHubRepo(repoUrl);
  if (!repo) {
    throw new BusinessRuleError('COMPARE_UNSUPPORTED', 'Commit comparison is only available for GitHub repositories');
  }

  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'PortalOps-DeployPortal',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const user = userId
    ? await prisma.user.findUnique({ where: { id: userId }, select: { githubTokenEnc: true } })
    : null;
  if (user?.githubTokenEnc) {
    try {
      headers.Authorization = `Bearer ${decrypt(user.githubTokenEnc)}`;
    } catch {
      // A token that no longer decrypts is ignored; public repositories still work.
    }
  }

  const repoPath = `https://api.github.com/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
  const url = base
    ? `${repoPath}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`
    : `${repoPath}/commits?sha=${encodeURIComponent(head)}&per_page=20`;

  let res;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new BusinessRuleError('GITHUB_UNREACHABLE', 'Could not reach GitHub to compare commits');
  }
  if (res.status === 404) {
    throw new BusinessRuleError(
      'COMPARE_NOT_FOUND',
      headers.Authorization
        ? 'GitHub could not find this repository, branch or commit'
        : 'GitHub could not find this repository. Connect your GitHub account to compare private repositories.',
    );
  }
  if (res.status === 403 || res.status === 429) {
    throw new BusinessRuleError('GITHUB_RATE_LIMITED', 'GitHub rate limit reached. Connect your GitHub account or try again later.');
  }
  if (!res.ok) throw new BusinessRuleError('GITHUB_API_ERROR', `GitHub answered ${res.status} to the compare request`);

  const data = await res.json();

  if (!base) {
    const commits = data.map(mapCommit);
    return {
      initial: true,
      baseSha: null,
      headRef: head,
      headSha: commits[0]?.sha ?? null,
      status: 'initial',
      aheadBy: commits.length,
      behindBy: 0,
      commits,
      files: [],
      filesChanged: 0,
      insertions: 0,
      deletions: 0,
      hasBreakingChanges: commits.some((c) => c.isBreaking),
      truncated: commits.length === 20,
    };
  }

  // GitHub returns commits oldest first; newest first reads better before a deploy.
  const commits = (data.commits || []).map(mapCommit).reverse();
  const files = (data.files || []).map((f) => ({
    filename: f.filename,
    path: f.filename,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
  }));
  return {
    initial: false,
    baseSha: data.merge_base_commit?.sha ?? base,
    headRef: head,
    headSha: data.commits?.at(-1)?.sha ?? null,
    status: data.status, // ahead, behind, diverged or identical
    aheadBy: data.ahead_by ?? commits.length,
    behindBy: data.behind_by ?? 0,
    commits,
    files,
    filesChanged: files.length,
    insertions: files.reduce((n, f) => n + (f.additions || 0), 0),
    deletions: files.reduce((n, f) => n + (f.deletions || 0), 0),
    hasBreakingChanges: commits.some((c) => c.isBreaking),
    // GitHub caps compare results at 250 commits and 300 files.
    truncated: (data.total_commits ?? 0) > commits.length || files.length >= 300,
    url: data.html_url || null,
  };
}

module.exports = {
  isConfigured,
  getStatus,
  saveConnection,
  disconnect,
  listRepos,
  parseGitHubRepo,
  classifyCommit,
  compareCommits,
};
