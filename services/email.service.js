// Sends the portal's emails. Each email's content lives in emails/<name>.js; this file owns the
// SMTP connection and keeps the function names the rest of the API calls.
const nodemailer = require('nodemailer');
const { env } = require('../utils/env');
const { logger } = require('../utils/logger');
const { fromAddress } = require('../emails/layout');
const passwordReset = require('../emails/passwordReset');
const registrationConfirmation = require('../emails/registrationConfirmation');
const teamInvitation = require('../emails/teamInvitation');
const newUserCredentials = require('../emails/newUserCredentials');
const deploymentStatus = require('../emails/deploymentStatus');
const colleagueJoined = require('../emails/colleagueJoined');
const contactForm = require('../emails/contactForm');
const platformBroadcast = require('../emails/platformBroadcast');
const supportReply = require('../emails/supportReply');
const supportAccess = require('../emails/supportAccess');

// Inbox that receives contact-form messages.
const CONTACT_INBOX = 'info@portalops.online';

let transporter = null;

function getTransporter() {
  if (transporter) return transporter;

  // Tests never send real mail: messages are built (so template errors still show) but not sent.
  if (env.NODE_ENV === 'test') {
    transporter = nodemailer.createTransport({ jsonTransport: true });
    return transporter;
  }

  const port = Number(env.SMTP_PORT) || 587;
  // Port 587 uses STARTTLS (secure: false); port 465 uses TLS from the start (secure: true).
  const isSecure = port === 465 || (env.SMTP_SECURE && port !== 587);

  transporter = nodemailer.createTransport({
    host: env.SMTP_HOST || 'smtp.gmail.com',
    port,
    secure: isSecure,
    auth: {
      user: env.SMTP_USER,
      pass: env.SMTP_PASSWORD,
    },
    tls: {
      rejectUnauthorized: env.NODE_ENV === 'production',
    },
  });

  return transporter;
}

let lastCheck = null;

/** Whether the SMTP server accepts our login (checked at most every 5 minutes). */
async function checkSmtp() {
  if (env.NODE_ENV === 'test') return { status: 'skipped' };
  if (!env.SMTP_USER || !env.SMTP_PASSWORD) return { status: 'unconfigured' };
  if (lastCheck && Date.now() - lastCheck.at < 5 * 60 * 1000) return lastCheck.result;
  const started = performance.now();
  let result;
  try {
    await Promise.race([
      getTransporter().verify(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out after 5 s')), 5000).unref()),
    ]);
    result = { status: 'up', latencyMs: Math.round(performance.now() - started), host: env.SMTP_HOST };
  } catch (err) {
    result = { status: 'down', host: env.SMTP_HOST, error: String(err.message).slice(0, 200) };
  }
  lastCheck = { at: Date.now(), result };
  return result;
}

/** Sends one rendered email. logContext is added to the log lines (never the body). */
async function deliver(kind, { to, replyTo, from = fromAddress(), subject, html, text }, logContext = {}) {
  try {
    const info = await getTransporter().sendMail({ from, to, replyTo, subject, text, html });
    logger.info({ to, messageId: info.messageId, kind, ...logContext }, 'email sent');
    return { success: true, messageId: info.messageId };
  } catch (err) {
    logger.error({ err, to, kind, ...logContext }, 'sending an email failed');
    throw err;
  }
}

const sendPasswordResetEmail = (opts) => deliver('password_reset', { to: opts.to, ...passwordReset(opts) });

const sendRegistrationConfirmationEmail = (opts) =>
  deliver('registration_confirmation', { to: opts.to, ...registrationConfirmation(opts) });

const sendTeamInvitationEmail = (opts) => deliver('team_invitation', { to: opts.to, ...teamInvitation(opts) });

const sendNewUserCredentialsEmail = (opts) =>
  deliver('new_user_credentials', { to: opts.to, ...newUserCredentials(opts) });

/** Deployment outcome (success or failure) for engineers who opted in. */
const sendDeploymentStatusEmail = (opts) =>
  deliver(
    'deployment_status',
    { to: opts.to, ...deploymentStatus(opts) },
    { status: opts.status, projectName: opts.projectName },
  );

/** Tells workspace members that a colleague joined. */
const sendColleagueJoinedEmail = (opts) =>
  deliver('colleague_joined', { to: opts.to, ...colleagueJoined(opts) }, { newMemberEmail: opts.newMemberEmail });

async function sendContactFormEmail({ name, email, category, subject, message }) {
  return deliver(
    'contact_form',
    {
      to: CONTACT_INBOX,
      from: env.MAIL_FROM || `PortalOps Inquiries <${CONTACT_INBOX}>`,
      replyTo: { name: String(name ?? '').replace(/["\r\n]/g, ''), address: email },
      ...contactForm({ name, email, category, subject, message, inbox: CONTACT_INBOX }),
    },
    { senderEmail: email },
  );
}

/** One copy of a platform broadcast, to one workspace admin. */
const sendPlatformBroadcastEmail = (opts) =>
  deliver('platform_broadcast', { to: opts.to, ...platformBroadcast(opts) }, { broadcastId: opts.broadcastId });

/** Platform support's answer to a contact-form message; replies come back to the contact inbox. */
const sendSupportReplyEmail = (opts) =>
  deliver('support_reply', { to: opts.to, replyTo: CONTACT_INBOX, ...supportReply(opts) }, { supportMessageId: opts.messageId });

/** Tells a workspace admin that platform support opened a read-only view of the workspace. */
const sendSupportAccessEmail = (opts) => deliver('support_access', { to: opts.to, ...supportAccess(opts) });

module.exports = {
  checkSmtp,
  sendSupportAccessEmail,
  sendPlatformBroadcastEmail,
  sendSupportReplyEmail,
  getTransporter,
  sendPasswordResetEmail,
  sendRegistrationConfirmationEmail,
  sendTeamInvitationEmail,
  sendNewUserCredentialsEmail,
  sendDeploymentStatusEmail,
  sendColleagueJoinedEmail,
  sendContactFormEmail,
};
