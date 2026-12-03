/**
 * Local Cloudflare D1 (via node:sqlite), R2, and GitHub API test harness.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../migrations');

export function createD1Mock() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');

  const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    sqlite.exec(sql);
  }

  class D1Statement {
    constructor(sql, params = []) {
      this.sql = sql;
      this.params = params;
    }
    bind(...args) {
      return new D1Statement(this.sql, args);
    }
    _prepare() {
      // node:sqlite supports ?1, ?2 positional params cleanly when passed as spread args
      return sqlite.prepare(this.sql);
    }
    async first(colName) {
      const stmt = this._prepare();
      const row = stmt.get(...this.params);
      if (!row) return null;
      return colName ? row[colName] : { ...row };
    }
    async all() {
      const stmt = this._prepare();
      const rows = stmt.all(...this.params).map((r) => ({ ...r }));
      return { results: rows, success: true };
    }
    async run() {
      const stmt = this._prepare();
      const info = stmt.run(...this.params);
      return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
    }
  }

  return {
    sqlite,
    prepare(sql) {
      return new D1Statement(sql);
    },
    async batch(statements) {
      const out = [];
      for (const s of statements) {
        out.push(await s.all());
      }
      return out;
    },
  };
}

export function createR2Mock() {
  const store = new Map();
  return {
    store,
    async put(key, value, options = {}) {
      let bytes;
      if (value instanceof Uint8Array) bytes = new Uint8Array(value);
      else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
      else bytes = new TextEncoder().encode(String(value));
      store.set(key, { bytes, options });
    },
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        async arrayBuffer() {
          return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength);
        },
        async text() {
          return new TextDecoder().decode(entry.bytes);
        },
      };
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

export function createMockGithubServer() {
  let seq = 1;
  const state = {
    branchSha: 'sha_initial_0001',
    baseTreeSha: 'tree_initial_0001',
    blobs: new Map(),
    trees: new Map(),
    commits: [],
    simulateConflict: false,
    simulateRateLimit: false,
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (!u.startsWith('https://api.github.com') && !u.startsWith('https://github.com')) {
      return originalFetch(url, init);
    }

    const jsonRes = (data, status = 200, extraHeaders = {}) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json', ...extraHeaders },
      });

    if (state.simulateRateLimit && u.startsWith('https://api.github.com/repos/')) {
      return jsonRes(
        { message: 'API rate limit exceeded' },
        403,
        { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 60) }
      );
    }

    if (u.endsWith('/login/oauth/access_token')) {
      return jsonRes({ access_token: 'gho_test_token_12345', token_type: 'bearer', scope: 'read:user,user:email,public_repo' });
    }
    if (u === 'https://api.github.com/user') {
      return jsonRes({ id: 987654, login: 'octodev', name: 'Octo Dev', email: 'octodev@example.com', avatar_url: 'https://avatars.githubusercontent.com/u/987654' });
    }
    if (u.startsWith('https://api.github.com/user/repos')) {
      return jsonRes([
        {
          id: 555001,
          name: 'demo-repo',
          full_name: 'octodev/demo-repo',
          default_branch: 'main',
          private: false,
          owner: { login: 'octodev' },
          permissions: { pull: true, push: true, admin: true },
        },
      ]);
    }
    if (u === 'https://api.github.com/repos/octodev/demo-repo') {
      return jsonRes({ id: 555001, full_name: 'octodev/demo-repo', size: 120, permissions: { pull: true, push: true } });
    }
    if (u.includes('/branches')) {
      return jsonRes([{ name: 'main', commit: { sha: state.branchSha }, protected: false }]);
    }
    if (u.includes('/git/ref/heads/main')) {
      return jsonRes({ ref: 'refs/heads/main', object: { sha: state.branchSha } });
    }
    if (u.includes('/git/commits/') && (!init.method || init.method === 'GET')) {
      return jsonRes({ sha: state.branchSha, tree: { sha: state.baseTreeSha } });
    }
    if (u.endsWith('/git/blobs') && init.method === 'POST') {
      const body = JSON.parse(init.body);
      const sha = `blob_${seq++}`;
      state.blobs.set(sha, body.content);
      return jsonRes({ sha }, 201);
    }
    if (u.endsWith('/git/trees') && init.method === 'POST') {
      const body = JSON.parse(init.body);
      const sha = `tree_${seq++}`;
      state.trees.set(sha, body);
      return jsonRes({ sha }, 201);
    }
    if (u.endsWith('/git/commits') && init.method === 'POST') {
      const body = JSON.parse(init.body);
      const sha = `commit_sha_${seq++}`;
      const record = { sha, ...body, html_url: `https://github.com/octodev/demo-repo/commit/${sha}` };
      state.commits.push(record);
      return jsonRes(record, 201);
    }
    if (u.includes('/git/refs/heads/main') && init.method === 'PATCH') {
      if (state.simulateConflict) {
        return jsonRes({ message: 'Update is not a fast forward' }, 422);
      }
      const body = JSON.parse(init.body);
      state.branchSha = body.sha;
      return jsonRes({ ref: 'refs/heads/main', object: { sha: body.sha } });
    }
    if (u.includes('/applications/') && init.method === 'DELETE') {
      return new Response(null, { status: 204 });
    }

    return jsonRes({ message: `Unmocked GitHub route: ${init.method || 'GET'} ${u}` }, 404);
  };

  return {
    state,
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

export async function createStoredZip(entries) {
  // Build valid ZIP with Deflate (method 8) using CompressionStream('deflate-raw')
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const rawBytes = typeof entry.content === 'string' ? encoder.encode(entry.content) : entry.content;

    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    writer.write(rawBytes);
    writer.close();
    const compressedChunks = [];
    const reader = cs.readable.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      compressedChunks.push(value);
    }
    const compLen = compressedChunks.reduce((s, c) => s + c.byteLength, 0);
    const compBytes = new Uint8Array(compLen);
    let pos = 0;
    for (const c of compressedChunks) {
      compBytes.set(c, pos);
      pos += c.byteLength;
    }

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 8, true); // deflate
    lv.setUint32(18, compBytes.length, true);
    lv.setUint32(22, rawBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    localHeader.set(nameBytes, 30);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 8, true);
    cv.setUint32(20, compBytes.length, true);
    cv.setUint32(24, rawBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, compBytes);
    centralParts.push(centralHeader);
    offset += localHeader.length + compBytes.length;
  }

  const cdSize = centralParts.reduce((s, c) => s + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const all = [...localParts, ...centralParts, eocd];
  const totalLen = all.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(totalLen);
  let ptr = 0;
  for (const p of all) {
    out.set(p, ptr);
    ptr += p.length;
  }
  return out;
}
