// Deploy keys for private repositories.
//
// A project may hold one SSH key that its servers use to fetch the repository. The private half is
// stored encrypted and never leaves the API except to the target server during a deploy (or an
// access test), where it is written to a file only the SSH user can read, used for the git fetch
// and deleted straight after.
const crypto = require('node:crypto');
const { utils } = require('ssh2');
const { normalizePrivateKey, generateSshKeyPair } = require('./crypto');
const { shellQuote } = require('./buildScript');

/** "SHA256:…" as `ssh-keygen -lf` prints it. */
const fingerprintOf = (publicWire) => `SHA256:${crypto.createHash('sha256').update(publicWire).digest('base64').replace(/=+$/, '')}`;

/**
 * Checks a private key and derives its public half.
 * Returns { privateKey, publicKey, fingerprint } or throws an Error with a message for people.
 */
function parsePrivateKey(text) {
  // Unix line endings and a final newline: OpenSSH refuses key files without them ("error in libcrypto").
  const normalized = normalizePrivateKey(String(text ?? '').replace(/\r\n?/g, '\n').trim());
  const privateKey = normalized ? `${String(normalized).trim()}\n` : normalized;
  if (!privateKey || !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(privateKey)) {
    throw new Error('Paste the whole private key, from -----BEGIN … PRIVATE KEY----- to the END line.');
  }
  let parsed = utils.parseKey(privateKey);
  if (Array.isArray(parsed)) [parsed] = parsed;
  if (parsed instanceof Error) {
    if (/passphrase|encrypted/i.test(parsed.message)) {
      throw new Error('This key has a passphrase. Deploy keys must not have one: make a new key without a passphrase.');
    }
    throw new Error('This is not a private key PortalOps can read (OpenSSH, RSA or EC PEM).');
  }
  if (!parsed.isPrivateKey()) throw new Error('This is a public key. Paste the private key; the public one goes to GitHub or GitLab.');
  const wire = parsed.getPublicSSH();
  return {
    privateKey,
    publicKey: `${parsed.type} ${wire.toString('base64')} portalops-deploy-key`,
    fingerprint: fingerprintOf(wire),
  };
}

/** A new Ed25519 key pair, in the same shape as parsePrivateKey. */
function generate() {
  const pair = generateSshKeyPair('portalops-deploy-key');
  return parsePrivateKey(pair.privateKey);
}

/**
 * Deploy keys work over SSH only: turns https://[user[:token]@]host/owner/repo(.git) into
 * git@host:owner/repo.git. SSH URLs are returned unchanged.
 */
function sshRepoUrl(repoUrl) {
  const url = String(repoUrl ?? '').trim();
  if (/^(git@|ssh:\/\/)/i.test(url)) return url;
  const m = url.match(/^https?:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)\/?$/i);
  if (!m) return url;
  const path = m[2].endsWith('.git') ? m[2] : `${m[2]}.git`;
  return `git@${m[1]}:${path}`;
}

/** The remote file the key is written to for one run, under the SSH user's home. */
const remoteKeyPath = (runId) => `$HOME/.portalops/deploykey_${String(runId).replace(/[^A-Za-z0-9_-]/g, '')}`;

/**
 * Shell that writes the key to `path` readable by the SSH user only. The key travels base64-encoded
 * on the command's stdin; it is never in a file on disk other than `path`.
 */
const writeKeyScript = (privateKey, path) =>
  [
    'umask 077',
    'mkdir -p "$HOME/.portalops"',
    `printf '%s' ${shellQuote(Buffer.from(privateKey).toString('base64'))} | base64 -d > "${path}"`,
    `chmod 600 "${path}" 2>/dev/null || true`,
  ].join('\n');

const removeKeyScript = (path) => `rm -f "${path}" 2>/dev/null || true`;

module.exports = { parsePrivateKey, generate, sshRepoUrl, remoteKeyPath, writeKeyScript, removeKeyScript, fingerprintOf };
