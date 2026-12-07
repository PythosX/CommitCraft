/**
 * Authentication and account management routes.
 */
import {
  AppError,
  getClientIp,
  isValidEmail,
  isValidTimezone,
  json,
  parseJsonBody,
} from '../utils/http.js';
import { hashPassword, randomId, verifyPassword } from '../utils/crypto.js';
import { checkRateLimit } from '../utils/rateLimit.js';
import { clearSessionCookie, createSession, getAuthContext, requireAuth } from './session.js';
import { revokeGithubGrantIfSupported } from '../github/client.js';
import { storageDelete } from '../storage/supabase.js';

export async function handleAuthRoutes(request, env, path, method) {
  if (path === '/api/auth/register' && method === 'POST') {
    const ip = getClientIp(request);
    await checkRateLimit(env.DB, `auth_register:${ip}`, 10, 900);

    const body = await parseJsonBody(request);
    const username = String(body.username || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const timezone = String(body.default_timezone || env.DEFAULT_TIMEZONE || 'Asia/Kolkata').trim();

    if (!username || username.length < 2 || username.length > 40 || !/^[a-zA-Z0-9_.-]+$/.test(username)) {
      throw new AppError(400, 'INVALID_USERNAME', 'Username must be 2-40 characters using letters, numbers, underscores, dots, or hyphens.');
    }
    if (!isValidEmail(email)) {
      throw new AppError(400, 'INVALID_EMAIL', 'Please provide a valid email address.');
    }
    if (password.length < 8 || password.length > 128) {
      throw new AppError(400, 'WEAK_PASSWORD', 'Password must be between 8 and 128 characters.');
    }
    if (!isValidTimezone(timezone)) {
      throw new AppError(400, 'INVALID_TIMEZONE', 'Selected timezone is not valid.');
    }

    const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?1').bind(email).first();
    if (existing) {
      throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists.');
    }

    const userId = randomId('usr');
    const passwordHash = await hashPassword(password);

    // Public registration NEVER assigns admin role; role is hardcoded to 'user'
    await env.DB.prepare(
      `INSERT INTO users (id, username, email, password_hash, display_name, role, default_timezone)
       VALUES (?1, ?2, ?3, ?4, ?5, 'user', ?6)`
    )
      .bind(userId, username, email, passwordHash, username, timezone)
      .run();

    const session = await createSession(env.DB, userId, request, env);
    return json(
      {
        ok: true,
        csrfToken: session.csrfToken,
        user: {
          id: userId,
          username,
          email,
          display_name: username,
          role: 'user',
          default_timezone: timezone,
        },
      },
      201,
      request,
      env,
      { 'Set-Cookie': session.cookieHeader }
    );
  }

  if (path === '/api/auth/login' && method === 'POST') {
    const ip = getClientIp(request);
    await checkRateLimit(env.DB, `auth_login:${ip}`, 15, 900);

    const body = await parseJsonBody(request);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');

    if (!isValidEmail(email) || !password) {
      throw new AppError(400, 'INVALID_CREDENTIALS', 'Email and password are required.');
    }

    const user = await env.DB.prepare(
      `SELECT id, username, email, password_hash, display_name, avatar_url, role, default_timezone, is_active
       FROM users WHERE email = ?1`
    )
      .bind(email)
      .first();

    if (!user || !user.password_hash) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
    }
    if (Number(user.is_active) !== 1) {
      throw new AppError(403, 'ACCOUNT_DISABLED', 'This account has been deactivated.');
    }

    const valid = await verifyPassword(password, user.password_hash);
    if (!valid) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
    }

    const session = await createSession(env.DB, user.id, request, env);
    return json(
      {
        ok: true,
        csrfToken: session.csrfToken,
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          display_name: user.display_name || user.username,
          avatar_url: user.avatar_url,
          role: user.role,
          default_timezone: user.default_timezone,
        },
      },
      200,
      request,
      env,
      { 'Set-Cookie': session.cookieHeader }
    );
  }

  if (path === '/api/auth/logout' && method === 'POST') {
    const ctx = await getAuthContext(request, env, { verifyCsrf: false });
    if (ctx) {
      await env.DB.prepare('DELETE FROM sessions WHERE id = ?1').bind(ctx.sessionId).run();
    }
    return json(
      { ok: true, message: 'Signed out successfully.' },
      200,
      request,
      env,
      { 'Set-Cookie': clearSessionCookie(request, env) }
    );
  }

  if (path === '/api/auth/me' && method === 'GET') {
    const ctx = await getAuthContext(request, env, { verifyCsrf: false });
    if (!ctx) {
      return json({ ok: true, authenticated: false, user: null }, 200, request, env);
    }
    return json(
      {
        ok: true,
        authenticated: true,
        csrfToken: ctx.csrfToken,
        user: ctx.user,
        github: ctx.github,
        unlockedFeatures: ctx.unlockedFeatures,
        features: ctx.features,
      },
      200,
      request,
      env
    );
  }

  if (path === '/api/auth/profile' && method === 'PATCH') {
    const ctx = await requireAuth(request, env);
    const body = await parseJsonBody(request);
    const updates = [];
    const params = [];

    if (body.display_name !== undefined) {
      const displayName = String(body.display_name || '').trim();
      if (!displayName || displayName.length > 60) {
        throw new AppError(400, 'INVALID_DISPLAY_NAME', 'Display name must be 1-60 characters.');
      }
      params.push(displayName);
      updates.push(`display_name = ?${params.length}`);
    }

    if (body.default_timezone !== undefined) {
      const tz = String(body.default_timezone || '').trim();
      if (!isValidTimezone(tz)) {
        throw new AppError(400, 'INVALID_TIMEZONE', 'Selected timezone is invalid.');
      }
      params.push(tz);
      updates.push(`default_timezone = ?${params.length}`);
    }

    if (body.new_password !== undefined && body.new_password !== '') {
      const currentPw = String(body.current_password || '');
      const newPw = String(body.new_password || '');
      const userRow = await env.DB.prepare('SELECT password_hash FROM users WHERE id = ?1')
        .bind(ctx.user.id)
        .first();
      if (userRow?.password_hash) {
        const ok = await verifyPassword(currentPw, userRow.password_hash);
        if (!ok) {
          throw new AppError(400, 'WRONG_PASSWORD', 'Current password is incorrect.');
        }
      }
      if (newPw.length < 8 || newPw.length > 128) {
        throw new AppError(400, 'WEAK_PASSWORD', 'New password must be 8-128 characters.');
      }
      const newHash = await hashPassword(newPw);
      params.push(newHash);
      updates.push(`password_hash = ?${params.length}`);
    }

    if (updates.length === 0) {
      throw new AppError(400, 'NO_CHANGES', 'No valid profile fields were provided.');
    }

    updates.push("updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')");
    params.push(ctx.user.id);
    await env.DB.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?${params.length}`)
      .bind(...params)
      .run();

    const refreshed = await getAuthContext(request, env, { verifyCsrf: false });
    return json({ ok: true, user: refreshed.user }, 200, request, env);
  }

  if (path === '/api/auth/account' && method === 'DELETE') {
    const ctx = await requireAuth(request, env);
    const body = await parseJsonBody(request);
    if (body.confirm !== 'DELETE') {
      throw new AppError(400, 'CONFIRMATION_REQUIRED', 'Please send confirm: "DELETE" to permanently delete your account.');
    }

    // Revoke GitHub OAuth grant if connected
    await revokeGithubGrantIfSupported(env, ctx.user.id).catch(() => {});

    // Delete pending uploaded objects belonging to this user
    const files = await env.DB.prepare(
      'SELECT storage_key FROM uploaded_files WHERE user_id = ?1 AND storage_deleted = 0'
    )
      .bind(ctx.user.id)
      .all();

    if (files.results?.length) {
      await Promise.allSettled(files.results.map((f) => storageDelete(env, f.storage_key)));
    }

    await env.DB.prepare('DELETE FROM users WHERE id = ?1').bind(ctx.user.id).run();

    return json(
      { ok: true, message: 'Your CommitCraft account and stored uploads have been permanently deleted.' },
      200,
      request,
      env,
      { 'Set-Cookie': clearSessionCookie(request, env) }
    );
  }

  return null;
}
