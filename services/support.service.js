// Support inbox: contact-form messages are stored here (and still emailed to the contact inbox),
// so platform staff can assign them, keep internal notes, reply by email and close them.
const prisma = require('../models/prisma');
const emailService = require('./email.service');
const { recordPlatformAction } = require('./audit.service');
const { NotFound, ValidationError, BusinessRuleError } = require('../utils/errors');
const { logger } = require('../utils/logger');

const person = { select: { id: true, name: true, email: true } };

/** Stores a contact-form message and emails it to the contact inbox. Never loses the message. */
async function submit({ name, email, category, subject, message }, ip) {
  const account = await prisma.user.findUnique({ where: { email }, select: { id: true, organizationId: true } });
  const saved = await prisma.supportMessage.create({
    data: {
      name,
      email,
      category,
      subject,
      message,
      ip: ip ? String(ip).slice(0, 45) : null,
      userId: account?.id ?? null,
      organizationId: account?.organizationId ?? null,
    },
  });
  let emailed = true;
  try {
    await emailService.sendContactFormEmail({ name, email, category, subject, message });
  } catch (err) {
    emailed = false; // it is in the inbox; the email service logged the failure
    logger.warn({ supportMessageId: saved.id }, 'contact message stored but not emailed');
  }
  return { id: saved.id, emailed };
}

async function list({ status, assigned, category, search, page, pageSize }, actor) {
  const where = {
    ...(status && { status }),
    ...(category && { category }),
    ...(assigned === 'me' && { assignedToId: actor.id }),
    ...(assigned === 'none' && { assignedToId: null }),
    ...(search && {
      OR: [{ email: { contains: search } }, { name: { contains: search } }, { subject: { contains: search } }],
    }),
  };
  const [total, items, counts] = await Promise.all([
    prisma.supportMessage.count({ where }),
    prisma.supportMessage.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        name: true,
        email: true,
        category: true,
        subject: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        assignedTo: person,
        organization: { select: { id: true, name: true } },
        _count: { select: { events: true } },
      },
    }),
    prisma.supportMessage.groupBy({ by: ['status'], _count: { _all: true } }),
  ]);
  const byStatus = { OPEN: 0, IN_PROGRESS: 0, CLOSED: 0 };
  for (const c of counts) byStatus[c.status] = c._count._all;
  return { items, page, pageSize, total, counts: byStatus };
}

async function get(id) {
  const m = await prisma.supportMessage.findUnique({
    where: { id },
    include: {
      assignedTo: person,
      user: { select: { id: true, name: true, email: true, isActive: true } },
      organization: { select: { id: true, name: true, plan: true, isActive: true } },
      events: { orderBy: { createdAt: 'asc' }, include: { author: person } },
    },
  });
  if (!m) throw new NotFound('Support message');
  return m;
}

const audit = (actor, ip, m, action, details) =>
  recordPlatformAction(actor, ip, {
    action,
    entity: 'support_message',
    entityId: m.id,
    organizationId: m.organizationId,
    details: { subject: m.subject, ...details },
  });

async function find(id) {
  const m = await prisma.supportMessage.findUnique({ where: { id } });
  if (!m) throw new NotFound('Support message');
  return m;
}

/** Changes status and/or who it is assigned to (null = nobody; only platform support staff). */
async function update(id, { status, assignedToId }, actor, ip) {
  const m = await find(id);
  const data = {};
  const events = [];
  if (status !== undefined && status !== m.status) {
    data.status = status;
    events.push({ kind: 'STATUS', body: `${m.status} → ${status}` });
  }
  if (assignedToId !== undefined && assignedToId !== m.assignedToId) {
    let label = 'nobody';
    if (assignedToId) {
      const staff = await prisma.user.findFirst({
        where: { id: assignedToId, isActive: true, platformRole: { in: ['SUPPORT', 'OWNER'] } },
        select: { name: true, email: true },
      });
      if (!staff) throw new ValidationError([{ field: 'body.assignedToId', message: 'must be active platform support staff' }]);
      label = staff.name || staff.email;
    }
    data.assignedToId = assignedToId;
    events.push({ kind: 'ASSIGN', body: `Assigned to ${label}` });
  }
  if (!events.length) return get(id);

  await prisma.$transaction([
    prisma.supportMessage.update({ where: { id }, data }),
    ...events.map((e) => prisma.supportEvent.create({ data: { ...e, messageId: id, authorId: actor.id } })),
  ]);
  await audit(actor, ip, m, 'platform.support_updated', { status: data.status, assignedToId: data.assignedToId });
  return get(id);
}

/** An internal note: never sent to the person who wrote in. */
async function addNote(id, { body }, actor, ip) {
  const m = await find(id);
  const event = await prisma.supportEvent.create({ data: { messageId: id, kind: 'NOTE', body, authorId: actor.id } });
  await prisma.supportMessage.update({ where: { id }, data: { updatedAt: new Date() } });
  await audit(actor, ip, m, 'platform.support_note_added', {});
  return event;
}

/** Emails a reply to the sender, keeps a copy, and moves the message on (In progress, or Closed). */
async function reply(id, { body, close }, actor, ip) {
  const m = await find(id);
  try {
    await emailService.sendSupportReplyEmail({
      to: m.email,
      name: m.name,
      subject: m.subject,
      reply: body,
      original: m.message,
      staffName: actor.name,
      messageId: id,
    });
  } catch {
    throw new BusinessRuleError('EMAIL_FAILED', 'The reply could not be sent. Check the SMTP settings on the System tab and try again.');
  }
  const status = close ? 'CLOSED' : m.status === 'OPEN' ? 'IN_PROGRESS' : m.status;
  await prisma.$transaction([
    prisma.supportEvent.create({ data: { messageId: id, kind: 'REPLY', body, authorId: actor.id } }),
    prisma.supportMessage.update({
      where: { id },
      data: { status, ...(!m.assignedToId && { assignedToId: actor.id }) },
    }),
    ...(status !== m.status
      ? [prisma.supportEvent.create({ data: { messageId: id, kind: 'STATUS', body: `${m.status} → ${status}`, authorId: actor.id } })]
      : []),
  ]);
  await audit(actor, ip, m, 'platform.support_replied', { status });
  return get(id);
}

const openCount = () => prisma.supportMessage.count({ where: { status: 'OPEN' } });

module.exports = { submit, list, get, update, addNote, reply, openCount };
