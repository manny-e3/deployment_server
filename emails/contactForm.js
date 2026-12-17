const { BRAND, html, page, button, details } = require('./layout');

module.exports = function contactForm({ name, email, category, subject, message, inbox }) {
  const cat = String(category || 'GENERAL').toUpperCase();
  const receivedAt = new Date().toUTCString();
  const emailSubject = `[${BRAND} Inquiry: ${cat}] ${subject || 'New Contact Form Message'}`;
  const replyUrl = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(`Re: ${subject || `${BRAND} Inquiry`}`)}`;
  const body = html`
    <div class="badge">${cat}</div>
    <h1>New message from ${name}</h1>
    <p class="muted">A visitor sent an inquiry through the ${BRAND} contact form.</p>
    ${details([
      ['Sender name', name],
      ['Sender email', email],
      ['Category', category],
      ['Subject', subject],
      ['Received at', receivedAt],
    ])}
    <p><strong>Message</strong></p>
    <div class="message-box">${message || ''}</div>
    ${button(replyUrl, `Reply to ${name}`)}`;
  const text = `${BRAND} new contact inquiry
From: ${name} (${email})
Category: ${category}
Subject: ${subject}
Date: ${receivedAt}

Message:
${message}

Reply to: ${email}`;
  return {
    subject: emailSubject,
    html: page({
      title: 'New contact form submission',
      tagline: 'Incoming contact inquiry',
      body,
      footer: html`Delivered to ${inbox} by the ${BRAND} contact form. Reply to this email to answer the sender.`,
    }),
    text,
  };
};
