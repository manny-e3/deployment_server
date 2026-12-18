const fs = require('node:fs');
const path = require('node:path');
const { z } = require('zod');

// Values already set in the real environment win over the .env file.
const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const hex64 = z
  .string()
  .regex(/^[0-9a-f]{64}$/i, 'must be 64 hex characters (openssl rand -hex 32)');
const duration = z.string().regex(/^\d+[smhd]$/, 'must look like 30s, 15m, 12h or 7d');
const positiveInt = z.coerce.number().int().positive();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),

  // API
  PORT: positiveInt.default(4000),
  APP_URL: z.url(),
  FRONTEND_URL: z.url().optional(),
  SOCKET_PATH: z.string().optional(),
  JWT_SECRET: hex64,
  ACCESS_TOKEN_TTL: duration.default('15m'),
  REFRESH_TOKEN_TTL: duration.default('7d'),
  // Express "trust proxy": 'loopback' (Nginx on the same host), or a number of proxy hops.
  TRUST_PROXY: z
    .string()
    .default('loopback')
    .transform((v) => (/^\d+$/.test(v) ? Number(v) : v)),
  // true = the API process also runs the deploy worker (hosts without background workers).
  // Defaults to 'true' so single-process containers (e.g. Render free tier) process deployments immediately.
  WORKER_IN_PROCESS: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),

  // API and worker
  DATABASE_URL: z.string().regex(/^mysql:\/\//, 'must be a mysql:// URL'),
  REDIS_URL: z.string().regex(/^rediss?:\/\/|^\//, 'must be a redis:// URL or unix socket path'),
  ENCRYPTION_KEY: hex64,
  SSH_READY_TIMEOUT_MS: positiveInt.default(20000),
  SENTRY_DSN: z.url().optional(),

  // Email / SMTP
  SMTP_HOST: z.string().default('smtp.gmail.com'),
  SMTP_PORT: positiveInt.default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  SMTP_SECURE: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .optional()
    .transform((v) => v === true || v === 'true'),
  // Sender address. Defaults to "PortalOps <SMTP_USER>", which is what most SMTP providers require.
  MAIL_FROM: z.string().optional(),

  // AI / Gemini Operations
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default('gemini-3.1-flash-lite'),

  // Google OAuth
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_CALLBACK_URL: z.url().optional(),

  // GitHub OAuth (Repository Integration)
  GITHUB_CLIENT_ID: z.string().optional(),
  GITHUB_CLIENT_SECRET: z.string().optional(),
  GITHUB_CALLBACK_URL: z.url().optional(),

  // Platform console: platform staff must have two-factor sign-in on (set false only for local dev).
  PLATFORM_REQUIRE_MFA: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .default(true)
    .transform((v) => v === true || v === 'true'),

  // Worker
  WORKER_CONCURRENCY: positiveInt.default(5),
  DEPLOY_TIMEOUT_MIN: positiveInt.default(30),
  // How many targets of one project deploy at once ("Deploy to all" rolls out in waves).
  PROJECT_DEPLOY_CONCURRENCY: positiveInt.default(3),
  MAX_CONCURRENT_ORG_DEPLOYS: positiveInt.default(8),
  LOG_RETENTION_DAYS: positiveInt.default(90),
  // Website analytics visits, their IP addresses and page views are deleted after this many days.
  ANALYTICS_RETENTION_DAYS: positiveInt.default(90),
  // Database backups: cron pattern (UTC) for the scheduled backup, or "off"; how many to keep; where.
  BACKUP_SCHEDULE: z.string().trim().default('30 2 * * *'),
  BACKUP_KEEP: positiveInt.default(14),
  BACKUP_DIR: z.string().optional(),
  // Billing through Paystack: the secret key (sk_test_... or sk_live_...) and the plan code of
  // the Pro plan made in the Paystack dashboard (PLN_...). Billing is off until both are set.
  PAYSTACK_SECRET_KEY: z.string().optional(),
  PAYSTACK_PRO_PLAN: z.string().optional(),
  // Website analytics: the IP → location database (.mmdb: DB-IP City Lite, or MaxMind GeoLite2 /
  // GeoIP2 City). Default data/geoip/city.mmdb. With auto-update on, the API downloads the free
  // DB-IP City Lite file there when it is missing or over 35 days old.
  GEOIP_DB_PATH: z.string().optional(),
  GEOIP_AUTO_UPDATE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
});

/**
 * Checks env vars. Values are trimmed, and empty values ("", spaces, or "" / '' pasted from a
 * .env file) count as unset. Throws one message listing every bad key.
 */
function parseEnv(source) {
  const cleaned = Object.fromEntries(
    Object.entries(source)
      .map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v])
      .filter(([, v]) => v !== '' && v !== '""' && v !== "''"),
  );
  const result = envSchema.safeParse(cleaned);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  return result.data;
}

function load() {
  try {
    return parseEnv(process.env);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

module.exports = { env: load(), parseEnv };
