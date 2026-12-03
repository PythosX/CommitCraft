/**
 * Commit Manager routes: Single commit, File-wise commits, Folder-wise commits, Custom commit groups,
 * factual commit message suggestions, preview, and immediate or scheduled execution.
 */
import { AppError, isValidTimezone, json, parseJsonBody, sanitizeRelativePath } from '../utils/http.js';
import { randomId } from '../utils/crypto.js';
import { requireAuth } from '../auth/session.js';
import { acquireAndRunJob } from '../scheduler/engine.js';

function buildSuggestedMessage(strategy, files, folderName = '') {
  if (files.length === 1) {
    return `Update ${files[0].file_path}`;
  }
  if (strategy === 'folder_wise') {
    const label = folderName === '.' ? 'root directory' : folderName;
    return `Update ${label} (${files.length} files)`;
  }
  const exts = Array.from(new Set(files.map((f) => f.file_name.split('.').pop()).filter(Boolean))).slice(0, 3);
  return `Publish ${files.length} project files${exts.length ? ` (${exts.join(', ')})` : ''}`;
}

export async function handleCommitRoutes(request, env, path, method) {
  if (path === '/api/commits/preview' && method === 'POST') {
    const ctx = await requireAuth(request, env);
    const body = await parseJsonBody(request);
    const projectId = String(body.project_id || '');
    const strategy = String(body.strategy || 'single'); // single | file_wise | folder_wise | custom

    const filesRes = await env.DB.prepare(
      'SELECT id, file_name, file_path, file_size FROM uploaded_files WHERE project_id = ?1 AND user_id = ?2 AND storage_deleted = 0 ORDER BY file_path ASC'
    )
      .bind(projectId, ctx.user.id)
      .all();
    const files = filesRes.results || [];
    if (files.length === 0) throw new AppError(404, 'NO_FILES', 'No available files found in this project.');

    const fileMap = new Map(files.map((f) => [f.id, f]));
    const selectedFiles = Array.isArray(body.file_ids) && body.file_ids.length > 0
      ? body.file_ids.map((id) => fileMap.get(String(id))).filter(Boolean)
      : files;

    if (selectedFiles.length === 0) throw new AppError(400, 'NO_SELECTED_FILES', 'Select at least one file.');

    let commits = [];
    if (strategy === 'single') {
      commits = [
        {
          group_key: 'single',
          commit_message: body.commit_message || buildSuggestedMessage('single', selectedFiles),
          commit_description: body.commit_description || `Includes: ${selectedFiles.map((f) => f.file_path).slice(0, 10).join(', ')}`,
          files: selectedFiles,
        },
      ];
    } else if (strategy === 'file_wise') {
      commits = selectedFiles.map((f) => ({
        group_key: f.id,
        commit_message: `Add ${f.file_path}`,
        commit_description: `File size: ${f.file_size} bytes`,
        files: [f],
      }));
    } else if (strategy === 'folder_wise') {
      const folderMap = new Map();
      for (const f of selectedFiles) {
        const parts = f.file_path.split('/');
        const folder = parts.length > 1 ? parts.slice(0, -1).join('/') : '.';
        if (!folderMap.has(folder)) folderMap.set(folder, []);
        folderMap.get(folder).push(f);
      }
      commits = Array.from(folderMap.entries()).map(([folder, groupFiles]) => ({
        group_key: folder,
        commit_message: buildSuggestedMessage('folder_wise', groupFiles, folder),
        commit_description: `Files: ${groupFiles.map((f) => f.file_name).join(', ')}`,
        files: groupFiles,
      }));
    } else if (strategy === 'custom') {
      const groups = Array.isArray(body.groups) ? body.groups : [];
      if (groups.length === 0) throw new AppError(400, 'CUSTOM_GROUPS_REQUIRED', 'Custom commit strategy requires at least one commit group.');
      commits = groups.map((g, idx) => {
        const groupFiles = (g.file_ids || []).map((id) => fileMap.get(String(id))).filter(Boolean);
        if (groupFiles.length === 0) {
          throw new AppError(400, 'EMPTY_COMMIT_GROUP', `Commit group #${idx + 1} has no valid files.`);
        }
        return {
          group_key: `custom_${idx + 1}`,
          commit_message: String(g.commit_message || buildSuggestedMessage('single', groupFiles)).trim(),
          commit_description: String(g.commit_description || '').trim(),
          files: groupFiles,
        };
      });
    } else {
      throw new AppError(400, 'INVALID_STRATEGY', 'Commit strategy must be single, file_wise, folder_wise, or custom.');
    }

    return json({ ok: true, strategy, totalCommits: commits.length, commits }, 200, request, env);
  }

  if (path === '/api/commits/execute' && method === 'POST') {
    const ctx = await requireAuth(request, env);
    const body = await parseJsonBody(request);
    const repositoryId = String(body.repository_id || '');
    const branchName = String(body.branch_name || 'main').trim();
    const publishImmediately = body.publish_now !== false;
    const commits = Array.isArray(body.commits) ? body.commits : [];

    if (commits.length === 0) throw new AppError(400, 'NO_COMMITS', 'At least one commit group is required.');

    const repo = await env.DB.prepare('SELECT id, default_branch FROM repositories WHERE id = ?1 AND user_id = ?2')
      .bind(repositoryId, ctx.user.id)
      .first();
    if (!repo) throw new AppError(404, 'REPOSITORY_NOT_FOUND', 'Repository not found.');

    const results = [];
    for (const c of commits) {
      const fileIds = Array.isArray(c.file_ids) ? c.file_ids : [];
      if (fileIds.length === 0) throw new AppError(400, 'EMPTY_COMMIT_GROUP', 'Each commit must include at least one file.');

      const commitMessage = String(c.commit_message || '').trim();
      if (!commitMessage) throw new AppError(400, 'COMMIT_MESSAGE_REQUIRED', 'Every commit requires a commit message.');

      const placeholders = fileIds.map((_, i) => `?${i + 2}`).join(',');
      const filesRes = await env.DB.prepare(
        `SELECT id, file_path FROM uploaded_files WHERE user_id = ?1 AND id IN (${placeholders}) AND storage_deleted = 0`
      )
        .bind(ctx.user.id, ...fileIds)
        .all();
      const foundFiles = filesRes.results || [];
      if (foundFiles.length !== fileIds.length) {
        throw new AppError(404, 'FILE_NOT_FOUND', 'One or more files in the commit are missing or expired.');
      }

      const timezone = String(c.timezone || ctx.user.default_timezone || 'Asia/Kolkata');
      if (!isValidTimezone(timezone)) throw new AppError(400, 'INVALID_TIMEZONE', 'Invalid timezone.');

      const scheduledAt = publishImmediately
        ? new Date().toISOString()
        : new Date(c.scheduled_at_utc || Date.now()).toISOString();

      const jobId = randomId('job');
      const isSingle = foundFiles.length === 1;
      const bundle = foundFiles.map((f) => ({ file_id: f.id, target_path: sanitizeRelativePath(f.file_path) }));

      await env.DB.prepare(
        `INSERT INTO scheduled_jobs (
           id, user_id, repository_id, branch_name, file_id, job_type,
           scheduled_at_utc, timezone, status, commit_message, commit_description,
           target_path, bundle_files_json, idempotency_key
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'Scheduled', ?9, ?10, ?11, ?12, ?13)`
      )
        .bind(
          jobId,
          ctx.user.id,
          repo.id,
          branchName || repo.default_branch,
          isSingle ? foundFiles[0].id : null,
          isSingle ? 'single_file' : 'commit_bundle',
          scheduledAt,
          timezone,
          commitMessage,
          String(c.commit_description || '').trim(),
          isSingle ? foundFiles[0].file_path : `${foundFiles.length} files`,
          isSingle ? null : JSON.stringify(bundle),
          randomId('idem')
        )
        .run();

      if (publishImmediately) {
        const execOutcome = await acquireAndRunJob(env, jobId);
        results.push({ jobId, commitMessage, ...execOutcome });
      } else {
        results.push({ jobId, commitMessage, status: 'Scheduled', scheduledAt });
      }
    }

    return json({ ok: true, results }, 201, request, env);
  }

  return null;
}
