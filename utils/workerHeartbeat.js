// Each worker process writes a heartbeat to Redis every 15 s (kept 45 s), so the platform
// console can tell whether any worker is alive and what it is doing.
const os = require('node:os');
const { redis } = require('./redis');

const PREFIX = 'worker:heartbeat:';
const EVERY_MS = 15_000;
const TTL_SEC = 45;

function start({ concurrency, inProcess = false } = {}) {
  const id = `${os.hostname()}:${process.pid}`;
  const startedAt = new Date().toISOString();
  const beat = () =>
    redis
      .set(
        PREFIX + id,
        JSON.stringify({ id, host: os.hostname(), pid: process.pid, startedAt, lastBeatAt: new Date().toISOString(), concurrency, inProcess }),
        'EX',
        TTL_SEC,
      )
      .catch(() => {});
  beat();
  const timer = setInterval(beat, EVERY_MS);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await redis.del(PREFIX + id).catch(() => {});
  };
}

/** Workers seen in the last 45 seconds. */
async function list() {
  const keys = [];
  let cursor = '0';
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', `${PREFIX}*`, 'COUNT', 100);
    cursor = next;
    keys.push(...batch);
  } while (cursor !== '0');
  if (!keys.length) return [];
  const values = await redis.mget(keys);
  return values.filter(Boolean).map((v) => JSON.parse(v));
}

module.exports = { start, list, PREFIX };
