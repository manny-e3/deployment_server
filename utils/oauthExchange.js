const { redis } = require('./redis');

const exchangeFallback = new Map();

async function saveOAuthExchange(code, payload) {
  const key = `oauth:exchange:${code}`;
  try {
    await redis.set(key, JSON.stringify(payload), 'EX', 60);
  } catch {
    exchangeFallback.set(code, { payload, expiresAt: Date.now() + 60_000 });
  }
}

async function consumeOAuthExchange(code) {
  const key = `oauth:exchange:${code}`;
  try {
    const raw = await redis.get(key);
    if (raw) {
      await redis.del(key);
      return JSON.parse(raw);
    }
  } catch {
    // Fallback below
  }
  const entry = exchangeFallback.get(code);
  exchangeFallback.delete(code);
  if (entry && entry.expiresAt > Date.now()) return entry.payload;
  return null;
}

module.exports = {
  saveOAuthExchange,
  consumeOAuthExchange,
};
