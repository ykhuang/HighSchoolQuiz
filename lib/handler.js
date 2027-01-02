import crypto from 'node:crypto';
import { getStore, normalizeState } from './store.js';

export function taipeiDate() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });
}

export function taipeiTimestamp() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = map.hour === '24' ? '00' : map.hour;
  return `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}:${map.second}`;
}

function getAdminSecret() {
  return (process.env.ADMIN_PASSWORD || process.env.ADMIN_TOKEN || '').trim();
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractAdminToken(req) {
  const auth = req.headers.authorization || req.headers.Authorization || '';
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const headerToken = req.headers['x-admin-token'] || req.headers['X-Admin-Token'] || '';
  return String(headerToken).trim();
}

function requireAdmin(req) {
  const secret = getAdminSecret();
  if (!secret) return { ok: true };
  const token = extractAdminToken(req);
  if (!token || !safeEqual(token, secret)) {
    return { ok: false, error: '需要管理員密碼驗證，請先於後台登入。' };
  }
  return { ok: true };
}

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body.trim()) return JSON.parse(req.body);
  const chunks = [];
  let total = 0;
  const MAX_BYTES = 4 * 1024 * 1024; // 4 MB
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BYTES) {
      const err = new Error('請求內容過大（上限 4 MB）');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function normalizeAnswer(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replaceAll('’', "'")
    .replaceAll('‘', "'");
}

function validateAndNormalizeQuiz(input, fallbackId = null) {
  if (!input || typeof input !== 'object') {
    throw new Error('題卷格式錯誤，必須為 JSON 物件。');
  }
  const id = String(input.id || fallbackId || '').trim();
  if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/.test(id)) {
    throw new Error('題卷 ID 僅能使用英數字、連字號（-）或底線（_），長度 2–64 字元。');
  }
  const course = String(input.course || '').trim();
  const title = String(input.title || '').trim();
  const createdDate = String(input.created_date || input.createdDate || taipeiDate()).trim();
  const scope = String(input.scope || '').trim();

  if (!course) throw new Error('請填寫課次／分類（course）。');
  if (!title) throw new Error('請填寫題卷標題（title）。');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(createdDate)) {
    throw new Error('建立日期格式須為 YYYY-MM-DD。');
  }

  let rawQuestions = input.questions;
  if (!rawQuestions && typeof input.questions_json === 'string') {
    rawQuestions = JSON.parse(input.questions_json);
  }
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    throw new Error('題卷至少需包含 1 題題目。');
  }

  const questions = rawQuestions.map((item, idx) => {
    const num = idx + 1;
    if (!item || typeof item !== 'object') {
      throw new Error(`第 ${num} 題格式不正確。`);
    }
    const q = String(item.q ?? item.question ?? '').trim();
    const a = String(item.a ?? item.answer ?? '').trim();
    const e = String(item.e ?? item.explanation ?? '').trim();
    const rawChoices = item.c ?? item.choices ?? [];
    const c = Array.isArray(rawChoices)
      ? rawChoices.map((x) => String(x || '').trim()).filter(Boolean)
      : [];

    if (!q) throw new Error(`第 ${num} 題缺少題幹。`);
    if (!a) throw new Error(`第 ${num} 題缺少正確答案。`);
    if (c.length > 0) {
      if (c.length < 2) throw new Error(`第 ${num} 題為選擇題，至少需有 2 個選項。`);
      const normA = normalizeAnswer(a);
      if (!c.some((opt) => normalizeAnswer(opt) === normA)) {
        throw new Error(`第 ${num} 題正確答案「${a}」未出現在選項中。`);
      }
    }
    const normalizedItem = { q, a, c, e };
    if (item.stage !== undefined && item.stage !== null && item.stage !== '') {
      const stageNum = Number(item.stage);
      if (Number.isInteger(stageNum) && stageNum >= 1 && stageNum <= 10) {
        normalizedItem.stage = stageNum;
      }
    }
    if (item.section) normalizedItem.section = String(item.section).trim().slice(0, 120);
    if (item.audio) normalizedItem.audio = String(item.audio).trim().slice(0, 500);
    if (item.audioNote) normalizedItem.audioNote = String(item.audioNote).trim().slice(0, 200);
    if (item.image) normalizedItem.image = String(item.image).trim().slice(0, 500);
    if (item.imageAlt) normalizedItem.imageAlt = String(item.imageAlt).trim().slice(0, 200);
    if (item.script) normalizedItem.script = String(item.script).trim().slice(0, 3000);
    if (item.table && typeof item.table === 'object' && Array.isArray(item.table.headers) && Array.isArray(item.table.rows)) {
      normalizedItem.table = {
        caption: item.table.caption ? String(item.table.caption).trim().slice(0, 160) : '',
        headers: item.table.headers.map((h) => String(h ?? '').trim()).slice(0, 10),
        rows: item.table.rows
          .filter((r) => Array.isArray(r))
          .slice(0, 30)
          .map((r) => r.map((cell) => String(cell ?? '').trim()).slice(0, 10)),
      };
    }
    return normalizedItem;
  });

  return {
    id,
    course: course.slice(0, 80),
    title: title.slice(0, 160),
    created_date: createdDate,
    scope: scope.slice(0, 1000),
    questions,
  };
}

function serializeQuizForApi(quiz, { archivedAt = null, completed = 0, attemptCount = 0 } = {}) {
  return {
    id: quiz.id,
    course: quiz.course,
    title: quiz.title,
    created_date: quiz.created_date,
    scope: quiz.scope,
    questions: quiz.questions,
    questions_json: JSON.stringify(quiz.questions),
    archived_at: archivedAt,
    completed,
    attempt_count: attemptCount,
  };
}

export async function handleApiRequest(req, res) {
  const host = req.headers.host || 'localhost';
  const url = new URL(req.url || '/', `http://${host}`);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const method = (req.method || 'GET').toUpperCase();
  const store = getStore();

  try {
    // ------------------------------------------------------------------------
    // GET /api/config & /api/health
    // ------------------------------------------------------------------------
    if ((pathname === '/api/config' || pathname === '/api/health') && method === 'GET') {
      const state = await store.readState();
      const archivedCount = state.quizzes.filter((q) => Boolean(state.archives[q.id])).length;
      return sendJson(res, 200, {
        ok: true,
        version: '2.0.0',
        storageMode: store.mode,
        persisted: store.persisted,
        adminAuthRequired: Boolean(getAdminSecret()),
        today: taipeiDate(),
        stats: {
          totalQuizzes: state.quizzes.length,
          activeQuizzes: state.quizzes.length - archivedCount,
          archivedQuizzes: archivedCount,
          goals: state.goals.length,
          attempts: state.attempts.length,
        },
      });
    }

    // ------------------------------------------------------------------------
    // POST /api/admin/login
    // ------------------------------------------------------------------------
    if (pathname === '/api/admin/login' && method === 'POST') {
      const secret = getAdminSecret();
      if (!secret) {
        return sendJson(res, 200, { ok: true, adminAuthRequired: false });
      }
      const body = await readJsonBody(req);
      const pw = String(body.password || '').trim();
      if (!pw || !safeEqual(pw, secret)) {
        return sendJson(res, 401, { error: '管理員密碼不正確。' });
      }
      return sendJson(res, 200, { ok: true, adminAuthRequired: true });
    }

    // ------------------------------------------------------------------------
    // GET /api/quizzes (public)
    // ------------------------------------------------------------------------
    if (pathname === '/api/quizzes' && method === 'GET') {
      const state = await store.readState();
      const learnerCode = (url.searchParams.get('code') || '').trim().slice(0, 32);
      const archivedParam = url.searchParams.get('archived');
      const wantArchived = archivedParam === '1' || archivedParam === 'true';
      const wantAll = archivedParam === 'all';

      const completedSet = new Set();
      const attemptCountByQuiz = new Map();
      for (const a of state.attempts) {
        attemptCountByQuiz.set(a.quiz_id, (attemptCountByQuiz.get(a.quiz_id) || 0) + 1);
        if (learnerCode && a.learner_code === learnerCode) {
          completedSet.add(a.quiz_id);
        }
      }

      const filtered = state.quizzes
        .filter((q) => {
          const isArch = Boolean(state.archives[q.id]);
          if (wantAll) return true;
          return wantArchived ? isArch : !isArch;
        })
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((q) =>
          serializeQuizForApi(q, {
            archivedAt: state.archives[q.id] || null,
            completed: completedSet.has(q.id) ? 1 : 0,
            attemptCount: attemptCountByQuiz.get(q.id) || 0,
          })
        );

      return sendJson(res, 200, filtered);
    }

    // ------------------------------------------------------------------------
    // GET /api/quizzes/:id (public)
    // ------------------------------------------------------------------------
    if (pathname.startsWith('/api/quizzes/') && method === 'GET') {
      const id = decodeURIComponent(pathname.slice('/api/quizzes/'.length));
      const state = await store.readState();
      const quiz = state.quizzes.find((q) => q.id === id);
      if (!quiz) return sendJson(res, 404, { error: '找不到指定的題卷。' });
      const learnerCode = (url.searchParams.get('code') || '').trim().slice(0, 32);
      const completed =
        learnerCode && state.attempts.some((a) => a.quiz_id === id && a.learner_code === learnerCode) ? 1 : 0;
      return sendJson(
        res,
        200,
        serializeQuizForApi(quiz, {
          archivedAt: state.archives[id] || null,
          completed,
        })
      );
    }

    // ------------------------------------------------------------------------
    // GET /api/goals (public) | POST /api/goals (admin) | DELETE /api/goals/:id (admin)
    // ------------------------------------------------------------------------
    if (pathname === '/api/goals' && method === 'GET') {
      const state = await store.readState();
      const goals = state.goals.slice().sort((a, b) => {
        const cmp = a.target_date.localeCompare(b.target_date);
        return cmp !== 0 ? cmp : a.id - b.id;
      });
      return sendJson(res, 200, goals);
    }

    if (pathname === '/api/goals' && method === 'POST') {
      const auth = requireAdmin(req);
      if (!auth.ok) return sendJson(res, 401, { error: auth.error });
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim().slice(0, 80);
      const targetDate = String(body.targetDate || body.target_date || '').trim();
      if (!name || !/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
        return sendJson(res, 400, { error: '請提供目標名稱與日期（YYYY-MM-DD）。' });
      }
      const created = await store.mutate((state) => {
        const nextId = state.goals.reduce((m, g) => Math.max(m, Number(g.id) || 0), 0) + 1;
        const goal = { id: nextId, name, target_date: targetDate };
        state.goals.push(goal);
        return goal;
      });
      return sendJson(res, 201, { ok: true, id: created.id, goal: created });
    }

    if (pathname.startsWith('/api/goals/') && method === 'DELETE') {
      const auth = requireAdmin(req);
      if (!auth.ok) return sendJson(res, 401, { error: auth.error });
      const id = Number(pathname.slice('/api/goals/'.length));
      if (!Number.isInteger(id)) return sendJson(res, 400, { error: '無效的目標 ID。' });
      await store.mutate((state) => {
        state.goals = state.goals.filter((g) => Number(g.id) !== id);
      });
      return sendJson(res, 200, { ok: true });
    }

    // ------------------------------------------------------------------------
    // GET /api/attempts (public by learnerCode) | POST /api/attempts (public)
    // ------------------------------------------------------------------------
    if (pathname === '/api/attempts' && method === 'GET') {
      const learnerCode = (url.searchParams.get('code') || '').trim().slice(0, 32);
      if (!learnerCode) return sendJson(res, 200, []);
      const state = await store.readState();
      const quizTitleMap = new Map(state.quizzes.map((q) => [q.id, q.title]));
      const rows = state.attempts
        .filter((a) => a.learner_code === learnerCode)
        .slice()
        .sort((a, b) => b.id - a.id)
        .slice(0, 50)
        .map((a) => ({
          id: a.id,
          quiz_id: a.quiz_id,
          title: quizTitleMap.get(a.quiz_id) || a.quiz_id,
          score: a.score,
          total: a.total,
          wrong: Array.isArray(a.wrong) ? a.wrong : [],
          audio_stats: a.audio_stats || null,
          stage_stats: a.stage_stats || null,
          submitted_at: a.submitted_at,
        }));
      return sendJson(res, 200, rows);
    }

    if (pathname === '/api/attempts' && method === 'POST') {
      const body = await readJsonBody(req);
      const learnerCode = String(body.learnerCode || '').trim().slice(0, 32);
      const quizId = String(body.quizId || '').trim();
      const score = Number(body.score);
      const total = Number(body.total);
      if (!learnerCode || !quizId || !Number.isFinite(score) || !Number.isFinite(total)) {
        return sendJson(res, 400, { error: '缺少必要作答資訊。' });
      }
      const wrong = Array.isArray(body.wrong) ? body.wrong.slice(0, 200) : [];
      let audioStats = null;
      if (body.audioStats && typeof body.audioStats === 'object') {
        const rawTracks = Array.isArray(body.audioStats.tracks) ? body.audioStats.tracks.slice(0, 100) : [];
        const tracks = rawTracks.map((t) => ({
          index: Number(t.index) || 0,
          label: String(t.label || '').trim().slice(0, 60),
          plays: Math.max(0, Math.round(Number(t.plays) || 0)),
        }));
        audioStats = {
          examMode: Boolean(body.audioStats.examMode),
          maxPlays: body.audioStats.examMode ? 2 : null,
          totalPlays: tracks.reduce((sum, t) => sum + t.plays, 0),
          overTwoCount: tracks.filter((t) => t.plays > 2).length,
          tracks,
        };
      }
      let stageStats = null;
      if (body.stageStats && typeof body.stageStats === 'object') {
        const s1 = Number(body.stageStats.stage1Score);
        const t1 = Number(body.stageStats.stage1Total);
        const s2 = Number(body.stageStats.stage2Score);
        const t2 = Number(body.stageStats.stage2Total);
        if ([s1, t1, s2, t2].every(Number.isFinite)) {
          stageStats = {
            stage1Score: Math.max(0, Math.round(s1)),
            stage1Total: Math.max(1, Math.round(t1)),
            stage2Score: Math.max(0, Math.round(s2)),
            stage2Total: Math.max(1, Math.round(t2)),
          };
        }
      }
      const saved = await store.mutate((state) => {
        const exists = state.quizzes.some((q) => q.id === quizId);
        if (!exists) {
          const err = new Error('找不到對應的題卷。');
          err.status = 404;
          throw err;
        }
        const nextId = state.attempts.reduce((m, a) => Math.max(m, Number(a.id) || 0), 0) + 1;
        const attempt = {
          id: nextId,
          learner_code: learnerCode,
          quiz_id: quizId,
          score: Math.max(0, Math.round(score)),
          total: Math.max(1, Math.round(total)),
          wrong,
          ...(audioStats ? { audio_stats: audioStats } : {}),
          ...(stageStats ? { stage_stats: stageStats } : {}),
          submitted_at: taipeiTimestamp(),
        };
        state.attempts.push(attempt);
        return attempt;
      });
      return sendJson(res, 201, { ok: true, id: saved.id, submitted_at: saved.submitted_at });
    }

    // ------------------------------------------------------------------------
    // ADMIN: GET /api/admin/attempts
    // ------------------------------------------------------------------------
    if (pathname === '/api/admin/attempts' && method === 'GET') {
      const auth = requireAdmin(req);
      if (!auth.ok) return sendJson(res, 401, { error: auth.error });
      const state = await store.readState();
      const filterCode = (url.searchParams.get('code') || '').trim().toLowerCase();
      const quizTitleMap = new Map(state.quizzes.map((q) => [q.id, q.title]));
      const rows = state.attempts
        .slice()
        .sort((a, b) => b.id - a.id)
        .filter((a) => !filterCode || a.learner_code.toLowerCase().includes(filterCode))
        .map((a) => ({
          id: a.id,
          learner_code: a.learner_code,
          quiz_id: a.quiz_id,
          title: quizTitleMap.get(a.quiz_id) || a.quiz_id,
          score: a.score,
          total: a.total,
          audio_stats: a.audio_stats || null,
          stage_stats: a.stage_stats || null,
          submitted_at: a.submitted_at,
        }));
      return sendJson(res, 200, rows);
    }

    // ------------------------------------------------------------------------
    // ADMIN: Quizzes CRUD (Publish / Edit / Delete without touching source code)
    // ------------------------------------------------------------------------
    if (pathname === '/api/admin/quizzes' && method === 'GET') {
      const auth = requireAdmin(req);
      if (!auth.ok) return sendJson(res, 401, { error: auth.error });
      const state = await store.readState();
      const attemptCounts = new Map();
      for (const a of state.attempts) {
        attemptCounts.set(a.quiz_id, (attemptCounts.get(a.quiz_id) || 0) + 1);
      }
      const rows = state.quizzes
        .slice()
        .sort((a, b) => (b.created_date + b.id).localeCompare(a.created_date + a.id))
        .map((q) =>
          serializeQuizForApi(q, {
            archivedAt: state.archives[q.id] || null,
            attemptCount: attemptCounts.get(q.id) || 0,
          })
        );
      return sendJson(res, 200, rows);
    }

    if (pathname === '/api/admin/quizzes' && method === 'POST') {
      const auth = requireAdmin(req);
      if (!auth.ok) return sendJson(res, 401, { error: auth.error });
      const body = await readJsonBody(req);
      const overwrite = Boolean(body.overwrite);
      const rawItems = Array.isArray(body)
        ? body
        : Array.isArray(body.quizzes)
          ? body.quizzes
          : [body];

      if (!rawItems.length) {
        return sendJson(res, 400, { error: '請提供至少一份題卷資料。' });
      }

      const normalized = rawItems.map((item) => validateAndNormalizeQuiz(item));

      const summary = await store.mutate((state) => {
        const indexById = new Map(state.quizzes.map((q, i) => [q.id, i]));
        const created = [];
        const updated = [];
        const conflicts = [];

        for (const qz of normalized) {
          if (indexById.has(qz.id)) {
            if (!overwrite) {
              conflicts.push(qz.id);
              continue;
            }
            state.quizzes[indexById.get(qz.id)] = qz;
            updated.push(qz.id);
          } else {
            indexById.set(qz.id, state.quizzes.length);
            state.quizzes.push(qz);
            created.push(qz.id);
          }
        }

        if (conflicts.length && created.length === 0 && updated.length === 0) {
          const err = new Error(`題卷 ID 已存在：${conflicts.join('、')}。若要更新請改用編輯或勾選覆寫。`);
          err.status = 409;
          throw err;
        }
        return { created, updated, conflicts };
      });

      return sendJson(res, 201, { ok: true, ...summary });
    }

    if (pathname.startsWith('/api/admin/quizzes/') && method === 'PUT') {
      const auth = requireAdmin(req);
      if (!auth.ok) return sendJson(res, 401, { error: auth.error });
      const targetId = decodeURIComponent(pathname.slice('/api/admin/quizzes/'.length));
      const body = await readJsonBody(req);
      const normalized = validateAndNormalizeQuiz(body, targetId);
      normalized.id = targetId;

      await store.mutate((state) => {
        const idx = state.quizzes.findIndex((q) => q.id === targetId);
        if (idx === -1) {
          const err = new Error('找不到要編輯的題卷。');
          err.status = 404;
          throw err;
        }
        state.quizzes[idx] = normalized;
      });
      return sendJson(res, 200, { ok: true, quiz: serializeQuizForApi(normalized) });
    }

    if (pathname.startsWith('/api/admin/quizzes/') && method === 'DELETE') {
      const auth = requireAdmin(req);
      if (!auth.ok) return sendJson(res, 401, { error: auth.error });
      const targetId = decodeURIComponent(pathname.slice('/api/admin/quizzes/'.length));
      const deleted = await store.mutate((state) => {
        const before = state.quizzes.length;
        state.quizzes = state.quizzes.filter((q) => q.id !== targetId);
        delete state.archives[targetId];
        return before !== state.quizzes.length;
      });
      if (!deleted) return sendJson(res, 404, { error: '找不到要刪除的題卷。' });
      return sendJson(res, 200, { ok: true });
    }

    // ------------------------------------------------------------------------
    // ADMIN: Archive management
    // ------------------------------------------------------------------------
    if (pathname === '/api/admin/archive' && method === 'GET') {
      const auth = requireAdmin(req);
      if (!auth.ok) return sendJson(res, 401, { error: auth.error });
      const state = await store.readState();
      const archived = state.quizzes
        .filter((q) => Boolean(state.archives[q.id]))
        .map((q) => ({
          id: q.id,
          title: q.title,
          course: q.course,
          created_date: q.created_date,
          archived_at: state.archives[q.id],
        }))
        .sort((a, b) => {
          const cmp = b.archived_at.localeCompare(a.archived_at);
          return cmp !== 0 ? cmp : b.created_date.localeCompare(a.created_date);
        });
      const activeCount = state.quizzes.length - archived.length;
      return sendJson(res, 200, {
        activeCount,
        archivedCount: archived.length,
        lastArchivedAt: archived.length ? archived[0].archived_at : null,
        archived,
      });
    }

    if (pathname === '/api/admin/archive' && method === 'POST') {
      const auth = requireAdmin(req);
      if (!auth.ok) return sendJson(res, 401, { error: auth.error });
      const body = await readJsonBody(req).catch(() => ({}));
      const singleId = body && body.quizId ? String(body.quizId).trim() : '';
      const today = taipeiDate();

      const count = await store.mutate((state) => {
        if (singleId) {
          const exists = state.quizzes.some((q) => q.id === singleId);
          if (!exists) {
            const err = new Error('找不到指定的題卷。');
            err.status = 404;
            throw err;
          }
          if (state.archives[singleId]) return 0;
          state.archives[singleId] = today;
          return 1;
        }
        let changed = 0;
        for (const q of state.quizzes) {
          if (!state.archives[q.id]) {
            state.archives[q.id] = today;
            changed++;
          }
        }
        return changed;
      });
      return sendJson(res, 200, { ok: true, count });
    }

    if (pathname.startsWith('/api/admin/archive/') && method === 'DELETE') {
      const auth = requireAdmin(req);
      if (!auth.ok) return sendJson(res, 401, { error: auth.error });
      const id = decodeURIComponent(pathname.slice('/api/admin/archive/'.length));
      if (!id) return sendJson(res, 400, { error: '無效的題卷 ID。' });
      await store.mutate((state) => {
        delete state.archives[id];
      });
      return sendJson(res, 200, { ok: true });
    }

    // ------------------------------------------------------------------------
    // ADMIN: Full Backup Export & Restore/Merge
    // ------------------------------------------------------------------------
    if (pathname === '/api/admin/backup' && method === 'GET') {
      const auth = requireAdmin(req);
      if (!auth.ok) return sendJson(res, 401, { error: auth.error });
      const state = await store.readState();
      return sendJson(res, 200, {
        ...state,
        exported_at: taipeiTimestamp(),
      });
    }

    if (pathname === '/api/admin/backup' && method === 'POST') {
      const auth = requireAdmin(req);
      if (!auth.ok) return sendJson(res, 401, { error: auth.error });
      const body = await readJsonBody(req);
      const mode = body.mode === 'replace' ? 'replace' : 'merge';
      const incoming = normalizeState(body.data || body);

      // Validate all incoming quizzes
      const cleanQuizzes = incoming.quizzes.map((q) => validateAndNormalizeQuiz(q));

      const stats = await store.mutate((state) => {
        if (mode === 'replace') {
          state.quizzes = cleanQuizzes;
          state.archives = incoming.archives;
          state.goals = incoming.goals;
          state.attempts = incoming.attempts;
          return {
            mode: 'replace',
            quizzes: state.quizzes.length,
            goals: state.goals.length,
            attempts: state.attempts.length,
          };
        }

        // Safe merge: add missing quizzes/goals/attempts without overwriting existing
        const existingQuizIds = new Set(state.quizzes.map((q) => q.id));
        let addedQuizzes = 0;
        for (const q of cleanQuizzes) {
          if (!existingQuizIds.has(q.id)) {
            state.quizzes.push(q);
            existingQuizIds.add(q.id);
            addedQuizzes++;
          }
        }
        for (const [qid, dt] of Object.entries(incoming.archives)) {
          if (!state.archives[qid] && existingQuizIds.has(qid)) {
            state.archives[qid] = String(dt);
          }
        }
        const existingGoals = new Set(state.goals.map((g) => `${g.name}::${g.target_date}`));
        let nextGoalId = state.goals.reduce((m, g) => Math.max(m, Number(g.id) || 0), 0);
        let addedGoals = 0;
        for (const g of incoming.goals) {
          const key = `${g.name}::${g.target_date}`;
          if (!existingGoals.has(key)) {
            nextGoalId++;
            state.goals.push({ id: nextGoalId, name: g.name, target_date: g.target_date });
            existingGoals.add(key);
            addedGoals++;
          }
        }
        const existingAttempts = new Set(
          state.attempts.map((a) => `${a.learner_code}::${a.quiz_id}::${a.submitted_at}`)
        );
        let nextAttemptId = state.attempts.reduce((m, a) => Math.max(m, Number(a.id) || 0), 0);
        let addedAttempts = 0;
        for (const a of incoming.attempts) {
          const key = `${a.learner_code}::${a.quiz_id}::${a.submitted_at}`;
          if (!existingAttempts.has(key)) {
            nextAttemptId++;
            state.attempts.push({
              id: nextAttemptId,
              learner_code: a.learner_code,
              quiz_id: a.quiz_id,
              score: a.score,
              total: a.total,
              wrong: Array.isArray(a.wrong) ? a.wrong : [],
              submitted_at: a.submitted_at,
            });
            existingAttempts.add(key);
            addedAttempts++;
          }
        }
        return { mode: 'merge', addedQuizzes, addedGoals, addedAttempts };
      });

      return sendJson(res, 200, { ok: true, ...stats });
    }

    return sendJson(res, 404, { error: '找不到指定的 API 路徑。' });
  } catch (err) {
    const status = err.status || (err instanceof SyntaxError ? 400 : 400);
    return sendJson(res, status, { error: err.message || '伺服器處理失敗。' });
  }
}
