// Platform audit explorer: every workspace's history, filtered and paged, with CSV export.
const prisma = require('../models/prisma');
const { recordAction, toAuditEntry, auditInclude } = require('./platform.service');

const EXPORT_MAX_ROWS = 10_000;

function whereFrom({ organizationId, userId, action, entity, actorType, platformOnly, from, to }) {
  const where = {};
  if (organizationId) where.organizationId = organizationId;
  if (userId) where.userId = userId;
  if (action) where.action = action.endsWith('*') ? { startsWith: action.slice(0, -1) } : action;
  if (entity) where.entity = entity;
  if (actorType) where.actorType = actorType;
  if (platformOnly) where.isPlatformAction = true;
  if (from || to) where.createdAt = { ...(from && { gte: from }), ...(to && { lte: to }) };
  return where;
}

const newestFirst = [{ createdAt: 'desc' }, { id: 'desc' }];

async function list({ page, pageSize, ...filters }) {
  const where = whereFrom(filters);
  const [total, rows] = await Promise.all([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({ where, orderBy: newestFirst, skip: (page - 1) * pageSize, take: pageSize, include: auditInclude }),
  ]);
  return { items: rows.map(toAuditEntry), page, pageSize, total };
}

/**
 * One CSV cell. Quotes when needed, and puts a ' before text a spreadsheet would run as a
 * formula (=, +, -, @, tab, carriage return), since entries hold text users typed.
 */
function csvCell(value) {
  if (value === null || value === undefined) return '';
  let s = typeof value === 'string' ? value : value instanceof Date ? value.toISOString() : JSON.stringify(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const CSV_COLUMNS = [
  ['id', (e) => e.id],
  ['created_at', (e) => e.createdAt],
  ['actor_type', (e) => e.actorType],
  ['platform_action', (e) => (e.isPlatformAction ? 'yes' : 'no')],
  ['user_email', (e) => e.user?.email],
  ['user_name', (e) => e.user?.name],
  ['workspace_id', (e) => e.organization?.id],
  ['workspace_name', (e) => e.organization?.name],
  ['action', (e) => e.action],
  ['entity', (e) => e.entity],
  ['entity_id', (e) => e.entityId],
  ['ip', (e) => e.ip],
  ['details', (e) => e.details],
];

/** Up to 10,000 entries, newest first, as CSV. The export itself is audited. */
async function exportCsv(filters, actor, ip) {
  const rows = await prisma.auditLog.findMany({
    where: whereFrom(filters),
    orderBy: newestFirst,
    take: EXPORT_MAX_ROWS,
    include: auditInclude,
  });
  const lines = [CSV_COLUMNS.map(([name]) => name).join(',')];
  for (const row of rows.map(toAuditEntry)) lines.push(CSV_COLUMNS.map(([, get]) => csvCell(get(row))).join(','));

  await recordAction(actor, ip, {
    action: 'platform.audit_exported',
    entity: 'audit_log',
    entityId: null,
    organizationId: filters.organizationId ?? null,
    details: { filters: { ...filters }, rows: rows.length, truncated: rows.length === EXPORT_MAX_ROWS },
  });
  return { csv: `${lines.join('\r\n')}\r\n`, rows: rows.length, truncated: rows.length === EXPORT_MAX_ROWS };
}

module.exports = { list, exportCsv, csvCell, EXPORT_MAX_ROWS };
