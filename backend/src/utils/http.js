/**
 * HTTP response, cookie, CORS, and input validation helpers.
 */

export class AppError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function getAllowedOrigins(env) {
  const origins = new Set(['https://commitcraft.in', 'https://www.commitcraft.in']);
  if (env.FRONTEND_ORIGIN) {
    for (const part of String(env.FRONTEND_ORIGIN).split(',')) {
      const trimmed = part.trim();
      if (trimmed) origins.add(trimmed);
    }
  }
  return origins;
}

export function isLocalOrigin(origin) {
  if (!origin) return false;
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}

export function buildCorsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const allowed = getAllowedOrigins(env);
  const allowDevLocal = env.APP_ENV !== 'production' || isLocalOrigin(env.FRONTEND_ORIGIN);
  const headers = new Headers();

  if (origin && (allowed.has(origin) || (allowDevLocal && isLocalOrigin(origin)))) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Credentials', 'true');
    headers.set('Vary', 'Origin');
  }

  headers.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-CSRF-Token, X-Admin-Bootstrap-Secret');
  headers.set('Access-Control-Max-Age', '86400');
  return headers;
}

export function withSecurityHeaders(headers) {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Cache-Control', 'no-store');
  return headers;
}

export function json(data, status = 200, request = null, env = {}, extraHeaders = {}) {
  const headers = request ? buildCorsHeaders(request, env) : new Headers();
  withSecurityHeaders(headers);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (Array.isArray(v)) {
      v.forEach((item) => headers.append(k, item));
    } else if (v !== undefined && v !== null) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(data), { status, headers });
}

export function errorJson(err, request = null, env = {}) {
  if (err instanceof AppError) {
    return json(
      {
        ok: false,
        error: {
          code: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
        },
      },
      err.status,
      request,
      env
    );
  }
  console.error('Unhandled API error:', err?.stack || err?.message || err);
  return json(
    {
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected server error occurred. Please try again.',
      },
    },
    500,
    request,
    env
  );
}

export async function parseJsonBody(request, maxBytes = 1024 * 1024) {
  const contentLength = Number(request.headers.get('Content-Length') || 0);
  if (contentLength > maxBytes) {
    throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request payload exceeds maximum allowed size.');
  }
  let text;
  try {
    text = await request.text();
  } catch {
    throw new AppError(400, 'INVALID_BODY', 'Unable to read request body.');
  }
  if (text.length > maxBytes) {
    throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request payload exceeds maximum allowed size.');
  }
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new AppError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }
}

export function parseCookies(request) {
  const raw = request.headers.get('Cookie') || '';
  const result = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) result[key] = decodeURIComponent(val);
  }
  return result;
}

export function serializeCookie(name, value, options = {}) {
  const segments = [`${name}=${encodeURIComponent(value)}`];
  segments.push(`Path=${options.path || '/'}`);
  if (options.maxAge !== undefined) segments.push(`Max-Age=${options.maxAge}`);
  if (options.httpOnly !== false) segments.push('HttpOnly');
  if (options.secure !== false) segments.push('Secure');
  segments.push(`SameSite=${options.sameSite || 'Lax'}`);
  if (options.domain) segments.push(`Domain=${options.domain}`);
  return segments.join('; ');
}

export function getCookiePolicy(request, env) {
  const url = new URL(request.url);
  const isHttps = url.protocol === 'https:';
  const apiHost = url.hostname;
  let frontendHost = '';
  try {
    frontendHost = new URL(env.FRONTEND_ORIGIN || 'https://commitcraft.in').hostname;
  } catch {
    frontendHost = 'commitcraft.in';
  }
  const isCrossSite = apiHost !== frontendHost;
  return {
    secure: isHttps,
    // When frontend is commitcraft.in and API is api.commitcraft.in, SameSite=Lax works if Domain=.commitcraft.in,
    // while SameSite=None; Secure works across preview domains as well.
    sameSite: isHttps && isCrossSite ? 'None' : 'Lax',
  };
}

export function sanitizeRelativePath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw new AppError(400, 'INVALID_PATH', 'File path must be a string.');
  }
  let normalized = rawPath.replace(/\\/g, '/').trim();
  // Strip leading slashes and ./ prefixes
  normalized = normalized.replace(/^\/+/, '').replace(/^\.\//, '');
  if (!normalized || normalized.length > 500) {
    throw new AppError(400, 'INVALID_PATH', 'File path is empty or exceeds 500 characters.');
  }
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) {
    throw new AppError(400, 'INVALID_PATH', 'File path cannot be empty.');
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || seg.includes('\0') || /[\x00-\x1f<>:"|?*]/.test(seg)) {
      throw new AppError(400, 'PATH_TRAVERSAL', `Unsafe or invalid path segment: "${seg}"`);
    }
  }
  // Never allow committing .git internals
  if (segments[0] === '.git' || segments.includes('.git')) {
    throw new AppError(400, 'FORBIDDEN_PATH', 'Files inside .git directories cannot be uploaded.');
  }
  return segments.join('/');
}

export function isValidTimezone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim()) && email.length <= 254;
}

export function getClientIp(request) {
  return (
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    '127.0.0.1'
  );
}
