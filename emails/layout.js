// Shared pieces for every email: escaping, the page frame and common blocks.
//
// Build HTML with the `html` tag: every ${value} in it is escaped unless it is itself a
// fragment made by `html` (or `raw`). Names, commit messages, error text and form input
// therefore can't inject markup into an email.
const { env } = require('../utils/env');

const BRAND = 'PortalOps';

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);

class SafeHtml {
  constructor(value) {
    this.value = value;
  }
  toString() {
    return this.value;
  }
}

/** Trusted markup, inserted as is. Never pass user input. */
const raw = (value) => new SafeHtml(String(value));

const toHtml = (value) => {
  if (value === null || value === undefined || value === false) return '';
  if (value instanceof SafeHtml) return value.value;
  if (Array.isArray(value)) return value.map(toHtml).join('');
  return escapeHtml(value);
};

/** Tagged template: escapes every interpolated value that is not already SafeHtml. */
function html(strings, ...values) {
  let out = strings[0];
  values.forEach((v, i) => {
    out += toHtml(v) + strings[i + 1];
  });
  return new SafeHtml(out);
}

/** Only http(s) and mailto links; anything else becomes "#". */
const safeUrl = (url) => (/^(https?:|mailto:)/i.test(String(url ?? '')) ? String(url) : '#');

const appUrl = (path = '') =>
  (env.FRONTEND_URL || env.APP_URL || 'http://localhost:5173').replace(/\/+$/, '') + path;

const fromAddress = () =>
  env.MAIL_FROM || (env.SMTP_USER ? `${BRAND} <${env.SMTP_USER}>` : `${BRAND} <no-reply@portalops.online>`);

const STYLES = `
  body { margin: 0; padding: 0; background-color: #f4f6f5; color: #101d26;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    -webkit-font-smoothing: antialiased; }
  .wrapper { max-width: 580px; margin: 40px auto; background-color: #ffffff; border: 1px solid #e2e8e5;
    border-radius: 8px; overflow: hidden; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.04); }
  .header { background-color: #0d1219; padding: 24px 32px; border-bottom: 2px solid #005459; }
  .logo { color: #ffffff; font-size: 16px; font-weight: 700; letter-spacing: -0.02em; }
  .tagline { font-size: 11px; color: #94a3b8; font-family: monospace; margin-top: 4px; }
  .content { padding: 32px; }
  h1 { margin-top: 0; font-size: 20px; font-weight: 700; color: #0f172a; letter-spacing: -0.02em; }
  p { font-size: 14px; line-height: 1.6; color: #475569; margin: 14px 0; }
  .muted { font-size: 12px; color: #64748b; }
  .badge { display: inline-block; padding: 5px 12px; border-radius: 5px; font-family: monospace; font-size: 11px;
    font-weight: 700; background-color: #e2f0fd; color: #005459; border: 1px solid #beddf7; margin-bottom: 20px; }
  .badge-success { background-color: #e6f4ea; color: #137333; border-color: #b7e1cd; }
  .badge-danger { background-color: #fce8e6; color: #c5221f; border-color: #fad2cf; }
  .notice { background-color: #f0f9ff; border: 1px solid #bae6fd; border-radius: 6px; padding: 14px 18px;
    font-size: 13px; color: #0c4a6e; margin: 20px 0; line-height: 1.5; }
  .warning { background-color: #fffbeb; border: 1px solid #fde68a; border-radius: 6px; padding: 14px 18px;
    font-size: 12px; color: #78350f; margin: 20px 0; line-height: 1.5; }
  .error-box { background-color: #fef2f2; border: 1px solid #fecaca; border-radius: 6px; padding: 14px 18px;
    font-size: 12px; color: #991b1b; font-family: monospace; margin: 20px 0; white-space: pre-wrap; word-break: break-word; }
  .details-card { background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 12px 20px; margin: 20px 0; }
  .details-row { padding: 8px 0; font-size: 13px; border-bottom: 1px solid #edf2f7; }
  .details-row:last-child { border-bottom: none; }
  .details-label { color: #64748b; font-weight: 500; display: inline-block; min-width: 140px; }
  .details-value { color: #0f172a; font-weight: 600; font-family: monospace; word-break: break-word; }
  .secret { background: #ffffff; padding: 2px 6px; border: 1px solid #cbd5e1; border-radius: 4px; }
  .message-box { background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 16px 20px;
    font-size: 14px; line-height: 1.6; color: #1e293b; white-space: pre-wrap; word-break: break-word; }
  .btn-container { margin: 28px 0; text-align: center; }
  .btn { display: inline-block; background-color: #005459; color: #ffffff !important; text-decoration: none;
    font-size: 14px; font-weight: 600; padding: 12px 28px; border-radius: 6px; }
  .raw-link { display: block; background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 12px 16px;
    font-family: monospace; font-size: 12px; word-break: break-all; color: #334155; }
  .footer { background-color: #f8fafc; padding: 20px 32px; border-top: 1px solid #e2e8e5; font-size: 11px;
    color: #94a3b8; text-align: center; line-height: 1.5; }
`;

/** A whole email page. body is SafeHtml (build it with `html`). */
function page({ title, tagline = 'Deployment automation', body, footer }) {
  return html`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <style>${raw(STYLES)}</style>
</head>
<body>
  <div class="wrapper">
    <div class="header">
      <div class="logo">${BRAND} Control Plane</div>
      <div class="tagline">${tagline}</div>
    </div>
    <div class="content">${body}</div>
    <div class="footer">${footer ?? html`Automated message from ${BRAND}. Please do not reply directly to this email.`}</div>
  </div>
</body>
</html>`.toString();
}

/** Label/value rows. Rows whose value is empty are left out. */
const details = (rows) =>
  html`<div class="details-card">${rows
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(
      ([label, value]) =>
        html`<div class="details-row"><span class="details-label">${label}</span> <span class="details-value">${value}</span></div>`,
    )}</div>`;

const button = (url, label) =>
  html`<div class="btn-container"><a href="${safeUrl(url)}" class="btn" target="_blank" rel="noopener">${label}</a></div>`;

/** The link again as text, for mail clients that hide buttons. */
const linkFallback = (url) =>
  html`<p class="muted">If the button doesn't work, copy this link into your browser:</p><span class="raw-link">${url}</span>`;

const greeting = (name, fallback = 'there') => html`<p>Hello ${name || fallback},</p>`;

module.exports = {
  BRAND,
  escapeHtml,
  html,
  raw,
  safeUrl,
  appUrl,
  fromAddress,
  page,
  details,
  button,
  linkFallback,
  greeting,
};
