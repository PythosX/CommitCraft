/**
 * Centralized Fetch API client with cookie credentials, CSRF header injection, and structured errors.
 */
import { getApiBaseUrl } from './config.js';

let csrfTokenCache = null;

export function setCsrfToken(token) {
  if (token) {
    csrfTokenCache = token;
    try {
      sessionStorage.setItem('cc_csrf', token);
    } catch {}
  }
}

export function getCsrfToken() {
  if (csrfTokenCache) return csrfTokenCache;
  try {
    return sessionStorage.getItem('cc_csrf');
  } catch {
    return null;
  }
}

export class ApiError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export async function apiRequest(path, options = {}) {
  const base = getApiBaseUrl();
  const url = `${base}${path.startsWith('/') ? path : `/${path}`}`;
  const method = (options.method || 'GET').toUpperCase();
  const headers = new Headers(options.headers || {});

  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
  if (options.body && !isFormData && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const csrf = getCsrfToken();
    if (csrf) headers.set('X-CSRF-Token', csrf);
  }

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      credentials: 'include',
      body: options.body
        ? isFormData || typeof options.body === 'string'
          ? options.body
          : JSON.stringify(options.body)
        : undefined,
    });
  } catch (networkErr) {
    throw new ApiError(0, 'NETWORK_ERROR', 'Unable to reach CommitCraft API server. Check your connection or backend configuration.');
  }

  const contentType = response.headers.get('Content-Type') || '';
  if (contentType.includes('text/plain')) {
    const text = await response.text();
    if (!response.ok) throw new ApiError(response.status, 'API_ERROR', text || 'Request failed.');
    return text;
  }

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const errObj = data?.error || {};
    throw new ApiError(
      response.status,
      errObj.code || 'API_ERROR',
      errObj.message || `Request failed with status ${response.status}.`,
      errObj.details || null
    );
  }

  if (data?.csrfToken) {
    setCsrfToken(data.csrfToken);
  }

  return data;
}

export async function fetchAuthSession() {
  const data = await apiRequest('/api/auth/me', { method: 'GET' });
  if (data?.csrfToken) setCsrfToken(data.csrfToken);
  return data;
}
