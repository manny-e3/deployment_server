require('./setup');
const { after, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../index');
const prisma = require('../models/prisma');
const { closeConnections } = require('../utils/connections');
const { classify, isBot, parseUserAgent, cleanPath } = require('../utils/analytics');
const { createPlatformUser, createUser, login, resetDb } = require('./helpers');
const fsSync = require('node:fs');
const geoip = require('../utils/geoip');
const { ipv6Bytes } = require('../utils/mmdb');

const app = createApp();
after(closeConnections);

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const IPHONE_IG = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 340.0';
const ORIGIN = 'http://localhost:3000';
let n = 0;
const sid = () => `visit_${Date.now()}_${(n += 1)}_abcdef`;

const collect = (body, { origin = ORIGIN, ua = CHROME } = {}) => {
  const r = request(app).post('/api/v1/analytics/collect').set('User-Agent', ua).send(body);
  return origin ? r.set('Origin', origin) : r;
};

describe('analytics: where a visit came from', () => {
  const own = ['portalops.online'];
  it('search engines, by host (country domains too)', () => {
    assert.equal(classify({ referrer: 'https://www.google.com/', ownHosts: own }).channel, 'SEARCH');
    const ng = classify({ referrer: 'https://www.google.com.ng/', ownHosts: own });
    assert.deepEqual([ng.channel, ng.source], ['SEARCH', 'google']);
    assert.equal(classify({ referrer: 'https://duckduckgo.com/', ownHosts: own }).source, 'duckduckgo');
    assert.equal(classify({ referrer: 'https://www.bing.com/search?q=deploy', ownHosts: own }).source, 'bing');
  });

  it('social networks, including short links and the Android apps', () => {
    for (const [ref, source] of [
      ['https://l.instagram.com/?u=x', 'instagram'],
      ['https://www.linkedin.com/feed/', 'linkedin'],
      ['https://lnkd.in/abc', 'linkedin'],
      ['https://t.co/xyz', 'x'],
      ['https://m.facebook.com/', 'facebook'],
      ['android-app://com.linkedin.android/', 'linkedin'],
    ]) {
      const c = classify({ referrer: ref, ownHosts: own });
      assert.deepEqual([c.channel, c.source], ['SOCIAL', source], ref);
    }
  });

  it('a UTM link wins over the referrer, with common short names folded', () => {
    const c = classify({ referrer: 'https://www.google.com/', utm: { source: 'IG', medium: 'Story', campaign: 'Launch' }, ownHosts: own });
    assert.deepEqual([c.channel, c.source, c.medium, c.campaign], ['CAMPAIGN', 'instagram', 'story', 'launch']);
    assert.equal(c.referrerHost, 'google.com');
  });

  it('other sites are referrals, our own site and no referrer are direct', () => {
    const r = classify({ referrer: 'https://blog.example.org/post/1?x=1', ownHosts: own });
    assert.deepEqual([r.channel, r.source, r.referrerHost, r.referrerPath], ['REFERRAL', 'blog.example.org', 'blog.example.org', '/post/1']);
    assert.equal(classify({ referrer: 'https://www.portalops.online/pricing', ownHosts: own }).channel, 'DIRECT');
    assert.equal(classify({ referrer: '', ownHosts: own }).channel, 'DIRECT');
    assert.equal(classify({ referrer: 'not a url', ownHosts: own }).channel, 'DIRECT');
  });

  it('never keeps the query string of a referrer (search words, tokens)', () => {
    const c = classify({ referrer: 'https://example.org/a?token=secret#x', ownHosts: own });
    assert.equal(c.referrerPath, '/a');
  });
});

describe('analytics: user agent, bots and paths', () => {
  it('reads device, browser and system', () => {
    assert.deepEqual(parseUserAgent(CHROME), { deviceType: 'desktop', browser: 'Chrome', os: 'Windows' });
    assert.deepEqual(parseUserAgent(IPHONE_IG), { deviceType: 'mobile', browser: 'Instagram app', os: 'iOS' });
    assert.equal(parseUserAgent('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) Safari/604.1').deviceType, 'tablet');
  });

  it('spots crawlers and scripts', () => {
    assert.ok(isBot('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'));
    assert.ok(isBot('facebookexternalhit/1.1'));
    assert.ok(isBot('curl/8.4.0'));
    assert.ok(isBot(''));
    assert.ok(!isBot(CHROME));
    assert.ok(!isBot(IPHONE_IG));
  });

  it('keeps the path only', () => {
    assert.equal(cleanPath('/reset-password?token=abc'), '/reset-password');
    assert.equal(cleanPath('/pricing/#plans'), '/pricing');
    assert.equal(cleanPath('//docs'), '/docs');
    assert.equal(cleanPath('https://evil.example/'), null);
  });
});

describe('POST /analytics/collect', () => {
  beforeEach(resetDb);

  it('records a visit: where it came from, the device, and each page', async () => {
    const id = sid();
    await collect({ sid: id, path: '/', title: 'PortalOps', referrer: 'https://www.linkedin.com/feed/', lang: 'en-GB', screen: '1920x1080' }).expect(204);
    await collect({ sid: id, path: '/pricing?ref=nav', title: 'Pricing' }).expect(204);

    const visit = await prisma.analyticsSession.findUnique({ where: { id }, include: { pages: { orderBy: { createdAt: 'asc' } } } });
    assert.equal(visit.channel, 'SOCIAL');
    assert.equal(visit.source, 'linkedin');
    assert.equal(visit.landingPath, '/');
    assert.equal(visit.pageViews, 2);
    assert.deepEqual(visit.pages.map((p) => p.path), ['/', '/pricing']);
    assert.equal(visit.deviceType, 'desktop');
    assert.equal(visit.browser, 'Chrome');
    assert.equal(visit.language, 'en-GB');
    assert.ok(visit.ip, 'the IP is stored');
  });

  it('a later page view does not change where the visit came from', async () => {
    const id = sid();
    await collect({ sid: id, path: '/', referrer: 'https://www.google.com/' }).expect(204);
    await collect({ sid: id, path: '/docs', referrer: 'https://t.co/x', utm: { source: 'newsletter' } }).expect(204);
    const visit = await prisma.analyticsSession.findUnique({ where: { id } });
    assert.deepEqual([visit.channel, visit.source], ['SEARCH', 'google']);
  });

  it('drops bots, other sites, app pages and missing origins, without telling the caller', async () => {
    await collect({ sid: sid(), path: '/' }, { ua: 'Googlebot/2.1 (+http://www.google.com/bot.html)' }).expect(204);
    await collect({ sid: sid(), path: '/' }, { origin: 'https://evil.example' }).expect(204);
    await collect({ sid: sid(), path: '/' }, { origin: 'http://localhost:3000.evil.example' }).expect(204);
    await collect({ sid: sid(), path: '/' }, { origin: null }).expect(204);
    await collect({ sid: sid(), path: '/dashboard' }).expect(204);
    await collect({ sid: sid(), path: '/projects/abc123' }).expect(204);
    assert.equal(await prisma.analyticsSession.count(), 0);
    assert.equal(await prisma.analyticsPageView.count(), 0);
  });

  it('a visit idle for over 30 minutes is not continued', async () => {
    const id = sid();
    await collect({ sid: id, path: '/' }).expect(204);
    await prisma.analyticsSession.update({ where: { id }, data: { lastSeenAt: new Date(Date.now() - 31 * 60 * 1000) } });
    await collect({ sid: id, path: '/docs' }).expect(204);
    assert.equal((await prisma.analyticsSession.findUnique({ where: { id } })).pageViews, 1);
  });

  it('rejects malformed input', async () => {
    await collect({ sid: 'short', path: '/' }).expect(400);
    await collect({ sid: 'has spaces in it, too long?', path: '/' }).expect(400);
    await collect({ sid: sid() }).expect(400);
  });

  it('needs no CSRF token or session', async () => {
    // collect() above sends neither; this checks a plain request is not turned away by csrf.
    const res = await collect({ sid: sid(), path: '/features' });
    assert.equal(res.status, 204);
    assert.equal(await prisma.analyticsPageView.count({ where: { path: '/features' } }), 1);
  });
});

describe('analytics: location from the IP address', () => {
  beforeEach(resetDb);

  it('private and local addresses have no location', async () => {
    for (const ip of ['127.0.0.1', '::ffff:10.1.2.3', '192.168.0.4', '172.20.0.5', '::1', 'fd00::1']) {
      assert.equal(geoip.isPrivate(ip), true, ip);
      assert.equal(await geoip.lookup(ip), null, ip);
    }
    assert.equal(geoip.isPrivate('41.58.0.1'), false);
  });

  it('reads IPv6 addresses, short forms and mapped IPv4 included', () => {
    assert.equal(ipv6Bytes('2001:db8::1').toString('hex'), '20010db8000000000000000000000001');
    assert.equal(ipv6Bytes('::ffff:1.2.3.4').toString('hex'), '00000000000000000000ffff01020304');
    assert.equal(ipv6Bytes('::').toString('hex'), '0'.repeat(32));
  });

  it('a visit stores the country, region and city of its IP', async () => {
    const real = geoip.lookup;
    geoip.lookup = async () => ({ country: 'NG', region: 'Lagos', city: 'Ikeja' });
    try {
      const id = sid();
      await collect({ sid: id, path: '/' }).expect(204);
      const v = await prisma.analyticsSession.findUnique({ where: { id } });
      assert.deepEqual([v.country, v.region, v.city], ['NG', 'Lagos', 'Ikeja']);
    } finally {
      geoip.lookup = real;
    }
  });

  // Runs when the database has been downloaded (data/geoip/city.mmdb), skipped otherwise.
  it('looks addresses up in the downloaded database', { skip: !fsSync.existsSync(geoip.DB_PATH) }, async () => {
    const us = await geoip.lookup('8.8.8.8');
    assert.equal(us.country, 'US');
    const ng = await geoip.lookup('41.58.0.1');
    assert.equal(ng.country, 'NG');
    assert.ok(ng.city);
  });
});

describe('platform console: website report', () => {
  let readonly;
  let support;
  const DAY = 24 * 60 * 60 * 1000;

  async function seedVisit(overrides, paths = ['/']) {
    const id = sid();
    const startedAt = overrides.startedAt ?? new Date(Date.now() - DAY);
    await prisma.analyticsSession.create({
      data: {
        id,
        startedAt,
        lastSeenAt: startedAt,
        landingPath: paths[0],
        channel: 'DIRECT',
        ip: '41.58.0.1',
        country: 'NG',
        region: 'Lagos',
        city: 'Lagos',
        deviceType: 'mobile',
        browser: 'Chrome',
        os: 'Android',
        pageViews: paths.length,
        ...overrides,
        pages: { create: paths.map((path, i) => ({ path, createdAt: new Date(startedAt.getTime() + i * 1000) })) },
      },
    });
    return id;
  }

  beforeEach(async () => {
    await resetDb();
    readonly = await createPlatformUser(app, 'READONLY');
    support = await createPlatformUser(app, 'SUPPORT');
    await seedVisit({ channel: 'SEARCH', source: 'google', referrerHost: 'google.com' }, ['/', '/pricing', '/register']);
    await seedVisit({ channel: 'SOCIAL', source: 'linkedin', referrerHost: 'linkedin.com', ip: '102.89.32.1' }, ['/features', '/pricing', '/pricing']);
    await seedVisit({ channel: 'SOCIAL', source: 'instagram', country: 'GB', region: 'England', city: 'London', ip: '81.2.69.142', deviceType: 'desktop' }, ['/']);
    await seedVisit({ channel: 'CAMPAIGN', source: 'newsletter', medium: 'email', campaign: 'december', ip: '41.58.0.1' }, ['/pricing']);
    await seedVisit({ startedAt: new Date(Date.now() - 60 * DAY) }, ['/docs']); // outside the default 30 days
  });

  const get = (who, url) => who.agent.get(`/api/v1/platform${url}`);

  it('totals, sources, places and pages for the period', async () => {
    const { body } = await get(readonly, '/website/report').expect(200);
    assert.equal(body.totals.visits, 4);
    assert.equal(body.totals.pageViews, 8);
    assert.equal(body.totals.uniqueVisitors, 3);
    assert.equal(body.totals.bounceRate, 50);
    assert.equal(body.perDay.length >= 30, true);
    assert.equal(body.perDay.reduce((a, d) => a + d.visits, 0), 4);
    assert.deepEqual(body.channels.find((c) => c.channel === 'SOCIAL'), { channel: 'SOCIAL', visits: 2, pageViews: 4, signups: 0 });
    assert.ok(body.sources.some((r) => r.source === 'linkedin'));
    assert.deepEqual(body.campaigns, [{ source: 'newsletter', medium: 'email', campaign: 'december', visits: 1, pageViews: 1, signups: 0 }]);
    assert.deepEqual(body.countries.map((c) => [c.country, c.visits]), [['NG', 3], ['GB', 1]]);
    const pricing = body.pages.find((p) => p.path === '/pricing');
    assert.deepEqual([pricing.pageViews, pricing.visits], [4, 3]);
    assert.ok(!body.pages.some((p) => p.path === '/docs'), 'the old visit is outside the period');
  });

  it('filters by channel and country', async () => {
    const social = (await get(readonly, '/website/report?channel=SOCIAL').expect(200)).body;
    assert.equal(social.totals.visits, 2);
    const gb = (await get(readonly, '/website/report?country=gb').expect(200)).body;
    assert.equal(gb.totals.visits, 1);
    assert.equal(gb.cities[0].city, 'London');
  });

  it('read-only staff see visits without IP addresses; support staff see them', async () => {
    const ro = (await get(readonly, '/website/visits').expect(200)).body;
    assert.equal(ro.total, 4);
    assert.ok(ro.visits.every((v) => !('ip' in v)));
    const sp = (await get(support, '/website/visits?pageSize=2').expect(200)).body;
    assert.equal(sp.visits.length, 2);
    assert.ok(sp.visits.every((v) => typeof v.ip === 'string'));
  });

  it('one visit, with its pages in order', async () => {
    const [first] = (await get(readonly, '/website/visits?source=google').expect(200)).body.visits;
    const { visit } = (await get(readonly, `/website/visits/${first.id}`).expect(200)).body;
    assert.deepEqual(visit.pages.map((p) => p.path), ['/', '/pricing', '/register']);
    assert.equal(visit.ip, undefined);
    await get(readonly, '/website/visits/does_not_exist_000000').expect(404);
  });

  it('CSV export: support staff only, IPs included, audited', async () => {
    await get(readonly, '/website/visits/export').expect(403);
    const res = await get(support, '/website/visits/export').expect(200);
    assert.match(res.headers['content-type'], /text\/csv/);
    assert.equal(res.headers['x-export-rows'], '4');
    assert.match(res.text, /41\.58\.0\.1/);
    const entry = await prisma.auditLog.findFirst({ where: { action: 'platform.website_visits_exported' } });
    assert.ok(entry?.isPlatformAction);
  });

  it('a sign-up from a visit is counted against its source, without storing who', async () => {
    const [visit] = (await get(readonly, '/website/visits?source=linkedin').expect(200)).body.visits;
    await prisma.analyticsSession.update({ where: { id: visit.id }, data: { lastSeenAt: new Date() } }); // still browsing
    await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'New Person', email: `new-${Date.now()}@example.com`, password: 'correct-horse-battery-1', organizationName: 'Newco', visitId: visit.id })
      .expect(201);
    const { body } = await get(readonly, '/website/report').expect(200);
    assert.equal(body.totals.signups, 1);
    assert.equal(body.sources.find((r) => r.source === 'linkedin').signups, 1);
    assert.ok((await prisma.analyticsSession.findUnique({ where: { id: visit.id } })).signedUpAt);
    // A second sign-up with the same visit id, or an unknown or malformed one, changes nothing and never fails.
    await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Other', email: `other-${Date.now()}@example.com`, password: 'correct-horse-battery-1', visitId: 'not valid!' })
      .expect(201);
    assert.equal((await get(readonly, '/website/report').expect(200)).body.totals.signups, 1);
  });

  it('workspace users cannot read the report', async () => {
    const u = await createUser('ADMIN');
    const session = await login(app, u);
    await session.agent.get('/api/v1/platform/website/report').expect(403);
  });

  it('visits older than the retention period are deleted with their pages', async () => {
    const { purgeOldVisits } = require('../services/retention.service');
    assert.equal(await purgeOldVisits(30), 1);
    assert.equal(await prisma.analyticsSession.count(), 4);
    assert.equal(await prisma.analyticsPageView.count({ where: { path: '/docs' } }), 0);
  });
});
