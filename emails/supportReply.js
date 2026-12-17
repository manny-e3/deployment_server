// The platform team's answer to a contact-form message (platform console > Support).
const { BRAND, html, page } = require('./layout');

const paragraphs = (text) =>
  String(text ?? '')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => html`<p>${p.split('\n').map((line, i) => (i ? html`<br>${line}` : line))}</p>`);

module.exports = function supportReply({ name, subject, reply, original, staffName }) {
  const content = html`
    <h1>Re: ${subject}</h1>
    <p>Hello ${name || 'there'},</p>
    ${paragraphs(reply)}
    <p>${staffName ? html`${staffName}, ` : ''}${BRAND} support</p>
    <p class="muted"><strong>Your message</strong></p>
    <div class="message-box">${original}</div>`;
  return {
    subject: `Re: ${subject} [${BRAND} support]`,
    html: page({
      title: `Re: ${subject}`,
      tagline: 'Support',
      body: content,
      footer: html`Reply to this email to continue the conversation with ${BRAND} support.`,
    }),
    text: `Hello ${name || 'there'},\n\n${reply}\n\n${staffName ? `${staffName}, ` : ''}${BRAND} support\n\n> ${String(original).split('\n').join('\n> ')}`,
  };
};
