// Zod schemas for the /platform console routes.
const { z } = require('zod');

const reason = z.string().trim().min(5, 'say briefly why (5 characters or more)').max(500);
const boolQuery = z.enum(['true', 'false']).transform((v) => v === 'true');
const platformRole = z.enum(['READONLY', 'SUPPORT', 'OWNER']);
const plan = z.enum(['FREE', 'TRIAL', 'PRO', 'ENTERPRISE']);

const pageQuery = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

const listOrganizationsQuery = pageQuery.extend({
  search: z.string().trim().max(100).optional(),
  status: z.enum(['active', 'suspended']).optional(),
  plan: plan.optional(),
  sort: z.enum(['newest', 'oldest', 'name']).default('newest'),
});

const listUsersQuery = pageQuery.extend({
  search: z.string().trim().max(100).optional(),
  organizationId: z.cuid().optional(),
  role: z.enum(['ADMIN', 'DEPLOYER', 'VIEWER']).optional(),
  status: z.enum(['active', 'suspended']).optional(),
  // "any" = has a platform role, "none" = has none, or one role.
  platformRole: z.enum(['any', 'none', 'READONLY', 'SUPPORT', 'OWNER']).optional(),
});

const listDeploymentsQuery = pageQuery.extend({
  status: z.enum(['QUEUED', 'RUNNING', 'SUCCESS', 'FAILED', 'CANCELLED']).optional(),
  organizationId: z.cuid().optional(),
});

const auditFilters = z.object({
  organizationId: z.cuid().optional(),
  userId: z.cuid().optional(),
  // Exact action, or a prefix ending in * such as "platform.*".
  action: z.string().trim().max(64).regex(/^[a-z0-9_.]+\*?$/i, 'letters, digits, dots and underscores, optionally ending in *').optional(),
  entity: z.string().trim().max(64).optional(),
  actorType: z.enum(['USER', 'API_TOKEN', 'SYSTEM']).optional(),
  platformOnly: boolQuery.optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});
const auditLogsQuery = pageQuery.extend(auditFilters.shape);

const reasonBody = z.object({ reason });
const createOrganizationBody = z.object({
  name: z.string().trim().min(2).max(191),
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/, 'lowercase letters, digits, - and _').optional(),
  reason,
});
const setStatusBody = z.object({ isActive: z.boolean(), reason });
const setPlatformRoleBody = z.object({ platformRole: platformRole.nullable(), reason });
const limitCount = z.number().int().min(0).max(100_000).nullable();
const setPlanBody = z.object({
  plan,
  trialEndsAt: z.coerce.date().nullable().optional(),
  // Overrides of the plan's limits; null clears them all, leaving it out keeps them.
  limits: z
    .object({
      projects: limitCount.optional(),
      servers: limitCount.optional(),
      members: limitCount.optional(),
      concurrentDeploys: limitCount.optional(),
      aiFeatures: z.boolean().optional(),
    })
    .strict()
    .nullable()
    .optional(),
  reason,
});
const cancelDeploymentBody = z.object({ reason, force: z.boolean().default(false) });
const funnelQuery = z.object({
  days: z.coerce.number().int().min(7).max(365).default(90),
  stuckDays: z.coerce.number().int().min(1).max(60).default(3),
});
const verifyBackupBody = z.object({ filename: z.string().regex(/^portal-backup-[0-9-]+\.sql\.gz$/, 'not a backup file name') });

const createNoteBody = z.object({ body: z.string().trim().min(1).max(5000) });

// ---- Communications: announcements, broadcasts, support inbox

// Everyone, chosen workspaces (ids) or chosen plans (names).
const audienceFields = {
  audienceType: z.enum(['ALL', 'WORKSPACES', 'PLANS']).default('ALL'),
  audience: z.array(z.union([z.cuid(), plan])).max(500).optional(),
};
const checkAudience = (v, ctx) => {
  if (v.audienceType === 'PLANS' && v.audience?.some((a) => !plan.safeParse(a).success)) {
    ctx.addIssue({ code: 'custom', path: ['audience'], message: 'must be plan names' });
  }
  if (v.audienceType === 'WORKSPACES' && v.audience?.some((a) => !z.cuid().safeParse(a).success)) {
    ctx.addIssue({ code: 'custom', path: ['audience'], message: 'must be workspace ids' });
  }
};

const severity = z.enum(['INFO', 'WARNING', 'CRITICAL']);
const announcementFields = {
  title: z.string().trim().min(3).max(200),
  body: z.string().trim().min(1).max(2000),
  severity: severity.default('INFO'),
  startsAt: z.coerce.date().optional(),
  endsAt: z.coerce.date().nullable().optional(),
  dismissible: z.boolean().default(true),
};
const createAnnouncementBody = z.object({ ...announcementFields, ...audienceFields, reason }).superRefine(checkAudience);
const updateAnnouncementBody = z
  .object({
    title: announcementFields.title.optional(),
    body: announcementFields.body.optional(),
    severity: severity.optional(),
    startsAt: z.coerce.date().optional(),
    endsAt: z.coerce.date().nullable().optional(),
    dismissible: z.boolean().optional(),
    audienceType: audienceFields.audienceType.optional(),
    audience: audienceFields.audience,
    reason,
  })
  .superRefine(checkAudience);
const listAnnouncementsQuery = pageQuery.extend({ status: z.enum(['live', 'scheduled', 'ended', 'archived']).optional() });

const broadcastAudienceBody = z.object(audienceFields).superRefine(checkAudience);
const createBroadcastBody = z
  .object({
    subject: z.string().trim().min(3).max(200),
    body: z.string().trim().min(10).max(20_000),
    ...audienceFields,
    reason,
  })
  .superRefine(checkAudience);

const supportStatus = z.enum(['OPEN', 'IN_PROGRESS', 'CLOSED']);
const listSupportQuery = pageQuery.extend({
  status: supportStatus.optional(),
  assigned: z.enum(['me', 'none']).optional(),
  category: z.string().trim().max(64).optional(),
  search: z.string().trim().max(100).optional(),
});
const updateSupportBody = z
  .object({ status: supportStatus.optional(), assignedToId: z.cuid().nullable().optional() })
  .refine((v) => v.status !== undefined || v.assignedToId !== undefined, 'change the status or the assignee');
const supportReplyBody = z.object({ body: z.string().trim().min(1).max(10_000), close: z.boolean().default(false) });

// ---- Feature flags and settings

const flagKeyParams = z.object({ key: z.string().regex(/^[a-z0-9_]{1,64}$/) });
const flagOverrideParams = flagKeyParams.extend({ id: z.cuid() });
const setFlagBody = z.object({ enabled: z.boolean(), reason });
const setFlagOverrideBody = z.object({ enabled: z.boolean().nullable(), reason });
const settingKeyParams = z.object({ key: z.string().regex(/^[a-zA-Z]{1,64}$/) });
const setSettingBody = z.object({ value: z.unknown().refine((v) => v !== undefined, 'is required'), reason });

// ---- Payments (Paystack) and the plan catalog

const paystackSecretKeyBody = z.object({
  secretKey: z.string().trim().regex(/^sk_(test|live)_[A-Za-z0-9]{16,}$/, 'must be a Paystack secret key (sk_test_… or sk_live_…)'),
  reason,
});
const chooseProPlanBody = z.object({
  planCode: z.string().trim().regex(/^PLN_[A-Za-z0-9]{4,64}$/, 'must be a Paystack plan code (PLN_…)').nullable(),
  reason,
});
const minorAmount = z.number().int().min(100, 'is too small').max(1_000_000_000);
const createProPlanBody = z.object({
  name: z.string().trim().min(2).max(100),
  amount: minorAmount,
  currency: z.enum(['NGN', 'GHS', 'ZAR', 'KES', 'USD']),
  interval: z.enum(['monthly', 'quarterly', 'biannually', 'annually']),
  reason,
});
const updateProPriceBody = z.object({
  amount: minorAmount,
  name: z.string().trim().min(2).max(100).optional(),
  updateExisting: z.boolean().default(false),
  reason,
});
const setPlanCatalogBody = z.object({ value: z.unknown().refine((v) => v !== undefined, 'is required'), reason });

// ---- Reports and support access

const reportQuery = z
  .object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() })
  .refine((v) => !v.from || !v.to || v.from < v.to, { message: 'from must be before to', path: ['from'] })
  .refine((v) => !v.from || (v.to ?? new Date()) - v.from <= 366 * 24 * 3600 * 1000, { message: 'at most a year', path: ['from'] });
// Website analytics: period (as reports) plus optional filters.
const websiteFilters = {
  channel: z.enum(['SEARCH', 'SOCIAL', 'CAMPAIGN', 'REFERRAL', 'DIRECT']).optional(),
  source: z.string().trim().min(1).max(100).optional(),
  country: z.string().trim().regex(/^[A-Za-z]{2}$/).transform((v) => v.toUpperCase()).optional(),
  landingPath: z.string().trim().startsWith('/').max(500).optional(),
};
const websiteReportQuery = reportQuery.and(z.object(websiteFilters));
const websiteVisitsQuery = reportQuery.and(pageQuery.extend(websiteFilters));
const websiteVisitParams = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{16,40}$/) });
const startSupportSessionBody = z.object({ reason, minutes: z.number().int().min(15).max(120).default(60) });
const listSupportSessionsQuery = pageQuery.extend({
  organizationId: z.cuid().optional(),
  staffId: z.cuid().optional(),
  active: boolQuery.optional(),
});

// ---- Billing across workspaces

const listSubscriptionsQuery = pageQuery.extend({
  status: z.enum(['ACTIVE', 'NON_RENEWING', 'PAST_DUE', 'CANCELLED']).optional(),
  plan: plan.optional(),
  search: z.string().trim().max(100).optional(),
});
const listPaymentsQuery = pageQuery.extend({
  status: z.enum(['SUCCESS', 'FAILED']).optional(),
  organizationId: z.cuid().optional(),
  search: z.string().trim().max(100).optional(),
});

module.exports = {
  listOrganizationsQuery,
  listUsersQuery,
  listDeploymentsQuery,
  auditFilters,
  auditLogsQuery,
  reasonBody,
  createOrganizationBody,
  setStatusBody,
  setPlatformRoleBody,
  createNoteBody,
  setPlanBody,
  cancelDeploymentBody,
  funnelQuery,
  verifyBackupBody,
  createAnnouncementBody,
  updateAnnouncementBody,
  listAnnouncementsQuery,
  broadcastAudienceBody,
  createBroadcastBody,
  listSupportQuery,
  updateSupportBody,
  supportReplyBody,
  flagKeyParams,
  flagOverrideParams,
  setFlagBody,
  setFlagOverrideBody,
  settingKeyParams,
  paystackSecretKeyBody,
  chooseProPlanBody,
  createProPlanBody,
  updateProPriceBody,
  setPlanCatalogBody,
  setSettingBody,
  reportQuery,
  websiteReportQuery,
  websiteVisitsQuery,
  websiteVisitParams,
  startSupportSessionBody,
  listSupportSessionsQuery,
  listSubscriptionsQuery,
  listPaymentsQuery,
  pageQuery,
};
