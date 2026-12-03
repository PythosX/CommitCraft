/**
 * Contact & Support submission routes.
 * Stores inquiries securely in D1 and optionally forwards via configured email webhook.
 */
import { AppError, getClientIp, isValidEmail, json, parseJsonBody } from '../utils/http.js';
import { randomId, sha256Hex } from '../utils/crypto.js';
import { checkRateLimit } from '../utils/rateLimit.js';
import { requireAuth } from '../auth/session.js';

const ALLOWED_CATEGORIES = new Set([
  'General enquiry',
  'Technical support',
  'GitHub connection issue',
  'Scheduling problem',
  'Access code issue',
  'Feature suggestion',
  'Bug report',
]);

async function forwardSupportNotification(env, ticket) {
  if (!env.EMAIL_WEBHOOK_URL || !env.EMAIL_API_KEY) return false;
  const toRow = await env.DB.prepare("SELECT value FROM system_config WHERE key = 'support_email_placeholder'").first();
  const supportEmail = env.SUPPORT_EMAIL || toRow?.value || env.SUPPORT_EMAIL_PLACEHOLDER;
  if (!supportEmail) return false;

  await fetch(env.EMAIL_WEBHOOK_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.EMAIL_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: env.EMAIL_FROM || supportEmail,
      to: [supportEmail],
      subject: `[CommitCraft ${ticket.category}] ${ticket.subject}`,
      text: `Ticket ID: ${ticket.id}\nFrom: ${ticket.name} <${ticket.email}>\nCategory: ${ticket.category}\n\n${ticket.message}`,
    }),
  }).catch((e) => console.error('Email notification dispatch failed:', e));
  return true;
}

export async function handleSupportRoutes(request, env, path, method) {
  if (path === '/api/contact' && method === 'POST') {
    const ip = getClientIp(request);
    await checkRateLimit(env.DB, `contact:${ip}`, 5, 3600);

    const body = await parseJsonBody(request);
    // Honeypot spam prevention: bots fill hidden 'website' field
    if (body.website && String(body.website).trim() !== '') {
      return json({ ok: true, message: 'Message received.' }, 200, request, env);
    }

    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const category = String(body.category || '').trim();
    const subject = String(body.subject || '').trim();
    const message = String(body.message || '').trim();

    if (!name || name.length < 2 || name.length > 100) {
      throw new AppError(400, 'INVALID_NAME', 'Please provide your full name (2-100 characters).');
    }
    if (!isValidEmail(email)) {
      throw new AppError(400, 'INVALID_EMAIL', 'Please provide a valid email address.');
    }
    if (!ALLOWED_CATEGORIES.has(category)) {
      throw new AppError(400, 'INVALID_CATEGORY', 'Please select a valid support category.');
    }
    if (!subject || subject.length < 3 || subject.length > 160) {
      throw new AppError(400, 'INVALID_SUBJECT', 'Subject must be between 3 and 160 characters.');
    }
    if (!message || message.length < 10 || message.length > 4000) {
      throw new AppError(400, 'INVALID_MESSAGE', 'Message must be between 10 and 4000 characters.');
    }

    const ticketId = randomId('msg');
    const ipHash = await sha256Hex(`${ip}:${env.SESSION_SECRET || 'contact'}`);

    await env.DB.prepare(
      `INSERT INTO contact_messages (id, name, email, category, subject, message, status, ip_hash)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'new', ?7)`
    )
      .bind(ticketId, name, email, category, subject, message, ipHash)
      .run();

    await forwardSupportNotification(env, { id: ticketId, name, email, category, subject, message });

    return json(
      {
        ok: true,
        ticketId,
        message: 'Thank you for contacting CommitCraft. Your message has been recorded for our support team.',
      },
      201,
      request,
      env
    );
  }

  if (path === '/api/support/tickets' && method === 'GET') {
    const ctx = await requireAuth(request, env, { verifyCsrf: false });
    if (!ctx.user.email) {
      return json({ ok: true, tickets: [] }, 200, request, env);
    }
    const rows = await env.DB.prepare(
      `SELECT id, category, subject, message, status, created_at, updated_at
       FROM contact_messages WHERE email = ?1 ORDER BY created_at DESC LIMIT 50`
    )
      .bind(ctx.user.email)
      .all();
    return json({ ok: true, tickets: rows.results || [] }, 200, request, env);
  }

  return null;
}
