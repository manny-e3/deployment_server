# Deploy Portal (backend)

Plain Node.js + Express, in JavaScript. Deploys Git branches to servers over SSH, streams the
output live, keeps history and rolls back.

## Folders

| Folder / file  | What goes in it                                                 |
| -------------- | --------------------------------------------------------------- |
| `index.js`     | Starts the API                                                  |
| `worker.js`    | Starts the deploy worker (a second process)                     |
| `routes/`      | URL paths, mounted under `/api/v1`                              |
| `controllers/` | Read the request, call a service, send the response             |
| `services/`    | Business rules                                                  |
| `models/`      | Database access through Prisma                                  |
| `middlewares/` | Request id, logging, validation, error handling                 |
| `utils/`       | Config (`env.js`), logger, errors, Redis, queue, shared schemas |
| `prisma/`      | Database tables (`schema.prisma`), migrations and seed          |
| `logs/`        | `app.log`, written by the logger                                |
| `tests/`       | Tests, run with Node's built-in test runner                     |

A request flows: route → controller → service → model.

## Setup

Needs Node.js 22, Docker Desktop and Git.

1. Copy `.env.example` to `.env`. Fill in `JWT_SECRET` and `ENCRYPTION_KEY`
   (`openssl rand -hex 32` for each) and `SEED_ADMIN_PASSWORD` (at least 12 characters).
2. `docker compose up -d` starts MySQL 8.4 (port 3307), Redis 7 (6379) and a test SSH server (2222).
3. `npm install`
4. `npm run db:migrate`, then `npm run db:seed`
5. `npm run dev` for the API, and `npm run worker:dev` in a second terminal for the worker.

Check it: http://localhost:4000/api/v1/health should answer `"status": "ok"`.

MySQL runs on 3307 so it can sit beside XAMPP's MariaDB on 3306. The portal needs MySQL 8.

## Scripts

| Command              | Does                                       |
| -------------------- | ------------------------------------------ |
| `npm run dev`        | API with auto-restart on file changes      |
| `npm run worker:dev` | Worker with auto-restart                   |
| `npm start`          | API (production)                           |
| `npm run worker`     | Worker (production)                        |
| `npm test`           | Tests against `portal_test` and Redis db 1 |
| `npm run db:migrate` | Create and apply a migration (development) |
| `npm run db:deploy`  | Apply migrations (production)              |
| `npm run db:seed`    | Create the first admin user                |
| `npm run platform:role -- <email> OWNER` | Give someone a platform role (`none` removes it) |

## Endpoints so far

All under `/api/v1`.

| Method | Path                              | Who       | Notes                                                                          |
| ------ | --------------------------------- | --------- | ------------------------------------------------------------------------------ |
| GET    | `/health`                         | public    | MySQL, Redis and queue status                                                  |
| POST   | `/auth/login`                     | public    | `{ email, password }`; 5 tries per 15 min                                      |
| POST   | `/auth/refresh`                   | cookie    | New token pair; the old refresh token stops working                            |
| POST   | `/auth/logout`                    | cookie    | Revokes the refresh token, clears cookies                                      |
| GET    | `/auth/me`                        | any role  | The logged-in user                                                             |
| PATCH  | `/auth/password`                  | any role  | `{ currentPassword, newPassword }`; logs out others                            |
| POST   | `/auth/mfa/verify`                | public    | `{ mfaToken, code }`: second sign-in step; 20 tries per 15 min                 |
| GET    | `/auth/mfa`                       | any role  | 2FA status and recovery codes left                                             |
| POST   | `/auth/mfa/setup`                 | any role  | New secret and `otpauth://` link (not on until `/enable`)                      |
| POST   | `/auth/mfa/enable`                | any role  | `{ code }` → 10 recovery codes, shown once                                     |
| POST   | `/auth/mfa/disable`               | any role  | `{ code }` (app or recovery code)                                              |
| POST   | `/auth/mfa/recovery-codes`        | any role  | `{ code }` → 10 new recovery codes                                             |
| GET    | `/users`                          | admin     | `?limit=&cursor=` → `{ items, nextCursor }`                                    |
| POST   | `/users`                          | admin     | `{ name, email, role }` → user + temporary password                            |
| GET    | `/users/:id`                      | admin     |                                                                                |
| PATCH  | `/users/:id`                      | admin     | `{ name?, role?, isActive? }`                                                  |
| DELETE | `/users/:id`                      | admin     | Deactivates (never deletes)                                                    |
| GET    | `/servers`                        | any role  | `?limit=&cursor=`; never includes secrets                                      |
| POST   | `/servers`                        | admin     | `{ name, host, port, username, authType, secret, passphrase? }`                |
| GET    | `/servers/:id`                    | any role  |                                                                                |
| PATCH  | `/servers/:id`                    | admin     | Any field; a new host or port forgets the host key                             |
| DELETE | `/servers/:id`                    | admin     | 409 while targets still use it                                                 |
| POST   | `/servers/:id/test`               | admin     | whoami, git version, free disk, host key fingerprint                           |
| POST   | `/servers/:id/reset-fingerprint`  | admin     | After a real host key change                                                   |
| GET    | `/projects`                       | any role  | With targets and each target's last deploy                                     |
| POST   | `/projects`                       | admin     | `{ name, repoUrl, defaultBranch?, autoDeploy? }` → + `webhookSecret` (once)    |
| GET    | `/projects/:id`                   | any role  | With targets, their commands and last deploy                                   |
| PATCH  | `/projects/:id`                   | admin     |                                                                                |
| DELETE | `/projects/:id`                   | admin     | Also deletes targets and history; 409 while a deploy runs                      |
| POST   | `/projects/:id/webhook-secret`    | admin     | New secret, returned once                                                      |
| POST   | `/projects/:id/targets`           | admin     | `{ name, serverId, path, branch?, preDeploy?, postDeploy?, healthCheckUrl? }`  |
| PATCH  | `/projects/:id/targets/:targetId` | admin     |                                                                                |
| DELETE | `/projects/:id/targets/:targetId` | admin     | 409 while a deploy runs                                                        |
| GET    | `/targets/:id/env`                | admin     | `{ keys: [...] }`, never values                                                |
| PUT    | `/targets/:id/env`                | admin     | `{ vars: { KEY: "value" } }` replaces the whole set                            |
| POST   | `/projects/:id/deploy`            | deployer  | `{ targetIds?, branch? }` → 202 `{ started, skipped }`; omit targetIds for all |
| GET    | `/deployments`                    | any role  | Filters: `projectId, targetId, status, trigger, from, to`                      |
| GET    | `/deployments/:id`                | any role  | Without logs                                                                   |
| GET    | `/deployments/:id/logs`           | any role  | `?afterSeq=&limit=` → `{ lines, lastSeq, finished }`                           |
| POST   | `/deployments/:id/cancel`         | deployer  | Queued: cancelled at once. Running: `CANCELLING`, stopped within ~1 s          |
| POST   | `/deployments/:id/rollback`       | deployer  | New deploy of that deploy's exact commit                                       |
| POST   | `/deployments/:id/retry`          | deployer  | Re-runs a failed or cancelled deploy on the same target and branch             |
| GET    | `/projects/:id/compare`           | any role  | `?targetId=&headRef=&baseSha=`: commits/files to be deployed (GitHub repos)    |
| GET    | `/telemetry/dora`                 | any role  | `?timeframe=` 7d, 30d or 90d, `projectId=`: the four DORA metrics               |
| GET    | `/api-tokens`                     | admin     | The workspace's API tokens (never the token values)                            |
| POST   | `/api-tokens`                     | admin     | `{ name, scope, expiresInDays }` → `token`, shown once                          |
| DELETE | `/api-tokens/:id`                 | admin     | Revokes at once                                                                |
| GET    | `/notifications/channels`         | admin     | Slack, Teams and Discord channels, URLs masked                                 |
| PUT    | `/notifications/channels/:kind`   | admin     | `{ webhookUrl?, enabled?, onStart?, onSuccess?, onFailure? }`                  |
| DELETE | `/notifications/channels/:kind`   | admin     |                                                                                |
| POST   | `/notifications/channels/:kind/test` | admin  | Sends a sample message; `{ ok, status }`                                       |
| GET    | `/audit-logs`                     | admin     | Filters: `userId, action (e.g. deploy.*), entity, entityId, from, to`          |
| POST   | `/webhooks/github/:projectId`     | signature | GitHub push webhook (see below)                                                |
| POST   | `/webhooks/gitlab/:projectId`     | token     | GitLab push webhook                                                            |

**Webhooks.** In GitHub, add a webhook with payload URL
`https://<APP_URL host>/api/v1/webhooks/github/<projectId>`, content type `application/json`,
the project's webhook secret, and the "push" event. For GitLab use `/webhooks/gitlab/<projectId>`
with the secret as the token. A push deploys every target whose branch matches, when the
project's `autoDeploy` is on. A resent delivery is recognised and never deploys twice; every
delivery and the reason it was ignored are stored in the `WebhookDelivery` table.

**Limits.** 300 API requests per minute per user, 5 login attempts per 15 minutes per IP and
email, 60 webhook deliveries per minute per project, 1 MB request bodies, and at most
`PROJECT_DEPLOY_CONCURRENCY` (default 3) deploys running at once per project.

**Log retention.** The worker deletes deploy log lines older than `LOG_RETENTION_DAYS`
(default 90) every night at 03:00 UTC. Deployment records and the audit log are kept forever.

**Deploys** run in the worker (`npm run worker`), never in the API. At most one deploy runs per
target; a second request for a busy target is listed under `skipped`. Deploys stop after
`DEPLOY_TIMEOUT_MIN` minutes. If the worker dies, it marks whatever was running as `FAILED`
(`WORKER_RESTARTED`) when it starts again. Run only one worker process for now.

**Live logs** come over Socket.IO on the same port, using the login cookie. Emit
`deployment:join { id }` (or `project:join { id }`), then listen for `deployment:logs`,
`deployment:status` and `project:status`. Every line has a `seq`: load the history with
`GET /deployments/:id/logs` first, ignore lines you already have, and after a reconnect fetch
`?afterSeq=<last seq>` to fill the gap.

`npm run db:seed:scale` adds data at v1 scale (100 projects, 50 servers, 200 targets, 10,000
deploys, all named "Scale test …") to try the project list with realistic volumes.

**Secrets** (SSH keys and passwords) are encrypted with AES-256-GCM using `ENCRYPTION_KEY`
before they are stored, and are never returned by the API. Back up `ENCRYPTION_KEY`: without it
every saved secret is lost.

**Host keys:** the first successful test connection saves the server's host key fingerprint.
After that, a server showing a different key is refused (`409 HOST_KEY_CHANGED`) until an admin
resets the fingerprint.

**Sessions** live in cookies: `access_token` (15 min) and `refresh_token` (7 days) are
httpOnly; `csrf_token` is readable. Every POST, PATCH, PUT and DELETE except login must send
the `csrf_token` value back in an `X-CSRF-Token` header. When a request gets 401, call
`/auth/refresh` and retry.

**Roles** are set in `utils/permissions.js`.

## API tokens (CI)

Send `Authorization: Bearer dp_live_…` instead of logging in; no cookies or CSRF header needed.
A token acts as the admin who created it, but with at most Deployer rights (`deploy:write`) or
Viewer rights (`deploy:read`), and never more than that user has today. Tokens work only on
`/projects`, `/servers`, `/deployments`, `/telemetry` and `/governance`. Only a SHA-256 hash is
stored. Deploys started with a token record its id in the audit log.

```sh
curl -fsS -X POST "$API/api/v1/projects/<projectId>/deploy" \
  -H "Authorization: Bearer $DEPLOY_PORTAL_TOKEN" -H "Content-Type: application/json" \
  -d '{"branch": "main"}'
```

## Chat notifications

The worker posts deploy started / succeeded / failed messages to the workspace's Slack, Teams
and Discord webhooks. URLs are stored encrypted and must be HTTPS on each service's webhook hosts
(hooks.slack.com, discord.com/api/webhooks, *.webhook.office.com, *.logic.azure.com,
*.api.powerplatform.com), so the server can't be pointed at internal addresses. A failed delivery
never affects the deploy; the last result is shown in Settings.

## Two-factor sign-in

Anyone can turn on an authenticator app (TOTP, 6 digits, 30 s) in Profile > Security. With it on,
`/auth/login` (and the Google and GitHub sign-ins) answer `{ mfaRequired: true, mfaToken }` and
set no cookies; the session starts at `/auth/mfa/verify`. A challenge lasts 5 minutes and allows
5 wrong codes. Each app code works once, and each of the 10 recovery codes works once. The secret
is stored encrypted, the recovery codes as SHA-256 hashes.

## Workspace settings

Settings > General and Settings > Security. `GET /workspace/settings` (any member) returns the
workspace, its settings and the server's ceilings; `PATCH /workspace/settings` (admins) takes
`{ name?, settings? }` with only the keys to change. Stored in `Organization.settings` (JSON,
`utils/workspaceSettings.js`); each change is audited as `workspace.settings_updated`.

| Setting                | Effect                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------- |
| `maxConcurrentDeploys` | Lowers the plan's deploys-at-once limit (never raises it).                                   |
| `deployTimeoutMin`     | Lowers `DEPLOY_TIMEOUT_MIN` for this workspace's deploys.                                    |
| `logRetentionDays`     | Deletes this workspace's deploy log lines sooner than `LOG_RETENTION_DAYS` (nightly job).    |
| `protectedBranches`    | Production targets (by name) only take the default branch, main, master or release/*: `422 BRANCH_NOT_ALLOWED`. Rollbacks are exempt. |
| `autoRollback`         | A failed deploy queues a rollback to the target's last successful commit (`deploy.auto_rollback`). |
| `requireMfa`           | Members without 2FA get `403 WORKSPACE_MFA_REQUIRED` outside `/auth/*` and are sent to Profile > Security. An admin needs 2FA to turn it on. |
| `sessionIdleMinutes`   | A refresh after this much inactivity fails with `401 SESSION_IDLE` (checked at refresh, so up to one access-token lifetime later). |

The audit log is kept forever and is not affected by any of these.

## Platform console

`/platform/*` is for platform staff, who see every workspace but never secrets (env values, SSH
keys, webhook URLs, token values, invite links). Each person has a platform role:

| Role     | Can                                                                                       |
| -------- | ----------------------------------------------------------------------------------------- |
| READONLY | See the overview, workspaces, people, deployments, system health and the audit log         |
| SUPPORT  | Also: sign people out, send password-reset and confirmation emails, revoke someone's API tokens, add workspace notes, export the audit log as CSV |
| OWNER    | Also: create, suspend and reactivate workspaces and accounts, change platform roles, reset someone's 2FA, run backups |

Staff must have two-factor sign-in on (set `PLATFORM_REQUIRE_MFA=false` only for local
development). Every change needs a `reason` and is written to the audit log as a platform
action, filed under the workspace it touched. The last active OWNER can't be removed or
suspended, and nobody can change their own role or status. Make the first owner with
`npm run platform:role -- <email> OWNER`.

Lists take `?page=&pageSize=` (at most 100) and return `{ <items>, page, pageSize, total }`.
`GET /platform/audit-logs` filters by `organizationId`, `userId`, `action` (exact, or a prefix
ending in `*` such as `deploy.*`), `entity`, `actorType` (USER, API_TOKEN, SYSTEM),
`platformOnly=true`, `from` and `to`. `/platform/audit-logs/export` returns the same as CSV
(at most 10,000 rows; `X-Export-Truncated` says when there were more).

Each audit entry records its workspace and actor type. A workspace admin's `/audit-logs` shows
only their own workspace.

## Plans and limits

Each workspace has a plan (`utils/plans.js`); `null` means no limit:

| Plan       | Projects | Servers | Members | Deploys at once | AI features |
| ---------- | -------- | ------- | ------- | --------------- | ----------- |
| FREE       | 3        | 2       | 3       | 2               | no          |
| TRIAL      | 10       | 10      | 10      | 5               | yes         |
| PRO        | 50       | 50      | 50      | 8               | yes         |
| ENTERPRISE | none     | none    | none    | none            | yes         |

New sign-ups start a 14-day trial; an ended trial gets the FREE limits (nothing is deleted, adding
more is refused). Workspaces that existed before plans were set to ENTERPRISE. Deploys at once
never go above `MAX_CONCURRENT_ORG_DEPLOYS`. Going over a limit answers `422 PLAN_LIMIT_REACHED`
with `details: { limit, max, plan }`; an AI feature not in the plan answers
`422 PLAN_FEATURE_UNAVAILABLE`. People without a workspace have no limits.
`GET /workspace/plan` returns the caller's plan, limits and usage. Platform owners change a plan
and per-workspace overrides with `PATCH /platform/organizations/:id/plan`.

## Scheduled jobs (worker)

The worker runs these on the `maintenance` queue (UTC): log clean-up 03:00, usage snapshot
00:15 (one row per workspace per day in `UsageSnapshot`), and a database backup on
`BACKUP_SCHEDULE` (default `30 2 * * *`, `off` to stop). Each scheduled backup is checked
right after (checksum, full decompression, completion marker) and audited as `system.backup_*`.
`BACKUP_KEEP` (default 14) are kept, in `BACKUP_DIR` (default `api/backups`). The worker also
writes a heartbeat to Redis every 15 seconds.

The platform console's **Operations** tab (`GET /platform/operations`) shows queue counts,
live workers, scheduled jobs, deploys queued over 15 minutes or running past the deploy timeout
plus 5 minutes, and targets locked by a finished deploy. Owners can stop or force-fail a deploy
(`POST /platform/deployments/:id/cancel`, `{ reason, force? }`) and release a stale lock
(`POST /platform/targets/:id/release-lock`). **Growth** (`GET /platform/funnel`) shows how far
new workspaces get, which have stalled before a first deploy, and pending invitations.

## Talking to workspaces, flags and settings

All under `/platform/*`. Reading needs any platform role; changes need the role shown and a
`reason` (audited), except support-inbox work, which is recorded in the message's own history.

- **Announcements** (OWNER): `POST /platform/announcements` with `title`, `body`, `severity`
  (INFO, WARNING, CRITICAL), `startsAt?`, `endsAt?`, `dismissible`, and an audience:
  `audienceType` ALL, WORKSPACES (`audience`: workspace ids) or PLANS (`audience`: plan names).
  `PATCH /platform/announcements/:id`, `POST /platform/announcements/:id/archive`. In the app,
  `GET /announcements` returns the live ones for the caller (at most 5, most severe first) and
  `POST /announcements/:id/dismiss` hides one for that person.
- **Email broadcasts** (OWNER): `POST /platform/broadcasts/preview` counts recipients;
  `POST /platform/broadcasts` (`subject`, `body` as plain text, audience, `reason`) queues it and
  the worker sends it (`broadcast-send` job) to active, verified admins of active workspaces in the
  audience, at most 5,000. Addresses are not stored; the row keeps sent and failed counts.
- **Support inbox**: `POST /contact` (public, 5 per hour per IP) stores the message and still
  emails the contact inbox. `GET /platform/support` (filters `status`, `assigned=me|none`,
  `category`, `search`), `GET /platform/support/:id`; SUPPORT and up can
  `PATCH /platform/support/:id` (`status`, `assignedToId`), add internal notes
  (`POST .../notes`) and reply by email (`POST .../reply`, `{ body, close? }`).
- **Feature flags** (OWNER): keys and defaults live in `utils/featureFlags.js` (`api_tokens`,
  `chat_notifications`, `ai_assistant`). `PUT /platform/feature-flags/:key` `{ enabled }` sets the
  platform value; `PUT /platform/feature-flags/:key/organizations/:id` `{ enabled }` overrides it for
  one workspace (`enabled: null` removes the override). A feature that is off answers
  `422 FEATURE_DISABLED`. `GET /workspace/features` gives the caller's values.
- **Settings** (OWNER): `PUT /platform/settings/:key` `{ value }` for `registrationMode` (open,
  invite_only, closed; invitations always work), `blockedEmailDomains` (added to the built-in
  disposable list; subdomains included) and `rateLimits` (`login`, `forgotPassword`, `register`,
  `mfa`, `api`). `GET /auth/registration` tells the sign-up page the mode. Sign-up refused by the
  mode answers `403 REGISTRATION_CLOSED` or `REGISTRATION_INVITE_ONLY`; a blocked domain
  `400 EMAIL_DOMAIN_BLOCKED`.

Flags and settings are cached for 30 seconds in each process: a change applies at once in the
API process that made it and within 30 seconds everywhere else.

## Private repositories (deploy keys)

Each project can hold one SSH deploy key (Project → Settings → Private repository, or "This repository
is private" when creating it). Generate one (Ed25519) or paste your own private key without a
passphrase. The private half is stored encrypted (`Project.deployKeyEnc`) and never returned; the API
gives back the public key and its fingerprint only.

During a deploy the job writes the key to `$HOME/.portalops/deploykey_<deployment id>` on the server
(umask 077), git fetches with `GIT_SSH_COMMAND` using only that key (`IdentitiesOnly`, `BatchMode`,
Git host trusted on first use), and the file is deleted right after checkout, before any project
command runs, and again when the job ends. An HTTPS repository URL is fetched as
`git@host:owner/repo.git` when a key is set; use an `ssh://` URL for a non-standard SSH port.

API (workspace admins): `GET|PUT|DELETE /projects/:id/deploy-key` (PUT body `{ "generate": true }` or
`{ "privateKey": "…" }`), `POST /projects/:id/deploy-key/test` `{ "serverId" }` runs `git ls-remote`
from that server with the key.

## Billing (Paystack)

Off until a Paystack secret key and a Pro plan are both set. The easy way is the platform console,
**Settings → Payments and plans** (platform owners; every change needs a reason and is audited):

- **Secret key**: paste it; it is checked with Paystack, stored encrypted with `ENCRYPTION_KEY`,
  and never shown again (only `sk_live_…abcd`). Removing it falls back to the `.env` key.
- **Pro price**: create the Pro plan on Paystack from the console, pick an existing one, or change
  its price. A price change applies to new subscribers only, unless you tick "also change existing
  subscribers". To change the currency or how often it renews, create a new Pro plan.
- **Plans**: what Free, Trial, Pro and Enterprise allow (projects, servers, members, deploys at once,
  AI features) and the trial length. Defaults are in `utils/plans.js`; a workspace's own overrides
  still win. The pricing page and each workspace's Billing page show these numbers.

Console values win over `.env`. Without them, `PAYSTACK_SECRET_KEY` and `PAYSTACK_PRO_PLAN` are
used. Changes reach every API and worker process within 30 seconds. Either way, set the webhook URL in
Paystack (Settings → API Keys & Webhooks) to `<API URL>/api/v1/webhooks/paystack`; the console
shows it with a copy button.

Console API (`/api/v1/platform`, READONLY reads, OWNER writes):
`GET /payments`, `GET /payments/pricing`, `PUT|DELETE /payments/key`,
`PUT|POST|PATCH /payments/pro-plan` (choose, create, change price), `GET|PUT|DELETE /plans`.

Workspace admins use `/billing` in the app (`GET /billing`, `POST /billing/checkout`,
`POST /billing/verify`, `POST /billing/manage-link`, `POST /billing/cancel`). Checkout goes to
Paystack's payment page, which sends the admin back to `/billing?reference=…`, where the payment
is verified. Webhooks are checked against the `x-paystack-signature` (HMAC-SHA512 with the secret
key) and applied once each: `charge.success` records the payment and moves the workspace to Pro,
`subscription.create` stores the subscription, `subscription.not_renew` / `subscription.disable`
end it, `invoice.payment_failed` marks it past due. A cancelled subscription keeps Pro until the
paid period ends; the worker's daily job then moves the workspace to Free (also 7 days after a
failed renewal). Enterprise is arranged by hand and never changed by billing. Paystack's
subscription token is stored but never returned by the API.

## Reports and support access

- `GET /platform/reports/usage?from=&to=` (default the last 30 days, at most a year): per workspace,
  members, projects, servers, deploys, failures and payments in the period.
  `/platform/reports/usage/export` returns it as CSV (SUPPORT and up).
- `GET /platform/reports/revenue`: MRR per currency, subscribers by status, payments per month for
  12 months, subscriptions ended in the last 30 days. Money is in minor units (kobo).
- **Read-only support access**: `POST /platform/organizations/:id/support-sessions`
  `{ reason, minutes (15–120, default 60) }` (SUPPORT and up) returns a one-time token. The console
  opens the workspace in a new tab that sends it as `X-Support-Session`; for those requests the staff
  member is a VIEWER of that workspace (so no env values, SSH keys, webhook URLs or API tokens) and
  every write is refused with `403 SUPPORT_SESSION_READ_ONLY`. The workspace's admins are emailed,
  and the start and end are in its audit log. `GET /platform/support-sessions`,
  `POST /platform/support-sessions/:id/end` (own sessions; owners can end anyone's), and from the
  tab itself `POST /support-session/end`. Live log streaming over Socket.IO is not available in a
  support view. The console's Support access section lists every session (filters
  `?active=true|false&staffId=`).
- **Billing across workspaces** (console > Billing, READONLY): `GET /platform/billing/overview`
  (counts by status, money collected and failed payments over 30 days, workspaces behind on
  payment with the date they move to Free, cancellations ending within 14 days, trials ending
  within 7), `GET /platform/billing/subscriptions?status&plan&search` and
  `GET /platform/billing/payments?status&organizationId&search`. Paystack customer and
  subscription codes and the email token are never returned.

## Website analytics

Visits to the public website (not the app or console), in the platform console under
**Revenue → Website analytics** (READONLY and up; IP addresses and the CSV export for SUPPORT and up,
exports audited).

- **Collecting:** `web/src/components/PageTracker.jsx` sends one `POST /api/v1/analytics/collect`
  per page view of a public page. No cookie: a random visit id in `sessionStorage` (`po_visit`),
  replaced after 30 minutes idle. The path only (never the query string); the referrer and
  `utm_source / utm_medium / utm_campaign` on the first page of a visit. Skipped for platform staff and
  browsers sending Do Not Track or Global Privacy Control. The endpoint has its own limit (120 per
  minute per IP), needs no CSRF token, and stores only requests from our own pages (Origin check),
  never bots. The public page list is in `services/analytics.service.js` (and the web copy).
- **Where visitors came from** (`utils/analytics.js`): Campaign (any `utm_source`), Search (Google,
  Bing…), Social (Instagram, LinkedIn, Facebook, X, WhatsApp…), Referral (any other site), Direct.
  Tagged links can be made in the console (Campaign links).
- **Location:** looked up on our server from the IP in a local `.mmdb` database
  (`utils/mmdb.js`, `utils/geoip.js`): DB-IP City Lite, downloaded to `data/geoip/city.mmdb` at start
  and refreshed monthly (CC BY 4.0, credited in the console). A MaxMind GeoLite2-City file can be put
  there instead (`GEOIP_DB_PATH`). Real visitor IPs need `TRUST_PROXY` to trust the nginx in front
  (`loopback, uniquelocal` in docker-compose).
- **Sign-ups:** the register form sends the visit id; the visit gets `signedUpAt` (who signed up is
  not stored), so sign-ups are counted per source.
- **Retention:** the nightly log-retention job deletes visits older than `ANALYTICS_RETENTION_DAYS` (90).

## API conventions

- Errors always look like `{ "error": { "code": "…", "message": "…", "details": { … } } }`.
- Every response carries `X-Request-Id`; send your own to trace a request through the logs.
- Secrets are never logged or returned.

## Production

One Linux server (2 vCPU, 4 GB RAM is plenty for v1) with Node.js 22, MySQL 8.4, Redis 7,
Nginx and PM2 (`npm install -g pm2`). Run everything as a non-root user.

1. Create a MySQL user with rights only on the `portal` database. Run MySQL in UTC.
2. Copy `.env.example` to `.env` with production values and `NODE_ENV=production`, then
   `chmod 600 .env`. Store `ENCRYPTION_KEY` in your password manager as well.
3. Install and start:

   ```
   npm ci --omit=dev
   npm run release        # applies migrations, then starts or reloads both PM2 processes
   pm2 save && pm2 startup
   pm2 install pm2-logrotate
   ```

4. Nginx in front, with HTTPS. Socket.IO needs the WebSocket upgrade headers:

   ```nginx
   location /api/ {
       proxy_pass http://127.0.0.1:4000;
       proxy_set_header Host $host;
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       proxy_set_header X-Forwarded-Proto $scheme;
   }
   location /socket.io/ {
       proxy_pass http://127.0.0.1:4000;
       proxy_http_version 1.1;
       proxy_set_header Upgrade $http_upgrade;
       proxy_set_header Connection "upgrade";
       proxy_set_header Host $host;
   }
   ```

5. Back up nightly: `mysqldump --single-transaction --routines portal`, kept off the server.
6. Point an uptime monitor at `https://<host>/api/v1/health`.

To update: `git pull && npm ci --omit=dev && npm run release`. A deploy running in the worker
during a reload is marked `FAILED` (`WORKER_RESTARTED`); reload when nothing is deploying.

## Render (free plan)

`render.yaml` sets up the portal on Render: one web service running the API and the worker
together (`WORKER_IN_PROCESS=true`, because the free plan has no background workers) and a free
Key Value store for Redis. MySQL 8 and MariaDB 10.11 are both supported for the database.

1. Push the repo to GitHub, then in Render: **New → Blueprint** → pick the repo.
2. Fill in the four values Render asks for: `DATABASE_URL`, `APP_URL`, `JWT_SECRET` and
   `ENCRYPTION_KEY` (`openssl rand -hex 32` for the last two). URL-encode special characters in
   the database password (`{` → `%7B`, `=` → `%3D`, `#` → `%23`, `@` → `%40`, `:` → `%3A`).
3. If the database is on cPanel, allow Render to connect: **Remote MySQL** → add Render's outbound
   IP addresses (service page → Connect → Outbound).
4. After the first deploy, create the admin from the service's **Shell** tab:
   `SEED_ADMIN_EMAIL=you@example.com SEED_ADMIN_PASSWORD='...' npx prisma db seed`

Free-plan limits: the service sleeps after 15 minutes without traffic and takes about a minute
to wake. A deploy running when it falls asleep is marked `WORKER_RESTARTED`, and GitHub
webhooks sent while it sleeps time out. A paid instance removes both limits.
