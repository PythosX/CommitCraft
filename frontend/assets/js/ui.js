/**
 * Shared UI helpers: XSS-safe escaping, toasts, formatters, and status badges.
 */

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function showToast(message, type = 'info', durationMs = 4200) {
  let container = document.getElementById('cc-toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'cc-toast-container';
    container.className = 'toast-container';
    document.body.appendChild(container);
  }
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transition = 'opacity 0.2s ease';
    setTimeout(() => toast.remove(), 220);
  }, durationMs);
}

export function formatBytes(bytes) {
  const num = Number(bytes || 0);
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatRemainingTime(isoUtc) {
  const target = new Date(isoUtc).getTime();
  if (Number.isNaN(target)) return 'Invalid time';
  const diff = target - Date.now();
  if (diff <= 0) return 'Due now';
  const mins = Math.floor(diff / 60000);
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}d ${hours % 24}h`;
  if (hours > 0) return `${hours}h ${mins % 60}m`;
  return `${Math.max(1, mins)}m`;
}

export function statusBadge(status) {
  const map = {
    Published: 'badge-success',
    Scheduled: 'badge-accent',
    Processing: 'badge-violet',
    Paused: 'badge-warning',
    Failed: 'badge-danger',
    Cancelled: 'badge',
    Draft: 'badge',
  };
  const cls = map[status] || 'badge';
  return `<span class="badge ${cls}">${escapeHtml(status)}</span>`;
}
