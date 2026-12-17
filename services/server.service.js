const crypto = require('node:crypto');
const serverModel = require('../models/server.model');
const audit = require('./audit.service');
const planService = require('./plan.service');
const { decrypt, encrypt, generateSshKeyPair } = require('../utils/crypto');
const { env } = require('../utils/env');
const { BusinessRuleError, Conflict, NotFound, ValidationError } = require('../utils/errors');
const ssh = require('../utils/ssh');

// Fields that may appear in audit details. Secrets never do.
const AUDITED_FIELDS = ['name', 'host', 'port', 'username', 'authType'];

const list = (query, actor) => {
  if (actor?.organizationId) {
    return serverModel.list({
      ...query,
      organizationId: actor.organizationId,
    });
  }
  return serverModel.list(query);
};

async function get(id, actor) {
  const server = await serverModel.findById(id);
  if (!server) throw new NotFound('Server');
  if (actor?.organizationId && server.organizationId && server.organizationId !== actor.organizationId) {
    throw new NotFound('Server');
  }
  return server;
}

async function create(body, actor, ip) {
  await planService.assertCanAdd(actor?.organizationId, 'servers');
  let { secret, passphrase, autoGenerateKey, ...fields } = body;

  let publicKey = null;
  let setupToken = null;

  // If autoGenerateKey is explicitly requested, or if authType is KEY and no secret was provided:
  const isAutoKey = autoGenerateKey === true || (fields.authType === 'KEY' && !secret);
  if (isAutoKey) {
    const keyPair = generateSshKeyPair('portalops-deployer');
    secret = keyPair.privateKey;
    publicKey = keyPair.publicKey;
    setupToken = 'srv_' + crypto.randomBytes(12).toString('hex');
    fields.authType = 'KEY';
    if (!fields.username || fields.username === 'root') {
      fields.username = 'portalops';
    }
  }

  const server = await serverModel.create({
    ...fields,
    ...(actor?.organizationId && { organizationId: actor.organizationId }),
    secretEnc: encrypt(secret),
    passphraseEnc: passphrase ? encrypt(passphrase) : null,
    publicKey,
    setupToken,
  });

  await audit.record({
    userId: actor.id,
    action: 'server.created',
    entity: 'server',
    entityId: server.id,
    details: Object.fromEntries(AUDITED_FIELDS.map((f) => [f, server[f]])),
    ip,
  });

  const baseUrl = process.env.PUBLIC_URL || env.FRONTEND_URL || (env.APP_URL ? env.APP_URL.replace(/\/api(\/v1)?\/?$/, '').replace(/\/$/, '') : 'https://portalops.online');
  return {
    ...server,
    ...(setupToken && {
      setupToken,
      // Under /api/ so it also works behind the frontend's nginx, which only proxies /api/.
      setupScriptUrl: `${baseUrl}/api/v1/setup/${setupToken}.sh`,
      setupCommand: `curl -fsSL ${baseUrl}/api/v1/setup/${setupToken}.sh | bash`,
    }),
  };
}

/**
 * Updates a server. A new secret replaces the old one; passphrase null removes it.
 * Moving to a different host or port forgets the pinned host key, since it is another machine.
 */
async function update(id, body, actor, ip) {
  const before = await get(id, actor);
  const { secret, passphrase, ...fields } = body;
  const keyAuth = (fields.authType ?? before.authType) === 'KEY';
  if (secret !== undefined && keyAuth && !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(secret)) {
    throw new ValidationError([
      { field: 'body.secret', message: 'must be a private key in PEM or OpenSSH format' },
    ]);
  }

  const data = { ...fields };
  if (secret !== undefined) data.secretEnc = encrypt(secret);
  if (passphrase !== undefined) data.passphraseEnc = passphrase ? encrypt(passphrase) : null;
  const movesHost =
    (fields.host !== undefined && fields.host !== before.host) ||
    (fields.port !== undefined && fields.port !== before.port);
  if (movesHost) data.hostFingerprint = null;

  const server = await serverModel.update(id, data);

  const diff = Object.fromEntries(
    AUDITED_FIELDS.filter((f) => fields[f] !== undefined && fields[f] !== before[f]).map((f) => [
      f,
      { from: before[f], to: fields[f] },
    ]),
  );
  if (secret !== undefined) diff.secretChanged = true;
  if (passphrase !== undefined) diff.passphraseChanged = true;
  await audit.record({
    userId: actor.id,
    action: 'server.updated',
    entity: 'server',
    entityId: id,
    details: diff,
    ip,
  });
  return server;
}

async function remove(id, actor, ip) {
  const server = await get(id, actor);
  const targetCount = await serverModel.countTargets(id);
  if (targetCount > 0) {
    throw new Conflict(
      'SERVER_IN_USE',
      `${server.name} is used by ${targetCount} target(s); move or delete them first`,
      { targetCount },
    );
  }
  await serverModel.remove(id);
  await audit.record({
    userId: actor.id,
    action: 'server.deleted',
    entity: 'server',
    entityId: id,
    details: { name: server.name, host: server.host },
    ip,
  });
}

const TEST_SCRIPT = [
  'echo "whoami=$(whoami)"',
  'echo "git=$(git --version 2>/dev/null || echo missing)"',
  'echo "disk_kb=$(df -Pk "$HOME" | awk \'NR==2 {print $4}\')"',
].join('\n');

const parseLines = (stdout) =>
  Object.fromEntries(
    stdout
      .split('\n')
      .map((line) => line.trim().split(/=(.*)/s))
      .filter(([key]) => key),
  );

/**
 * Connects to the server and reports who we log in as, the git version and free disk space.
 * The first successful connection pins the host key; after that a different key is refused.
 */
async function testConnection(id, actor, ip) {
  const server = await serverModel.findByIdWithSecrets(id);
  if (!server) throw new NotFound('Server');
  if (actor?.organizationId && server.organizationId && server.organizationId !== actor.organizationId) {
    throw new NotFound('Server');
  }

  let conn;
  let fingerprint;
  try {
    ({ conn, fingerprint } = await ssh.connect({
      host: server.host,
      port: server.port,
      username: server.username,
      authType: server.authType,
      secret: decrypt(server.secretEnc),
      passphrase: server.passphraseEnc ? decrypt(server.passphraseEnc) : undefined,
      expectedFingerprint: server.hostFingerprint,
    }));
    const { stdout } = await ssh.exec(conn, 'sh -s', { stdin: TEST_SCRIPT, timeoutMs: 15_000 });
    const info = parseLines(stdout);

    let whoami = info.whoami;
    if (!whoami) {
      try {
        const wRes = await ssh.exec(conn, 'whoami', { timeoutMs: 5000 });
        whoami = wRes.stdout.trim() || undefined;
      } catch {}
    }

    const pinned = !server.hostFingerprint;
    await serverModel.update(id, {
      lastCheckAt: new Date(),
      lastCheckOk: true,
      ...(pinned && { hostFingerprint: fingerprint }),
    });
    await audit.record({
      userId: actor.id,
      action: 'server.tested',
      entity: 'server',
      entityId: id,
      details: { ok: true, fingerprintPinned: pinned },
      ip,
    });

    return {
      ok: true,
      whoami,
      gitVersion: info.git === 'missing' ? null : info.git,
      freeDiskMb: info.disk_kb ? Math.round(Number(info.disk_kb) / 1024) : null,
      fingerprint,
      fingerprintPinned: pinned,
    };
  } catch (err) {
    await serverModel.update(id, { lastCheckAt: new Date(), lastCheckOk: false });
    if (!(err instanceof ssh.SshError)) throw err;

    await audit.record({
      userId: actor.id,
      action: 'server.tested',
      entity: 'server',
      entityId: id,
      details: { ok: false, reason: err.reason },
      ip,
    });
    if (err.reason === 'HOST_KEY_CHANGED') {
      throw new Conflict(
        'HOST_KEY_CHANGED',
        'The server presented a different host key than the one pinned. If the server was ' +
          'rebuilt on purpose, reset the fingerprint; otherwise do not trust this connection.',
        err.details,
      );
    }
    throw new BusinessRuleError(`SSH_${err.reason}`, err.message);
  } finally {
    conn?.end();
  }
}

/**
 * Tries credentials before a server is saved: connects, runs the same checks as a test, and
 * returns what it found, including the host key fingerprint to compare with the server's own.
 * Nothing is stored; the host key is pinned when the server is saved and first tested.
 */
async function probeCredentials({ host, port, username, authType, secret, passphrase }, actor, ip) {
  let conn;
  try {
    let fingerprint;
    ({ conn, fingerprint } = await ssh.connect({ host, port, username, authType, secret, passphrase }));
    const { stdout } = await ssh.exec(conn, 'sh -s', { stdin: TEST_SCRIPT, timeoutMs: 15_000 });
    const info = parseLines(stdout);
    await audit.record({ ...audit.actorOf(actor), action: 'server.probed', entity: 'server', entityId: null, details: { host, port, ok: true }, ip });
    return {
      ok: true,
      whoami: info.whoami || username,
      gitVersion: info.git && info.git !== 'missing' ? info.git : null,
      freeDiskMb: info.disk_kb ? Math.round(Number(info.disk_kb) / 1024) : null,
      fingerprint,
    };
  } catch (err) {
    if (!(err instanceof ssh.SshError)) throw err;
    await audit.record({ ...audit.actorOf(actor), action: 'server.probed', entity: 'server', entityId: null, details: { host, port, ok: false, reason: err.reason }, ip });
    throw new BusinessRuleError(`SSH_${err.reason}`, err.message);
  } finally {
    conn?.end();
  }
}

/** Forgets the pinned host key; the next successful test pins the new one. */
async function resetFingerprint(id, actor, ip) {
  const before = await get(id, actor);
  const server = await serverModel.update(id, { hostFingerprint: null });
  await audit.record({
    userId: actor.id,
    action: 'server.fingerprint_reset',
    entity: 'server',
    entityId: id,
    details: { previous: before.hostFingerprint },
    ip,
  });
  return server;
}

module.exports = { list, get, create, update, remove, testConnection, probeCredentials, resetFingerprint };
