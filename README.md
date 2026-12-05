# CommitCraft (`commitcraft.in`)

**Tagline:** Your code. Your commits. Your schedule.

Vercel link: [commitcraft-pythosx-smoky.vercel.app](https://commitcraft-pythosx-smoky.vercel.app)

CommitCraft is a GitHub publishing and commit automation SaaS platform built with:
- **Frontend:** HTML5, CSS3, Modular Vanilla JavaScript (hosted on **Vercel**)
- **Backend:** Cloudflare Workers REST API & Cron Triggers
- **Database:** Cloudflare D1 (SQLite)
- **Storage:** Cloudflare R2 / Supabase
- **GitHub Integration:** GitHub OAuth & Git Database API

## Core Capabilities
1. **Smart File Scheduler:** Upload files, nested folders, or `.zip` archives and independently schedule every file with its own publish date, time, timezone (default `Asia/Kolkata`), and commit message.
2. **Smart Timeline:** Upload multiple genuine versions of a file (`v1`, `v2`, `v3`, `final`), inspect line-by-line diffs, and schedule sequential checkpoints. Empty commits, fabricated diffs, and backdated timestamps are strictly prohibited.
3. **Commit Manager:** Organize changes into single, file-wise, folder-wise, or custom commit groups with full pre-publish previews.
4. **Reliable Cron Engine:** Runs scheduled jobs in the background even after the browser closes, with atomic D1 locks, branch-conflict detection, exponential backoff retries, and execution logs.
5. **One-Time Feature Unlock Codes:** No monthly subscriptions. Unlock advanced modules via single-use 20-character access codes managed through a protected Admin Dashboard.

## Repository Structure
- `frontend/` — Public website, SEO files, and authenticated SaaS workspace
- `backend/` — Cloudflare Worker API, D1 migrations, Cron scheduler, and test suite
- `docs/` — Setup, deployment, API reference, and security architecture
- `PROJECT_STATUS.md` — Tracked implementation status and resume guide

## Devloped  by PythosX
