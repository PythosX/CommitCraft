/**
 * Real GitHub REST & Git Database API client.
 * Never fabricates commits, empty trees, or backdated timestamps.
 */
import { AppError } from '../utils/http.js';
import { decryptSecret, toBase64 } from '../utils/crypto.js';

const GITHUB_API_BASE = 'https://api.github.com';

export async function getDecryptedGithubToken(env, userId) {
  const conn = await env.DB.prepare(
    'SELECT encrypted_credentials, github_username FROM github_connections WHERE user_id = ?1'
  )
    .bind(userId)
    .first();

  if (!conn) {
    throw new AppError(400, 'GITHUB_NOT_CONNECTED', 'Please connect your GitHub account first.');
  }
  const secretKey = env.ENCRYPTION_KEY || env.SESSION_SECRET;
  const raw = await decryptSecret(conn.encrypted_credentials, secretKey);
  const parsed = JSON.parse(raw);
  if (!parsed?.access_token) {
    throw new AppError(401, 'GITHUB_TOKEN_MISSING', 'GitHub credentials could not be decrypted. Please reconnect GitHub.');
  }
  return { accessToken: parsed.access_token, githubUsername: conn.github_username };
}

export async function githubFetch(token, path, options = {}) {
  const url = path.startsWith('http') ? path : `${GITHUB_API_BASE}${path}`;
  const headers = new Headers(options.headers || {});
  headers.set('Accept', 'application/vnd.github+json');
  headers.set('User-Agent', 'CommitCraft-Platform/1.0 (+https://commitcraft.in)');
  headers.set('X-GitHub-Api-Version', '2022-11-28');
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body: options.body ? (typeof options.body === 'string' ? options.body : JSON.stringify(options.body)) : undefined,
  });

  const remaining = res.headers.get('X-RateLimit-Remaining');
  const resetAt = res.headers.get('X-RateLimit-Reset');

  let payload = null;
  const contentType = res.headers.get('Content-Type') || '';
  if (contentType.includes('application/json')) {
    payload = await res.json().catch(() => null);
  } else {
    const txt = await res.text().catch(() => '');
    payload = txt ? { message: txt } : null;
  }

  if (!res.ok) {
    const msg = payload?.message || `GitHub API error (${res.status})`;
    if (res.status === 401) {
      throw new AppError(401, 'GITHUB_UNAUTHORIZED', 'Your GitHub authorization expired or was revoked. Please reconnect your GitHub account.');
    }
    if (res.status === 403 && (remaining === '0' || /rate limit/i.test(msg))) {
      throw new AppError(429, 'GITHUB_RATE_LIMITED', 'GitHub API rate limit reached. Job will retry automatically after cooldown.', {
        resetAt: resetAt ? Number(resetAt) : null,
      });
    }
    if (res.status === 403) {
      throw new AppError(403, 'GITHUB_FORBIDDEN', `GitHub denied permission: ${msg}`);
    }
    if (res.status === 404) {
      throw new AppError(404, 'GITHUB_NOT_FOUND', `GitHub resource not found: ${msg}`);
    }
    if (res.status === 409 || res.status === 422) {
      throw new AppError(res.status, 'GITHUB_CONFLICT', msg, payload);
    }
    throw new AppError(502, 'GITHUB_API_ERROR', `GitHub API error: ${msg}`, { status: res.status });
  }

  return payload;
}

export async function revokeGithubGrantIfSupported(env, userId) {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return false;
  let token;
  try {
    ({ accessToken: token } = await getDecryptedGithubToken(env, userId));
  } catch {
    return false;
  }

  const basicAuth = btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`);
  const res = await fetch(`${GITHUB_API_BASE}/applications/${encodeURIComponent(env.GITHUB_CLIENT_ID)}/grant`, {
    method: 'DELETE',
    headers: {
      Authorization: `Basic ${basicAuth}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'CommitCraft-Platform/1.0',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ access_token: token }),
  });
  return res.ok || res.status === 404;
}

export async function listUserRepositories(token) {
  // Minimum-privilege listing: only repositories the authenticated token has access to
  const repos = await githubFetch(
    token,
    '/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member'
  );
  return (Array.isArray(repos) ? repos : []).map((r) => ({
    github_repository_id: String(r.id),
    owner: r.owner?.login || '',
    repository_name: r.name,
    full_name: r.full_name,
    default_branch: r.default_branch || 'main',
    is_private: r.private ? 1 : 0,
    permissions: r.permissions || { pull: true, push: false, admin: false },
  }));
}

export async function listRepositoryBranches(token, owner, repo) {
  const branches = await githubFetch(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=100`
  );
  return (Array.isArray(branches) ? branches : []).map((b) => ({
    name: b.name,
    sha: b.commit?.sha || '',
    protected: Boolean(b.protected),
  }));
}

export async function getBranchHeadSha(token, owner, repo, branch) {
  try {
    const ref = await githubFetch(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeURIComponent(branch)}`
    );
    return { emptyRepo: false, sha: ref?.object?.sha || null };
  } catch (err) {
    if (err instanceof AppError && err.code === 'GITHUB_CONFLICT' && /empty/i.test(err.message)) {
      return { emptyRepo: true, sha: null };
    }
    if (err instanceof AppError && err.code === 'GITHUB_NOT_FOUND') {
      // Check if repository itself is completely empty (0 commits)
      const repoInfo = await githubFetch(
        token,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
      );
      if (repoInfo.size === 0) {
        return { emptyRepo: true, sha: null };
      }
      throw new AppError(404, 'BRANCH_NOT_FOUND', `Branch "${branch}" does not exist in ${owner}/${repo}.`);
    }
    throw err;
  }
}

/**
 * Publish one or more real files to a GitHub branch using the Git Database API.
 * Detects branch conflicts if expectedBranchSha was recorded and the branch moved.
 * Refuses to create empty/no-op commits if the resulting tree is identical to HEAD.
 */
export async function publishFilesToBranch({
  token,
  owner,
  repo,
  branch,
  files, // [{ targetPath, bytes (Uint8Array) }]
  commitMessage,
  commitDescription = '',
  expectedBranchSha = null,
}) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new AppError(400, 'NO_FILES_TO_PUBLISH', 'At least one file is required to create a GitHub commit.');
  }

  // Verify push permission before publishing
  const repoMeta = await githubFetch(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
  );
  if (repoMeta.permissions && repoMeta.permissions.push === false) {
    throw new AppError(403, 'REPO_WRITE_DENIED', `You do not have write/push permission on ${owner}/${repo}.`);
  }

  const headState = await getBranchHeadSha(token, owner, repo, branch);
  const fullMessage = commitDescription ? `${commitMessage}\n\n${commitDescription}` : commitMessage;

  // Empty repository fallback: Contents API initializes the branch with the first file,
  // then remaining files (if any) can be committed via Git Database API.
  let parentSha = headState.sha;
  let remainingFiles = files;

  if (headState.emptyRepo) {
    const first = files[0];
    const created = await githubFetch(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${first.targetPath
        .split('/')
        .map(encodeURIComponent)
        .join('/')}`,
      {
        method: 'PUT',
        body: {
          message: files.length === 1 ? fullMessage : `Initialize ${first.targetPath}`,
          content: toBase64(first.bytes),
          branch,
        },
      }
    );
    parentSha = created?.commit?.sha;
    if (files.length === 1) {
      return {
        commitSha: parentSha,
        commitUrl: created?.commit?.html_url || `https://github.com/${owner}/${repo}/commit/${parentSha}`,
        treeSha: created?.commit?.tree?.sha || null,
        parentSha: null,
      };
    }
    remainingFiles = files.slice(1);
  } else if (expectedBranchSha && parentSha !== expectedBranchSha) {
    throw new AppError(
      409,
      'BRANCH_CONFLICT',
      `Branch "${branch}" changed on GitHub (expected ${expectedBranchSha.slice(0, 7)}, found ${parentSha.slice(0, 7)}). Resolve or review before retrying so newer commits are not overwritten.`,
      { expectedBranchSha, actualBranchSha: parentSha }
    );
  }

  const parentCommit = await githubFetch(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits/${parentSha}`
  );
  const baseTreeSha = parentCommit?.tree?.sha;
  if (!baseTreeSha) {
    throw new AppError(502, 'GITHUB_TREE_MISSING', 'Unable to resolve base tree SHA for target branch.');
  }

  // Create Git blobs for each real user-provided file
  const treeEntries = [];
  for (const file of remainingFiles) {
    const blob = await githubFetch(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs`,
      {
        method: 'POST',
        body: {
          content: toBase64(file.bytes),
          encoding: 'base64',
        },
      }
    );
    treeEntries.push({
      path: file.targetPath,
      mode: '100644',
      type: 'blob',
      sha: blob.sha,
    });
  }

  const newTree = await githubFetch(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees`,
    {
      method: 'POST',
      body: {
        base_tree: baseTreeSha,
        tree: treeEntries,
      },
    }
  );

  // Never create empty/no-op commits
  if (newTree.sha === baseTreeSha) {
    throw new AppError(
      409,
      'NO_ACTUAL_CHANGES',
      'Target repository branch already contains identical file contents. CommitCraft never creates empty commits.'
    );
  }

  // Create commit using real current timestamp (never backdated)
  const newCommit = await githubFetch(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits`,
    {
      method: 'POST',
      body: {
        message: fullMessage,
        tree: newTree.sha,
        parents: [parentSha],
      },
    }
  );

  try {
    await githubFetch(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs/heads/${encodeURIComponent(branch)}`,
      {
        method: 'PATCH',
        body: {
          sha: newCommit.sha,
          force: false,
        },
      }
    );
  } catch (err) {
    if (err instanceof AppError && err.code === 'GITHUB_CONFLICT') {
      throw new AppError(
        409,
        'BRANCH_CONFLICT',
        `Branch "${branch}" updated concurrently on GitHub while publishing. Please review and retry.`,
        err.details
      );
    }
    throw err;
  }

  return {
    commitSha: newCommit.sha,
    commitUrl: newCommit.html_url || `https://github.com/${owner}/${repo}/commit/${newCommit.sha}`,
    treeSha: newTree.sha,
    parentSha,
  };
}
