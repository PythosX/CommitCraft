# CommitCraft — Project Status Tracker

**Last Updated:** 2026-12-02  
**Domain:** `https://commitcraft.in`  
**Status:** Core Application Implemented & Locally Verified (External Cloudflare/Vercel/GitHub provisioning required for live deployment)

> Note on environment usage/quota: No model credit or quota inspection endpoint is exposed in this tool environment, so remaining quota is not estimated or reported.

---

## Completed Features & Files

### Backend (`backend/`)
- `backend/package.json` — Scripts (`dev`, `deploy`, `test`, `db:migrate:local`, `db:migrate:remote`, `admin:bootstrap`)
- `backend/wrangler.toml` — Cloudflare Worker, D1, R2, Cron Trigger (`* * * * *`), and configurable variables
- `backend/migrations/0001_initial_schema.sql` — Normalized D1 schema (`users`, `sessions`, `oauth_states`, `github_connections`, `repositories`, `upload_projects`, `uploaded_files`, `timelines`, `scheduled_jobs`, `code_versions`, `features`, `access_codes`, `user_features`, `publishing_logs`, `contact_messages`, `rate_limits`, `system_config`)
- `backend/migrations/0002_seed_features_and_config.sql` — Feature flags & system limits seed
- `backend/src/index.js` — Worker HTTP router + Cron `scheduled()` handler
- `backend/src/utils/crypto.js` — Web Crypto PBKDF2-SHA256, AES-256-GCM, SHA-256, random 20-char access codes, constant-time compare
- `backend/src/utils/http.js` — CORS, security headers, cookies, path-traversal sanitizer, email/timezone validation
- `backend/src/utils/rateLimit.js` — D1-backed atomic rate limiter
- `backend/src/auth/session.js` & `backend/src/auth/routes.js` — Register, login, logout, session/CSRF check, profile, account deletion
- `backend/src/github/client.js` & `backend/src/github/routes.js` — GitHub OAuth flow, grant revocation, repo sync, branch verification, Git Database API publishing with conflict detection and no-empty-commit guard
- `backend/src/uploads/zip.js` & `backend/src/uploads/routes.js` — Multipart/folder/JSON/ZIP uploads, ZIP bomb & path traversal protection, R2 storage
- `backend/src/scheduler/engine.js` & `backend/src/scheduler/routes.js` — Atomic-lock Cron engine, exponential backoff retries, retention cleanup, Smart File Scheduler, job edit/pause/resume/cancel/retry/logs, Dashboard summary
- `backend/src/timeline/diff.js` & `backend/src/timeline/routes.js` — Line-by-line LCS diff engine, identical-version rejection, sequential timeline scheduling
- `backend/src/commits/routes.js` — Commit Manager (single, file-wise, folder-wise, custom commit bundles)
- `backend/src/access-codes/routes.js` — Rate-limited, atomic single-use access code redemption
- `backend/src/admin/routes.js` & `backend/scripts/bootstrap-admin.js` — Protected admin APIs & one-time admin bootstrap
- `backend/src/support/routes.js` — Contact form with honeypot spam guard & optional email webhook dispatch
- `backend/tests/test-harness.js` & `backend/tests/commitcraft.test.js` — Automated integration test suite using `node:sqlite` + R2/GitHub mocks

### Frontend (`frontend/`)
- `frontend/vercel.json`, `frontend/robots.txt`, `frontend/sitemap.xml`, `frontend/assets/icons/favicon.svg`
- `frontend/assets/css/styles.css` — Dark-first `#090B10` / `#00D4FF` / `#8B5CF6` responsive design system
- `frontend/assets/js/` — `config.js`, `api.js`, `ui.js`, `timezone.js`, `diff.js`, `layout.js`
- **Public Pages (11):** `index.html`, `pages/features.html`, `pages/how-it-works.html`, `pages/pricing.html`, `pages/docs.html`, `pages/faq.html`, `pages/contact.html`, `pages/privacy.html`, `pages/terms.html`, `pages/login.html`, `pages/register.html`
- **Authenticated Workspace & Admin (12):** `app/dashboard.html`, `app/upload.html`, `app/scheduler.html`, `app/timeline.html`, `app/repositories.html`, `app/commits.html`, `app/jobs.html`, `app/history.html`, `app/unlock.html`, `app/settings.html`, `app/support.html`, `app/admin.html`

### Documentation (`docs/`)
- `README.md`, `docs/setup.md`, `docs/deployment.md`, `docs/api.md`, `docs/security.md`

---

## Remaining External Setup (Requires Your Accounts & Credentials)
1. Create GitHub OAuth/GitHub App and configure callback `https://api.commitcraft.in/api/auth/github/callback`.
2. Create Cloudflare D1 database (`commitcraft-db`), R2 bucket (`commitcraft-uploads`), and update `database_id` in `backend/wrangler.toml`.
3. Apply remote D1 migrations (`npx wrangler d1 migrations apply commitcraft-db --remote`) and set Worker secrets (`SESSION_SECRET`, `ENCRYPTION_KEY`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `ADMIN_BOOTSTRAP_SECRET`, and optional email provider secrets).
4. Deploy Worker (`npx wrangler deploy`), attach `api.commitcraft.in`, and run `backend/scripts/bootstrap-admin.js` once.
5. Deploy `frontend/` to Vercel and attach `commitcraft.in` + `www.commitcraft.in`.
6. Execute live production smoke test against a dedicated GitHub test repository.

## How to Resume in Another Session
Open `c:\Karan\Commit Craft` (or extract the latest backup ZIP in `backups/`), read `PROJECT_STATUS.md` and `docs/deployment.md`, and run `node --test backend/tests/commitcraft.test.js` to confirm local health before deploying.
