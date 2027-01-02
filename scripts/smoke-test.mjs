import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eqp-smoke-'));
const tmpDb = path.join(tmpDir, 'db.json');
process.env.LOCAL_DB_PATH = tmpDb;
process.env.ADMIN_PASSWORD = 'test-secret-password';

const { default: vercelHandler } = await import('../api/index.js');
const { resolveRestRedisConfig } = await import('../lib/store.js');

// Verify prefixed Vercel Storage env var detection (e.g. YKHSQ_KV_REST_API_URL)
process.env.YKHSQ_KV_REST_API_URL = 'https://example.upstash.io';
process.env.YKHSQ_KV_REST_API_TOKEN = 'dummy-token';
const detected = resolveRestRedisConfig();
assert.equal(detected?.urlKey, 'YKHSQ_KV_REST_API_URL');
assert.equal(detected?.tokenKey, 'YKHSQ_KV_REST_API_TOKEN');
delete process.env.YKHSQ_KV_REST_API_URL;
delete process.env.YKHSQ_KV_REST_API_TOKEN;

const server = http.createServer((req, res) => {
  vercelHandler(req, res);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;
const adminHeaders = {
  Authorization: 'Bearer test-secret-password',
  'Content-Type': 'application/json',
};

try {
  // 1. Config & initial seeded counts
  const cfg = await fetch(`${base}/api/config`).then((r) => r.json());
  assert.equal(cfg.ok, true);
  assert.equal(cfg.storageMode, 'local-file');
  assert.equal(cfg.persisted, true);
  assert.equal(cfg.adminAuthRequired, true);
  assert.equal(cfg.stats.totalQuizzes, 87);
  assert.equal(cfg.stats.activeQuizzes, 39);
  assert.equal(cfg.stats.archivedQuizzes, 48);
  assert.equal(cfg.stats.goals, 1);
  assert.equal(cfg.stats.attempts, 40);

  // 2. Public quizzes active + archived
  const active = await fetch(`${base}/api/quizzes`).then((r) => r.json());
  const archived = await fetch(`${base}/api/quizzes?archived=1`).then((r) => r.json());
  assert.equal(active.length, 39);
  assert.equal(archived.length, 48);
  assert.ok(active.some((q) => q.id === 'exam3-26'));
  assert.ok(active.some((q) => q.id === 'exam3-37'));

  // 3. Admin auth check (must reject without password)
  const unauthResp = await fetch(`${base}/api/admin/quizzes`);
  assert.equal(unauthResp.status, 401);
  const badLogin = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'wrong' }),
  });
  assert.equal(badLogin.status, 401);
  const goodLogin = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'test-secret-password' }),
  });
  assert.equal(goodLogin.status, 200);

  // 4. Publish new quiz via API (no source code edits!)
  const newQuiz = {
    id: 'exam3-test-smoke',
    course: '三段（第八課）',
    title: '測試發布題卷',
    created_date: '2026-12-30',
    scope: 'abuse、highlight',
    questions: [
      { q: 'The report aims to ______ the issue.', c: ['highlight', 'lure', 'tame', 'strike'], a: 'highlight', e: 'highlight 意為凸顯。' },
      { q: 'Stop animal ______.', c: [], a: 'abuse', e: 'abuse 意為虐待。' },
    ],
  };
  const pubResp = await fetch(`${base}/api/admin/quizzes`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify(newQuiz),
  });
  assert.equal(pubResp.status, 201);

  const activeAfterPub = await fetch(`${base}/api/quizzes`).then((r) => r.json());
  assert.equal(activeAfterPub.length, 40);
  assert.ok(activeAfterPub.some((q) => q.id === 'exam3-test-smoke'));

  // 5. Duplicate ID without overwrite returns 409
  const dupResp = await fetch(`${base}/api/admin/quizzes`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify(newQuiz),
  });
  assert.equal(dupResp.status, 409);

  // 6. Edit quiz via PUT
  const editResp = await fetch(`${base}/api/admin/quizzes/exam3-test-smoke`, {
    method: 'PUT',
    headers: adminHeaders,
    body: JSON.stringify({ ...newQuiz, title: '測試發布題卷（已更新）' }),
  });
  assert.equal(editResp.status, 200);
  const fetchedOne = await fetch(`${base}/api/quizzes/exam3-test-smoke`).then((r) => r.json());
  assert.equal(fetchedOne.title, '測試發布題卷（已更新）');

  // 7. Submit attempt (with audioStats) and check completed=1 + persistence
  const attemptResp = await fetch(`${base}/api/attempts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      learnerCode: 'smoke-tester',
      quizId: 'exam3-test-smoke',
      score: 2,
      total: 2,
      wrong: [],
      audioStats: {
        examMode: true,
        tracks: [{ index: 1, label: '第 1 題', plays: 2 }],
      },
    }),
  });
  assert.equal(attemptResp.status, 201);
  const attemptsList = await fetch(`${base}/api/attempts?code=smoke-tester`).then((r) => r.json());
  assert.equal(attemptsList[0].audio_stats?.examMode, true);
  assert.equal(attemptsList[0].audio_stats?.totalPlays, 2);
  const withCode = await fetch(`${base}/api/quizzes?code=smoke-tester`).then((r) => r.json());
  const tested = withCode.find((q) => q.id === 'exam3-test-smoke');
  assert.equal(tested.completed, 1);

  // 8. Archive single quiz & restore
  const archResp = await fetch(`${base}/api/admin/archive`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ quizId: 'exam3-test-smoke' }),
  });
  assert.equal(archResp.status, 200);
  const activeAfterArch = await fetch(`${base}/api/quizzes`).then((r) => r.json());
  assert.equal(activeAfterArch.length, 39);

  const restoreResp = await fetch(`${base}/api/admin/archive/exam3-test-smoke`, {
    method: 'DELETE',
    headers: adminHeaders,
  });
  assert.equal(restoreResp.status, 200);
  const activeAfterRestore = await fetch(`${base}/api/quizzes`).then((r) => r.json());
  assert.equal(activeAfterRestore.length, 40);

  // 9. Backup export & delete quiz
  const backup = await fetch(`${base}/api/admin/backup`, { headers: adminHeaders }).then((r) => r.json());
  assert.equal(backup.quizzes.length, 88);
  assert.equal(backup.attempts.length, 41);

  const delResp = await fetch(`${base}/api/admin/quizzes/exam3-test-smoke`, {
    method: 'DELETE',
    headers: adminHeaders,
  });
  assert.equal(delResp.status, 200);

  console.log('ALL SMOKE TESTS PASSED! (9/9)');
} finally {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
