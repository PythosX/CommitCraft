/**
 * GitHub OAuth authentication, connection management, repository sync, and branch verification.
 */
import { AppError, json, parseJsonBody } from '../utils/http.js';
import { encryptSecret, randomId, randomToken, sha256Hex } from '../utils/crypto.js';
import { createSession, getAuthContext, requireAuth } from '../auth/session.js';
import {
  getBranchHeadSha,
  getDecryptedGithubToken,
  githubFetch,
  listRepositoryBranches,
  listUserRepositories,
  revokeGithubGrantIfSupported,
} from './client.js';

export async function handleGithubRoutes(request, env, path, method) {
  if (path === '/api/auth/github/start' && method === 'GET') {
    if (!env.GITHUB_CLIENT_ID) {
      throw new AppError(
        503,
        'GITHUB_OAUTH_UNCONFIGURED',
        'GitHub OAuth is not configured yet. Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET in Cloudflare Worker secrets.'
      );
    }

    const url = new URL(request.url);
    const mode = url.searchParams.get('mode') === 'connect' ? 'connect' : 'login';
    const includePrivate = url.searchParams.get('private') === '1';
    const rawRedirect = url.searchParams.get('redirect') || '/app/dashboard';
    const safeRedirect = rawRedirect.startsWith('/') && !rawRedirect.startsWith('//') ? rawRedirect : '/app/dashboard';

    let userId = null;
    if (mode === 'connect') {
      const ctx = await requireAuth(request, env, { verifyCsrf: false });
      userId = ctx.user.id;
    } else {
      const ctx = await getAuthContext(request, env, { verifyCsrf: false });
      userId = ctx ? ctx.user.id : null;
    }

    const rawState = randomToken(32);
    const stateHash = await sha256Hex(rawState);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    await env.DB.prepare(
      `INSERT INTO oauth_states (state_hash, user_id, purpose, redirect_after, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5)`
    )
      .bind(stateHash, userId, mode, safeRedirect, expiresAt)
      .run();

    // Minimum necessary permissions: public_repo by default; repo only when user explicitly opts in to private repos
    const scopes = includePrivate ? 'read:user user:email repo' : 'read:user user:email public_repo';
    const callbackUrl = env.GITHUB_CALLBACK_URL || `${new URL(request.url).origin}/api/auth/github/callback`;

    const authorizeUrl = new URL('https://github.com/login/oauth/authorize');
    authorizeUrl.searchParams.set('client_id', env.GITHUB_CLIENT_ID);
    authorizeUrl.searchParams.set('redirect_uri', callbackUrl);
    authorizeUrl.searchParams.set('scope', scopes);
    authorizeUrl.searchParams.set('state', rawState);

    return json({ ok: true, authorizeUrl: authorizeUrl.toString(), scopes }, 200, request, env);
  }

  if (path === '/api/auth/github/callback' && method === 'GET') {
    const url = new URL(request.url);
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const ghError = url.searchParams.get('error');
    const frontendOrigin = env.FRONTEND_ORIGIN || 'https://commitcraft.in';

    if (ghError) {
      return Response.redirect(
        `${frontendOrigin}/pages/login.html?error=${encodeURIComponent(url.searchParams.get('error_description') || ghError)}`,
        302
      );
    }

    if (!code || !state) {
      return Response.redirect(`${frontendOrigin}/pages/login.html?error=${encodeURIComponent('Missing GitHub OAuth code or state.')}`, 302);
    }

    const stateHash = await sha256Hex(state);
    const stateRow = await env.DB.prepare(
      'SELECT state_hash, user_id, purpose, redirect_after, expires_at FROM oauth_states WHERE state_hash = ?1'
    )
      .bind(stateHash)
      .first();

    // Single-use state deletion
    await env.DB.prepare('DELETE FROM oauth_states WHERE state_hash = ?1').bind(stateHash).run();

    if (!stateRow || stateRow.expires_at <= new Date().toISOString()) {
      return Response.redirect(`${frontendOrigin}/pages/login.html?error=${encodeURIComponent('OAuth state expired or invalid. Please try again.')}`, 302);
    }

    if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
      return Response.redirect(`${frontendOrigin}/pages/login.html?error=${encodeURIComponent('Server GitHub credentials are not configured.')}`, 302);
    }

    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'CommitCraft-Platform/1.0',
      },
      body: JSON.stringify({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: env.GITHUB_CALLBACK_URL || `${url.origin}/api/auth/github/callback`,
      }),
    });

    const tokenData = await tokenRes.json().catch(() => null);
    if (!tokenRes.ok || !tokenData?.access_token) {
      return Response.redirect(
        `${frontendOrigin}/pages/login.html?error=${encodeURIComponent(tokenData?.error_description || 'GitHub token exchange failed.')}`,
        302
      );
    }

    const accessToken = tokenData.access_token;
    const scopes = tokenData.scope || '';
    const ghUser = await githubFetch(accessToken, '/user');

    let primaryEmail = ghUser.email || null;
    if (!primaryEmail) {
      try {
        const emails = await githubFetch(accessToken, '/user/emails');
        const verified = (emails || []).find((e) => e.primary && e.verified) || (emails || []).find((e) => e.verified);
        if (verified) primaryEmail = verified.email;
      } catch {
        // user:email may be omitted in restricted grants
      }
    }

    let targetUserId = stateRow.user_id;
    const githubUserId = String(ghUser.id);

    if (!targetUserId) {
      const byGh = await env.DB.prepare('SELECT id FROM users WHERE github_user_id = ?1').bind(githubUserId).first();
      if (byGh) {
        targetUserId = byGh.id;
      } else if (primaryEmail) {
        const byEmail = await env.DB.prepare('SELECT id FROM users WHERE email = ?1').bind(primaryEmail.toLowerCase()).first();
        if (byEmail) targetUserId = byEmail.id;
      }

      if (!targetUserId) {
        targetUserId = randomId('usr');
        await env.DB.prepare(
          `INSERT INTO users (id, github_user_id, username, email, display_name, avatar_url, role, default_timezone)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'user', ?7)`
        )
          .bind(
            targetUserId,
            githubUserId,
            ghUser.login,
            primaryEmail ? primaryEmail.toLowerCase() : null,
            ghUser.name || ghUser.login,
            ghUser.avatar_url || null,
            env.DEFAULT_TIMEZONE || 'Asia/Kolkata'
          )
          .run();
      } else {
        await env.DB.prepare(
          `UPDATE users SET github_user_id = ?1, avatar_url = COALESCE(avatar_url, ?2),
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?3`
        )
          .bind(githubUserId, ghUser.avatar_url || null, targetUserId)
          .run();
      }
    } else {
      // Check no other user owns this GitHub ID
      const conflict = await env.DB.prepare('SELECT id FROM users WHERE github_user_id = ?1 AND id != ?2')
        .bind(githubUserId, targetUserId)
        .first();
      if (conflict) {
        return Response.redirect(
          `${frontendOrigin}/app/repositories.html?error=${encodeURIComponent('This GitHub account is already linked to another CommitCraft user.')}`,
          302
        );
      }
      await env.DB.prepare(
        `UPDATE users SET github_user_id = ?1, avatar_url = COALESCE(avatar_url, ?2),
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?3`
      )
        .bind(githubUserId, ghUser.avatar_url || null, targetUserId)
        .run();
    }

    const secretKey = env.ENCRYPTION_KEY || env.SESSION_SECRET;
    const encrypted = await encryptSecret(
      JSON.stringify({ access_token: accessToken, token_type: tokenData.token_type || 'bearer' }),
      secretKey
    );

    const connId = randomId('gh');
    const permMeta = JSON.stringify({
      scopes: scopes.split(',').map((s) => s.trim()).filter(Boolean),
      private_repos_enabled: scopes.includes('repo'),
    });

    await env.DB.prepare(
      `INSERT INTO github_connections (id, user_id, encrypted_credentials, token_type, scopes, permissions, github_username, github_avatar_url)
       VALUES (?1, ?2, ?3, 'oauth', ?4, ?5, ?6, ?7)
       ON CONFLICT(user_id) DO UPDATE SET
         encrypted_credentials = excluded.encrypted_credentials,
         scopes = excluded.scopes,
         permissions = excluded.permissions,
         github_username = excluded.github_username,
         github_avatar_url = excluded.github_avatar_url,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
    )
      .bind(connId, targetUserId, encrypted, scopes, permMeta, ghUser.login, ghUser.avatar_url || null)
      .run();

    const session = await createSession(env.DB, targetUserId, request, env);
    const redirectUrl = `${frontendOrigin}${stateRow.redirect_after || '/app/dashboard.html'}`;

    return new Response(null, {
      status: 302,
      headers: {
        Location: redirectUrl,
        'Set-Cookie': session.cookieHeader,
        'Cache-Control': 'no-store',
      },
    });
  }

  if (path === '/api/github/disconnect' && method === 'POST') {
    const ctx = await requireAuth(request, env);
    const revoked = await revokeGithubGrantIfSupported(env, ctx.user.id).catch(() => false);
    await env.DB.prepare('DELETE FROM github_connections WHERE user_id = ?1').bind(ctx.user.id).run();
    await env.DB.prepare('DELETE FROM repositories WHERE user_id = ?1').bind(ctx.user.id).run();
    await env.DB.prepare('UPDATE users SET github_user_id = NULL WHERE id = ?1').bind(ctx.user.id).run();
    return json({ ok: true, revokedOnGithub: revoked }, 200, request, env);
  }

  if (path === '/api/github/repositories' && method === 'GET') {
    const ctx = await requireAuth(request, env, { verifyCsrf: false });
    const url = new URL(request.url);
    const sync = url.searchParams.get('sync') === '1';

    if (sync) {
      const { accessToken } = await getDecryptedGithubToken(env, ctx.user.id);
      const remoteRepos = await listUserRepositories(accessToken);

      for (const r of remoteRepos) {
        const repoId = randomId('repo');
        await env.DB.prepare(
          `INSERT INTO repositories (id, user_id, github_repository_id, owner, repository_name, full_name, default_branch, is_private, permissions_json, is_selected)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1)
           ON CONFLICT(user_id, github_repository_id) DO UPDATE SET
             owner = excluded.owner,
             repository_name = excluded.repository_name,
             full_name = excluded.full_name,
             default_branch = excluded.default_branch,
             is_private = excluded.is_private,
             permissions_json = excluded.permissions_json,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
        )
          .bind(
            repoId,
            ctx.user.id,
            r.github_repository_id,
            r.owner,
            r.repository_name,
            r.full_name,
            r.default_branch,
            r.is_private,
            JSON.stringify(r.permissions)
          )
          .run();
      }
    }

    const rows = await env.DB.prepare(
      `SELECT id, github_repository_id, owner, repository_name, full_name, default_branch, is_private, permissions_json, is_selected, updated_at
       FROM repositories WHERE user_id = ?1 ORDER BY is_selected DESC, full_name ASC`
    )
      .bind(ctx.user.id)
      .all();

    return json(
      {
        ok: true,
        repositories: (rows.results || []).map((r) => ({
          ...r,
          is_private: Number(r.is_private) === 1,
          is_selected: Number(r.is_selected) === 1,
          permissions: JSON.parse(r.permissions_json || '{}'),
        })),
      },
      200,
      request,
      env
    );
  }

  if (path === '/api/github/repositories/select' && method === 'POST') {
    const ctx = await requireAuth(request, env);
    const body = await parseJsonBody(request);
    const selectedIds = Array.isArray(body.selectedIds) ? body.selectedIds.map(String) : null;
    if (!selectedIds) {
      throw new AppError(400, 'INVALID_SELECTION', 'selectedIds array is required.');
    }

    const allRepos = await env.DB.prepare('SELECT id FROM repositories WHERE user_id = ?1')
      .bind(ctx.user.id)
      .all();
    const idSet = new Set(selectedIds);
    const stmts = (allRepos.results || []).map((r) =>
      env.DB.prepare('UPDATE repositories SET is_selected = ?1 WHERE id = ?2 AND user_id = ?3').bind(
        idSet.has(r.id) ? 1 : 0,
        r.id,
        ctx.user.id
      )
    );
    if (stmts.length > 0) {
      await env.DB.batch(stmts);
    }

    return json({ ok: true, selectedCount: idSet.size }, 200, request, env);
  }

  const branchMatch = path.match(/^\/api\/github\/repositories\/([^/]+)\/branches$/);
  if (branchMatch && method === 'GET') {
    const ctx = await requireAuth(request, env, { verifyCsrf: false });
    const repoId = branchMatch[1];
    const repo = await env.DB.prepare(
      'SELECT id, owner, repository_name, default_branch, permissions_json FROM repositories WHERE id = ?1 AND user_id = ?2'
    )
      .bind(repoId, ctx.user.id)
      .first();
    if (!repo) {
      throw new AppError(404, 'REPOSITORY_NOT_FOUND', 'Repository not found.');
    }
    const { accessToken } = await getDecryptedGithubToken(env, ctx.user.id);
    const branches = await listRepositoryBranches(accessToken, repo.owner, repo.repository_name);
    const headInfo = await getBranchHeadSha(accessToken, repo.owner, repo.repository_name, repo.default_branch).catch(
      () => ({ emptyRepo: false, sha: null })
    );

    return json(
      {
        ok: true,
        repository: repo,
        branches,
        emptyRepo: headInfo.emptyRepo,
        permissions: JSON.parse(repo.permissions_json || '{}'),
      },
      200,
      request,
      env
    );
  }

  return null;
}
