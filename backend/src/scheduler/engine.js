/**
 * Reliable Cron & Immediate Job Publishing Engine.
 * Acquires atomic D1 execution locks, prevents duplicate execution,
 * handles GitHub branch conflicts, rate limits, exponential backoff retries,
 * and cleans up expired storage artifacts.
 */
import { AppError } from '../utils/http.js';
import { randomId, randomToken } from '../utils/crypto.js';
import { getDecryptedGithubToken, publishFilesToBranch } from '../github/client.js';
import { storageGet, storageDelete } from '../storage/supabase.js';

const TRANSIENT_CODES = new Set(['GITHUB_RATE_LIMITED', 'GITHUB_API_ERROR']);

async function appendJobLog(db, jobId, userId, status, message, commitSha = null, details = {}) {
  await db
    .prepare(
      `INSERT INTO publishing_logs (id, job_id, user_id, status, message, commit_sha, details_json)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
    )
    .bind(randomId('log'), jobId, userId, status, message, commitSha, JSON.stringify(details))
    .run();
}

async function resolveJobFiles(env, job) {
  const filesToPublish = [];

  if (job.job_type === 'commit_bundle' && job.bundle_files_json) {
    const bundleItems = JSON.parse(job.bundle_files_json);
    for (const item of bundleItems) {
      const f = await env.DB.prepare(
        'SELECT id, file_path, storage_key, storage_deleted FROM uploaded_files WHERE id = ?1 AND user_id = ?2'
      )
        .bind(item.file_id, job.user_id)
        .first();
      if (!f || f.storage_deleted) {
        throw new AppError(410, 'FILE_UNAVAILABLE', `Uploaded file (${item.target_path || item.file_id}) is missing or expired.`);
      }
      const obj = await storageGet(env, f.storage_key);
      if (!obj) {
        throw new AppError(404, 'STORAGE_OBJECT_MISSING', `Storage object missing for ${item.target_path || f.file_path}.`);
      }
      const bytes = new Uint8Array(await obj.arrayBuffer());
      filesToPublish.push({ targetPath: item.target_path || f.file_path, bytes });
    }
  } else {
    if (!job.file_id) {
      throw new AppError(400, 'JOB_FILE_MISSING', 'Scheduled job has no linked file.');
    }
    const f = await env.DB.prepare(
      'SELECT id, file_path, storage_key, storage_deleted FROM uploaded_files WHERE id = ?1 AND user_id = ?2'
    )
      .bind(job.file_id, job.user_id)
      .first();
    if (!f || f.storage_deleted) {
      throw new AppError(410, 'FILE_UNAVAILABLE', 'Uploaded file is missing or expired from temporary storage.');
    }
    const obj = await storageGet(env, f.storage_key);
    if (!obj) {
      throw new AppError(404, 'STORAGE_OBJECT_MISSING', `Storage object missing for ${f.file_path}.`);
    }
    const bytes = new Uint8Array(await obj.arrayBuffer());
    filesToPublish.push({ targetPath: job.target_path || f.file_path, bytes });
  }

  return filesToPublish;
}

export async function processSingleLockedJob(env, lockedJob) {
  try {
    const repo = await env.DB.prepare(
      'SELECT id, owner, repository_name, full_name, default_branch FROM repositories WHERE id = ?1 AND user_id = ?2'
    )
      .bind(lockedJob.repository_id, lockedJob.user_id)
      .first();

    if (!repo) {
      throw new AppError(404, 'REPOSITORY_NOT_FOUND', 'Target repository is no longer connected.');
    }

    const { accessToken } = await getDecryptedGithubToken(env, lockedJob.user_id);
    const filesToPublish = await resolveJobFiles(env, lockedJob);

    const result = await publishFilesToBranch({
      token: accessToken,
      owner: repo.owner,
      repo: repo.repository_name,
      branch: lockedJob.branch_name || repo.default_branch,
      files: filesToPublish,
      commitMessage: lockedJob.commit_message,
      commitDescription: lockedJob.commit_description || '',
      expectedBranchSha: lockedJob.expected_branch_sha || null,
    });

    await env.DB.prepare(
      `UPDATE scheduled_jobs
       SET status = 'Published',
           resulting_commit_sha = ?1,
           resulting_commit_url = ?2,
           last_error = NULL,
           lock_token = NULL,
           lock_expires_at = NULL,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?3`
    )
      .bind(result.commitSha, result.commitUrl, lockedJob.id)
      .run();

    await appendJobLog(
      env.DB,
      lockedJob.id,
      lockedJob.user_id,
      'Published',
      `Published ${filesToPublish.length} file(s) to ${repo.full_name}@${lockedJob.branch_name}`,
      result.commitSha,
      { commitUrl: result.commitUrl, files: filesToPublish.map((f) => f.targetPath) }
    );

    return { ok: true, status: 'Published', commitSha: result.commitSha, commitUrl: result.commitUrl };
  } catch (err) {
    const code = err instanceof AppError ? err.code : 'EXECUTION_ERROR';
    const message = err?.message || 'Unexpected publishing failure.';
    const isTransient = TRANSIENT_CODES.has(code) || !(err instanceof AppError);
    const currentRetry = Number(lockedJob.retry_count || 0);
    const maxRetries = Number(lockedJob.max_retries ?? 3);

    if (isTransient && currentRetry < maxRetries) {
      const nextRetryCount = currentRetry + 1;
      let delaySeconds = Math.pow(2, nextRetryCount) * 60; // 2m, 4m, 8m
      if (code === 'GITHUB_RATE_LIMITED' && err.details?.resetAt) {
        const untilReset = err.details.resetAt - Math.floor(Date.now() / 1000) + 5;
        if (untilReset > 0) delaySeconds = Math.min(untilReset, 3600);
      }
      const nextRetryAt = new Date(Date.now() + delaySeconds * 1000).toISOString();

      await env.DB.prepare(
        `UPDATE scheduled_jobs
         SET status = 'Scheduled',
             retry_count = ?1,
             next_retry_at = ?2,
             last_error = ?3,
             lock_token = NULL,
             lock_expires_at = NULL,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?4`
      )
        .bind(nextRetryCount, nextRetryAt, `[${code}] ${message}`, lockedJob.id)
        .run();

      await appendJobLog(
        env.DB,
        lockedJob.id,
        lockedJob.user_id,
        'RetryScheduled',
        `Transient failure (${code}). Retry #${nextRetryCount} scheduled at ${nextRetryAt}: ${message}`,
        null,
        { code, nextRetryAt }
      );
      return { ok: false, status: 'RetryScheduled', error: message };
    }

    await env.DB.prepare(
      `UPDATE scheduled_jobs
       SET status = 'Failed',
           last_error = ?1,
           lock_token = NULL,
           lock_expires_at = NULL,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?2`
    )
      .bind(`[${code}] ${message}`, lockedJob.id)
      .run();

    await appendJobLog(env.DB, lockedJob.id, lockedJob.user_id, 'Failed', message, null, {
      code,
      details: err?.details || null,
    });

    return { ok: false, status: 'Failed', code, error: message };
  }
}

export async function acquireAndRunJob(env, jobId) {
  const nowIso = new Date().toISOString();
  const lockToken = randomToken(16);
  const lockExpiresAt = new Date(Date.now() + 120 * 1000).toISOString();

  const locked = await env.DB.prepare(
    `UPDATE scheduled_jobs
     SET status = 'Processing',
         lock_token = ?1,
         lock_expires_at = ?2,
         updated_at = ?3
     WHERE id = ?4
       AND status = 'Scheduled'
       AND (lock_token IS NULL OR lock_expires_at < ?3)
     RETURNING *`
  )
    .bind(lockToken, lockExpiresAt, nowIso, jobId)
    .first();

  if (!locked) {
    return { skipped: true, reason: 'Already locked or not in Scheduled state.' };
  }

  return processSingleLockedJob(env, locked);
}

export async function cleanupExpiredArtifacts(env) {
  const nowIso = new Date().toISOString();
  // Clean expired OAuth states
  await env.DB.prepare('DELETE FROM oauth_states WHERE expires_at < ?1').bind(nowIso).run();
  // Clean expired sessions
  await env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?1').bind(nowIso).run();

  // Retention cleanup for published or expired project R2 files that have NO pending/paused/failed jobs
  const retentionHoursPublished = Number(env.RETENTION_HOURS_PUBLISHED || 72);
  const cutoffIso = new Date(Date.now() - retentionHoursPublished * 3600 * 1000).toISOString();

  const candidates = await env.DB.prepare(
    `SELECT f.id, f.storage_key
     FROM uploaded_files f
     JOIN upload_projects p ON p.id = f.project_id
     WHERE f.storage_deleted = 0
       AND (
         (p.expires_at IS NOT NULL AND p.expires_at < ?1)
         OR (
           f.created_at < ?2
           AND EXISTS (SELECT 1 FROM scheduled_jobs j WHERE j.file_id = f.id AND j.status = 'Published')
         )
       )
       AND NOT EXISTS (
         SELECT 1 FROM scheduled_jobs j
         WHERE (j.file_id = f.id OR (j.bundle_files_json IS NOT NULL AND j.bundle_files_json LIKE '%' || f.id || '%'))
           AND j.status IN ('Draft', 'Scheduled', 'Processing', 'Paused', 'Failed')
       )
     LIMIT 50`
  )
    .bind(nowIso, cutoffIso)
    .all();

  for (const row of candidates.results || []) {
    if ((env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) || env.STORAGE) {
      await storageDelete(env, row.storage_key).catch(() => {});
    }
    await env.DB.prepare('UPDATE uploaded_files SET storage_deleted = 1 WHERE id = ?1').bind(row.id).run();
  }
}

export async function runCronScheduler(env, options = {}) {
  const nowIso = new Date().toISOString();
  const batchSize = options.batchSize || 20;
  const maxConcurrentPerUser = Number(env.MAX_CONCURRENT_JOBS_PER_USER || 4);

  // Recover stale processing locks older than 3 minutes
  await env.DB.prepare(
    `UPDATE scheduled_jobs
     SET status = 'Scheduled', lock_token = NULL, lock_expires_at = NULL,
         last_error = 'Recovered from stale worker execution lock.'
     WHERE status = 'Processing' AND lock_expires_at < ?1`
  )
    .bind(nowIso)
    .run();

  const dueRows = await env.DB.prepare(
    `SELECT id, user_id, scheduled_at_utc
     FROM scheduled_jobs
     WHERE status = 'Scheduled'
       AND scheduled_at_utc <= ?1
       AND (next_retry_at IS NULL OR next_retry_at <= ?1)
     ORDER BY scheduled_at_utc ASC
     LIMIT ?2`
  )
    .bind(nowIso, batchSize)
    .all();

  const perUserCounter = new Map();
  const outcomes = [];

  for (const row of dueRows.results || []) {
    const count = perUserCounter.get(row.user_id) || 0;
    if (count >= maxConcurrentPerUser) continue;
    perUserCounter.set(row.user_id, count + 1);

    const outcome = await acquireAndRunJob(env, row.id);
    outcomes.push({ jobId: row.id, ...outcome });
  }

  await cleanupExpiredArtifacts(env).catch((e) => console.error('Cleanup error:', e));

  return { checkedAt: nowIso, processed: outcomes.length, outcomes };
}
