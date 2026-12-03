/**
 * Protected Admin Dashboard & Management APIs.
 * All routes enforce server-side admin authorization; initial admin bootstrap requires
 * ADMIN_BOOTSTRAP_SECRET and zero existing admins in D1.
 */
import { AppError, isValidEmail, json, parseJsonBody } from '../utils/http.js';
import { hashPassword, randomAccessCode, randomId, timingSafeEqual } from '../utils/crypto.js';
import { requireAdmin } from '../auth/session.js';
import { hashAccessCode } from '../access-codes/routes.js';

export async function handleAdminRoutes(request, env, path, method) {
  // One-time initial admin bootstrap (disabled automatically as soon as 1 admin exists)
  if (path === '/api/admin/bootstrap' && method === 'POST') {
    const configuredSecret = env.ADMIN_BOOTSTRAP_SECRET;
    if (!configuredSecret) {
      throw new AppError(403, 'BOOTSTRAP_DISABLED', 'ADMIN_BOOTSTRAP_SECRET is not configured.');
    }
    const providedSecret = request.headers.get('X-Admin-Bootstrap-Secret') || '';
    if (!timingSafeEqual(providedSecret, configuredSecret)) {
      throw new AppError(403, 'INVALID_BOOTSTRAP_SECRET', 'Invalid admin bootstrap secret.');
    }

    const existingAdmin = await env.DB.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").first();
    if (existingAdmin) {
      throw new AppError(409, 'ADMIN_ALREADY_EXISTS', 'An administrator account already exists. Bootstrap is locked.');
    }

    const body = await parseJsonBody(request);
    const email = String(body.email || '').trim().toLowerCase();
    const username = String(body.username || 'admin').trim();
    const password = String(body.password || '');

    if (!isValidEmail(email)) throw new AppError(400, 'INVALID_EMAIL', 'Valid admin email is required.');
    if (password.length < 12) throw new AppError(400, 'WEAK_PASSWORD', 'Admin password must be at least 12 characters.');

    const existingUser = await env.DB.prepare('SELECT id FROM users WHERE email = ?1').bind(email).first();
    if (existingUser) {
      await env.DB.prepare("UPDATE users SET role = 'admin', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1")
        .bind(existingUser.id)
        .run();
      return json({ ok: true, promotedUserId: existingUser.id, email }, 200, request, env);
    }

    const adminId = randomId('adm');
    const pwHash = await hashPassword(password);
    await env.DB.prepare(
      `INSERT INTO users (id, username, email, password_hash, display_name, role, default_timezone)
       VALUES (?1, ?2, ?3, ?4, ?5, 'admin', ?6)`
    )
      .bind(adminId, username, email, pwHash, username, env.DEFAULT_TIMEZONE || 'Asia/Kolkata')
      .run();

    return json({ ok: true, adminId, email }, 201, request, env);
  }

  if (!path.startsWith('/api/admin/')) {
    return null;
  }

  const adminCtx = await requireAdmin(request, env);

  if (path === '/api/admin/overview' && method === 'GET') {
    const [users, jobs, storage, codes, messages] = await Promise.all([
      env.DB.prepare('SELECT COUNT(*) as total, SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) as active FROM users').first(),
      env.DB.prepare(
        `SELECT
           COUNT(*) as total,
           SUM(CASE WHEN status = 'Published' THEN 1 ELSE 0 END) as published,
           SUM(CASE WHEN status = 'Scheduled' THEN 1 ELSE 0 END) as scheduled,
           SUM(CASE WHEN status = 'Failed' THEN 1 ELSE 0 END) as failed
         FROM scheduled_jobs`
      ).first(),
      env.DB.prepare(
        `SELECT COUNT(*) as active_files, COALESCE(SUM(file_size), 0) as total_bytes
         FROM uploaded_files WHERE storage_deleted = 0`
      ).first(),
      env.DB.prepare(
        `SELECT
           SUM(CASE WHEN status = 'unused' THEN 1 ELSE 0 END) as unused,
           SUM(CASE WHEN status = 'redeemed' THEN 1 ELSE 0 END) as redeemed,
           SUM(CASE WHEN status = 'revoked' THEN 1 ELSE 0 END) as revoked
         FROM access_codes`
      ).first(),
      env.DB.prepare(
        `SELECT COUNT(*) as total, SUM(CASE WHEN status = 'new' THEN 1 ELSE 0 END) as unread
         FROM contact_messages`
      ).first(),
    ]);

    return json(
      {
        ok: true,
        overview: {
          users: { total: Number(users?.total || 0), active: Number(users?.active || 0) },
          jobs: {
            total: Number(jobs?.total || 0),
            published: Number(jobs?.published || 0),
            scheduled: Number(jobs?.scheduled || 0),
            failed: Number(jobs?.failed || 0),
          },
          storage: { activeFiles: Number(storage?.active_files || 0), totalBytes: Number(storage?.total_bytes || 0) },
          accessCodes: {
            unused: Number(codes?.unused || 0),
            redeemed: Number(codes?.redeemed || 0),
            revoked: Number(codes?.revoked || 0),
          },
          contactMessages: { total: Number(messages?.total || 0), unread: Number(messages?.unread || 0) },
        },
      },
      200,
      request,
      env
    );
  }

  if (path === '/api/admin/users' && method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT u.id, u.username, u.email, u.display_name, u.role, u.default_timezone, u.is_active, u.created_at,
              gc.github_username,
              (SELECT GROUP_CONCAT(f.slug, ',') FROM user_features uf JOIN features f ON f.id = uf.feature_id WHERE uf.user_id = u.id) as unlocked_slugs
       FROM users u
       LEFT JOIN github_connections gc ON gc.user_id = u.id
       ORDER BY u.created_at DESC
       LIMIT 200`
    ).all();

    return json(
      {
        ok: true,
        users: (rows.results || []).map((u) => ({
          ...u,
          is_active: Number(u.is_active) === 1,
          unlocked_slugs: u.unlocked_slugs ? u.unlocked_slugs.split(',') : [],
        })),
      },
      200,
      request,
      env
    );
  }

  const userPatchMatch = path.match(/^\/api\/admin\/users\/([^/]+)$/);
  if (userPatchMatch && method === 'PATCH') {
    const targetUserId = userPatchMatch[1];
    const body = await parseJsonBody(request);

    if (typeof body.is_active === 'boolean') {
      if (targetUserId === adminCtx.user.id && !body.is_active) {
        throw new AppError(400, 'CANNOT_DISABLE_SELF', 'You cannot deactivate your own admin account.');
      }
      await env.DB.prepare('UPDATE users SET is_active = ?1 WHERE id = ?2')
        .bind(body.is_active ? 1 : 0, targetUserId)
        .run();
    }

    if (body.grant_feature_id) {
      await env.DB.prepare(
        `INSERT INTO user_features (id, user_id, feature_id, granted_at)
         VALUES (?1, ?2, ?3, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT(user_id, feature_id) DO NOTHING`
      )
        .bind(randomId('uf'), targetUserId, String(body.grant_feature_id))
        .run();
    }

    if (body.revoke_feature_id) {
      await env.DB.prepare('DELETE FROM user_features WHERE user_id = ?1 AND feature_id = ?2')
        .bind(targetUserId, String(body.revoke_feature_id))
        .run();
    }

    return json({ ok: true }, 200, request, env);
  }

  if (path === '/api/admin/features' && method === 'GET') {
    const rows = await env.DB.prepare('SELECT * FROM features ORDER BY is_free DESC, name ASC').all();
    return json({ ok: true, features: rows.results || [] }, 200, request, env);
  }

  const featurePatchMatch = path.match(/^\/api\/admin\/features\/([^/]+)$/);
  if (featurePatchMatch && method === 'PATCH') {
    const body = await parseJsonBody(request);
    const updates = [];
    const params = [];

    if (typeof body.is_free === 'boolean') {
      params.push(body.is_free ? 1 : 0);
      updates.push(`is_free = ?${params.length}`);
    }
    if (typeof body.is_active === 'boolean') {
      params.push(body.is_active ? 1 : 0);
      updates.push(`is_active = ?${params.length}`);
    }
    if (body.config_json !== undefined) {
      params.push(typeof body.config_json === 'string' ? body.config_json : JSON.stringify(body.config_json));
      updates.push(`config_json = ?${params.length}`);
    }

    if (updates.length === 0) throw new AppError(400, 'NO_CHANGES', 'No feature fields to update.');
    params.push(featurePatchMatch[1]);
    await env.DB.prepare(`UPDATE features SET ${updates.join(', ')} WHERE id = ?${params.length}`).bind(...params).run();
    return json({ ok: true }, 200, request, env);
  }

  if (path === '/api/admin/access-codes' && method === 'POST') {
    const body = await parseJsonBody(request);
    const featureId = String(body.feature_id || '');
    const count = Math.min(50, Math.max(1, Number(body.count || 1)));
    const note = String(body.note || '').trim().slice(0, 200);
    let expiresAt = null;
    if (body.expires_at) {
      const dt = new Date(body.expires_at);
      if (Number.isNaN(dt.getTime())) throw new AppError(400, 'INVALID_EXPIRY', 'Invalid expiration date.');
      expiresAt = dt.toISOString();
    }

    const feat = await env.DB.prepare('SELECT id, name, slug FROM features WHERE id = ?1').bind(featureId).first();
    if (!feat) throw new AppError(404, 'FEATURE_NOT_FOUND', 'Target feature not found.');

    const generated = [];
    for (let i = 0; i < count; i++) {
      const plaintextCode = randomAccessCode();
      const codeHash = await hashAccessCode(plaintextCode, env);
      const codePrefix = plaintextCode.slice(0, 9);
      const codeId = randomId('code');

      await env.DB.prepare(
        `INSERT INTO access_codes (id, code_hash, code_prefix, feature_id, status, expires_at, created_by, note)
         VALUES (?1, ?2, ?3, ?4, 'unused', ?5, ?6, ?7)`
      )
        .bind(codeId, codeHash, codePrefix, feat.id, expiresAt, adminCtx.user.id, note)
        .run();

      // Plaintext code is returned ONLY once at creation time and never stored in D1
      generated.push({ id: codeId, code: plaintextCode, prefix: codePrefix, feature: feat.name, expires_at: expiresAt });
    }

    return json({ ok: true, generated }, 201, request, env);
  }

  if (path === '/api/admin/access-codes' && method === 'GET') {
    const url = new URL(request.url);
    const status = url.searchParams.get('status');
    const where = status && status !== 'all' ? 'WHERE ac.status = ?1' : '';
    const stmt = env.DB.prepare(
      `SELECT ac.id, ac.code_prefix, ac.feature_id, ac.status, ac.expires_at, ac.redeemed_by, ac.redeemed_at,
              ac.revoked_at, ac.note, ac.created_at, f.name as feature_name, f.slug as feature_slug,
              u.username as redeemed_by_username, u.email as redeemed_by_email
       FROM access_codes ac
       JOIN features f ON f.id = ac.feature_id
       LEFT JOIN users u ON u.id = ac.redeemed_by
       ${where}
       ORDER BY ac.created_at DESC
       LIMIT 200`
    );
    const rows = where ? await stmt.bind(status).all() : await stmt.all();
    return json({ ok: true, codes: rows.results || [] }, 200, request, env);
  }

  const revokeMatch = path.match(/^\/api\/admin\/access-codes\/([^/]+)\/revoke$/);
  if (revokeMatch && method === 'POST') {
    const res = await env.DB.prepare(
      `UPDATE access_codes
       SET status = 'revoked', revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?1 AND status = 'unused'
       RETURNING id`
    )
      .bind(revokeMatch[1])
      .first();
    if (!res) throw new AppError(409, 'CANNOT_REVOKE', 'Only unused access codes can be revoked.');
    return json({ ok: true }, 200, request, env);
  }

  if (path === '/api/admin/jobs' && method === 'GET') {
    const url = new URL(request.url);
    const status = url.searchParams.get('status');
    const where = status && status !== 'all' ? 'WHERE j.status = ?1' : '';
    const stmt = env.DB.prepare(
      `SELECT j.id, j.user_id, j.job_type, j.target_path, j.branch_name, j.scheduled_at_utc, j.status,
              j.retry_count, j.last_error, j.resulting_commit_sha, j.updated_at,
              u.username, r.full_name as repository_name
       FROM scheduled_jobs j
       JOIN users u ON u.id = j.user_id
       JOIN repositories r ON r.id = j.repository_id
       ${where}
       ORDER BY j.updated_at DESC
       LIMIT 200`
    );
    const rows = where ? await stmt.bind(status).all() : await stmt.all();
    return json({ ok: true, jobs: rows.results || [] }, 200, request, env);
  }

  if (path === '/api/admin/contact-messages' && method === 'GET') {
    const rows = await env.DB.prepare(
      'SELECT * FROM contact_messages ORDER BY created_at DESC LIMIT 200'
    ).all();
    return json({ ok: true, messages: rows.results || [] }, 200, request, env);
  }

  const msgPatchMatch = path.match(/^\/api\/admin\/contact-messages\/([^/]+)$/);
  if (msgPatchMatch && method === 'PATCH') {
    const body = await parseJsonBody(request);
    const status = body.status;
    if (status && !['new', 'in_progress', 'resolved'].includes(status)) {
      throw new AppError(400, 'INVALID_STATUS', 'Invalid message status.');
    }
    await env.DB.prepare(
      `UPDATE contact_messages
       SET status = COALESCE(?1, status),
           admin_note = COALESCE(?2, admin_note),
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?3`
    )
      .bind(status || null, body.admin_note !== undefined ? String(body.admin_note) : null, msgPatchMatch[1])
      .run();
    return json({ ok: true }, 200, request, env);
  }

  if (path === '/api/admin/config' && method === 'GET') {
    const rows = await env.DB.prepare('SELECT key, value, updated_at FROM system_config ORDER BY key ASC').all();
    return json({ ok: true, config: rows.results || [] }, 200, request, env);
  }

  if (path === '/api/admin/config' && method === 'PUT') {
    const body = await parseJsonBody(request);
    if (!body || typeof body !== 'object' || !body.entries || typeof body.entries !== 'object') {
      throw new AppError(400, 'INVALID_CONFIG', 'Provide an entries object of key/value pairs.');
    }
    const allowedKeys = new Set([
      'max_file_size_bytes',
      'max_project_size_bytes',
      'max_files_per_project',
      'max_concurrent_jobs_per_user',
      'free_max_pending_jobs',
      'retention_hours_published',
      'retention_hours_expired_draft',
      'support_email_placeholder',
    ]);
    for (const [k, v] of Object.entries(body.entries)) {
      if (!allowedKeys.has(k)) continue;
      await env.DB.prepare(
        `INSERT INTO system_config (key, value, updated_at) VALUES (?1, ?2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
        .bind(k, String(v))
        .run();
    }
    return json({ ok: true }, 200, request, env);
  }

  return null;
}
