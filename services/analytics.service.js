const prisma = require('../models/prisma');
const { env } = require('../utils/env');
const { logger } = require('../utils/logger');
const { classify, isBot, parseUserAgent, cleanPath } = require('../utils/analytics');
const geoip = require('../utils/geoip');

// A visit ends after 30 minutes without a page view; the next one starts a new visit.
// The browser rotates its visit id on the same rule, this is the server's backstop.
const IDLE_MS = 30 * 60 * 1000;

// The public website: only these pages are recorded. Signed-in app pages, the platform console
// and sign-in callbacks are not "the website" (and some carry ids).
const PUBLIC_PATHS = new Set([
  '/', '/docs', '/features', '/pricing', '/integrations', '/changelog', '/contact',
  '/login', '/register', '/forgot-password', '/reset-password', '/accept-invite',
  '/confirm-email', '/confirm-email-pending',
  '/terms', '/terms-of-service', '/privacy', '/privacy-policy', '/security', '/security-architecture',
]);
const isPublicPath = (p) => PUBLIC_PATHS.has(p);

const hostOf = (url) => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
};

/**
 * Record one page view of the public website.
 * input: { sid, path, title, referrer, utm, lang, screen } from the browser, plus the request
 * (for IP, user agent and origin). Returns false when nothing was stored (bot, bad path…).
 */
async function collect(input, { ip, userAgent, origin }) {
  if (isBot(userAgent)) return false;
  const path = cleanPath(input.path);
  if (!path || !isPublicPath(path)) return false;

  const now = new Date();
  const existing = await prisma.analyticsSession.findUnique({ where: { id: input.sid }, select: { lastSeenAt: true } });

  if (existing && now - existing.lastSeenAt < IDLE_MS) {
    await prisma.$transaction([
      prisma.analyticsSession.update({ where: { id: input.sid }, data: { lastSeenAt: now, pageViews: { increment: 1 } } }),
      prisma.analyticsPageView.create({ data: { sessionId: input.sid, path, title: input.title || null, createdAt: now } }),
    ]);
    return true;
  }
  // A known id that went idle: the browser should have rotated it, so it is not a real visit
  // continuing. Drop it rather than merge two visits.
  if (existing) return false;

  const ownHosts = [hostOf(origin), hostOf(env.APP_URL), 'portalops.online'].filter(Boolean);
  const source = classify({ referrer: input.referrer, utm: input.utm, ownHosts });
  const device = parseUserAgent(userAgent);
  const geo = await geoip.lookup(ip).catch((err) => {
    logger.warn({ err }, 'geoip lookup failed');
    return null;
  });

  try {
    await prisma.analyticsSession.create({
      data: {
        id: input.sid,
        startedAt: now,
        lastSeenAt: now,
        landingPath: path,
        ...source,
        ip: ip ? String(ip).replace(/^::ffff:/, '').slice(0, 45) : null,
        country: geo?.country ?? null,
        region: geo?.region ?? null,
        city: geo?.city ?? null,
        ...device,
        language: input.lang ? String(input.lang).slice(0, 16) : null,
        screen: input.screen ? String(input.screen).slice(0, 16) : null,
        pageViews: 1,
        pages: { create: { path, title: input.title || null, createdAt: now } },
      },
    });
  } catch (err) {
    // Two first page views of one visit racing each other: the other one created the visit.
    if (err.code === 'P2002') return collect(input, { ip, userAgent, origin });
    throw err;
  }
  return true;
}

/**
 * A visit that ended in a sign-up: only the time is kept, not who signed up, so the report can
 * count sign-ups per source without tying an account to an IP address. Never fails the sign-up.
 */
async function markSignup(visitId, now = new Date()) {
  try {
    const { count } = await prisma.analyticsSession.updateMany({
      where: { id: visitId, signedUpAt: null, lastSeenAt: { gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) } },
      data: { signedUpAt: now },
    });
    return count === 1;
  } catch (err) {
    logger.warn({ err }, 'analytics sign-up mark failed');
    return false;
  }
}

module.exports = { collect, markSignup, IDLE_MS, isPublicPath, PUBLIC_PATHS };
