import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { runCronScheduler } from '../src/scheduler/engine.js';
import { createD1Mock, createMockGithubServer, createR2Mock, createStoredZip } from './test-harness.js';

function createTestEnv() {
  return {
    APP_ENV: 'test',
    FRONTEND_ORIGIN: 'https://commitcraft.in',
    GITHUB_CALLBACK_URL: 'https://api.commitcraft.in/api/auth/github/callback',
    GITHUB_CLIENT_ID: 'test_client_id',
    GITHUB_CLIENT_SECRET: 'test_client_secret',
    SESSION_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    ENCRYPTION_KEY: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    ADMIN_BOOTSTRAP_SECRET: 'bootstrap-super-secret-value-1234',
    DEFAULT_TIMEZONE: 'Asia/Kolkata',
    MAX_FILE_SIZE_BYTES: '5242880',
    MAX_PROJECT_SIZE_BYTES: '26214400',
    MAX_FILES_PER_PROJECT: '200',
    MAX_CONCURRENT_JOBS_PER_USER: '4',
    DB: createD1Mock(),
    STORAGE: createR2Mock(),
  };
}

async function apiCall(env, path, { method = 'GET', body = null, cookie = '', csrf = '', headers = {} } = {}) {
  const reqHeaders = new Headers(headers);
  if (cookie) reqHeaders.set('Cookie', cookie);
  if (csrf) reqHeaders.set('X-CSRF-Token', csrf);
  let reqBody = undefined;
  if (body instanceof FormData) {
    reqBody = body;
  } else if (body !== null) {
    reqHeaders.set('Content-Type', 'application/json');
    reqBody = JSON.stringify(body);
  }

  const req = new Request(`https://api.commitcraft.in${path}`, {
    method,
    headers: reqHeaders,
    body: reqBody,
  });

  const res = await worker.fetch(req, env, { waitUntil() {} });
  const setCookie = res.headers.get('Set-Cookie');
  const cookiePair = setCookie ? setCookie.split(';')[0] : cookie;
  const ct = res.headers.get('Content-Type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, data, cookie: cookiePair, headers: res.headers };
}

test('CommitCraft end-to-end core workflows, security, scheduler, timeline & access codes', async (t) => {
  const env = createTestEnv();
  const ghMock = createMockGithubServer();
  t.after(() => ghMock.restore());

  // 1. Health endpoint
  const health = await apiCall(env, '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.database, true);
  assert.equal(health.data.storage, true);

  // 2. Register normal user & verify role isolation + CSRF enforcement
  const reg = await apiCall(env, '/api/auth/register', {
    method: 'POST',
    body: { username: 'karan', email: 'karan@example.com', password: 'StrongPassword123!', role: 'admin' },
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.user.role, 'user', 'Public registration must never allow admin role');
  const userCookie = reg.cookie;
  const userCsrf = reg.data.csrfToken;

  // Missing CSRF on state-changing request must fail
  const csrfFail = await apiCall(env, '/api/auth/profile', {
    method: 'PATCH',
    cookie: userCookie,
    body: { display_name: 'Hacker' },
  });
  assert.equal(csrfFail.status, 403);
  assert.equal(csrfFail.data.error.code, 'CSRF_INVALID');

  // 3. Admin bootstrap (works once, then locks) + non-admin blocked
  const adminDenied = await apiCall(env, '/api/admin/overview', { cookie: userCookie, csrf: userCsrf });
  assert.equal(adminDenied.status, 403);

  const boot = await apiCall(env, '/api/admin/bootstrap', {
    method: 'POST',
    headers: { 'X-Admin-Bootstrap-Secret': env.ADMIN_BOOTSTRAP_SECRET },
    body: { email: 'admin@commitcraft.in', username: 'cc_admin', password: 'AdminSuperPassword123!' },
  });
  assert.equal(boot.status, 201);

  const bootAgain = await apiCall(env, '/api/admin/bootstrap', {
    method: 'POST',
    headers: { 'X-Admin-Bootstrap-Secret': env.ADMIN_BOOTSTRAP_SECRET },
    body: { email: 'admin2@commitcraft.in', password: 'AdminSuperPassword123!' },
  });
  assert.equal(bootAgain.status, 409);

  const adminLogin = await apiCall(env, '/api/auth/login', {
    method: 'POST',
    body: { email: 'admin@commitcraft.in', password: 'AdminSuperPassword123!' },
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = adminLogin.cookie;
  const adminCsrf = adminLogin.data.csrfToken;

  // 4. Access code generation, atomic duplicate prevention, expiration & revocation
  const genCodes = await apiCall(env, '/api/admin/access-codes', {
    method: 'POST',
    cookie: adminCookie,
    csrf: adminCsrf,
    body: { feature_id: 'feat_bulk_scheduling', count: 3, note: 'Test batch' },
  });
  assert.equal(genCodes.status, 201);
  assert.equal(genCodes.data.generated.length, 3);
  const [code1, code2, code3] = genCodes.data.generated;

  // Revoke code2
  const rev = await apiCall(env, `/api/admin/access-codes/${code2.id}/revoke`, {
    method: 'POST',
    cookie: adminCookie,
    csrf: adminCsrf,
  });
  assert.equal(rev.status, 200);

  const redeemRevoked = await apiCall(env, '/api/access-codes/redeem', {
    method: 'POST',
    cookie: userCookie,
    csrf: userCsrf,
    body: { code: code2.code },
  });
  assert.equal(redeemRevoked.status, 400);
  assert.equal(redeemRevoked.data.error.code, 'CODE_REVOKED');

  // Expired code rejection
  const genExpired = await apiCall(env, '/api/admin/access-codes', {
    method: 'POST',
    cookie: adminCookie,
    csrf: adminCsrf,
    body: { feature_id: 'feat_smart_timeline', count: 1, expires_at: '2020-01-01T00:00:00Z' },
  });
  const redeemExpired = await apiCall(env, '/api/access-codes/redeem', {
    method: 'POST',
    cookie: userCookie,
    csrf: userCsrf,
    body: { code: genExpired.data.generated[0].code },
  });
  assert.equal(redeemExpired.status, 400);
  assert.equal(redeemExpired.data.error.code, 'CODE_EXPIRED');

  // Concurrent double redemption prevention on code1
  const [raceA, raceB] = await Promise.all([
    apiCall(env, '/api/access-codes/redeem', {
      method: 'POST',
      cookie: userCookie,
      csrf: userCsrf,
      body: { code: code1.code },
    }),
    apiCall(env, '/api/access-codes/redeem', {
      method: 'POST',
      cookie: userCookie,
      csrf: userCsrf,
      body: { code: code1.code },
    }),
  ]);
  const statuses = [raceA.status, raceB.status].sort();
  assert.deepEqual(statuses, [200, 409], 'Exactly one concurrent redemption should succeed');

  // Also test second user trying to redeem already-redeemed code1
  const user2Reg = await apiCall(env, '/api/auth/register', {
    method: 'POST',
    body: { username: 'dev2', email: 'dev2@example.com', password: 'StrongPassword123!' },
  });
  const dupRedeem = await apiCall(env, '/api/access-codes/redeem', {
    method: 'POST',
    cookie: user2Reg.cookie,
    csrf: user2Reg.data.csrfToken,
    body: { code: code1.code },
  });
  assert.equal(dupRedeem.status, 409);

  // 5. GitHub OAuth connection & Repository sync
  const ghStart = await apiCall(env, '/api/auth/github/start?mode=connect', { cookie: userCookie });
  assert.equal(ghStart.status, 200);
  const authUrl = new URL(ghStart.data.authorizeUrl);
  const oauthState = authUrl.searchParams.get('state');

  const ghCallback = await apiCall(env, `/api/auth/github/callback?code=mock_code&state=${encodeURIComponent(oauthState)}`, {
    cookie: userCookie,
  });
  assert.equal(ghCallback.status, 302);

  const syncRepos = await apiCall(env, '/api/github/repositories?sync=1', { cookie: userCookie });
  assert.equal(syncRepos.status, 200);
  assert.equal(syncRepos.data.repositories.length, 1);
  const repoId = syncRepos.data.repositories[0].id;

  // 6. ZIP upload with valid deflate archive + path traversal rejection
  const badZip = await createStoredZip([{ name: '../../etc/passwd', content: 'nope' }]);
  const badFd = new FormData();
  badFd.append('project_name', 'Bad Zip');
  badFd.append('zip', new File([badZip], 'bad.zip', { type: 'application/zip' }));
  const badUpload = await apiCall(env, '/api/uploads/projects', {
    method: 'POST',
    cookie: userCookie,
    csrf: userCsrf,
    body: badFd,
  });
  assert.equal(badUpload.status, 400);
  assert.equal(badUpload.data.error.code, 'PATH_TRAVERSAL');

  const goodZip = await createStoredZip([
    { name: 'index.html', content: '<h1>Hello</h1>' },
    { name: 'styles/style.css', content: 'body { color: #fff; }' },
    { name: 'src/app.js', content: 'console.log("app");' },
    { name: 'src/dashboard.js', content: 'console.log("dash");' },
    { name: 'README.md', content: '# Demo Repo' },
  ]);
  const goodFd = new FormData();
  goodFd.append('project_name', 'Five File Project');
  goodFd.append('zip', new File([goodZip], 'project.zip', { type: 'application/zip' }));
  const zipUpload = await apiCall(env, '/api/uploads/projects', {
    method: 'POST',
    cookie: userCookie,
    csrf: userCsrf,
    body: goodFd,
  });
  assert.equal(zipUpload.status, 201);
  assert.equal(zipUpload.data.files.length, 5);
  const projectId = zipUpload.data.project.id;

  // 7. Independent scheduling (2 files due immediately in past, 3 files in future) + edit/pause/resume/cancel
  const pastIso = new Date(Date.now() - 60_000).toISOString();
  const futureIso = new Date(Date.now() + 3_600_000).toISOString();
  const schedItems = zipUpload.data.files.map((f, idx) => ({
    file_id: f.id,
    target_path: f.file_path,
    scheduled_at_utc: idx < 2 ? pastIso : futureIso,
    timezone: 'Asia/Kolkata',
    commit_message: `Add ${f.file_path}`,
  }));

  const schedRes = await apiCall(env, `/api/scheduler/projects/${projectId}/schedule`, {
    method: 'POST',
    cookie: userCookie,
    csrf: userCsrf,
    body: { repository_id: repoId, branch_name: 'main', mode: 'independent', items: schedItems },
  });
  assert.equal(schedRes.status, 201);
  assert.equal(schedRes.data.jobs.length, 5);

  // Pause & resume job #3, edit job #4, cancel job #5
  const job3 = schedRes.data.jobs[2].id;
  const job4 = schedRes.data.jobs[3].id;
  const job5 = schedRes.data.jobs[4].id;

  assert.equal((await apiCall(env, `/api/jobs/${job3}/pause`, { method: 'POST', cookie: userCookie, csrf: userCsrf })).status, 200);
  assert.equal((await apiCall(env, `/api/jobs/${job3}/resume`, { method: 'POST', cookie: userCookie, csrf: userCsrf })).status, 200);
  const edited = await apiCall(env, `/api/jobs/${job4}`, {
    method: 'PATCH',
    cookie: userCookie,
    csrf: userCsrf,
    body: { commit_message: 'Updated commit message for dashboard.js' },
  });
  assert.equal(edited.data.job.commit_message, 'Updated commit message for dashboard.js');
  assert.equal((await apiCall(env, `/api/jobs/${job5}/cancel`, { method: 'POST', cookie: userCookie, csrf: userCsrf })).status, 200);

  // 8. Cron execution (simulates browser closed) -> publishes first 2 due jobs, leaves future jobs untouched
  const cronSummary = await runCronScheduler(env);
  assert.equal(cronSummary.processed, 2);
  assert.equal(ghMock.state.commits.length, 2);

  // Re-running cron immediately should process 0 jobs (idempotent / no duplicate commits)
  const cronSecond = await runCronScheduler(env);
  assert.equal(cronSecond.processed, 0);

  // Check logs download
  const logTxt = await apiCall(env, `/api/jobs/${schedRes.data.jobs[0].id}/logs`, { cookie: userCookie });
  assert.equal(logTxt.status, 200);
  assert.match(logTxt.data, /Published/);

  // 9. Branch conflict detection & failed job retry recovery
  ghMock.state.simulateConflict = true;
  await apiCall(env, `/api/jobs/${job3}`, {
    method: 'PATCH',
    cookie: userCookie,
    csrf: userCsrf,
    body: { scheduled_at_utc: pastIso },
  });
  const conflictCron = await runCronScheduler(env);
  assert.equal(conflictCron.outcomes[0].status, 'Failed');
  assert.equal(conflictCron.outcomes[0].code, 'BRANCH_CONFLICT');

  ghMock.state.simulateConflict = false;
  const retryRes = await apiCall(env, `/api/jobs/${job3}/retry`, {
    method: 'POST',
    cookie: userCookie,
    csrf: userCsrf,
    body: { run_now: true, refresh_branch_sha: true },
  });
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.data.execution.status, 'Published');

  // 10. Smart Timeline: genuine diff comparison + identical version rejection + sequential publishing
  const tlUpload = await apiCall(env, '/api/uploads/projects', {
    method: 'POST',
    cookie: userCookie,
    csrf: userCsrf,
    body: {
      project_name: 'Timeline Versions',
      files: [
        { file_path: 'v1.js', content: 'const a = 1;\nconsole.log(a);' },
        { file_path: 'v2.js', content: 'const a = 1;\nconst b = 2;\nconsole.log(a + b);' },
        { file_path: 'v2-dup.js', content: 'const a = 1;\nconst b = 2;\nconsole.log(a + b);' },
      ],
    },
  });
  assert.equal(tlUpload.status, 201);
  const [v1File, v2File, v2DupFile] = tlUpload.data.files;

  // Reject identical consecutive versions (never create empty commits)
  const identReject = await apiCall(env, '/api/timelines', {
    method: 'POST',
    cookie: userCookie,
    csrf: userCsrf,
    body: {
      repository_id: repoId,
      branch_name: 'main',
      target_file_path: 'src/calc.js',
      title: 'Calc Timeline',
      versions: [
        { file_id: v2File.id, version_name: 'v2' },
        { file_id: v2DupFile.id, version_name: 'v2-dup' },
      ],
    },
  });
  assert.equal(identReject.status, 400);
  assert.equal(identReject.data.error.code, 'IDENTICAL_VERSION_DETECTED');

  const tlCreate = await apiCall(env, '/api/timelines', {
    method: 'POST',
    cookie: userCookie,
    csrf: userCsrf,
    body: {
      repository_id: repoId,
      branch_name: 'main',
      target_file_path: 'src/calc.js',
      title: 'Calc Timeline',
      versions: [
        { file_id: v1File.id, version_name: 'v1.js', commit_message: 'v1: initial calc' },
        { file_id: v2File.id, version_name: 'v2.js', commit_message: 'v2: add b summation' },
      ],
    },
  });
  assert.equal(tlCreate.status, 201);
  const tlId = tlCreate.data.timeline.id;

  const cmp = await apiCall(env, `/api/timelines/${tlId}/compare?from=1&to=2`, { cookie: userCookie });
  assert.equal(cmp.status, 200);
  assert.equal(cmp.data.diff.stats.added, 2);
  assert.equal(cmp.data.diff.stats.removed, 1);

  const tlSched = await apiCall(env, `/api/timelines/${tlId}/schedule`, {
    method: 'POST',
    cookie: userCookie,
    csrf: userCsrf,
    body: {
      publish_first_now: true,
      schedules: [
        { version_id: tlCreate.data.versions[0].id, scheduled_at_utc: pastIso, timezone: 'Asia/Kolkata' },
        { version_id: tlCreate.data.versions[1].id, scheduled_at_utc: futureIso, timezone: 'Asia/Kolkata' },
      ],
    },
  });
  assert.equal(tlSched.status, 201);
  assert.equal(tlSched.data.jobs[0].immediateExecution.status, 'Published');

  // 11. Commit Manager folder-wise preview
  const previewRes = await apiCall(env, '/api/commits/preview', {
    method: 'POST',
    cookie: userCookie,
    csrf: userCsrf,
    body: { project_id: projectId, strategy: 'folder_wise' },
  });
  assert.equal(previewRes.status, 200);
  assert.equal(previewRes.data.totalCommits, 3); // root (index.html, README.md), styles/, src/

  // 12. Contact form & Admin ticket triage
  const contactRes = await apiCall(env, '/api/contact', {
    method: 'POST',
    body: {
      name: 'Karan Dev',
      email: 'karan@example.com',
      category: 'Technical support',
      subject: 'Question about cron cadence',
      message: 'Does the scheduler run every minute on Cloudflare Workers?',
    },
  });
  assert.equal(contactRes.status, 201);

  const adminMsgs = await apiCall(env, '/api/admin/contact-messages', { cookie: adminCookie });
  assert.equal(adminMsgs.data.messages.length, 1);

  // 13. Dashboard summary returns real backend counts
  const dash = await apiCall(env, '/api/dashboard/summary', { cookie: userCookie });
  assert.equal(dash.status, 200);
  assert.ok(dash.data.metrics.total_successful_commits >= 4);

  // 14. GitHub disconnect & Account deletion cleans up R2 objects
  const r2CountBefore = env.STORAGE.store.size;
  assert.ok(r2CountBefore > 0);
  const delAcc = await apiCall(env, '/api/auth/account', {
    method: 'DELETE',
    cookie: userCookie,
    csrf: userCsrf,
    body: { confirm: 'DELETE' },
  });
  assert.equal(delAcc.status, 200);
  assert.equal(env.STORAGE.store.size, 0, 'Deleting account should purge user R2 objects');
});
