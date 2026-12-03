/**
 * Feature Unlock Code System routes.
 * Uses hashed 20-character random codes, rate limiting, and atomic D1 redemption.
 */
import { AppError, getClientIp, json, parseJsonBody } from '../utils/http.js';
import { normalizeAccessCode, randomId, sha256Hex } from '../utils/crypto.js';
import { checkRateLimit } from '../utils/rateLimit.js';
import { hasFeature, loadUserFeatures, requireAuth } from '../auth/session.js';

export async function hashAccessCode(rawCode, env) {
  const normalized = normalizeAccessCode(rawCode);
  const pepper = env.SESSION_SECRET || 'commitcraft-access-pepper';
  return sha256Hex(`${pepper}:${normalized}`);
}

export async function handleAccessCodeRoutes(request, env, path, method) {
  if (path === '/api/features' && method === 'GET') {
    const ctx = await requireAuth(request, env, { verifyCsrf: false });
    const history = await env.DB.prepare(
      `SELECT ac.id, ac.code_prefix, ac.redeemed_at, ac.expires_at, f.slug, f.name
       FROM access_codes ac
       JOIN features f ON f.id = ac.feature_id
       WHERE ac.redeemed_by = ?1
       ORDER BY ac.redeemed_at DESC`
    )
      .bind(ctx.user.id)
      .all();

    return json(
      {
        ok: true,
        unlockedFeatures: ctx.unlockedFeatures,
        features: ctx.features,
        redemptionHistory: history.results || [],
      },
      200,
      request,
      env
    );
  }

  if (path === '/api/access-codes/redeem' && method === 'POST') {
    const ctx = await requireAuth(request, env);
    const ip = getClientIp(request);

    // Brute-force protection per user and per IP
    await checkRateLimit(env.DB, `redeem_user:${ctx.user.id}`, 8, 900);
    await checkRateLimit(env.DB, `redeem_ip:${ip}`, 15, 900);

    const body = await parseJsonBody(request);
    const normalized = normalizeAccessCode(body.code);
    if (!normalized || normalized.length < 16) {
      throw new AppError(400, 'INVALID_CODE_FORMAT', 'Please enter a valid 20-character CommitCraft access code.');
    }

    const codeHash = await hashAccessCode(normalized, env);
    const lookup = await env.DB.prepare(
      `SELECT ac.id, ac.feature_id, ac.status, ac.expires_at, ac.redeemed_by, f.slug, f.name, f.is_active
       FROM access_codes ac
       JOIN features f ON f.id = ac.feature_id
       WHERE ac.code_hash = ?1`
    )
      .bind(codeHash)
      .first();

    if (!lookup) {
      throw new AppError(404, 'INVALID_ACCESS_CODE', 'Access code is invalid or does not exist.');
    }
    if (Number(lookup.is_active) !== 1) {
      throw new AppError(400, 'FEATURE_INACTIVE', 'The feature associated with this code is currently disabled.');
    }
    if (lookup.status === 'revoked') {
      throw new AppError(400, 'CODE_REVOKED', 'This access code has been revoked by an administrator.');
    }
    if (lookup.status === 'redeemed') {
      throw new AppError(409, 'CODE_ALREADY_REDEEMED', 'This access code has already been redeemed.');
    }

    const nowIso = new Date().toISOString();
    if (lookup.expires_at && lookup.expires_at <= nowIso) {
      throw new AppError(400, 'CODE_EXPIRED', 'This access code has expired.');
    }

    if (hasFeature(ctx, lookup.slug)) {
      throw new AppError(409, 'FEATURE_ALREADY_UNLOCKED', `You already have "${lookup.name}" unlocked on your account.`);
    }

    // Atomic single-winner update prevents simultaneous race-condition double redemption
    const claimed = await env.DB.prepare(
      `UPDATE access_codes
       SET status = 'redeemed',
           redeemed_by = ?1,
           redeemed_at = ?2
       WHERE id = ?3
         AND status = 'unused'
         AND (expires_at IS NULL OR expires_at > ?2)
       RETURNING id, feature_id`
    )
      .bind(ctx.user.id, nowIso, lookup.id)
      .first();

    if (!claimed) {
      throw new AppError(409, 'CODE_ALREADY_REDEEMED', 'This access code was just redeemed or expired.');
    }

    await env.DB.prepare(
      `INSERT INTO user_features (id, user_id, feature_id, access_code_id, granted_at)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(user_id, feature_id) DO UPDATE SET access_code_id = excluded.access_code_id`
    )
      .bind(randomId('uf'), ctx.user.id, claimed.feature_id, claimed.id, nowIso)
      .run();

    const updated = await loadUserFeatures(env.DB, ctx.user.id);
    return json(
      {
        ok: true,
        unlockedFeature: { id: lookup.feature_id, slug: lookup.slug, name: lookup.name },
        unlockedFeatures: updated.unlockedSlugs,
        features: updated.features,
      },
      200,
      request,
      env
    );
  }

  return null;
}
