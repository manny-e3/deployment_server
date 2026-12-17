// A project's deploy key for private repositories: set (generated or pasted), removed, tested.
// Only the public half and its fingerprint are ever returned. Workspace admins (projects:manage).
const crypto = require('node:crypto');
const prisma = require('../models/prisma');
const serverModel = require('../models/server.model');
const audit = require('./audit.service');
const ssh = require('../utils/ssh');
const deployKey = require('../utils/deployKey');
const { shellQuote } = require('../utils/buildScript');
const { encrypt, decrypt } = require('../utils/crypto');
const { BusinessRuleError, NotFound, ValidationError } = require('../utils/errors');

const publicOf = (p) =>
  p.deployKeyPublic ? { publicKey: p.deployKeyPublic, fingerprint: p.deployKeyFingerprint, addedAt: p.deployKeyAddedAt } : null;

async function loadProject(id, actor) {
  const project = await prisma.project.findUnique({
    where: { id },
    select: { id: true, name: true, repoUrl: true, organizationId: true, deployKeyEnc: true, deployKeyPublic: true, deployKeyFingerprint: true, deployKeyAddedAt: true },
  });
  if (!project || (actor?.organizationId && project.organizationId && project.organizationId !== actor.organizationId)) {
    throw new NotFound('Project');
  }
  return project;
}

/** The key's public half, or null. */
async function get(id, actor) {
  const project = await loadProject(id, actor);
  return { deployKey: publicOf(project), sshRepoUrl: deployKey.sshRepoUrl(project.repoUrl) };
}

/**
 * Sets the key: `{ generate: true }` makes a new Ed25519 pair, `{ privateKey }` uses yours.
 * Replaces any key already set. Returns the public half to add to GitHub or GitLab.
 */
async function set(id, { generate, privateKey }, actor, ip) {
  const project = await loadProject(id, actor);
  let key;
  if (generate) key = deployKey.generate();
  else {
    try {
      key = deployKey.parsePrivateKey(privateKey);
    } catch (err) {
      throw new ValidationError([{ field: 'body.privateKey', message: err.message }]);
    }
  }
  const now = new Date();
  const updated = await prisma.project.update({
    where: { id },
    data: { deployKeyEnc: encrypt(key.privateKey), deployKeyPublic: key.publicKey, deployKeyFingerprint: key.fingerprint, deployKeyAddedAt: now },
    select: { deployKeyPublic: true, deployKeyFingerprint: true, deployKeyAddedAt: true, repoUrl: true },
  });
  await audit.record({
    ...audit.actorOf(actor),
    action: project.deployKeyEnc ? 'project.deploy_key_replaced' : 'project.deploy_key_added',
    entity: 'project',
    entityId: id,
    details: { fingerprint: key.fingerprint, generated: Boolean(generate), previous: project.deployKeyFingerprint ?? null },
    ip,
  });
  return { deployKey: publicOf(updated), sshRepoUrl: deployKey.sshRepoUrl(updated.repoUrl) };
}

async function remove(id, actor, ip) {
  const project = await loadProject(id, actor);
  if (!project.deployKeyEnc) throw new BusinessRuleError('NO_DEPLOY_KEY', 'This project has no deploy key.');
  await prisma.project.update({
    where: { id },
    data: { deployKeyEnc: null, deployKeyPublic: null, deployKeyFingerprint: null, deployKeyAddedAt: null },
  });
  await audit.record({
    ...audit.actorOf(actor),
    action: 'project.deploy_key_removed',
    entity: 'project',
    entityId: id,
    details: { fingerprint: project.deployKeyFingerprint },
    ip,
  });
  return { deployKey: null, sshRepoUrl: deployKey.sshRepoUrl(project.repoUrl) };
}

/** Why git said no, in words people can act on. */
function explain(output) {
  if (/Permission denied \(publickey\)|Could not read from remote repository|access denied|not authorized/i.test(output)) {
    return 'The Git host refused the key. Add the public key to the repository as a deploy key (read access is enough), then test again.';
  }
  if (/Repository not found|does not appear to be a git repository|not found/i.test(output)) {
    return 'The Git host says the repository does not exist, or this key cannot see it. Check the repository URL and that the key was added to this repository.';
  }
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(output)) {
    return "The server does not trust the Git host's SSH key. Check ~/.ssh/known_hosts on the server.";
  }
  if (/Could not resolve hostname|Connection timed out|Network is unreachable|Connection refused/i.test(output)) {
    return 'The server cannot reach the Git host over SSH (port 22). Check its outbound network or firewall.';
  }
  if (/command not found|not recognized/i.test(output)) return 'git or ssh is not installed on the server.';
  return 'git could not read the repository with this key.';
}

/**
 * From one of the workspace's servers, runs `git ls-remote` on the repository with the key, the same
 * way a deploy fetches. The key file is removed straight after.
 */
async function test(id, { serverId }, actor, ip) {
  const project = await loadProject(id, actor);
  if (!project.deployKeyEnc) throw new BusinessRuleError('NO_DEPLOY_KEY', 'Add a deploy key first.');
  const server = await serverModel.findByIdWithSecrets(serverId);
  if (!server || (actor?.organizationId && server.organizationId && server.organizationId !== actor.organizationId)) {
    throw new NotFound('Server');
  }

  const repo = deployKey.sshRepoUrl(project.repoUrl);
  const keyFile = deployKey.remoteKeyPath(`test_${crypto.randomBytes(6).toString('hex')}`);
  const script = [
    deployKey.writeKeyScript(decrypt(project.deployKeyEnc), keyFile),
    // Same options as a deploy (utils/buildScript.js): this key only, no prompts, Git host trusted on first use.
    `out=$(GIT_SSH_COMMAND="ssh -i \\"${keyFile}\\" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new" git ls-remote --heads ${shellQuote(repo)} 2>&1)`,
    'rc=$?',
    deployKey.removeKeyScript(keyFile),
    'printf "%s\\n" "$out" | head -n 20',
    'exit $rc',
  ].join('\n');

  let conn;
  let result;
  try {
    ({ conn } = await ssh.connect({
      host: server.host,
      port: server.port,
      username: server.username,
      authType: server.authType,
      secret: decrypt(server.secretEnc),
      passphrase: server.passphraseEnc ? decrypt(server.passphraseEnc) : undefined,
      expectedFingerprint: server.hostFingerprint,
    }));
    const { code, stdout, stderr } = await ssh.exec(conn, 'bash -s', { stdin: script, timeoutMs: 45_000 });
    const output = `${stdout}${stderr}`.trim();
    const branches = output
      .split('\n')
      .map((l) => l.match(/refs\/heads\/(.+)$/)?.[1])
      .filter(Boolean);
    result =
      code === 0
        ? { ok: true, branches, message: `The key works: ${server.name} can read the repository.` }
        : { ok: false, branches: [], message: explain(output), output: output.slice(0, 1500) };
  } catch (err) {
    if (!(err instanceof ssh.SshError)) throw err;
    result = { ok: false, branches: [], message: `Could not connect to ${server.name}: ${err.message}` };
  } finally {
    conn?.end();
  }

  await audit.record({
    ...audit.actorOf(actor),
    action: 'project.deploy_key_tested',
    entity: 'project',
    entityId: id,
    details: { serverId, ok: result.ok, fingerprint: project.deployKeyFingerprint },
    ip,
  });
  return { ...result, repo, server: { id: server.id, name: server.name } };
}

module.exports = { get, set, remove, test };
