
function getConfig(env) {
  const url = String(env.SUPABASE_URL || "").replace(/\/+$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  const bucket = env.SUPABASE_STORAGE_BUCKET || "commitcraft-uploads";

  if (!url || !key) {
    throw new Error("Supabase Storage configuration is missing.");
  }

  return { url, key, bucket };
}

function encodePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

function authHeaders(key) {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`
  };
}

export async function storagePut(env, path, bytes, options = {}) {
  const { url, key, bucket } = getConfig(env);

  const response = await fetch(
    `${url}/storage/v1/object/${bucket}/${encodePath(path)}`,
    {
      method: "POST",
      headers: {
        ...authHeaders(key),
        "Content-Type":
          options.httpMetadata?.contentType ||
          "application/octet-stream",
        "x-upsert": "true"
      },
      body: bytes
    }
  );

  if (!response.ok) {
    throw new Error(
      `Supabase upload failed: ${response.status} ${await response.text()}`
    );
  }
}

export async function storageGet(env, path) {
  const { url, key, bucket } = getConfig(env);

  const response = await fetch(
    `${url}/storage/v1/object/${bucket}/${encodePath(path)}`,
    {
      method: "GET",
      headers: authHeaders(key),
      cache: "no-store"
    }
  );

  if (response.status === 404) return null;

  if (!response.ok) {
    throw new Error(
      `Supabase download failed: ${response.status} ${await response.text()}`
    );
  }

  const bytes = await response.arrayBuffer();

  return {
    arrayBuffer: async () => bytes,
    text: async () => new TextDecoder().decode(bytes)
  };
}

export async function storageDelete(env, path) {
  const { url, key, bucket } = getConfig(env);

  const response = await fetch(
    `${url}/storage/v1/object/${bucket}`,
    {
      method: "DELETE",
      headers: {
        ...authHeaders(key),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        prefixes: [path]
      })
    }
  );

  if (!response.ok) {
    throw new Error(
      `Supabase deletion failed: ${response.status} ${await response.text()}`
    );
  }
}
