require('./setup');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { html, raw, safeUrl } = require('../emails/layout');

const templates = {
  passwordReset: require('../emails/passwordReset'),
  registrationConfirmation: require('../emails/registrationConfirmation'),
  teamInvitation: require('../emails/teamInvitation'),
  newUserCredentials: require('../emails/newUserCredentials'),
  deploymentStatus: require('../emails/deploymentStatus'),
  colleagueJoined: require('../emails/colleagueJoined'),
  contactForm: require('../emails/contactForm'),
};

const EVIL = '<img src=x onerror=alert(1)><a href="https://evil.test">click</a>';

// Every field a template might show, set to markup an attacker could send.
const hostile = {
  to: 'user@test.local',
  email: 'sender@test.local',
  userName: EVIL,
  name: EVIL,
  memberName: EVIL,
  inviterName: EVIL,
  organizationName: EVIL,
  projectName: EVIL,
  targetName: EVIL,
  serverHost: EVIL,
  branch: 'main',
  commitSha: 'a'.repeat(40),
  commitMessage: EVIL,
  error: EVIL,
  aiDiagnosis: { badge: EVIL, title: EVIL, summary: EVIL, suggestedFix: EVIL },
  newMemberName: EVIL,
  newMemberEmail: 'new@test.local',
  newMemberRole: 'DEPLOYER',
  newMemberTitle: EVIL,
  category: EVIL,
  subject: EVIL,
  message: EVIL,
  createdBy: EVIL,
  temporaryPassword: 'Temp<Pass>1',
  resetUrl: 'https://app.test/reset?token=abc',
  inviteUrl: 'https://app.test/accept-invite?token=abc',
  status: 'FAILED',
  inbox: 'info@test.local',
};

describe('email templates', () => {
  for (const [name, render] of Object.entries(templates)) {
    it(`${name} renders and escapes user-supplied values`, () => {
      const out = render(hostile);
      assert.ok(out.subject, 'has a subject');
      assert.ok(out.text.length > 20, 'has a text part');
      assert.match(out.html, /^<!DOCTYPE html>/);
      assert.ok(!out.html.includes('<img'), 'no injected <img>');
      assert.ok(!out.html.includes('href="https://evil.test"'), 'no injected link');
    });
  }

  it('keeps the temporary password readable but escaped', () => {
    const out = templates.newUserCredentials(hostile);
    assert.ok(out.html.includes('Temp&lt;Pass&gt;1'));
    assert.ok(out.text.includes('Temp<Pass>1'));
  });

  it('shows deploy success and failure states', () => {
    assert.match(templates.deploymentStatus({ ...hostile, status: 'SUCCESS' }).subject, /Succeeded/);
    assert.match(templates.deploymentStatus(hostile).subject, /Failed/);
  });
});

describe('email layout helpers', () => {
  it('escapes interpolations but keeps nested fragments', () => {
    const inner = html`<b>${'<i>'}</b>`;
    assert.equal(html`<p>${inner}${'&'}</p>`.toString(), '<p><b>&lt;i&gt;</b>&amp;</p>');
    assert.equal(html`${raw('<hr>')}`.toString(), '<hr>');
  });

  it('only allows http(s) and mailto links', () => {
    assert.equal(safeUrl('javascript:alert(1)'), '#');
    assert.equal(safeUrl('https://ok.test'), 'https://ok.test');
    assert.equal(safeUrl('mailto:a@b.c'), 'mailto:a@b.c');
  });
});
