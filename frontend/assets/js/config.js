/**
 * CommitCraft frontend runtime configuration.
 * Automatically targets api.commitcraft.in in production and localhost:8787 during local development.
 */
export function getApiBaseUrl() {
  if (typeof window !== 'undefined') {
    if (window.__COMMITCRAFT_API__) return window.__COMMITCRAFT_API__.replace(/\/$/, '');
    const saved = window.localStorage.getItem('cc_api_base');
    if (saved) return saved.replace(/\/$/, '');
    const host = window.location.hostname;
    if (host === 'localhost' || host === '127.0.0.1') {
      return 'http://127.0.0.1:8787';
    }
  }
  return 'https://api.commitcraft.in';
}

export const SITE_DOMAIN = 'https://commitcraft.in';
export const DEFAULT_TIMEZONE = 'Asia/Kolkata';
