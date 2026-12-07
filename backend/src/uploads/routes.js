/**
 * Upload Center routes: individual files, multiple files, folders, and ZIP archives.
 * Stores file objects securely in Cloudflare R2 and metadata in Cloudflare D1.
 */
import { AppError, json, parseJsonBody, sanitizeRelativePath } from '../utils/http.js';
import { randomId, sha256Hex } from '../utils/crypto.js';
import { checkRateLimit } from '../utils/rateLimit.js';
import { hasFeature, requireAuth } from '../auth/session.js';
import { extractZipEntries } from './zip.js';
import { storagePut, storageGet, storageDelete } from '../storage/supabase.js';

const BLOCKED_EXTENSIONS = new Set([
  'exe', 'dll', 'bat', 'cmd', 'msi', 'scr', 'com', 'pif', 'vbs', 'vbe', 'cpl', 'sys', 'drv', 'bin', 'iso', 'dmg',
]);

export async function getEffectiveUploadLimits(env, authCtx) {
  const cfgRows = await env.DB.prepare(
    `SELECT key, value FROM system_config WHERE key IN ('max_file_size_bytes', 'max_project_size_bytes', 'max_files_per_project')`
  ).all();

  const cfg = {};
  for (const r of cfgRows.results || []) {
    cfg[r.key] = Number(r.value);
  }

  let maxFileBytes = cfg.max_file_size_bytes || Number(env.MAX_FILE_SIZE_BYTES || 5242880);
  let maxProjectBytes = cfg.max_project_size_bytes || Number(env.MAX_PROJECT_SIZE_BYTES || 26214400);
  let maxFiles = cfg.max_files_per_project || Number(env.MAX_FILES_PER_PROJECT || 200);

  if (hasFeature(authCtx, 'extended_upload_limits')) {
    maxFileBytes = Math.max(maxFileBytes, 15 * 1024 * 1024);
    maxProjectBytes = Math.max(maxProjectBytes, 100 * 1024 * 1024);
    maxFiles = Math.max(maxFiles, 500);
  }

  return { maxFileBytes, maxProjectBytes, maxFiles };
}

function validateFileExtension(fileName) {
  const parts = fileName.split('.');
  if (parts.length > 1) {
    const ext = parts.pop().toLowerCase();
    if (BLOCKED_EXTENSIONS.has(ext)) {
      throw new AppError(400, 'DISALLOWED_FILE_TYPE', `Executable or unsafe file type ".${ext}" is not permitted (${fileName}).`);
    }
  }
}

function detectBinaryBytes(bytes) {
  const sampleLen = Math.min(bytes.byteLength, 2048);
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

function inferMimeType(fileName, fallback = 'application/octet-stream') {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  const map = {
    js: 'application/javascript',
    mjs: 'application/javascript',
    ts: 'application/typescript',
    json: 'application/json',
    html: 'text/html',
    css: 'text/css',
    md: 'text/markdown',
    txt: 'text/plain',
    py: 'text/x-python',
    sql: 'application/sql',
    yml: 'text/yaml',
    yaml: 'text/yaml',
    xml: 'application/xml',
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    pdf: 'application/pdf',
  };
  return map[ext] || fallback;
}

export async function handleUploadRoutes(request, env, path, method) {
  if (path === '/api/uploads/limits' && method === 'GET') {
    const ctx = await requireAuth(request, env, { verifyCsrf: false });
    const limits = await getEffectiveUploadLimits(env, ctx);
    return json({ ok: true, limits }, 200, request, env);
  }

  if (path === '/api/uploads/projects' && method === 'POST') {
    const ctx = await requireAuth(request, env);
    await checkRateLimit(env.DB, `upload:${ctx.user.id}`, 30, 3600);

    const limits = await getEffectiveUploadLimits(env, ctx);
    const contentType = request.headers.get('Content-Type') || '';

    let projectName = 'Untitled Project';
    let repositoryId = null;
    const candidateFiles = []; // [{ filePath, fileName, bytes, mimeType }]

    if (contentType.includes('multipart/form-data')) {
      const form = await request.formData();
      projectName = String(form.get('project_name') || 'Uploaded Project').trim().slice(0, 120) || 'Uploaded Project';
      repositoryId = form.get('repository_id') ? String(form.get('repository_id')) : null;
      const pathsJson = form.get('paths');
      let customPaths = [];
      if (pathsJson) {
        try {
          customPaths = JSON.parse(String(pathsJson));
        } catch {
          throw new AppError(400, 'INVALID_PATHS_JSON', 'Provided paths metadata is invalid JSON.');
        }
      }

      const zipFile = form.get('zip');
      if (zipFile && typeof zipFile === 'object' && typeof zipFile.arrayBuffer === 'function') {
        const zipBuf = await zipFile.arrayBuffer();
        if (zipBuf.byteLength > limits.maxProjectBytes) {
          throw new AppError(400, 'PROJECT_TOO_LARGE', `ZIP archive exceeds maximum project size (${Math.round(limits.maxProjectBytes / 1048576)} MB).`);
        }
        const entries = await extractZipEntries(zipBuf, limits);
        for (const entry of entries) {
          validateFileExtension(entry.fileName);
          candidateFiles.push({
            filePath: entry.filePath,
            fileName: entry.fileName,
            bytes: entry.bytes,
            mimeType: inferMimeType(entry.fileName),
          });
        }
      }

      const rawFiles = form.getAll('files');
      for (let i = 0; i < rawFiles.length; i++) {
        const f = rawFiles[i];
        if (!f || typeof f !== 'object' || typeof f.arrayBuffer !== 'function') continue;
        const rawPath = customPaths[i] || f.name || `file-${i + 1}`;
        // If user uploaded a single .zip through the standard file picker, extract it automatically
        if (rawFiles.length === 1 && rawPath.toLowerCase().endsWith('.zip') && candidateFiles.length === 0) {
          const zipBuf = await f.arrayBuffer();
          const entries = await extractZipEntries(zipBuf, limits);
          for (const entry of entries) {
            validateFileExtension(entry.fileName);
            candidateFiles.push({
              filePath: entry.filePath,
              fileName: entry.fileName,
              bytes: entry.bytes,
              mimeType: inferMimeType(entry.fileName),
            });
          }
          continue;
        }
        const safePath = sanitizeRelativePath(rawPath);
        const fileName = safePath.split('/').pop();
        validateFileExtension(fileName);
        const buf = new Uint8Array(await f.arrayBuffer());
        candidateFiles.push({
          filePath: safePath,
          fileName,
          bytes: buf,
          mimeType: inferMimeType(fileName, f.type || 'application/octet-stream'),
        });
      }
    } else {
      // JSON upload path (handy for API clients, Smart Timeline direct uploads, and tests)
      const body = await parseJsonBody(request, limits.maxProjectBytes + 1024 * 1024);
      projectName = String(body.project_name || 'Uploaded Project').trim().slice(0, 120) || 'Uploaded Project';
      repositoryId = body.repository_id ? String(body.repository_id) : null;

      if (!Array.isArray(body.files) || body.files.length === 0) {
        throw new AppError(400, 'NO_FILES', 'At least one file must be provided.');
      }

      const encoder = new TextEncoder();
      for (const item of body.files) {
        const safePath = sanitizeRelativePath(item.file_path || item.file_name || '');
        const fileName = safePath.split('/').pop();
        validateFileExtension(fileName);
        let bytes;
        if (item.content_base64) {
          const binary = atob(item.content_base64);
          bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        } else {
          bytes = encoder.encode(String(item.content ?? ''));
        }
        candidateFiles.push({
          filePath: safePath,
          fileName,
          bytes,
          mimeType: inferMimeType(fileName, item.mime_type || 'text/plain'),
        });
      }
    }

    if (candidateFiles.length === 0) {
      throw new AppError(400, 'NO_FILES', 'No valid files were found in the upload.');
    }
    if (candidateFiles.length > limits.maxFiles) {
      throw new AppError(400, 'TOO_MANY_FILES', `Maximum ${limits.maxFiles} files allowed per project.`);
    }

    // Deduplicate paths cleanly & check sizes
    const seenPaths = new Set();
    let totalBytes = 0;
    for (const cf of candidateFiles) {
      if (cf.bytes.byteLength > limits.maxFileBytes) {
        throw new AppError(
          400,
          'FILE_TOO_LARGE',
          `File "${cf.filePath}" exceeds the ${(limits.maxFileBytes / 1048576).toFixed(1)} MB per-file limit.`
        );
      }
      if (seenPaths.has(cf.filePath)) {
        throw new AppError(400, 'DUPLICATE_FILE_PATH', `Duplicate file path detected in upload: ${cf.filePath}`);
      }
      seenPaths.add(cf.filePath);
      totalBytes += cf.bytes.byteLength;
    }

    if (totalBytes > limits.maxProjectBytes) {
      throw new AppError(
        400,
        'PROJECT_TOO_LARGE',
        `Total project size (${(totalBytes / 1048576).toFixed(2)} MB) exceeds the ${(limits.maxProjectBytes / 1048576).toFixed(0)} MB limit.`
      );
    }

    if (repositoryId) {
      const repoRow = await env.DB.prepare('SELECT id FROM repositories WHERE id = ?1 AND user_id = ?2')
        .bind(repositoryId, ctx.user.id)
        .first();
      if (!repoRow) {
        throw new AppError(404, 'REPOSITORY_NOT_FOUND', 'Selected repository does not exist.');
      }
    }

    const projectId = randomId('proj');
    const retentionHours = Number(env.RETENTION_HOURS_EXPIRED_DRAFT || 168);
    const expiresAt = new Date(Date.now() + retentionHours * 3600 * 1000).toISOString();

    await env.DB.prepare(
      `INSERT INTO upload_projects (id, user_id, repository_id, project_name, upload_status, total_files, total_bytes, expires_at)
       VALUES (?1, ?2, ?3, ?4, 'ready', ?5, ?6, ?7)`
    )
      .bind(projectId, ctx.user.id, repositoryId, projectName, candidateFiles.length, totalBytes, expiresAt)
      .run();

    const savedFiles = [];
    for (const cf of candidateFiles) {
      const fileId = randomId('file');
      const storageKey = `uploads/${ctx.user.id}/${projectId}/${fileId}/${cf.fileName}`;
      const fileHash = await sha256Hex(cf.bytes);
      const isBinary = detectBinaryBytes(cf.bytes) ? 1 : 0;

      await storagePut(env, storageKey, cf.bytes, {
        httpMetadata: { contentType: cf.mimeType },
        customMetadata: { userId: ctx.user.id, projectId, filePath: cf.filePath, sha256: fileHash },
      });

      await env.DB.prepare(
        `INSERT INTO uploaded_files (id, project_id, user_id, file_name, file_path, file_size, mime_type, storage_key, file_hash, is_binary, validation_status)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'valid')`
      )
        .bind(fileId, projectId, ctx.user.id, cf.fileName, cf.filePath, cf.bytes.byteLength, cf.mimeType, storageKey, fileHash, isBinary)
        .run();

      savedFiles.push({
        id: fileId,
        file_name: cf.fileName,
        file_path: cf.filePath,
        file_size: cf.bytes.byteLength,
        mime_type: cf.mimeType,
        file_hash: fileHash,
        is_binary: Boolean(isBinary),
        validation_status: 'valid',
      });
    }

    return json(
      {
        ok: true,
        project: {
          id: projectId,
          project_name: projectName,
          repository_id: repositoryId,
          upload_status: 'ready',
          total_files: savedFiles.length,
          total_bytes: totalBytes,
          expires_at: expiresAt,
        },
        files: savedFiles,
      },
      201,
      request,
      env
    );
  }

  if (path === '/api/uploads/projects' && method === 'GET') {
    const ctx = await requireAuth(request, env, { verifyCsrf: false });
    const rows = await env.DB.prepare(
      `SELECT p.id, p.project_name, p.repository_id, p.upload_status, p.total_files, p.total_bytes, p.expires_at, p.created_at,
              r.full_name as repository_name
       FROM upload_projects p
       LEFT JOIN repositories r ON r.id = p.repository_id
       WHERE p.user_id = ?1
       ORDER BY p.created_at DESC
       LIMIT 50`
    )
      .bind(ctx.user.id)
      .all();
    return json({ ok: true, projects: rows.results || [] }, 200, request, env);
  }

  const projectMatch = path.match(/^\/api\/uploads\/projects\/([^/]+)$/);
  if (projectMatch && method === 'GET') {
    const ctx = await requireAuth(request, env, { verifyCsrf: false });
    const project = await env.DB.prepare(
      `SELECT id, project_name, repository_id, upload_status, total_files, total_bytes, expires_at, created_at
       FROM upload_projects WHERE id = ?1 AND user_id = ?2`
    )
      .bind(projectMatch[1], ctx.user.id)
      .first();
    if (!project) {
      throw new AppError(404, 'PROJECT_NOT_FOUND', 'Upload project not found.');
    }

    const files = await env.DB.prepare(
      `SELECT id, file_name, file_path, file_size, mime_type, file_hash, is_binary, validation_status, storage_deleted, created_at
       FROM uploaded_files WHERE project_id = ?1 ORDER BY file_path ASC`
    )
      .bind(project.id)
      .all();

    return json({ ok: true, project, files: files.results || [] }, 200, request, env);
  }

  if (projectMatch && method === 'DELETE') {
    const ctx = await requireAuth(request, env);
    const project = await env.DB.prepare('SELECT id FROM upload_projects WHERE id = ?1 AND user_id = ?2')
      .bind(projectMatch[1], ctx.user.id)
      .first();
    if (!project) {
      throw new AppError(404, 'PROJECT_NOT_FOUND', 'Upload project not found.');
    }

    // Check no actively Processing jobs depend on this project
    const activeJob = await env.DB.prepare(
      `SELECT j.id FROM scheduled_jobs j
       JOIN uploaded_files f ON f.id = j.file_id
       WHERE f.project_id = ?1 AND j.status IN ('Scheduled', 'Processing') LIMIT 1`
    )
      .bind(project.id)
      .first();
    if (activeJob) {
      throw new AppError(409, 'PROJECT_HAS_ACTIVE_JOBS', 'Cancel scheduled jobs for this project before deleting its uploaded files.');
    }

    const files = await env.DB.prepare('SELECT storage_key FROM uploaded_files WHERE project_id = ?1 AND storage_deleted = 0')
      .bind(project.id)
      .all();
    if (files.results?.length) {
      await Promise.allSettled(files.results.map((f) => storageDelete(env, f.storage_key)));
    }
    await env.DB.prepare('DELETE FROM upload_projects WHERE id = ?1 AND user_id = ?2')
      .bind(project.id, ctx.user.id)
      .run();

    return json({ ok: true }, 200, request, env);
  }

  const fileContentMatch = path.match(/^\/api\/uploads\/files\/([^/]+)\/content$/);
  if (fileContentMatch && method === 'GET') {
    const ctx = await requireAuth(request, env, { verifyCsrf: false });
    const file = await env.DB.prepare(
      'SELECT id, file_name, file_path, file_size, storage_key, is_binary, storage_deleted FROM uploaded_files WHERE id = ?1 AND user_id = ?2'
    )
      .bind(fileContentMatch[1], ctx.user.id)
      .first();
    if (!file) {
      throw new AppError(404, 'FILE_NOT_FOUND', 'File not found.');
    }
    if (file.storage_deleted) {
      throw new AppError(410, 'FILE_EXPIRED', 'File object is no longer in temporary storage.');
    }
    if (file.is_binary) {
      return json({ ok: true, file, is_binary: true, content: null }, 200, request, env);
    }
    if (file.file_size > 512 * 1024) {
      throw new AppError(413, 'PREVIEW_TOO_LARGE', 'Text preview is limited to files under 512 KB.');
    }
    const obj = await storageGet(env, file.storage_key);
    if (!obj) {
      throw new AppError(404, 'STORAGE_MISSING', 'File object missing from storage.');
    }
    const text = await obj.text();
    return json({ ok: true, file, is_binary: false, content: text }, 200, request, env);
  }

  return null;
}
