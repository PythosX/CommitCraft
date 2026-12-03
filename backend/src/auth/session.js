/**
 * Session management, CSRF validation, and feature-access resolution.
 */
import { AppError, getClientIp, getCookiePolicy, parseCookies, serializeCookie } from '../utils/http.js';
import { randomId, randomToken, sha256Hex, timingSafeEqual } from '../utils/crypto.js';

export const SESSION_COOKIE_NAME = 'cc_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14; // 14 days

export async function createSession(db, userId, request, env) {
  const rawToken = randomToken(32);
  const tokenHash = await sha256Hex(rawToken);
  const csrfToken = randomToken(24);
  const sessionId = randomId('sess');
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();
  const ipHash = await sha256Hex(`${getClientIp(request)}:${env.SESSION_SECRET || 'dev'}`);
  const userAgent = (request.headers.get('User-Agent') || '').slice(0, 240);

  await db
    .prepare(
      `INSERT INTO sessions (id, user_id, token_hash, csrf_token, user_agent, ip_hash, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
    )
    .bind(sessionId, userId, tokenHash, csrfToken, userAgent, ipHash, expiresAt)
    .run();

  const policy = getCookiePolicy(request, env);
  const cookieHeader = serializeCookie(SESSION_COOKIE_NAME, rawToken, {
    maxAge: SESSION_TTL_SECONDS,
    httpOnly: true,
    secure: policy.secure,
    sameSite: policy.sameSite,
    path: '/',
  });

  return { sessionId, csrfToken, expiresAt, cookieHeader };
}

export function clearSessionCookie(request, env) {
  const policy = getCookiePolicy(request, env);
  return serializeCookie(SESSION_COOKIE_NAME, '', {
    maxAge: 0,
    httpOnly: true,
    secure: policy.secure,
    sameSite: policy.sameSite,
    path: '/',
  });
}

export async function loadUserFeatures(db, userId) {
  const allFeatures = await db
    .prepare('SELECT id, slug, name, description, is_free, is_active, config_json FROM features WHERE is_active = 1')
    .all();

  const grants = await db
    .prepare(
      `SELECT uf.feature_id, uf.granted_at, uf.expires_at, f.slug
       FROM user_features uf
       JOIN features f ON f.id = uf.feature_id
       WHERE uf.user_id = ?1`
    )
    .bind(userId)
    .all();

  const now = new Date().toISOString();
  const unlockedSlugs = new Set();

  for (const feat of allFeatures.results || []) {
    if (Number(feat.is_free) === 1) {
      unlockedSlugs.add(feat.slug);
    }
  }

  for (const grant of grants.results || []) {
    if (!grant.expires_at || grant.expires_at > now) {
      unlockedSlugs.add(grant.slug);
      // If Pro bundle is unlocked, expand its constituent feature slugs
      if (grant.slug === 'commitcraft_pro_unlock') {
        unlockedSlugs.add('bulk_scheduling');
        unlockedSlugs.add('advanced_smart_timeline');
        unlockedSlugs.add('extended_upload_limits');
      }
    }
  }

  return {
    unlockedSlugs: Array.from(unlockedSlugs),
    features: (allFeatures.results || []).map((f) => ({
      id: f.id,
      slug: f.slug,
      name: f.name,
      description: f.description,
      is_free: Number(f.is_free) === 1,
      unlocked: unlockedSlugs.has(f.slug),
      config: safeJsonParse(f.config_json, {}),
    })),
  };
}

export async function getAuthContext(request, env, options = { verifyCsrf: false }) {
  const cookies = parseCookies(request);
  let rawToken = cookies[SESSION_COOKIE_NAME];

  if (!rawToken) {
    const authHeader = request.headers.get('Authorization') || '';
    if (authHeader.startsWith('Bearer ')) {
      rawToken = authHeader.slice(7).trim();
    }
  }

  if (!rawToken) return null;

  const tokenHash = await sha256Hex(rawToken);
  const session = await env.DB.prepare(
    `SELECT s.id as session_id, s.user_id, s.csrf_token, s.expires_at,
            u.id, u.github_user_id, u.username, u.email, u.display_name, u.avatar_url,
            u.role, u.default_timezone, u.is_active, u.created_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?1`
  )
    .bind(tokenHash)
    .first();

  if (!session) return null;

  if (session.expires_at <= new Date().toISOString()) {
    await env.DB.prepare('DELETE FROM sessions WHERE id = ?1').bind(session.session_id).run();
    return null;
  }

  if (Number(session.is_active) !== 1) {
    throw new AppError(403, 'ACCOUNT_DISABLED', 'This account has been deactivated.');
  }

  const method = request.method.toUpperCase();
  if (options.verifyCsrf && !['GET', 'HEAD', 'OPTIONS'].includes(method) && cookies[SESSION_COOKIE_NAME]) {
    const headerCsrf = request.headers.get('X-CSRF-Token');
    if (!headerCsrf || !timingSafeEqual(headerCsrf, session.csrf_token)) {
      throw new AppError(403, 'CSRF_INVALID', 'Invalid or missing CSRF token.');
    }
  }

  const ghConn = await env.DB.prepare(
    `SELECT id, github_username, github_avatar_url, scopes, permissions, token_type, connected_at, updated_at
     FROM github_connections WHERE user_id = ?1`
  )
    .bind(session.user_id)
    .first();

  const featureState = await loadUserFeatures(env.DB, session.user_id);

  return {
    sessionId: session.session_id,
    csrfToken: session.csrf_token,
    user: {
      id: session.user_id,
      github_user_id: session.github_user_id,
      username: session.username,
      email: session.email,
      display_name: session.display_name || session.username,
      avatar_url: session.avatar_url || ghConn?.github_avatar_url || null,
      role: session.role,
      default_timezone: session.default_timezone || env.DEFAULT_TIMEZONE || 'Asia/Kolkata',
      created_at: session.created_at,
    },
    github: ghConn
      ? {
          connected: true,
          username: ghConn.github_username,
          avatar_url: ghConn.github_avatar_url,
          scopes: ghConn.scopes,
          permissions: safeJsonParse(ghConn.permissions, {}),
          token_type: ghConn.token_type,
          connected_at: ghConn.connected_at,
        }
      : { connected: false },
    unlockedFeatures: featureState.unlockedSlugs,
    features: featureState.features,
  };
}

export async function requireAuth(request, env, options = { verifyCsrf: true }) {
  const ctx = await getAuthContext(request, env, options);
  if (!ctx) {
    throw new AppError(401, 'UNAUTHORIZED', 'Authentication is required. Please log in.');
  }
  return ctx;
}

export async function requireAdmin(request, env) {
  const ctx = await requireAuth(request, env, { verifyCsrf: true });
  if (ctx.user.role !== 'admin') {
    throw new AppError(403, 'ADMIN_REQUIRED', 'Administrator privileges are required for this action.');
  }
  return ctx;
}

export function hasFeature(authCtx, slug) {
  return authCtx.user.role === 'admin' || authCtx.unlockedFeatures.includes(slug);
}

function safeJsonParse(str, fallback) {
  try {
    return str ? JSON.parse(str) : fallback;
  } catch {
    return fallback;
  }
}
