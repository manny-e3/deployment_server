// IP address → { country, region, city }, from a local .mmdb database (no request leaves the
// server per visitor). Works with DB-IP City Lite (free, downloaded automatically, CC BY 4.0:
// "IP Geolocation by DB-IP") and with MaxMind GeoLite2 / GeoIP2 City files dropped in place.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { env } = require('./env');
const { logger } = require('./logger');
const { Reader } = require('./mmdb');

const DB_PATH = env.GEOIP_DB_PATH || path.join(__dirname, '..', 'data', 'geoip', 'city.mmdb');
const MAX_AGE_MS = 35 * 24 * 60 * 60 * 1000;
const CACHE_MAX = 2000;

const PRIVATE = [/^10\./, /^127\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^169\.254\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^::1$/, /^::$/, /^f[cd]/i, /^fe80:/i, /^0\./];

const normalize = (ip) => String(ip || '').trim().replace(/^::ffff:/i, '');
const isPrivate = (ip) => PRIVATE.some((re) => re.test(normalize(ip)));

let readerPromise = null; // Promise<Reader|null>
let loadedMtime = 0;
const cache = new Map();

async function reader() {
  let stat;
  try {
    stat = await fsp.stat(DB_PATH);
  } catch {
    return null; // no database yet: locations stay empty
  }
  // A newer file (monthly update) replaces the open one.
  if (readerPromise && stat.mtimeMs === loadedMtime) return readerPromise;
  const previous = readerPromise;
  loadedMtime = stat.mtimeMs;
  cache.clear();
  readerPromise = Reader.open(DB_PATH).catch((err) => {
    logger.warn({ err, file: DB_PATH }, 'geoip database could not be opened');
    return null;
  });
  if (previous) previous.then((r) => r && setTimeout(() => r.close().catch(() => {}), 60_000));
  return readerPromise;
}

const englishName = (o) => o?.names?.en ?? null;

/** { country: 'NG', region: 'Lagos', city: 'Ikeja' }, or null when unknown. */
async function lookup(ip) {
  const addr = normalize(ip);
  if (!addr || isPrivate(addr)) return null;
  if (cache.has(addr)) return cache.get(addr);
  const db = await reader();
  if (!db) return null;
  const rec = await db.get(addr);
  const result = rec
    ? {
        country: (rec.country?.iso_code || rec.registered_country?.iso_code || '').slice(0, 2).toUpperCase() || null,
        region: englishName(rec.subdivisions?.[0])?.slice(0, 100) ?? null,
        city: englishName(rec.city)?.slice(0, 100) ?? null,
      }
    : null;
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(addr, result);
  return result;
}

const dbipUrl = (d) => `https://download.db-ip.com/free/dbip-city-lite-${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}.mmdb.gz`;

/**
 * Download DB-IP City Lite to DB_PATH when it is missing or older than 35 days. This month's
 * file, else last month's (a new month's file appears a day or two in). Replaces the file only
 * once the download is complete and opens as a database. Returns true when a file was installed.
 */
async function update({ force = false, now = new Date() } = {}) {
  if (!force) {
    const stat = await fsp.stat(DB_PATH).catch(() => null);
    if (stat && now - stat.mtimeMs < MAX_AGE_MS) return false;
  }
  await fsp.mkdir(path.dirname(DB_PATH), { recursive: true });
  const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const tmp = `${DB_PATH}.download`;
  for (const url of [dbipUrl(now), dbipUrl(lastMonth)]) {
    const res = await fetch(url, { signal: AbortSignal.timeout(15 * 60 * 1000) }).catch((err) => ({ ok: false, err }));
    if (!res.ok) continue;
    try {
      await pipeline(Readable.fromWeb(res.body), zlib.createGunzip(), fs.createWriteStream(tmp));
      const check = await Reader.open(tmp);
      await check.close();
      await fsp.rename(tmp, DB_PATH);
      logger.info({ url, file: DB_PATH }, 'geoip database installed');
      return true;
    } catch (err) {
      logger.warn({ err, url }, 'geoip database download failed');
      await fsp.rm(tmp, { force: true });
    }
  }
  logger.warn('geoip database: no download available, locations stay as they are');
  return false;
}

/** Called when the API starts: keeps the database fresh without delaying start-up. */
function scheduleUpdates() {
  if (!env.GEOIP_AUTO_UPDATE || env.NODE_ENV === 'test') return;
  const run = () => update().catch((err) => logger.warn({ err }, 'geoip update failed'));
  setTimeout(run, 10_000).unref();
  setInterval(run, 24 * 60 * 60 * 1000).unref();
}

module.exports = { lookup, update, scheduleUpdates, isPrivate, normalize, DB_PATH };
