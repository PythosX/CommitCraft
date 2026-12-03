/**
 * Genuine line-by-line LCS diff engine for Smart Timeline code comparison.
 * Identifies added lines, removed lines, modified hunks, and verifies genuine changes exist.
 */

export function computeLineDiff(oldText, newText) {
  const oldLines = String(oldText ?? '').replace(/\r\n/g, '\n').split('\n');
  const newLines = String(newText ?? '').replace(/\r\n/g, '\n').split('\n');

  // Guard for very large files: fallback to prefix/suffix trim + bounded DP
  const maxMatrixCells = 400000;
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = oldLines.slice(prefix, oldLines.length - suffix);
  const bMid = newLines.slice(prefix, newLines.length - suffix);

  const ops = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'equal', oldLine: i + 1, newLine: i + 1, text: oldLines[i] });
  }

  if (aMid.length * bMid.length <= maxMatrixCells) {
    const m = aMid.length;
    const n = bMid.length;
    const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));

    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (aMid[i] === bMid[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        ops.push({ type: 'equal', oldLine: prefix + i + 1, newLine: prefix + j + 1, text: aMid[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'remove', oldLine: prefix + i + 1, newLine: null, text: aMid[i] });
        i++;
      } else {
        ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: bMid[j] });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: 'remove', oldLine: prefix + i + 1, newLine: null, text: aMid[i] });
      i++;
    }
    while (j < n) {
      ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: bMid[j] });
      j++;
    }
  } else {
    // Large-file safe fallback
    for (let i = 0; i < aMid.length; i++) {
      ops.push({ type: 'remove', oldLine: prefix + i + 1, newLine: null, text: aMid[i] });
    }
    for (let j = 0; j < bMid.length; j++) {
      ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: bMid[j] });
    }
  }

  for (let k = 0; k < suffix; k++) {
    const oldIdx = oldLines.length - suffix + k;
    const newIdx = newLines.length - suffix + k;
    ops.push({ type: 'equal', oldLine: oldIdx + 1, newLine: newIdx + 1, text: oldLines[oldIdx] });
  }

  let added = 0;
  let removed = 0;
  let unchanged = 0;
  let modifiedSections = 0;
  let inChangeBlock = false;

  for (const op of ops) {
    if (op.type === 'add') {
      added++;
      if (!inChangeBlock) {
        modifiedSections++;
        inChangeBlock = true;
      }
    } else if (op.type === 'remove') {
      removed++;
      if (!inChangeBlock) {
        modifiedSections++;
        inChangeBlock = true;
      }
    } else {
      unchanged++;
      inChangeBlock = false;
    }
  }

  return {
    hasChanges: added > 0 || removed > 0,
    stats: {
      added,
      removed,
      unchanged,
      modifiedSections,
      oldTotalLines: oldLines.length,
      newTotalLines: newLines.length,
    },
    hunks: ops,
  };
}
