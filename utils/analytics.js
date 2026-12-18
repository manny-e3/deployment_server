// Website analytics: where a visit came from, what device it used, and whether it is a bot.
// Pure functions, so they are easy to test and to extend with new sites.

// Search engines and social networks, by the end of the referrer's host name.
// Each entry: [host suffix, source name]. The first match wins, so list more specific hosts first.
const SEARCH = [
  ['google.', 'google'],
  ['bing.com', 'bing'],
  ['duckduckgo.com', 'duckduckgo'],
  ['search.yahoo.', 'yahoo'],
  ['yahoo.com', 'yahoo'],
  ['yandex.', 'yandex'],
  ['baidu.com', 'baidu'],
  ['ecosia.org', 'ecosia'],
  ['search.brave.com', 'brave'],
  ['startpage.com', 'startpage'],
  ['perplexity.ai', 'perplexity'],
  ['chatgpt.com', 'chatgpt'],
];

const SOCIAL = [
  ['instagram.com', 'instagram'],
  ['linkedin.com', 'linkedin'],
  ['lnkd.in', 'linkedin'],
  ['facebook.com', 'facebook'],
  ['fb.me', 'facebook'],
  ['messenger.com', 'facebook'],
  ['t.co', 'x'],
  ['x.com', 'x'],
  ['twitter.com', 'x'],
  ['youtube.com', 'youtube'],
  ['youtu.be', 'youtube'],
  ['tiktok.com', 'tiktok'],
  ['whatsapp.com', 'whatsapp'],
  ['wa.me', 'whatsapp'],
  ['t.me', 'telegram'],
  ['telegram.org', 'telegram'],
  ['reddit.com', 'reddit'],
  ['pinterest.', 'pinterest'],
  ['threads.net', 'threads'],
  ['snapchat.com', 'snapchat'],
  ['news.ycombinator.com', 'hackernews'],
  ['github.com', 'github'],
  ['medium.com', 'medium'],
  ['dev.to', 'dev.to'],
];

// utm_source values people commonly use, folded to the same names as the referrer table.
const SOURCE_ALIASES = { ig: 'instagram', insta: 'instagram', li: 'linkedin', fb: 'facebook', twitter: 'x', yt: 'youtube', wa: 'whatsapp' };
const SOCIAL_NAMES = new Set(SOCIAL.map(([, name]) => name));
const SEARCH_NAMES = new Set(SEARCH.map(([, name]) => name));

const matchHost = (host, table) => {
  for (const [suffix, name] of table) {
    if (suffix.endsWith('.')) {
      // "google." matches google.com, google.com.ng, www.google.co.uk…
      if (host === suffix.slice(0, -1) || host.startsWith(suffix) || host.includes(`.${suffix}`)) return name;
    } else if (host === suffix || host.endsWith(`.${suffix}`)) {
      return name;
    }
  }
  return null;
};

const clean = (v, max) => {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase().slice(0, max);
  return s || null;
};

/** Host and path of a URL (no query or fragment, which can hold search words or tokens). */
function splitUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      // android-app://com.linkedin.android/ and similar: the "host" names the app.
      if (u.protocol === 'android-app:') return { host: (u.host || u.pathname.replace(/^\/+/, '').split('/')[0]).toLowerCase(), path: null };
      return null;
    }
    return { host: u.hostname.toLowerCase().replace(/^www\./, ''), path: u.pathname.slice(0, 500) || '/' };
  } catch {
    return null;
  }
}

const ANDROID_APPS = { 'com.linkedin.android': 'linkedin', 'com.instagram.android': 'instagram', 'com.facebook.katana': 'facebook', 'com.google.android.gm': 'gmail', 'com.google.android.googlequicksearchbox': 'google', 'org.telegram.messenger': 'telegram', 'com.whatsapp': 'whatsapp', 'com.twitter.android': 'x' };

/**
 * Where a visit came from.
 * input: { referrer (full URL or ''), utm: { source, medium, campaign }, ownHosts: [hosts of this site] }
 * returns { channel, source, medium, campaign, referrerHost, referrerPath }
 */
function classify({ referrer, utm = {}, ownHosts = [] } = {}) {
  const ref = referrer ? splitUrl(referrer) : null;
  const own = ownHosts.map((h) => String(h).toLowerCase().replace(/^www\./, ''));
  const external = ref && !own.includes(ref.host) ? ref : null;
  const referrerHost = external?.host ?? null;
  const referrerPath = external?.path ?? null;

  const utmSource = clean(utm.source, 100);
  const medium = clean(utm.medium, 100);
  const campaign = clean(utm.campaign, 191);
  if (utmSource) {
    const source = SOURCE_ALIASES[utmSource] ?? utmSource;
    return { channel: 'CAMPAIGN', source, medium, campaign, referrerHost, referrerPath };
  }

  if (!external) return { channel: 'DIRECT', source: null, medium: null, campaign, referrerHost: null, referrerPath: null };

  const appName = ANDROID_APPS[external.host];
  if (appName) {
    const channel = SEARCH_NAMES.has(appName) ? 'SEARCH' : SOCIAL_NAMES.has(appName) || appName === 'whatsapp' ? 'SOCIAL' : 'REFERRAL';
    return { channel, source: appName, medium: null, campaign, referrerHost, referrerPath };
  }
  const search = matchHost(external.host, SEARCH);
  if (search) return { channel: 'SEARCH', source: search, medium: null, campaign, referrerHost, referrerPath };
  const social = matchHost(external.host, SOCIAL);
  if (social) return { channel: 'SOCIAL', source: social, medium: null, campaign, referrerHost, referrerPath };
  return { channel: 'REFERRAL', source: external.host.slice(0, 100), medium: null, campaign, referrerHost, referrerPath };
}

// Crawlers, uptime checkers, previews and headless browsers.
const BOT = /bot\b|bot\/|crawl|spider|slurp|mediapartners|facebookexternalhit|embedly|quora link preview|whatsapp\/|telegrambot|preview|headless|phantomjs|puppeteer|playwright|selenium|lighthouse|pagespeed|gtmetrix|pingdom|uptime|monitor|curl\/|wget\/|python-requests|python-urllib|axios\/|node-fetch|go-http-client|okhttp|java\/|libwww|httpclient|scrapy|feedfetcher|validator/i;

const isBot = (ua) => !ua || ua.length < 20 || BOT.test(ua);

/** { deviceType: desktop|mobile|tablet, browser, os } from a user agent, without a library. */
function parseUserAgent(ua = '') {
  const s = String(ua);
  const tablet = /iPad|Tablet|PlayBook|Silk|(Android(?!.*Mobile))/i.test(s);
  const mobile = !tablet && /Mobi|iPhone|iPod|Android.*Mobile|Windows Phone|Opera Mini/i.test(s);
  const deviceType = tablet ? 'tablet' : mobile ? 'mobile' : 'desktop';

  let browser = 'Other';
  if (/Instagram/i.test(s)) browser = 'Instagram app';
  else if (/LinkedInApp/i.test(s)) browser = 'LinkedIn app';
  else if (/FBAN|FBAV/i.test(s)) browser = 'Facebook app';
  else if (/Edg\//.test(s)) browser = 'Edge';
  else if (/OPR\/|Opera/.test(s)) browser = 'Opera';
  else if (/SamsungBrowser/.test(s)) browser = 'Samsung Internet';
  else if (/Firefox\/|FxiOS/.test(s)) browser = 'Firefox';
  else if (/Chrome\/|CriOS/.test(s)) browser = 'Chrome';
  else if (/Safari\//.test(s)) browser = 'Safari';

  let os = 'Other';
  if (/Windows NT/.test(s)) os = 'Windows';
  else if (/iPhone|iPad|iPod/.test(s)) os = 'iOS';
  else if (/Mac OS X|Macintosh/.test(s)) os = 'macOS';
  else if (/Android/.test(s)) os = 'Android';
  else if (/CrOS/.test(s)) os = 'ChromeOS';
  else if (/Linux/.test(s)) os = 'Linux';

  return { deviceType, browser, os };
}

/** A page path to store: the path only, no query string or fragment (they can hold tokens). */
function cleanPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) return null;
  const p = path.split(/[?#]/)[0].replace(/\/{2,}/g, '/');
  if (p.length > 1 && p.endsWith('/')) return p.slice(0, -1).slice(0, 500);
  return p.slice(0, 500);
}

module.exports = { classify, isBot, parseUserAgent, cleanPath, splitUrl };
