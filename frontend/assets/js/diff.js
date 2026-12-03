/**
 * Client-side diff renderer for Smart Timeline visual comparison.
 */
import { escapeHtml } from './ui.js';

export function renderDiffViewer(container, diff) {
  if (!diff || !Array.isArray(diff.hunks)) {
    container.innerHTML = '<div class="alert">No diff data available.</div>';
    return;
  }

  const rowsHtml = diff.hunks
    .map((h) => {
      const cls = h.type === 'add' ? 'add' : h.type === 'remove' ? 'remove' : 'equal';
      const sign = h.type === 'add' ? '+' : h.type === 'remove' ? '-' : ' ';
      return `
        <div class="diff-row ${cls}">
          <div class="diff-ln">${h.oldLine ?? ''}</div>
          <div class="diff-ln">${h.newLine ?? ''}</div>
          <div class="diff-sign">${sign}</div>
          <div class="diff-code">${escapeHtml(h.text)}</div>
        </div>
      `;
    })
    .join('');

  container.innerHTML = `<div class="diff-viewer">${rowsHtml}</div>`;
}
