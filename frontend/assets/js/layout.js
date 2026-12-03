/**
 * Shared layout injection for public marketing/doc pages and the authenticated SaaS workspace.
 */
import { apiRequest, fetchAuthSession } from './api.js';
import { escapeHtml, showToast } from './ui.js';

const LOGO_SVG = `
<svg viewBox="0 0 64 64" fill="none" aria-hidden="true">
  <defs>
    <linearGradient id="navLogoGrad" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#00D4FF"/>
      <stop offset="100%" stop-color="#8B5CF6"/>
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="16" fill="#11141D"/>
  <rect x="2" y="2" width="60" height="60" rx="14" stroke="url(#navLogoGrad)" stroke-width="3"/>
  <circle cx="20" cy="20" r="5" fill="#00D4FF"/>
  <circle cx="20" cy="44" r="5" fill="#8B5CF6"/>
  <circle cx="44" cy="32" r="6" fill="url(#navLogoGrad)"/>
  <path d="M20 25V39M24 22L39 30M24 42L39 34" stroke="#F5F7FA" stroke-width="3" stroke-linecap="round"/>
</svg>`;

export function renderPublicShell(activePath = '') {
  const headerMount = document.getElementById('site-header');
  const footerMount = document.getElementById('site-footer');

  if (headerMount) {
    const links = [
      { href: '/pages/features.html', label: 'Features' },
      { href: '/pages/how-it-works.html', label: 'How It Works' },
      { href: '/pages/pricing.html', label: 'Unlock Features' },
      { href: '/pages/docs.html', label: 'Docs' },
      { href: '/pages/faq.html', label: 'FAQ' },
      { href: '/pages/contact.html', label: 'Contact' },
    ];
    headerMount.className = 'site-header';
    headerMount.innerHTML = `
      <div class="container nav-inner">
        <a href="/index.html" class="brand">${LOGO_SVG}<span>CommitCraft</span></a>
        <nav class="nav-links" id="public-nav-links">
          ${links
            .map(
              (l) =>
                `<a href="${l.href}" class="${activePath === l.href ? 'active' : ''}">${l.label}</a>`
            )
            .join('')}
        </nav>
        <div class="nav-actions desktop-only">
          <a href="/pages/login.html" class="btn btn-ghost btn-sm">Sign In</a>
          <a href="/pages/register.html" class="btn btn-primary btn-sm">Start Building</a>
        </div>
        <button class="mobile-menu-btn" id="mobile-menu-toggle" aria-label="Toggle Menu">&#9776;</button>
      </div>
    `;
    const toggle = document.getElementById('mobile-menu-toggle');
    const nav = document.getElementById('public-nav-links');
    toggle?.addEventListener('click', () => nav?.classList.toggle('mobile-open'));
  }

  if (footerMount) {
    footerMount.className = 'site-footer';
    footerMount.innerHTML = `
      <div class="container">
        <div class="footer-grid">
          <div>
            <a href="/index.html" class="brand" style="margin-bottom:12px;">${LOGO_SVG}<span>CommitCraft</span></a>
            <p style="color:var(--text-muted);font-size:0.9rem;max-width:300px;">
              Your code. Your commits. Your schedule. Transparent GitHub publishing and genuine version timelines for developers.
            </p>
            <span class="badge badge-accent" style="margin-top:8px;">commitcraft.in</span>
          </div>
          <div class="footer-col">
            <h4>Platform</h4>
            <ul>
              <li><a href="/pages/features.html">Features</a></li>
              <li><a href="/pages/how-it-works.html">How It Works</a></li>
              <li><a href="/pages/pricing.html">Unlock Features</a></li>
              <li><a href="/app/dashboard.html">Workspace</a></li>
            </ul>
          </div>
          <div class="footer-col">
            <h4>Resources</h4>
            <ul>
              <li><a href="/pages/docs.html">Documentation</a></li>
              <li><a href="/pages/faq.html">FAQ</a></li>
              <li><a href="/pages/contact.html">Contact Support</a></li>
            </ul>
          </div>
          <div class="footer-col">
            <h4>Legal &amp; Trust</h4>
            <ul>
              <li><a href="/pages/privacy.html">Privacy Policy</a></li>
              <li><a href="/pages/terms.html">Terms of Service</a></li>
              <li><a href="/pages/login.html">Sign In</a></li>
            </ul>
          </div>
        </div>
        <div style="border-top:1px solid var(--border);padding-top:20px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:12px;color:var(--text-subtle);font-size:0.82rem;">
          <span>&copy; ${new Date().getFullYear()} CommitCraft (commitcraft.in). All rights reserved.</span>
          <span>No fake commits. No backdating. Genuine code publishing only.</span>
        </div>
      </div>
    `;
  }
}

export async function initAppShell(activePage, pageTitle = 'Dashboard') {
  let session;
  try {
    session = await fetchAuthSession();
  } catch (err) {
    showToast(err.message || 'Unable to verify session.', 'error');
    return null;
  }

  if (!session?.authenticated || !session?.user) {
    window.location.href = `/pages/login.html?redirect=${encodeURIComponent(window.location.pathname)}`;
    return null;
  }

  const user = session.user;
  const gh = session.github || { connected: false };

  const navItems = [
    { group: 'Workspace', items: [
      { id: 'dashboard', href: '/app/dashboard.html', label: 'Dashboard' },
      { id: 'upload', href: '/app/upload.html', label: 'Upload Center' },
      { id: 'scheduler', href: '/app/scheduler.html', label: 'Smart File Scheduler' },
      { id: 'timeline', href: '/app/timeline.html', label: 'Smart Timeline' },
      { id: 'commits', href: '/app/commits.html', label: 'Commit Manager' },
    ]},
    { group: 'Publishing & GitHub', items: [
      { id: 'repositories', href: '/app/repositories.html', label: 'My Repositories' },
      { id: 'jobs', href: '/app/jobs.html', label: 'Scheduled Jobs' },
      { id: 'history', href: '/app/history.html', label: 'Publishing History' },
    ]},
    { group: 'Account', items: [
      { id: 'unlock', href: '/app/unlock.html', label: 'Feature Unlock Center' },
      { id: 'settings', href: '/app/settings.html', label: 'Account Settings' },
      { id: 'support', href: '/app/support.html', label: 'Help & Support' },
    ]},
  ];

  if (user.role === 'admin') {
    navItems.push({
      group: 'Administration',
      items: [{ id: 'admin', href: '/app/admin.html', label: 'Admin Dashboard' }],
    });
  }

  const sidebar = document.getElementById('app-sidebar');
  if (sidebar) {
    sidebar.innerHTML = `
      <a href="/index.html" class="brand" style="padding:4px 8px;">${LOGO_SVG}<span>CommitCraft</span></a>
      <nav class="sidebar-nav">
        ${navItems
          .map(
            (g) => `
          <div class="sidebar-section-label">${g.group}</div>
          ${g.items
            .map(
              (item) => `
            <a href="${item.href}" class="sidebar-link ${activePage === item.id ? 'active' : ''}">${item.label}</a>`
            )
            .join('')}
        `
          )
          .join('')}
      </nav>
      <div style="margin-top:auto;padding:12px;border-top:1px solid var(--border);display:flex;flex-direction:column;gap:10px;">
        <div style="font-size:0.8rem;color:var(--text-muted);">
          ${
            gh.connected
              ? `<span class="badge badge-success">GitHub: @${escapeHtml(gh.username)}</span>`
              : `<a href="/app/repositories.html" class="badge badge-warning">Connect GitHub</a>`
          }
        </div>
        <button id="cc-logout-btn" class="btn btn-secondary btn-sm" style="width:100%;">Sign Out</button>
      </div>
    `;
  }

  const topbar = document.getElementById('app-topbar');
  if (topbar) {
    topbar.innerHTML = `
      <div style="display:flex;align-items:center;gap:12px;">
        <button id="app-drawer-toggle" class="mobile-menu-btn" aria-label="Open Navigation">&#9776;</button>
        <h1 style="font-size:1.08rem;margin:0;font-weight:600;">${escapeHtml(pageTitle)}</h1>
      </div>
      <div style="display:flex;align-items:center;gap:12px;">
        <span class="badge">${escapeHtml(user.default_timezone || 'Asia/Kolkata')}</span>
        <div style="display:flex;align-items:center;gap:8px;">
          ${
            user.avatar_url
              ? `<img src="${escapeHtml(user.avatar_url)}" alt="${escapeHtml(user.username)}" style="width:28px;height:28px;border-radius:999px;border:1px solid var(--border-strong);" />`
              : ''
          }
          <span style="font-size:0.88rem;font-weight:600;">${escapeHtml(user.display_name || user.username)}</span>
        </div>
      </div>
    `;

    document.getElementById('app-drawer-toggle')?.addEventListener('click', () => {
      sidebar?.classList.toggle('open');
    });
  }

  document.getElementById('cc-logout-btn')?.addEventListener('click', async () => {
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
    } catch {}
    window.location.href = '/pages/login.html';
  });

  return session;
}
