// Tells workspace admins that platform support opened a read-only view of their workspace.
const { BRAND, html, page, appUrl, button, details } = require('./layout');

module.exports = function supportAccess({ userName, organizationName, staffName, reason, expiresAt }) {
  const until = new Date(expiresAt).toUTCString();
  const subject = `[${BRAND}] Support is viewing ${organizationName}`;
  const body = html`
    <div class="badge">SUPPORT ACCESS</div>
    <h1>${BRAND} support opened a read-only view of your workspace</h1>
    <p>Hello ${userName || 'there'},</p>
    <p>${staffName} from the ${BRAND} team is viewing <strong>${organizationName}</strong> as a viewer would. They can't
    change anything, run deploys, or see environment variable values, SSH keys, webhook URLs or API tokens.</p>
    ${details([
      ['Staff member', staffName],
      ['Reason', reason],
      ['Access ends', until],
    ])}
    <p class="muted">Each session is in your workspace's audit log. If you didn't expect this, reply to support.</p>
    ${button(appUrl('/audit-log'), 'Open the audit log')}`;
  return {
    subject,
    html: page({ title: subject, tagline: 'Security notice', body }),
    text: `${staffName} from ${BRAND} support is viewing ${organizationName} (read-only) until ${until}.\nReason: ${reason}\n\nIt is recorded in your workspace's audit log.`,
  };
};
