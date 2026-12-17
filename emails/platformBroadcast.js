// A message from the platform team to workspace admins (platform console > Communications).
const { BRAND, html, page, appUrl, button } = require('./layout');

/** Plain text to paragraphs: blank lines split paragraphs, single newlines become <br>. */
const paragraphs = (text) =>
  String(text ?? '')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => html`<p>${p.split('\n').map((line, i) => (i ? html`<br>${line}` : line))}</p>`);

module.exports = function platformBroadcast({ subject, body, userName, organizationName }) {
  const content = html`
    <div class="badge">FROM THE ${BRAND.toUpperCase()} TEAM</div>
    <h1>${subject}</h1>
    <p>Hello ${userName || 'there'},</p>
    ${paragraphs(body)}
    ${button(appUrl('/'), `Open ${BRAND}`)}`;
  return {
    subject: `[${BRAND}] ${subject}`,
    html: page({
      title: subject,
      tagline: 'Platform notice',
      body: content,
      footer: html`You receive this because you are an admin of ${organizationName || 'a workspace'} on ${BRAND}.`,
    }),
    text: `${subject}\n\nHello ${userName || 'there'},\n\n${body}\n\n--\nYou receive this because you are an admin of ${organizationName || 'a workspace'} on ${BRAND}.`,
  };
};
