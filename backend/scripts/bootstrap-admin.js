/**
 * CLI helper to create the initial CommitCraft administrator account against a deployed Worker.
 * Usage:
 *   API_URL=https://api.commitcraft.in ADMIN_BOOTSTRAP_SECRET=... ADMIN_EMAIL=... ADMIN_PASSWORD=... node scripts/bootstrap-admin.js
 */
const apiUrl = (process.env.API_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const secret = process.env.ADMIN_BOOTSTRAP_SECRET;
const email = process.env.ADMIN_EMAIL;
const username = process.env.ADMIN_USERNAME || 'commitcraft_admin';
const password = process.env.ADMIN_PASSWORD;

if (!secret || !email || !password) {
  console.error('Missing required env vars: ADMIN_BOOTSTRAP_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD');
  process.exit(1);
}

const res = await fetch(`${apiUrl}/api/admin/bootstrap`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Admin-Bootstrap-Secret': secret,
  },
  body: JSON.stringify({ email, username, password }),
});

const data = await res.json();
if (!res.ok) {
  console.error('Bootstrap failed:', data);
  process.exit(1);
}

console.log('Admin account initialized:', data);
