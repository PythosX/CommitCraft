/**
 * Smart File Scheduler, Job Management, and Dashboard Summary routes.
 */
import { AppError, isValidTimezone, json, parseJsonBody, sanitizeRelativePath } from '../utils/http.js';
import { randomId } from '../utils/crypto.js';
import { hasFeature, requireAuth } from '../auth/session.js';
import { getBranchHeadSha, getDecryptedGithubToken } from '../github/client.js';
import { acquireAndRunJob } from './engine.js';

async function getFreeJobLimit(env) {
  const row = await env.DB.prepare("SELECT value FROM system_config WHERE key = 'free_max_pending_jobs'").first();
  return row ? Number(row.value) : Number(env.MAX_SCHEDULED_JOBS_FREE || 10);
}

export async function handleSchedulerRoutes(request, env, path, method) {
  if (path === '/api/dashboard/summary' && method === 'GET') {
    const ctx = await requireAuth(request, env, { verifyCsrf: false });

    const [repoStats, jobStats, fileStats, upcomingJobs, recentLogs, repos] = await Promise.all([
      env.DB.prepare('SELECT COUNT(*) as total, SUM(CASE WHEN is_selected = 1 THEN 1 ELSE 0 END) as selected FROM repositories WHERE user_id = ?1')
        .bind(ctx.user.id)
        .first(),
      env.DB.prepare(
        `SELECT
           SUM(CASE WHEN status = 'Published' THEN 1 ELSE 0 END) as published_commits,
           SUM(CASE WHEN status IN ('Scheduled', 'Processing', 'Paused') THEN 1 ELSE 0 END) as pending_jobs,
           SUM(CASE WHEN status = 'Failed' THEN 1 ELSE 0 END) as failed_jobs
         FROM scheduled_jobs WHERE user_id = ?1`
      )
        .bind(ctx.user.id)
        .first(),
      env.DB.prepare(
        `SELECT COUNT(*) as published_files
         FROM scheduled_jobs WHERE user_id = ?1 AND status = 'Published'`
      )
        .bind(ctx.user.id)
        .first(),
      env.DB.prepare(
        `SELECT j.id, j.target_path, j.branch_name, j.scheduled_at_utc, j.timezone, j.status, j.commit_message, j.job_type,
                r.full_name as repository_name
         FROM scheduled_jobs j
         JOIN repositories r ON r.id = j.repository_id
         WHERE j.user_id = ?1 AND j.status IN ('Scheduled', 'Paused')
         ORDER BY j.scheduled_at_utc ASC LIMIT 8`
      )
        .bind(ctx.user.id)
        .all(),
      env.DB.prepare(
        `SELECT l.id, l.job_id, l.status, l.message, l.commit_sha, l.created_at,
                j.target_path, j.resulting_commit_url, r.full_name as repository_name
         FROM publishing_logs l
         JOIN scheduled_jobs j ON j.id = l.job_id
         JOIN repositories r ON r.id = j.repository_id
         WHERE l.user_id = ?1
         ORDER BY l.created_at DESC LIMIT 10`
      )
        .bind(ctx.user.id)
        .all(),
      env.DB.prepare(
        `SELECT id, full_name, default_branch, is_private, is_selected
         FROM repositories WHERE user_id = ?1 AND is_selected = 1 ORDER BY full_name ASC LIMIT 8`
      )
        .bind(ctx.user.id)
        .all(),
    ]);

    return json(
      {
        ok: true,
        metrics: {
          connected_repositories: Number(repoStats?.selected || 0),
          total_repositories: Number(repoStats?.total || 0),
          total_files_published: Number(fileStats?.published_files || 0),
          total_successful_commits: Number(jobStats?.published_commits || 0),
          pending_scheduled_jobs: Number(jobStats?.pending_jobs || 0),
          failed_publishing_jobs: Number(jobStats?.failed_jobs || 0),
        },
        upcomingJobs: upcomingJobs.results || [],
        recentActivity: recentLogs.results || [],
        repositories: repos.results || [],
        github: ctx.github,
        unlockedFeatures: ctx.unlockedFeatures,
      },
      200,
      request,
      env
    );
  }

  // Schedule a project (either immediate bundle or independent per-file schedule)
  const scheduleProjectMatch = path.match(/^\/api\/scheduler\/projects\/([^/]+)\/schedule$/);
  if (scheduleProjectMatch && method === 'POST') {
    const ctx = await requireAuth(request, env);
    const projectId = scheduleProjectMatch[1];
    const body = await parseJsonBody(request);

    const project = await env.DB.prepare('SELECT id, project_name FROM upload_projects WHERE id = ?1 AND user_id = ?2')
      .bind(projectId, ctx.user.id)
      .first();
    if (!project) {
      throw new AppError(404, 'PROJECT_NOT_FOUND', 'Upload project not found.');
    }

    const repositoryId = String(body.repository_id || '');
    const branchName = String(body.branch_name || 'main').trim();
    const mode = body.mode === 'immediate' ? 'immediate' : 'independent';
    const captureBranchSnapshot = body.lock_branch_sha !== false;

    const repo = await env.DB.prepare(
      'SELECT id, owner, repository_name, full_name, default_branch FROM repositories WHERE id = ?1 AND user_id = ?2'
    )
      .bind(repositoryId, ctx.user.id)
      .first();
    if (!repo) {
      throw new AppError(404, 'REPOSITORY_NOT_FOUND', 'Selected repository not found.');
    }

    let expectedBranchSha = null;
    if (captureBranchSnapshot) {
      const { accessToken } = await getDecryptedGithubToken(env, ctx.user.id);
      const head = await getBranchHeadSha(accessToken, repo.owner, repo.repository_name, branchName || repo.default_branch);
      expectedBranchSha = head.sha;
    }

    const projectFilesRes = await env.DB.prepare(
      'SELECT id, file_name, file_path, storage_deleted FROM uploaded_files WHERE project_id = ?1 AND user_id = ?2'
    )
      .bind(projectId, ctx.user.id)
      .all();
    const projectFileMap = new Map((projectFilesRes.results || []).map((f) => [f.id, f]));

    if (mode === 'immediate') {
      const targetFiles = (projectFilesRes.results || []).filter((f) => !f.storage_deleted);
      if (targetFiles.length === 0) {
        throw new AppError(400, 'NO_FILES', 'No available files to publish.');
      }
      const commitMessage = String(body.commit_message || `Publish ${project.project_name}`).trim();
      const commitDescription = String(body.commit_description || '').trim();
      if (!commitMessage) {
        throw new AppError(400, 'COMMIT_MESSAGE_REQUIRED', 'Commit message is required.');
      }

      const jobId = randomId('job');
      const nowIso = new Date().toISOString();
      const bundle = targetFiles.map((f) => ({ file_id: f.id, target_path: f.file_path }));

      await env.DB.prepare(
        `INSERT INTO scheduled_jobs (
           id, user_id, repository_id, branch_name, file_id, job_type,
           scheduled_at_utc, timezone, status, commit_message, commit_description,
           target_path, bundle_files_json, expected_branch_sha, idempotency_key
         ) VALUES (?1, ?2, ?3, ?4, NULL, 'commit_bundle', ?5, ?6, 'Scheduled', ?7, ?8, ?9, ?10, ?11, ?12)`
      )
        .bind(
          jobId,
          ctx.user.id,
          repo.id,
          branchName || repo.default_branch,
          nowIso,
          ctx.user.default_timezone || 'Asia/Kolkata',
          commitMessage,
          commitDescription,
          `${targetFiles.length} files (${project.project_name})`,
          JSON.stringify(bundle),
          expectedBranchSha,
          randomId('idem')
        )
        .run();

      const execResult = await acquireAndRunJob(env, jobId);
      await env.DB.prepare("UPDATE upload_projects SET upload_status = 'completed' WHERE id = ?1").bind(projectId).run();

      return json({ ok: true, mode: 'immediate', jobId, execution: execResult }, 201, request, env);
    }

    // Independent per-file scheduling
    const items = Array.isArray(body.items) ? body.items : [];
    if (items.length === 0) {
      throw new AppError(400, 'NO_SCHEDULE_ITEMS', 'Provide at least one file schedule item.');
    }

    // Enforce free pending job limit unless user unlocked bulk_scheduling
    if (!hasFeature(ctx, 'bulk_scheduling')) {
      const freeLimit = await getFreeJobLimit(env);
      const currentPending = await env.DB.prepare(
        "SELECT COUNT(*) as cnt FROM scheduled_jobs WHERE user_id = ?1 AND status IN ('Scheduled', 'Paused', 'Processing')"
      )
        .bind(ctx.user.id)
        .first();
      if (Number(currentPending?.cnt || 0) + items.length > freeLimit) {
        throw new AppError(
          403,
          'FEATURE_UNLOCK_REQUIRED',
          `Free accounts can maintain up to ${freeLimit} pending scheduled jobs. Redeem a Bulk Smart File Scheduler access code to schedule unlimited files.`,
          { requiredFeature: 'bulk_scheduling', freeLimit }
        );
      }
    }

    const createdJobs = [];
    for (const item of items) {
      const fileRow = projectFileMap.get(String(item.file_id || ''));
      if (!fileRow || fileRow.storage_deleted) {
        throw new AppError(404, 'FILE_NOT_FOUND', `File ${item.file_id} not found in project.`);
      }
      const scheduledAt = new Date(item.scheduled_at_utc);
      if (Number.isNaN(scheduledAt.getTime())) {
        throw new AppError(400, 'INVALID_SCHEDULE_TIME', `Invalid scheduled timestamp for ${fileRow.file_path}.`);
      }
      const timezone = String(item.timezone || ctx.user.default_timezone || 'Asia/Kolkata');
      if (!isValidTimezone(timezone)) {
        throw new AppError(400, 'INVALID_TIMEZONE', `Invalid timezone "${timezone}" for ${fileRow.file_path}.`);
      }
      const commitMessage = String(item.commit_message || `Add ${fileRow.file_path}`).trim();
      if (!commitMessage) {
        throw new AppError(400, 'COMMIT_MESSAGE_REQUIRED', `Commit message is required for ${fileRow.file_path}.`);
      }
      const targetPath = item.target_path ? sanitizeRelativePath(item.target_path) : fileRow.file_path;
      const jobId = randomId('job');

      // Note: When multiple files are scheduled sequentially for the same branch, only the first job
      // locks expectedBranchSha if requested; subsequent independent jobs check current branch tip on execution
      // OR user can track conflicts explicitly. Let's preserve expectedBranchSha only if single job or explicitly provided.
      await env.DB.prepare(
        `INSERT INTO scheduled_jobs (
           id, user_id, repository_id, branch_name, file_id, job_type,
           scheduled_at_utc, timezone, status, commit_message, commit_description,
           target_path, expected_branch_sha, idempotency_key
         ) VALUES (?1, ?2, ?3, ?4, ?5, 'single_file', ?6, ?7, 'Scheduled', ?8, ?9, ?10, ?11, ?12)`
      )
        .bind(
          jobId,
          ctx.user.id,
          repo.id,
          branchName || repo.default_branch,
          fileRow.id,
          scheduledAt.toISOString(),
          timezone,
          commitMessage,
          String(item.commit_description || '').trim(),
          targetPath,
          items.length === 1 ? expectedBranchSha : null,
          randomId('idem')
        )
        .run();

      await env.DB.prepare(
        `INSERT INTO publishing_logs (id, job_id, user_id, status, message, details_json)
         VALUES (?1, ?2, ?3, 'Scheduled', ?4, ?5)`
      )
        .bind(
          randomId('log'),
          jobId,
          ctx.user.id,
          `Scheduled "${targetPath}" for ${scheduledAt.toISOString()} (${timezone})`,
          JSON.stringify({ branch: branchName || repo.default_branch })
        )
        .run();

      createdJobs.push({
        id: jobId,
        file_id: fileRow.id,
        target_path: targetPath,
        scheduled_at_utc: scheduledAt.toISOString(),
        timezone,
        status: 'Scheduled',
        commit_message: commitMessage,
      });
    }

    await env.DB.prepare("UPDATE upload_projects SET upload_status = 'scheduled', repository_id = ?1 WHERE id = ?2")
      .bind(repo.id, projectId)
      .run();

    return json({ ok: true, mode: 'independent', jobs: createdJobs }, 201, request, env);
  }

  if (path === '/api/jobs' && method === 'GET') {
    const ctx = await requireAuth(request, env, { verifyCsrf: false });
    const url = new URL(request.url);
    const status = url.searchParams.get('status');
    const repoId = url.searchParams.get('repository_id');
    const jobType = url.searchParams.get('job_type');

    const conditions = ['j.user_id = ?1'];
    const params = [ctx.user.id];

    if (status && status !== 'all') {
      params.push(status);
      conditions.push(`j.status = ?${params.length}`);
    }
    if (repoId) {
      params.push(repoId);
      conditions.push(`j.repository_id = ?${params.length}`);
    }
    if (jobType) {
      params.push(jobType);
      conditions.push(`j.job_type = ?${params.length}`);
    }

    const rows = await env.DB.prepare(
      `SELECT j.*, r.full_name as repository_name, r.owner, r.repository_name as repo_short_name
       FROM scheduled_jobs j
       JOIN repositories r ON r.id = j.repository_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY j.scheduled_at_utc ASC
       LIMIT 200`
    )
      .bind(...params)
      .all();

    return json({ ok: true, jobs: rows.results || [] }, 200, request, env);
  }

  const jobMatch = path.match(/^\/api\/jobs\/([^/]+)$/);
  if (jobMatch && method === 'GET') {
    const ctx = await requireAuth(request, env, { verifyCsrf: false });
    const job = await env.DB.prepare(
      `SELECT j.*, r.full_name as repository_name
       FROM scheduled_jobs j
       JOIN repositories r ON r.id = j.repository_id
       WHERE j.id = ?1 AND j.user_id = ?2`
    )
      .bind(jobMatch[1], ctx.user.id)
      .first();
    if (!job) throw new AppError(404, 'JOB_NOT_FOUND', 'Scheduled job not found.');

    const logs = await env.DB.prepare(
      'SELECT id, status, message, commit_sha, details_json, created_at FROM publishing_logs WHERE job_id = ?1 ORDER BY created_at ASC'
    )
      .bind(job.id)
      .all();

    return json({ ok: true, job, logs: logs.results || [] }, 200, request, env);
  }

  if (jobMatch && method === 'PATCH') {
    const ctx = await requireAuth(request, env);
    const job = await env.DB.prepare('SELECT * FROM scheduled_jobs WHERE id = ?1 AND user_id = ?2')
      .bind(jobMatch[1], ctx.user.id)
      .first();
    if (!job) throw new AppError(404, 'JOB_NOT_FOUND', 'Scheduled job not found.');
    if (!['Draft', 'Scheduled', 'Paused'].includes(job.status)) {
      throw new AppError(409, 'JOB_LOCKED', `Jobs with status "${job.status}" cannot be edited.`);
    }

    const body = await parseJsonBody(request);
    const updates = [];
    const params = [];

    if (body.scheduled_at_utc !== undefined) {
      const dt = new Date(body.scheduled_at_utc);
      if (Number.isNaN(dt.getTime())) throw new AppError(400, 'INVALID_SCHEDULE_TIME', 'Invalid scheduled date/time.');
      params.push(dt.toISOString());
      updates.push(`scheduled_at_utc = ?${params.length}`);
    }
    if (body.timezone !== undefined) {
      if (!isValidTimezone(body.timezone)) throw new AppError(400, 'INVALID_TIMEZONE', 'Invalid timezone.');
      params.push(body.timezone);
      updates.push(`timezone = ?${params.length}`);
    }
    if (body.commit_message !== undefined) {
      const msg = String(body.commit_message || '').trim();
      if (!msg) throw new AppError(400, 'COMMIT_MESSAGE_REQUIRED', 'Commit message cannot be empty.');
      params.push(msg);
      updates.push(`commit_message = ?${params.length}`);
    }
    if (body.commit_description !== undefined) {
      params.push(String(body.commit_description || '').trim());
      updates.push(`commit_description = ?${params.length}`);
    }
    if (body.branch_name !== undefined) {
      const br = String(body.branch_name || '').trim();
      if (!br) throw new AppError(400, 'INVALID_BRANCH', 'Branch name cannot be empty.');
      params.push(br);
      updates.push(`branch_name = ?${params.length}`);
    }
    if (body.target_path !== undefined) {
      params.push(sanitizeRelativePath(body.target_path));
      updates.push(`target_path = ?${params.length}`);
    }

    if (updates.length === 0) throw new AppError(400, 'NO_CHANGES', 'No editable job fields provided.');

    updates.push("updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')");
    params.push(job.id);

    await env.DB.prepare(`UPDATE scheduled_jobs SET ${updates.join(', ')} WHERE id = ?${params.length}`)
      .bind(...params)
      .run();

    const updated = await env.DB.prepare('SELECT * FROM scheduled_jobs WHERE id = ?1').bind(job.id).first();
    return json({ ok: true, job: updated }, 200, request, env);
  }

  const jobActionMatch = path.match(/^\/api\/jobs\/([^/]+)\/(pause|resume|cancel|retry|logs)$/);
  if (jobActionMatch) {
    const [, jobId, action] = jobActionMatch;

    if (action === 'logs' && method === 'GET') {
      const ctx = await requireAuth(request, env, { verifyCsrf: false });
      const job = await env.DB.prepare('SELECT id, target_path, status, commit_message FROM scheduled_jobs WHERE id = ?1 AND user_id = ?2')
        .bind(jobId, ctx.user.id)
        .first();
      if (!job) throw new AppError(404, 'JOB_NOT_FOUND', 'Scheduled job not found.');
      const logs = await env.DB.prepare(
        'SELECT status, message, commit_sha, details_json, created_at FROM publishing_logs WHERE job_id = ?1 ORDER BY created_at ASC'
      )
        .bind(jobId)
        .all();

      const lines = [
        `CommitCraft Job Log — ${job.id}`,
        `Target: ${job.target_path || 'Bundle'} | Status: ${job.status}`,
        `Commit Message: ${job.commit_message}`,
        '------------------------------------------------------------',
        ...(logs.results || []).map(
          (l) => `[${l.created_at}] ${l.status}: ${l.message}${l.commit_sha ? ` (SHA: ${l.commit_sha})` : ''}`
        ),
      ];
      return new Response(lines.join('\n'), {
        status: 200,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': `attachment; filename="commitcraft-${jobId}.log"`,
        },
      });
    }

    if (method === 'POST') {
      const ctx = await requireAuth(request, env);
      const job = await env.DB.prepare('SELECT * FROM scheduled_jobs WHERE id = ?1 AND user_id = ?2')
        .bind(jobId, ctx.user.id)
        .first();
      if (!job) throw new AppError(404, 'JOB_NOT_FOUND', 'Scheduled job not found.');

      if (action === 'pause') {
        if (job.status !== 'Scheduled') {
          throw new AppError(409, 'INVALID_TRANSITION', 'Only Scheduled jobs can be paused.');
        }
        await env.DB.prepare("UPDATE scheduled_jobs SET status = 'Paused', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1")
          .bind(jobId)
          .run();
        return json({ ok: true, status: 'Paused' }, 200, request, env);
      }

      if (action === 'resume') {
        if (job.status !== 'Paused') {
          throw new AppError(409, 'INVALID_TRANSITION', 'Only Paused jobs can be resumed.');
        }
        await env.DB.prepare("UPDATE scheduled_jobs SET status = 'Scheduled', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1")
          .bind(jobId)
          .run();
        return json({ ok: true, status: 'Scheduled' }, 200, request, env);
      }

      if (action === 'cancel') {
        if (!['Draft', 'Scheduled', 'Paused', 'Failed'].includes(job.status)) {
          throw new AppError(409, 'INVALID_TRANSITION', `Cannot cancel job in "${job.status}" state.`);
        }
        await env.DB.prepare("UPDATE scheduled_jobs SET status = 'Cancelled', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1")
          .bind(jobId)
          .run();
        return json({ ok: true, status: 'Cancelled' }, 200, request, env);
      }

      if (action === 'retry') {
        if (job.status !== 'Failed') {
          throw new AppError(409, 'INVALID_TRANSITION', 'Only Failed jobs can be retried.');
        }
        const body = await parseJsonBody(request);
        let nextExpectedSha = job.expected_branch_sha;
        if (body.refresh_branch_sha) {
          const repo = await env.DB.prepare('SELECT owner, repository_name FROM repositories WHERE id = ?1').bind(job.repository_id).first();
          if (repo) {
            const { accessToken } = await getDecryptedGithubToken(env, ctx.user.id);
            const head = await getBranchHeadSha(accessToken, repo.owner, repo.repository_name, job.branch_name);
            nextExpectedSha = head.sha;
          }
        }
        const runNow = body.run_now === true;
        const nextScheduled = runNow ? new Date().toISOString() : job.scheduled_at_utc;

        await env.DB.prepare(
          `UPDATE scheduled_jobs
           SET status = 'Scheduled',
               retry_count = 0,
               next_retry_at = NULL,
               last_error = NULL,
               lock_token = NULL,
               lock_expires_at = NULL,
               expected_branch_sha = ?1,
               scheduled_at_utc = ?2,
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE id = ?3`
        )
          .bind(nextExpectedSha, nextScheduled, jobId)
          .run();

        if (runNow) {
          const execRes = await acquireAndRunJob(env, jobId);
          return json({ ok: true, retried: true, execution: execRes }, 200, request, env);
        }
        return json({ ok: true, status: 'Scheduled' }, 200, request, env);
      }
    }
  }

  return null;
}
