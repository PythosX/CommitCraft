/**
 * CommitCraft storage adapter.
 * Uses Supabase Storage when SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are
 * configured. Keeps an R2-compatible fallback for local tests and migration.
 * Never expose the Supabase service-role key to frontend code.
 */
function getSupabaseConfig(env) {
  const url = String(env.SUPABASE_URL || '').replace(/\/+$/, '');
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  const bucket = env.SUPABASE_STORAGE_BUCKET || 'commitcraft-uploads';
  if (!url || !key) return null;
  return { url, key, bucket };
}

export function isStorageConfigured(env) {
  return Boolean(
    getSupabaseConfig(env) ||
    (env.STORAGE && typeof env.STORAGE.put === 'function' &&
      typeof env.STORAGE.get === 'function' &&
      typeof env.STORAGE.delete === 'function')
  );
}

function encodeObjectPath(path) {
  return String(path).split('/').map(encodeURIComponent).join('/');
}

function authHeaders(key) {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
  };
}

async function readError(response, operation) {
  const detail = await response.text().catch(() => '');
  return new Error(`Supabase Storage ${operation} failed (${response.status})${detail ? `: ${detail}` : ''}`);
}

export async function storagePut(env, path, bytes, options = {}) {
  const config = getSupabaseConfig(env);
  if (!config) {
    if (!env.STORAGE) throw new Error('Storage is not configured.');
    return env.STORAGE.put(path, bytes, options);
  }

  const response = await fetch(
    `${config.url}/storage/v1/object/${encodeURIComponent(config.bucket)}/${encodeObjectPath(path)}`,
    {
      method: 'POST',
      headers: {
        ...authHeaders(config.key),
        'Content-Type': options.httpMetadata?.contentType || 'application/octet-stream',
        'x-upsert': 'true',
      },
      body: bytes,
    }
  );
  if (!response.ok) throw await readError(response, 'upload');
  return response.json().catch(() => null);
}

export async function storageGet(env, path) {
  const config = getSupabaseConfig(env);
  if (!config) {
    if (!env.STORAGE) throw new Error('Storage is not configured.');
    return env.STORAGE.get(path);
  }

  const response = await fetch(
    `${config.url}/storage/v1/object/${encodeURIComponent(config.bucket)}/${encodeObjectPath(path)}`,
    {
      method: 'GET',
      headers: authHeaders(config.key),
      cache: 'no-store',
    }
  );
  if (response.status === 404) return null;
  if (!response.ok) throw await readError(response, 'download');

  const bytes = await response.arrayBuffer();
  return {
    arrayBuffer: async () => bytes.slice(0),
    text: async () => new TextDecoder().decode(bytes),
  };
}

export async function storageDelete(env, path) {
  const config = getSupabaseConfig(env);
  if (!config) {
    if (!env.STORAGE) throw new Error('Storage is not configured.');
    return env.STORAGE.delete(path);
  }

  // Supabase's remove operation accepts an array of object paths.
  const response = await fetch(
    `${config.url}/storage/v1/object/${encodeURIComponent(config.bucket)}`,
    {
      method: 'DELETE',
      headers: {
        ...authHeaders(config.key),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ prefixes: [String(path)] }),
    }
  );
  if (!response.ok) throw await readError(response, 'delete');
  return response.json().catch(() => null);
}
