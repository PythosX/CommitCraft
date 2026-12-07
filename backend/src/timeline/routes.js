/**
 * Smart Timeline routes: multi-version genuine code comparison and sequential scheduling.
 */
import { AppError, isValidTimezone, json, parseJsonBody, sanitizeRelativePath } from '../utils/http.js';
import { randomId } from '../utils/crypto.js';
import { hasFeature, requireAuth } from '../auth/session.js';
import { computeLineDiff } from './diff.js';
import { acquireAndRunJob } from '../scheduler/engine.js';
import { storageGet } from '../storage/supabase.js';

async function loadFileText(env, userId, fileId) {
  const file = await env.DB.prepare(
    'SELECT id, file_name, file_path, file_size, file_hash, storage_key, is_binary, storage_deleted FROM uploaded_files WHERE id = ?1 AND user_id = ?2'
  )
    .bind(fileId, userId)
    .first();
  if (!file) throw new AppError(404, 'FILE_NOT_FOUND', `Uploaded version file (${fileId}) not found.`);
  if (file.storage_deleted) throw new AppError(410, 'FILE_EXPIRED', `File "${file.file_name}" is no longer in storage.`);
  if (file.is_binary) throw new AppError(400, 'BINARY_UNSUPPORTED', `Smart Timeline supports text/code files only (${file.file_name}).`);
  const obj = await storageGet(env, file.storage_key);
  if (!obj) throw new AppError(404, 'STORAGE_MISSING', `Storage object missing for "${file.file_name}".`);
  const text = await obj.text();
  return { file, text };
}

export async function handleTimelineRoutes(request, env, path, method) {
  if (path === '/api/timelines' && method === 'GET') {
    const ctx = await requireAuth(request, env, { verifyCsrf: false });
    const rows = await env.DB.prepare(
      `SELECT t.*, r.full_name as repository_name,
              (SELECT COUNT(*) FROM code_versions cv WHERE cv.timeline_id = t.id) as version_count
       FROM timelines t
       JOIN repositories r ON r.id = t.repository_id
       WHERE t.user_id = ?1
       ORDER BY t.created_at DESC`
    )
      .bind(ctx.user.id)
      .all();

    return json({ ok: true, timelines: rows.results || [] }, 200, request, env);
  }

  if (path === '/api/timelines' && method === 'POST') {
    const ctx = await requireAuth(request, env);
    const body = await parseJsonBody(request);

    const repositoryId = String(body.repository_id || '');
    const branchName = String(body.branch_name || 'main').trim();
    const targetFilePath = sanitizeRelativePath(body.target_file_path || '');
    const title = String(body.title || `Timeline for ${targetFilePath}`).trim().slice(0, 120);
    const versions = Array.isArray(body.versions) ? body.versions : [];

    if (versions.length < 2) {
      throw new AppError(400, 'MIN_VERSIONS_REQUIRED', 'Smart Timeline requires at least 2 genuine code versions to compare and schedule.');
    }
    if (versions.length > 2 && !hasFeature(ctx, 'advanced_smart_timeline')) {
      throw new AppError(
        403,
        'FEATURE_UNLOCK_REQUIRED',
        'Free accounts can compare up to 2 versions per Smart Timeline. Redeem an Advanced Smart Timeline access code for multi-version timelines.',
        { requiredFeature: 'advanced_smart_timeline' }
      );
    }

    const repo = await env.DB.prepare('SELECT id, full_name FROM repositories WHERE id = ?1 AND user_id = ?2')
      .bind(repositoryId, ctx.user.id)
      .first();
    if (!repo) throw new AppError(404, 'REPOSITORY_NOT_FOUND', 'Selected repository not found.');

    const loadedVersions = [];
    for (let i = 0; i < versions.length; i++) {
      const v = versions[i];
      const loaded = await loadFileText(env, ctx.user.id, String(v.file_id || ''));
      const versionName = String(v.version_name || loaded.file.file_name).trim();
      const versionDesc = String(v.version_description || '').trim();
      const commitMessage = String(v.commit_message || `${targetFilePath}: ${versionName}`).trim();
      loadedVersions.push({
        order: i + 1,
        file: loaded.file,
        text: loaded.text,
        versionName,
        versionDesc,
        commitMessage,
      });
    }

    // Compare consecutive versions and verify genuine changes exist between every adjacent step
    const timelineId = randomId('tl');
    const createdVersions = [];

    for (let i = 0; i < loadedVersions.length; i++) {
      const curr = loadedVersions[i];
      let diffSummary;
      if (i === 0) {
        const lines = curr.text.replace(/\r\n/g, '\n').split('\n').length;
        diffSummary = {
          isInitialVersion: true,
          hasChanges: true,
          stats: { added: lines, removed: 0, unchanged: 0, modifiedSections: 1, oldTotalLines: 0, newTotalLines: lines },
        };
      } else {
        const prev = loadedVersions[i - 1];
        const diff = computeLineDiff(prev.text, curr.text);
        if (!diff.hasChanges) {
          throw new AppError(
            400,
            'IDENTICAL_VERSION_DETECTED',
            `Version "${curr.versionName}" has identical content to "${prev.versionName}". CommitCraft only schedules genuine code changes.`
          );
        }
        diffSummary = { isInitialVersion: false, hasChanges: true, stats: diff.stats };
      }

      createdVersions.push({
        id: randomId('ver'),
        version_order: curr.order,
        version_name: curr.versionName,
        file_id: curr.file.id,
        version_description: curr.versionDesc,
        commit_message: curr.commitMessage,
        diff_summary: diffSummary,
      });
    }

    await env.DB.prepare(
      `INSERT INTO timelines (id, user_id, repository_id, branch_name, target_file_path, title)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
    )
      .bind(timelineId, ctx.user.id, repo.id, branchName, targetFilePath, title)
      .run();

    for (const cv of createdVersions) {
      await env.DB.prepare(
        `INSERT INTO code_versions (id, user_id, timeline_id, version_name, file_id, version_order, version_description, commit_message, diff_summary_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`
      )
        .bind(
          cv.id,
          ctx.user.id,
          timelineId,
          cv.version_name,
          cv.file_id,
          cv.version_order,
          cv.version_description,
          cv.commit_message,
          JSON.stringify(cv.diff_summary)
        )
        .run();
    }

    return json(
      {
        ok: true,
        timeline: {
          id: timelineId,
          repository_id: repo.id,
          repository_name: repo.full_name,
          branch_name: branchName,
          target_file_path: targetFilePath,
          title,
        },
        versions: createdVersions,
        notice: 'Scheduled publication timestamps represent when CommitCraft publishes each checkpoint to GitHub, not when the code was originally authored.',
      },
      201,
      request,
      env
    );
  }

  const timelineDetailMatch = path.match(/^\/api\/timelines\/([^/]+)$/);
  if (timelineDetailMatch && method === 'GET') {
    const ctx = await requireAuth(request, env, { verifyCsrf: false });
    const timeline = await env.DB.prepare(
      `SELECT t.*, r.full_name as repository_name
       FROM timelines t
       JOIN repositories r ON r.id = t.repository_id
       WHERE t.id = ?1 AND t.user_id = ?2`
    )
      .bind(timelineDetailMatch[1], ctx.user.id)
      .first();
    if (!timeline) throw new AppError(404, 'TIMELINE_NOT_FOUND', 'Timeline not found.');

    const versionsRes = await env.DB.prepare(
      `SELECT cv.*, uf.file_name, uf.file_size, uf.file_hash,
              sj.status as job_status, sj.scheduled_at_utc, sj.timezone, sj.resulting_commit_sha, sj.resulting_commit_url
       FROM code_versions cv
       JOIN uploaded_files uf ON uf.id = cv.file_id
       LEFT JOIN scheduled_jobs sj ON sj.id = cv.scheduled_job_id
       WHERE cv.timeline_id = ?1
       ORDER BY cv.version_order ASC`
    )
      .bind(timeline.id)
      .all();

    return json(
      {
        ok: true,
        timeline,
        versions: (versionsRes.results || []).map((v) => ({
          ...v,
          diff_summary: JSON.parse(v.diff_summary_json || '{}'),
        })),
      },
      200,
      request,
      env
    );
  }

  const compareMatch = path.match(/^\/api\/timelines\/([^/]+)\/compare$/);
  if (compareMatch && method === 'GET') {
    const ctx = await requireAuth(request, env, { verifyCsrf: false });
    const timeline = await env.DB.prepare('SELECT id FROM timelines WHERE id = ?1 AND user_id = ?2')
      .bind(compareMatch[1], ctx.user.id)
      .first();
    if (!timeline) throw new AppError(404, 'TIMELINE_NOT_FOUND', 'Timeline not found.');

    const url = new URL(request.url);
    const fromOrder = Number(url.searchParams.get('from') || 1);
    const toOrder = Number(url.searchParams.get('to') || fromOrder + 1);

    const versions = await env.DB.prepare(
      'SELECT * FROM code_versions WHERE timeline_id = ?1 AND version_order IN (?2, ?3) ORDER BY version_order ASC'
    )
      .bind(timeline.id, fromOrder, toOrder)
      .all();

    const fromVer = (versions.results || []).find((v) => Number(v.version_order) === fromOrder);
    const toVer = (versions.results || []).find((v) => Number(v.version_order) === toOrder);
    if (!toVer) throw new AppError(404, 'VERSION_NOT_FOUND', 'Target version not found.');

    const toLoaded = await loadFileText(env, ctx.user.id, toVer.file_id);
    const fromLoaded = fromVer ? await loadFileText(env, ctx.user.id, fromVer.file_id) : { text: '' };
    const diff = computeLineDiff(fromLoaded.text, toLoaded.text);

    return json(
      {
        ok: true,
        fromVersion: fromVer || null,
        toVersion: toVer,
        diff,
      },
      200,
      request,
      env
    );
  }

  const scheduleMatch = path.match(/^\/api\/timelines\/([^/]+)\/schedule$/);
  if (scheduleMatch && method === 'POST') {
    const ctx = await requireAuth(request, env);
    const timeline = await env.DB.prepare('SELECT * FROM timelines WHERE id = ?1 AND user_id = ?2')
      .bind(scheduleMatch[1], ctx.user.id)
      .first();
    if (!timeline) throw new AppError(404, 'TIMELINE_NOT_FOUND', 'Timeline not found.');

    const body = await parseJsonBody(request);
    const schedules = Array.isArray(body.schedules) ? body.schedules : [];
    const publishFirstNow = body.publish_first_now === true;

    const versionsRes = await env.DB.prepare(
      'SELECT * FROM code_versions WHERE timeline_id = ?1 ORDER BY version_order ASC'
    )
      .bind(timeline.id)
      .all();
    const versions = versionsRes.results || [];
    const scheduleMap = new Map(schedules.map((s) => [String(s.version_id), s]));

    let prevTimestampMs = -Infinity;
    const createdJobs = [];

    for (const v of versions) {
      const cfg = scheduleMap.get(v.id);
      if (!cfg) {
        throw new AppError(400, 'MISSING_VERSION_SCHEDULE', `Schedule configuration missing for version "${v.version_name}".`);
      }

      const scheduledDate = new Date(cfg.scheduled_at_utc);
      if (Number.isNaN(scheduledDate.getTime())) {
        throw new AppError(400, 'INVALID_SCHEDULE_TIME', `Invalid timestamp for version "${v.version_name}".`);
      }
      if (scheduledDate.getTime() < prevTimestampMs) {
        throw new AppError(
          400,
          'OUT_OF_ORDER_SCHEDULE',
          `Version "${v.version_name}" (order ${v.version_order}) cannot be scheduled earlier than the previous version.`
        );
      }
      prevTimestampMs = scheduledDate.getTime();

      const timezone = String(cfg.timezone || ctx.user.default_timezone || 'Asia/Kolkata');
      if (!isValidTimezone(timezone)) {
        throw new AppError(400, 'INVALID_TIMEZONE', `Invalid timezone "${timezone}".`);
      }
      const commitMessage = String(cfg.commit_message || v.commit_message || `${timeline.target_file_path}: ${v.version_name}`).trim();
      const versionDesc = String(cfg.version_description !== undefined ? cfg.version_description : v.version_description || '').trim();

      const jobId = randomId('job');
      await env.DB.prepare(
        `INSERT INTO scheduled_jobs (
           id, user_id, repository_id, branch_name, file_id, timeline_id, job_type,
           scheduled_at_utc, timezone, status, commit_message, commit_description, target_path, idempotency_key
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'timeline_version', ?7, ?8, 'Scheduled', ?9, ?10, ?11, ?12)`
      )
        .bind(
          jobId,
          ctx.user.id,
          timeline.repository_id,
          timeline.branch_name,
          v.file_id,
          timeline.id,
          scheduledDate.toISOString(),
          timezone,
          commitMessage,
          versionDesc,
          timeline.target_file_path,
          randomId('idem')
        )
        .run();

      await env.DB.prepare(
        'UPDATE code_versions SET scheduled_job_id = ?1, version_description = ?2, commit_message = ?3 WHERE id = ?4'
      )
        .bind(jobId, versionDesc, commitMessage, v.id)
        .run();

      await env.DB.prepare(
        `INSERT INTO publishing_logs (id, job_id, user_id, status, message)
         VALUES (?1, ?2, ?3, 'Scheduled', ?4)`
      )
        .bind(
          randomId('log'),
          jobId,
          ctx.user.id,
          `Timeline checkpoint ${v.version_order} (${v.version_name}) scheduled for ${scheduledDate.toISOString()}`
        )
        .run();

      createdJobs.push({ version_id: v.id, job_id: jobId, version_order: v.version_order, scheduled_at_utc: scheduledDate.toISOString() });
    }

    if (publishFirstNow && createdJobs.length > 0) {
      createdJobs[0].immediateExecution = await acquireAndRunJob(env, createdJobs[0].job_id);
    }

    return json({ ok: true, jobs: createdJobs }, 201, request, env);
  }

  return null;
}
