const { redis } = require('./redis');

const stateFallback = new Map();

async function saveGitHubState(state, payload) {
  const key = `github:oauth:${state}`;
  try {
    await redis.set(key, JSON.stringify(payload), 'EX', 600);
  } catch {
    stateFallback.set(state, { payload, expiresAt: Date.now() + 600_000 });
  }
}

async function consumeGitHubState(state) {
  const key = `github:oauth:${state}`;
  try {
    const raw = await redis.get(key);
    if (raw) {
      await redis.del(key);
      return JSON.parse(raw);
    }
  } catch {
    // Fallback below
  }
  const entry = stateFallback.get(state);
  stateFallback.delete(state);
  if (entry && entry.expiresAt > Date.now()) return entry.payload;
  return null;
}

module.exports = {
  saveGitHubState,
  consumeGitHubState,
};
