// 英文題卷入口 — 前端應用程式（前台作答 + 後台線上發布與管理）
let config = { storageMode: 'local-file', persisted: true, adminAuthRequired: false, today: '' };
let quizzes = [];
let activeQuiz = null;
let activeQuizBackRoute = 'home';
let sortDir = 'new';
let listSearch = '';
let goals = [];
let goalIndex = 0;
let listeningExamMode = false;
const EXAM_MAX_PLAYS = 2;
let audioPlayState = {}; // idx -> { plays, inProgress, maxReached, label }
let currentStagePhase = 0; // 0 = normal single-stage quiz, 1 = Stage 1, 2 = Stage 2
let stage1Result = null; // { score, total, wrong, allResults }

// Admin state
let adminTab = 'publish'; // publish | manage | goals | records
let publishSubMode = 'form'; // form | import
let adminQuizzes = [];
let adminFilter = 'all'; // all | active | archived
let adminSearch = '';
let recordPage = 1;
let recordFilter = '';
let editingQuizId = null;
let draftQuiz = null;
let adminFlash = null; // { type: 'ok'|'error'|'info', text: string }

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (x) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[x]);

const learnerCode = () => (localStorage.getItem('learnerCode') || '').trim();
const adminToken = () => (sessionStorage.getItem('adminToken') || '').trim();

function taipeiToday() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });
}

function dayDiff(dateStr) {
  return Math.round(
    (Date.parse(dateStr + 'T00:00:00') - Date.parse(taipeiToday() + 'T00:00:00')) / 86400000
  );
}

function normalizeAnswer(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replaceAll('’', "'")
    .replaceAll('‘', "'");
}

function getQuestions(quiz) {
  if (Array.isArray(quiz.questions)) return quiz.questions;
  if (typeof quiz.questions_json === 'string') {
    try {
      return JSON.parse(quiz.questions_json);
    } catch {
      return [];
    }
  }
  return [];
}

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.admin && adminToken()) {
    headers['Authorization'] = 'Bearer ' + adminToken();
  }
  const resp = await fetch(path, { ...opts, headers });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(data.error || `請求失敗（${resp.status}）`);
    err.status = resp.status;
    throw err;
  }
  return data;
}

async function refreshConfig() {
  try {
    config = await api('/api/config');
  } catch {
    // Keep defaults if offline
  }
}

function currentRoute() {
  const hash = location.hash || '';
  if (hash.startsWith('#/admin') || (!hash && location.pathname === '/admin')) return 'admin';
  if (hash.startsWith('#/archive') || (!hash && location.pathname === '/archive')) return 'archive';
  return 'home';
}

function navigate(routeName) {
  const target = routeName === 'admin' ? '#/admin' : routeName === 'archive' ? '#/archive' : '#/';
  if (location.hash === target) {
    route();
  } else {
    location.hash = target;
  }
}

function updateNavHighlight(routeName) {
  document.querySelectorAll('.nav-link').forEach((a) => {
    a.classList.toggle('active', a.dataset.route === routeName);
  });
}

// ============================================================================
// Floating Goal Countdown
// ============================================================================
async function renderGoals() {
  try {
    const raw = await api('/api/goals');
    const future = raw
      .filter((g) => dayDiff(g.target_date) >= 0)
      .sort((a, b) => dayDiff(a.target_date) - dayDiff(b.target_date));
    goals = future.length
      ? future
      : raw.slice().sort((a, b) => Math.abs(dayDiff(a.target_date)) - Math.abs(dayDiff(b.target_date)));
    goalIndex = Math.max(0, Math.min(goalIndex, Math.max(0, goals.length - 1)));
    paintGoal();
  } catch {
    // ignore
  }
}

function paintGoal() {
  const box = document.querySelector('#goals');
  box.classList.toggle('hidden', !goals.length);
  if (!goals.length) return;
  const g = goals[goalIndex];
  const n = dayDiff(g.target_date);
  const label =
    n > 0
      ? `距離 ${g.name} 還有 ${n} 天`
      : n === 0
        ? `${g.name} 就是今天`
        : `${g.name} 已過 ${Math.abs(n)} 天`;
  box.innerHTML =
    '<div class="goal-view">' +
    (goals.length > 1
      ? '<button type="button" aria-label="上一個目標" onclick="moveGoal(-1)">‹</button>'
      : '') +
    `<div class="goal-card"><strong>${esc(g.name)}</strong><div class="count">${esc(label)}</div><span class="meta">目標日期：${esc(g.target_date)}</span></div>` +
    (goals.length > 1
      ? '<button type="button" aria-label="下一個目標" onclick="moveGoal(1)">›</button>'
      : '') +
    '</div>' +
    (goals.length > 1 ? `<div class="goal-position">${goalIndex + 1} / ${goals.length}</div>` : '');
}

window.moveGoal = function (delta) {
  if (!goals.length) return;
  goalIndex = (goalIndex + delta + goals.length) % goals.length;
  paintGoal();
};

// ============================================================================
// Student Portal: Home & Archive & Quiz Taking
// ============================================================================
window.saveCode = function () {
  const input = document.querySelector('#code');
  const msg = document.querySelector('#codeMsg');
  const val = (input?.value || '').trim();
  if (!val) {
    if (msg) msg.textContent = '請先輸入學習代號。';
    return;
  }
  localStorage.setItem('learnerCode', val);
  if (msg) msg.textContent = `已儲存：${val}。正在更新完成狀態與紀錄。`;
  if (currentRoute() === 'archive') {
    loadQuizzes(true);
  } else {
    loadQuizzes(false);
    loadHistory();
  }
};

window.setSort = function (dir) {
  sortDir = dir;
  renderQuizList();
};

window.onListSearch = function (val) {
  listSearch = val.trim().toLowerCase();
  renderQuizList();
};

async function loadQuizzes(archived = false) {
  const q = new URLSearchParams();
  if (learnerCode()) q.set('code', learnerCode());
  if (archived) q.set('archived', '1');
  quizzes = await api('/api/quizzes?' + q.toString());
  renderQuizList();
}

function quizSummaryLabel(quiz) {
  const qs = getQuestions(quiz);
  const mcq = qs.filter((x) => Array.isArray(x.c) && x.c.length > 0).length;
  const fill = qs.length - mcq;
  const hasAudio = qs.some((x) => Boolean(x.audio));
  const isTwoStage = isTwoStageQuiz(qs);
  const prefix = hasAudio ? '🎧 聽力｜' : isTwoStage ? '🪜 兩階段｜' : '';
  if (fill === 0) return `${prefix}${qs.length} 題選擇`;
  if (mcq === 0) return `${prefix}${qs.length} 題填空`;
  return `${prefix}${qs.length} 題（${mcq} 選擇 / ${fill} 填空）`;
}

function isTwoStageQuiz(qs) {
  const s1 = qs.some((x) => Number(x.stage) === 1);
  const s2 = qs.some((x) => Number(x.stage) === 2);
  return s1 && s2;
}

function formatPromptHtml(str) {
  return esc(str).replace(/\*\*(.+?)\*\*/g, '<strong class="hl-word">$1</strong>');
}

function renderQuizList() {
  const list = document.querySelector('#list');
  if (!list) return;

  const filtered = quizzes.filter((q) => {
    if (!listSearch) return true;
    const hay = `${q.title} ${q.course} ${q.scope} ${q.created_date} ${q.id}`.toLowerCase();
    return hay.includes(listSearch);
  });

  const ordered = filtered.slice().sort((a, b) => {
    const x = (a.created_date + a.id).localeCompare(b.created_date + b.id);
    return sortDir === 'new' ? -x : x;
  });

  const toolbarHtml = `
    <div class="toolbar">
      <b>練習題卷（共 ${ordered.length} 份）</b>
      <div class="toolbar-right">
        <input type="search" class="search-input" value="${esc(listSearch)}" placeholder="搜尋課次、標題或單字…" oninput="onListSearch(this.value)" aria-label="搜尋題卷">
        <div class="sort-buttons">
          <button type="button" class="${sortDir === 'new' ? 'active' : ''}" onclick="setSort('new')">新到舊</button>
          <button type="button" class="${sortDir === 'old' ? 'active' : ''}" onclick="setSort('old')">舊到新</button>
        </div>
      </div>
    </div>`;

  if (!ordered.length) {
    list.innerHTML = toolbarHtml + '<section class="panel"><p class="meta">找不到符合條件的題卷。</p></section>';
    return;
  }

  list.innerHTML =
    toolbarHtml +
    ordered
      .map((q) => {
        const done = Number(q.completed) === 1;
        return `
          <article class="card ${done ? 'completed' : ''}">
            <div class="badges">
              <span class="tag">${esc(q.course)}</span>
              <span class="tag subtle">${esc(quizSummaryLabel(q))}</span>
              ${done ? '<span class="done">✓ 已完成</span>' : ''}
            </div>
            <h2>${esc(q.title)}</h2>
            <p class="meta">建立日期：${esc(q.created_date)}${q.archived_at ? '｜封存於：' + esc(q.archived_at) : ''}</p>
            <details>
              <summary>顯示出題範圍</summary>
              <p><b>出題範圍：</b>${esc(q.scope || '未註明')}</p>
            </details>
            <button type="button" onclick="openQuiz('${esc(q.id)}')">${done ? '再次練習' : '開始作答'}</button>
          </article>`;
      })
      .join('');
}

async function renderHome() {
  activeQuiz = null;
  activeQuizBackRoute = 'home';
  listSearch = '';
  const app = document.querySelector('#app');
  app.innerHTML = `
    <section class="panel">
      <b>學習代號</b>
      <p class="meta">輸入同一個代號，即可在不同設備查看自己的作答紀錄；已完成的題卷會以深色標示。</p>
      <div class="code-row">
        <input id="code" maxlength="32" size="10" value="${esc(learnerCode())}" placeholder="例如：yk-english" onkeydown="if(event.key==='Enter')saveCode()">
        <button type="button" class="btn-inline" onclick="saveCode()">儲存代號</button>
      </div>
      <p id="codeMsg" class="meta" aria-live="polite"></p>
    </section>
    <section id="list"><section class="panel"><p class="meta">載入題卷中…</p></section></section>
    <section id="history" class="panel hidden"></section>
  `;
  await Promise.all([loadQuizzes(false), renderGoals()]);
  if (learnerCode()) loadHistory();
}

async function renderArchive() {
  activeQuiz = null;
  activeQuizBackRoute = 'archive';
  listSearch = '';
  const app = document.querySelector('#app');
  app.innerHTML = `
    <button type="button" class="secondary" onclick="goBackHome()">← 返回題卷入口</button>
    <section class="panel">
      <span class="tag archived">封存題庫</span>
      <h2>歷次封存題卷</h2>
      <p class="meta">已封存的練習保留在此，仍可隨時練習並保存作答紀錄。</p>
    </section>
    <section id="list"><section class="panel"><p class="meta">載入封存題卷中…</p></section></section>
  `;
  await Promise.all([loadQuizzes(true), renderGoals()]);
}

window.goBackHome = function () {
  navigate('home');
};

window.goBackFromQuiz = function () {
  navigate(activeQuizBackRoute);
};

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function getAudioTrackLabel(q, idx) {
  return `第 ${idx + 1} 題${q.audioNote && q.audioNote.includes('共用') ? '（題組）' : ''}`;
}

function updateAudioBoxUI(idx) {
  const st = audioPlayState[idx];
  const box = document.querySelector(`#audioBox_${idx}`);
  const audio = document.querySelector(`#qAudio_${idx}`);
  if (!st || !box || !audio) return;

  const badge = box.querySelector('.play-badge');
  const speedWrap = box.querySelector('.speed-btns');
  const examWrap = box.querySelector('.exam-player');
  const examBtn = box.querySelector('.exam-play-btn');
  const locked = listeningExamMode && !st.inProgress && st.plays >= EXAM_MAX_PLAYS;

  if (badge) {
    badge.classList.remove('over-limit', 'locked');
    if (listeningExamMode) {
      const remain = Math.max(0, EXAM_MAX_PLAYS - st.plays);
      if (locked) {
        badge.textContent = `🔒 已播 ${st.plays} / ${EXAM_MAX_PLAYS} 次（已達上限）`;
        badge.classList.add('locked');
      } else {
        badge.textContent = `已播 ${st.plays} / ${EXAM_MAX_PLAYS} 次（剩餘 ${remain} 次）`;
      }
    } else {
      badge.textContent = `已播放 ${st.plays} 次`;
      if (st.plays > EXAM_MAX_PLAYS) badge.classList.add('over-limit');
    }
  }

  if (listeningExamMode) {
    audio.playbackRate = 1.0;
    audio.classList.add('hidden');
    if (speedWrap) speedWrap.classList.add('hidden');
    if (examWrap) examWrap.classList.remove('hidden');
    if (examBtn) {
      examBtn.disabled = locked;
      if (locked) {
        examBtn.textContent = `🔒 已達模擬考上限（${EXAM_MAX_PLAYS} / ${EXAM_MAX_PLAYS} 次）`;
      } else if (!audio.paused && !audio.ended) {
        examBtn.textContent = `⏸ 暫停播放（第 ${st.plays} / ${EXAM_MAX_PLAYS} 次）`;
      } else if (st.inProgress) {
        examBtn.textContent = `▶ 繼續播放（第 ${st.plays} / ${EXAM_MAX_PLAYS} 次）`;
      } else {
        examBtn.textContent = `▶ 開始播放（第 ${st.plays + 1} / ${EXAM_MAX_PLAYS} 次）`;
      }
    }
  } else {
    audio.classList.remove('hidden');
    if (speedWrap) speedWrap.classList.remove('hidden');
    if (examWrap) examWrap.classList.add('hidden');
  }
}

window.toggleExamPlay = function (idx) {
  const st = audioPlayState[idx];
  const audio = document.querySelector(`#qAudio_${idx}`);
  if (!st || !audio) return;
  if (!audio.paused && !audio.ended) {
    audio.pause();
    updateAudioBoxUI(idx);
    return;
  }
  if (listeningExamMode && !st.inProgress && st.plays >= EXAM_MAX_PLAYS) {
    updateAudioBoxUI(idx);
    return;
  }
  // Pause any other playing audio first
  Object.keys(audioPlayState).forEach((k) => {
    if (Number(k) !== idx) {
      const other = document.querySelector(`#qAudio_${k}`);
      if (other && !other.paused) other.pause();
    }
  });
  audio.playbackRate = 1.0;
  audio.play().catch(() => {});
};

window.toggleListeningExamMode = function (checked) {
  const anyPlayed = Object.values(audioPlayState).some((st) => st.plays > 0 || st.inProgress);
  if (!checked && listeningExamMode && anyPlayed) {
    if (!confirm('關閉模擬考模式將解除每段限播 2 次的限制，並改記為練習模式，確定嗎？')) {
      const cb = document.querySelector('#examModeToggle');
      if (cb) cb.checked = true;
      return;
    }
  }
  listeningExamMode = Boolean(checked);
  const desc = document.querySelector('#examModeDesc');
  const pill = document.querySelector('#examModePill');
  if (pill) {
    pill.textContent = listeningExamMode ? '模擬考模式（限播 2 次）' : '練習模式（不限次數）';
    pill.className = 'tag ' + (listeningExamMode ? 'exam-pill' : 'subtle');
  }
  if (desc) {
    desc.textContent = listeningExamMode
      ? '已開啟模擬考限制：每段音檔最多播放 2 次、固定 1.0x 標準語速，且不可倒轉重聽。'
      : '練習模式可自由重播與調整語速，系統仍會記錄每段音檔播放次數供交卷後檢視。';
  }
  Object.keys(audioPlayState).forEach((k) => {
    const idx = Number(k);
    const audio = document.querySelector(`#qAudio_${idx}`);
    const st = audioPlayState[idx];
    if (listeningExamMode && audio && !audio.paused && !st.inProgress && st.plays >= EXAM_MAX_PLAYS) {
      audio.pause();
    }
    if (listeningExamMode && audio) {
      audio.playbackRate = 1.0;
    }
    updateAudioBoxUI(idx);
  });
};

function bindAudioTrackers(qs) {
  audioPlayState = {};
  qs.forEach((x, i) => {
    if (!x.audio) return;
    audioPlayState[i] = {
      plays: 0,
      inProgress: false,
      maxReached: 0,
      label: getAudioTrackLabel(x, i),
    };
    const audio = document.querySelector(`#qAudio_${i}`);
    if (!audio) return;

    const updateProgress = () => {
      const box = document.querySelector(`#audioBox_${i}`);
      if (!box) return;
      const bar = box.querySelector('.exam-progress-fill');
      const timeEl = box.querySelector('.exam-time');
      const dur = audio.duration || 0;
      const cur = audio.currentTime || 0;
      if (bar) bar.style.width = dur > 0 ? Math.min(100, (cur / dur) * 100) + '%' : '0%';
      if (timeEl) timeEl.textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
    };

    audio.addEventListener('loadedmetadata', updateProgress);

    audio.addEventListener('play', () => {
      const st = audioPlayState[i];
      if (listeningExamMode && !st.inProgress && st.plays >= EXAM_MAX_PLAYS) {
        audio.pause();
        audio.currentTime = 0;
        updateAudioBoxUI(i);
        return;
      }
      if (!st.inProgress) {
        st.plays += 1;
        st.inProgress = true;
        st.maxReached = audio.currentTime || 0;
      }
      updateAudioBoxUI(i);
    });

    audio.addEventListener('pause', () => {
      updateAudioBoxUI(i);
    });

    audio.addEventListener('timeupdate', () => {
      const st = audioPlayState[i];
      if (audio.currentTime > st.maxReached) st.maxReached = audio.currentTime;
      updateProgress();
    });

    // Practice mode: if learner manually drags back to the beginning after listening > 3s, count as a replay
    audio.addEventListener('seeked', () => {
      const st = audioPlayState[i];
      if (!listeningExamMode && st.inProgress && st.maxReached >= 3 && audio.currentTime < 1.0) {
        st.plays += 1;
        st.maxReached = 0;
        updateAudioBoxUI(i);
      }
    });

    audio.addEventListener('ended', () => {
      const st = audioPlayState[i];
      st.inProgress = false;
      st.maxReached = 0;
      updateProgress();
      updateAudioBoxUI(i);
    });

    updateAudioBoxUI(i);
  });
}

window.setAudioSpeed = function (idx, rate, btn) {
  if (listeningExamMode) return;
  const audio = document.querySelector(`#qAudio_${idx}`);
  if (audio) audio.playbackRate = rate;
  const wrap = btn?.parentElement;
  if (wrap) {
    wrap.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
  }
};

function renderQuestionMedia(x, i) {
  let out = '';
  if (x.section) {
    out += `<div class="badges" style="margin-bottom:8px"><span class="tag section-badge">${esc(x.section)}</span></div>`;
  }
  if (x.image) {
    out += `<figure class="q-media"><img src="${esc(x.image)}" alt="${esc(x.imageAlt || '題目圖片')}" loading="lazy"></figure>`;
  }
  if (x.table && Array.isArray(x.table.headers) && Array.isArray(x.table.rows)) {
    out += `<div class="q-table-wrap"><table class="q-table">${
      x.table.caption ? `<caption>${esc(x.table.caption)}</caption>` : ''
    }<thead><tr>${x.table.headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${x.table.rows
      .map((r) => `<tr>${r.map((cell) => `<td>${esc(cell)}</td>`).join('')}</tr>`)
      .join('')}</tbody></table></div>`;
  }
  if (x.audio) {
    out += `
      <div class="audio-box" id="audioBox_${i}">
        <div class="audio-top">
          <span class="audio-label">🎧 聽力音檔${x.audioNote ? '｜' + esc(x.audioNote) : ''}</span>
          <div class="audio-meta-right">
            <span class="play-badge">已播放 0 次</span>
            <div class="speed-btns" role="group" aria-label="播放語速">
              <button type="button" onclick="setAudioSpeed(${i}, 0.85, this)">0.85x</button>
              <button type="button" class="active" onclick="setAudioSpeed(${i}, 1.0, this)">1.0x</button>
              <button type="button" onclick="setAudioSpeed(${i}, 1.15, this)">1.15x</button>
            </div>
          </div>
        </div>
        <audio id="qAudio_${i}" controls preload="metadata" src="${esc(x.audio)}">您的瀏覽器不支援音訊播放。</audio>
        <div class="exam-player hidden">
          <button type="button" class="btn-inline primary-blue exam-play-btn" onclick="toggleExamPlay(${i})">▶ 開始播放（第 1 / ${EXAM_MAX_PLAYS} 次）</button>
          <div class="exam-progress-wrap">
            <div class="exam-progress"><div class="exam-progress-fill"></div></div>
            <span class="exam-time meta">0:00 / 0:00</span>
          </div>
        </div>
      </div>`;
  } else if (x.audioNote) {
    out += `<p class="meta" style="margin:4px 0 8px">🎧 ${esc(x.audioNote)}</p>`;
  }
  return out;
}

function renderQuestionCardsHtml(entries) {
  return entries
    .map(({ x, i }) => {
      const isMcq = Array.isArray(x.c) && x.c.length > 0;
      const body = isMcq
        ? x.c
            .map(
              (v, optIdx) =>
                `<label class="opt"><input type="radio" name="q${i}" value="${esc(v)}"><span><b>${String.fromCharCode(65 + optIdx)}.</b> ${esc(v)}</span></label>`
            )
            .join('')
        : `<div style="margin:10px 0"><input type="text" name="q${i}" autocomplete="off" placeholder="請在此輸入答案" aria-label="第 ${i + 1} 題答案"></div>`;
      return `<article class="card">${renderQuestionMedia(x, i)}<b>${i + 1}. ${formatPromptHtml(x.q)}</b>${body}</article>`;
    })
    .join('');
}

function gradeQuestionEntries(entries) {
  const wrong = [];
  const allResults = [];
  let score = 0;

  entries.forEach(({ x, i }) => {
    const rad = document.querySelector(`input[type=radio][name=q${i}]:checked`)?.value;
    const txt = document.querySelector(`input[type=text][name=q${i}]`)?.value?.trim();
    const userAns = (rad !== undefined ? rad : txt || '').trim();
    const ok = Boolean(userAns) && normalizeAnswer(userAns) === normalizeAnswer(x.a);
    if (ok) score++;
    else {
      wrong.push({
        number: i + 1,
        question: x.q,
        yourAnswer: userAns || '未作答',
        answer: x.a,
        explanation: x.e,
      });
    }
    allResults.push({
      number: i + 1,
      ok,
      yourAnswer: userAns || '未作答',
      answer: x.a,
      explanation: x.e,
      script: x.script || '',
    });
  });

  return { score, total: entries.length, wrong, allResults };
}

function renderQuizView() {
  const qs = getQuestions(activeQuiz);
  const twoStage = isTwoStageQuiz(qs);
  const hasAudio = qs.some((x) => Boolean(x.audio));
  const currentCode = learnerCode();
  const backLabel = activeQuizBackRoute === 'archive' ? '← 返回封存題庫' : '← 返回題卷入口';

  const entries = qs
    .map((x, i) => ({ x, i }))
    .filter(({ x }) => {
      if (!twoStage) return true;
      return currentStagePhase === 2 ? Number(x.stage) === 2 : Number(x.stage) !== 2;
    });

  const stageBannerHtml = twoStage
    ? `<div class="stage-bar">
         <span class="stage-step ${currentStagePhase === 1 ? 'active' : 'done'}">1. 第一階段｜快速認識</span>
         <span class="stage-arrow">→</span>
         <span class="stage-step ${currentStagePhase === 2 ? 'active' : ''}">2. 第二階段｜進階實戰</span>
       </div>
       <p class="meta" style="margin:6px 0 0">${
         currentStagePhase === 1
           ? '先完成第一階段 10 題並立即查看批改結果；確認完單字意思後，再點擊下方按鈕進入第二階段（屆時會隱藏第一階段題目）。'
           : `第一階段已隱藏（第一階段得分：${stage1Result ? stage1Result.score + '/' + stage1Result.total : '—'}）。請以打亂順序的進階英文語境完成第二階段 10 題！`
       }</p>`
    : '';

  const submitBtnHtml = twoStage
    ? currentStagePhase === 1
      ? '<button type="button" id="submitStage1Btn" class="primary-blue" onclick="submitStage1()">送出第一階段並批改</button>'
      : '<button type="button" id="submitQuizBtn" onclick="submitStage2()">送出第二階段並保存完整紀錄</button>'
    : '<button type="button" id="submitQuizBtn" onclick="submitQuiz()">送出並保存紀錄</button>';

  document.querySelector('#app').innerHTML = `
    <button type="button" class="secondary" onclick="goBackFromQuiz()">${backLabel}</button>
    <section class="panel">
      <div class="badges">
        <span class="tag">${esc(activeQuiz.course)}</span>
        <span class="tag subtle">${esc(quizSummaryLabel(activeQuiz))}</span>
      </div>
      <h2>${esc(activeQuiz.title)}</h2>
      <p class="meta">建立日期：${esc(activeQuiz.created_date)}</p>
      <details>
        <summary>顯示出題範圍</summary>
        <p><b>出題範圍：</b>${esc(activeQuiz.scope || '未註明')}</p>
      </details>
      ${stageBannerHtml}
      ${
        hasAudio
          ? `<div class="exam-toggle-box">
               <div class="exam-toggle-head">
                 <label class="exam-toggle-label" for="examModeToggle">
                   <input type="checkbox" id="examModeToggle" onchange="toggleListeningExamMode(this.checked)">
                   <span>開啟模擬考模式（每段音檔限播 ${EXAM_MAX_PLAYS} 次）</span>
                 </label>
                 <span id="examModePill" class="tag subtle">練習模式（不限次數）</span>
               </div>
               <p id="examModeDesc" class="meta" style="margin:4px 0 0">練習模式可自由重播與調整語速，系統仍會記錄每段音檔播放次數供交卷後檢視。</p>
             </div>`
          : ''
      }
      ${
        !currentCode
          ? `<div class="banner warn">尚未輸入學習代號；送出前請先在此輸入代號以保存紀錄：
               <div class="code-row"><input id="inlineCode" maxlength="32" size="10" placeholder="輸入學習代號"></div>
             </div>`
          : `<p class="meta">目前作答代號：<b>${esc(currentCode)}</b></p>`
      }
    </section>
    <div id="quizStageQuestions">${renderQuestionCardsHtml(entries)}</div>
    ${submitBtnHtml}
    <section id="feedback"></section>
  `;
  if (hasAudio) bindAudioTrackers(qs);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

window.openQuiz = function (id, fromList = null) {
  const pool = fromList || quizzes;
  activeQuiz = pool.find((x) => x.id === id);
  if (!activeQuiz) return;
  const qs = getQuestions(activeQuiz);
  listeningExamMode = false;
  stage1Result = null;
  currentStagePhase = isTwoStageQuiz(qs) ? 1 : 0;
  renderQuizView();
};

function ensureLearnerCodeForSubmit() {
  let codeVal = learnerCode();
  if (!codeVal) {
    const inlineInput = document.querySelector('#inlineCode');
    const inlineVal = (inlineInput?.value || '').trim();
    if (!inlineVal) {
      alert('請先輸入學習代號再送出作答。');
      inlineInput?.focus();
      return null;
    }
    localStorage.setItem('learnerCode', inlineVal);
    codeVal = inlineVal;
  }
  return codeVal;
}

window.submitStage1 = function () {
  const qs = getQuestions(activeQuiz);
  const stage1Entries = qs.map((x, i) => ({ x, i })).filter(({ x }) => Number(x.stage) !== 2);
  const res = gradeQuestionEntries(stage1Entries);
  stage1Result = res;

  // Preserve inline learner code if typed during Stage 1
  const inlineVal = (document.querySelector('#inlineCode')?.value || '').trim();
  if (inlineVal && !learnerCode()) {
    localStorage.setItem('learnerCode', inlineVal);
  }

  // Lock Stage 1 inputs so user sees graded choices cleanly before moving on
  document.querySelectorAll('#quizStageQuestions input').forEach((el) => {
    el.disabled = true;
  });
  const btn = document.querySelector('#submitStage1Btn');
  if (btn) btn.classList.add('hidden');

  const wrongHtml = res.wrong
    .map(
      (w) => `
        <div class="wrong-item">
          <b>第 ${w.number} 題｜你的答案：</b>${esc(w.yourAnswer)}　<b>正解：</b>${esc(w.answer)}
          ${w.explanation ? `<br><span class="meta">${esc(w.explanation)}</span>` : ''}
        </div>`
    )
    .join('');

  const allHtml = res.allResults
    .map(
      (r) => `
        <div class="${r.ok ? 'correct-item' : 'wrong-item'}">
          <b>第 ${r.number} 題（${r.ok ? '✓ 正確' : '✗ 錯誤'}）｜正解：</b>${esc(r.answer)}
          ${r.explanation ? `<br><span class="meta">${esc(r.explanation)}</span>` : ''}
        </div>`
    )
    .join('');

  document.querySelector('#feedback').innerHTML = `
    <div class="result">
      <b>第一階段得分：${res.score} / ${res.total}</b>
      <p>${res.wrong.length ? '先快速看過下方錯題與字義解析，準備好後點擊下方按鈕進入第二階段（第一階段題目與答案將會隱藏）。' : '第一階段全對！點擊下方按鈕進入打亂順序的第二階段進階實戰。'}</p>
      ${wrongHtml}
      <details style="margin-top:12px">
        <summary>展開第一階段全部 ${res.total} 題字義與搭配</summary>
        ${allHtml}
      </details>
      <button type="button" id="startStage2Btn" style="margin-top:16px" onclick="startStage2()">開始第二階段作答（隱藏第一階段）→</button>
    </div>`;
  document.querySelector('#feedback').scrollIntoView({ behavior: 'smooth', block: 'start' });
};

window.startStage2 = function () {
  currentStagePhase = 2;
  renderQuizView();
};

window.submitStage2 = async function () {
  const codeVal = ensureLearnerCodeForSubmit();
  if (!codeVal) return;

  const btn = document.querySelector('#submitQuizBtn');
  if (btn) btn.disabled = true;

  const qs = getQuestions(activeQuiz);
  const stage2Entries = qs.map((x, i) => ({ x, i })).filter(({ x }) => Number(x.stage) === 2);
  const res2 = gradeQuestionEntries(stage2Entries);
  const res1 = stage1Result || { score: 0, total: qs.length - res2.total, wrong: [], allResults: [] };

  const totalScore = res1.score + res2.score;
  const totalCount = res1.total + res2.total;
  const combinedWrong = [...res1.wrong, ...res2.wrong];
  const combinedAll = [...res1.allResults, ...res2.allResults];

  try {
    await api('/api/attempts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        learnerCode: codeVal,
        quizId: activeQuiz.id,
        score: totalScore,
        total: totalCount,
        wrong: combinedWrong,
        stageStats: {
          stage1Score: res1.score,
          stage1Total: res1.total,
          stage2Score: res2.score,
          stage2Total: res2.total,
        },
      }),
    });

    const wrong2Html = res2.wrong
      .map(
        (w) => `
          <div class="wrong-item">
            <b>第 ${w.number} 題｜你的答案：</b>${esc(w.yourAnswer)}　<b>正解：</b>${esc(w.answer)}
            ${w.explanation ? `<br><span class="meta">${esc(w.explanation)}</span>` : ''}
          </div>`
      )
      .join('');

    const allHtml = combinedAll
      .map(
        (r) => `
          <div class="${r.ok ? 'correct-item' : 'wrong-item'}">
            <b>第 ${r.number} 題（${r.ok ? '✓ 正確' : '✗ 錯誤'}）｜正解：</b>${esc(r.answer)}
            ${r.explanation ? `<br><span class="meta">${esc(r.explanation)}</span>` : ''}
          </div>`
      )
      .join('');

    document.querySelector('#feedback').innerHTML = `
      <div class="result">
        <b>兩階段總得分：${totalScore} / ${totalCount}</b>
        <p class="meta" style="color:var(--ok-ink);font-weight:700">第一階段：${res1.score} / ${res1.total}　｜　第二階段：${res2.score} / ${res2.total}</p>
        <p>${res2.wrong.length ? '第二階段錯題如下（已保存完整兩階段紀錄）：' : '第二階段全對！完整作答紀錄已保存。'}</p>
        ${wrong2Html}
        <details style="margin-top:12px">
          <summary>展開兩階段全部 ${totalCount} 題解析</summary>
          ${allHtml}
        </details>
      </div>`;
  } catch (err) {
    alert('保存作答紀錄失敗：' + err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
};

window.submitQuiz = async function () {
  let codeVal = learnerCode();
  if (!codeVal) {
    const inlineInput = document.querySelector('#inlineCode');
    const inlineVal = (inlineInput?.value || '').trim();
    if (!inlineVal) {
      alert('請先輸入學習代號再送出作答。');
      inlineInput?.focus();
      return;
    }
    localStorage.setItem('learnerCode', inlineVal);
    codeVal = inlineVal;
  }

  const btn = document.querySelector('#submitQuizBtn');
  if (btn) btn.disabled = true;

  const qs = getQuestions(activeQuiz);
  const wrong = [];
  const allResults = [];
  let score = 0;

  qs.forEach((x, i) => {
    const rad = document.querySelector(`input[type=radio][name=q${i}]:checked`)?.value;
    const txt = document.querySelector(`input[type=text][name=q${i}]`)?.value?.trim();
    const userAns = (rad !== undefined ? rad : txt || '').trim();
    const ok = Boolean(userAns) && normalizeAnswer(userAns) === normalizeAnswer(x.a);
    if (ok) score++;
    else {
      wrong.push({
        number: i + 1,
        question: x.q,
        yourAnswer: userAns || '未作答',
        answer: x.a,
        explanation: x.e,
      });
    }
    allResults.push({
      number: i + 1,
      ok,
      yourAnswer: userAns || '未作答',
      answer: x.a,
      explanation: x.e,
      script: x.script || '',
    });
  });

  const audioKeys = Object.keys(audioPlayState)
    .map(Number)
    .sort((a, b) => a - b);
  const audioStats = audioKeys.length
    ? {
        examMode: listeningExamMode,
        tracks: audioKeys.map((idx) => ({
          index: idx + 1,
          label: audioPlayState[idx].label,
          plays: audioPlayState[idx].plays,
        })),
      }
    : null;

  try {
    await api('/api/attempts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        learnerCode: codeVal,
        quizId: activeQuiz.id,
        score,
        total: qs.length,
        wrong,
        ...(audioStats ? { audioStats } : {}),
      }),
    });

    const audioStatsHtml = audioStats
      ? (() => {
          const totalPlays = audioStats.tracks.reduce((s, t) => s + t.plays, 0);
          const overTwo = audioStats.tracks.filter((t) => t.plays > EXAM_MAX_PLAYS).length;
          return `
            <div class="audio-stats-summary">
              <b>🎧 聽力播放次數參考（${audioStats.examMode ? '模擬考模式｜限播 2 次' : '練習模式'}）</b>
              <div class="meta">總播放 ${totalPlays} 次${overTwo ? `｜超過 2 次：${overTwo} 段（橘色標記處建議加強精聽）` : '｜全數音檔皆在 2 次以內完成！'}</div>
              <div class="audio-stat-pills">
                ${audioStats.tracks
                  .map(
                    (t) =>
                      `<span class="play-badge ${t.plays > EXAM_MAX_PLAYS ? 'over-limit' : ''}">${esc(t.label)}：${t.plays} 次</span>`
                  )
                  .join('')}
              </div>
            </div>`;
        })()
      : '';

    const wrongHtml = wrong
      .map((w) => {
        const fullItem = allResults[w.number - 1];
        return `
          <div class="wrong-item">
            <b>第 ${w.number} 題｜你的答案：</b>${esc(w.yourAnswer)}　<b>正解：</b>${esc(w.answer)}
            ${w.explanation ? `<br><span class="meta">${esc(w.explanation)}</span>` : ''}
            ${fullItem?.script ? `<div class="transcript"><b>聽力原文：</b>${esc(fullItem.script).replace(/\n/g, '<br>')}</div>` : ''}
          </div>`;
      })
      .join('');

    const allHtml = allResults
      .map(
        (r) => `
          <div class="${r.ok ? 'correct-item' : 'wrong-item'}">
            <b>第 ${r.number} 題（${r.ok ? '✓ 正確' : '✗ 錯誤'}）｜正解：</b>${esc(r.answer)}
            ${r.explanation ? `<br><span class="meta">${esc(r.explanation)}</span>` : ''}
            ${r.script ? `<div class="transcript"><b>聽力原文：</b>${esc(r.script).replace(/\n/g, '<br>')}</div>` : ''}
          </div>`
      )
      .join('');

    document.querySelector('#feedback').innerHTML = `
      <div class="result">
        <b>得分：${score} / ${qs.length}</b>
        <p>${wrong.length ? '錯題已保存，請查看下方訂正與解析（含題號）。' : '全對！作答紀錄已保存。'}</p>
        ${audioStatsHtml}
        ${wrongHtml}
        <details style="margin-top:12px">
          <summary>展開全部 ${qs.length} 題解析</summary>
          ${allHtml}
        </details>
      </div>`;
  } catch (err) {
    alert('保存作答紀錄失敗：' + err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
};

function formatStageStatsLine(stats) {
  if (!stats) return '';
  return `<br><span class="meta">🪜 第一階段 ${stats.stage1Score}/${stats.stage1Total}｜第二階段 ${stats.stage2Score}/${stats.stage2Total}</span>`;
}

function formatAudioStatsLine(stats) {
  if (!stats || !Array.isArray(stats.tracks)) return '';
  const mode = stats.examMode ? '模擬考' : '練習';
  const over = stats.overTwoCount ? `｜超過 2 次：${stats.overTwoCount} 段` : '';
  const detail = stats.tracks.map((t) => `${t.label}:${t.plays}次`).join('、');
  return `<br><span class="meta">🎧 ${mode}｜共播 ${stats.totalPlays} 次${over}（${esc(detail)}）</span>`;
}

async function loadHistory() {
  const h = document.querySelector('#history');
  if (!h || !learnerCode()) return;
  try {
    const rows = await api('/api/attempts?code=' + encodeURIComponent(learnerCode()));
    h.classList.remove('hidden');
    h.innerHTML =
      '<h2>我的作答紀錄</h2>' +
      (rows.length
        ? rows
            .map(
              (x) =>
                `<div class="record"><b>${esc(x.title)}</b>　${x.score}/${x.total}<br><span class="meta">${esc(x.submitted_at)}</span>${formatStageStatsLine(x.stage_stats)}${formatAudioStatsLine(x.audio_stats)}</div>`
            )
            .join('')
        : '<p class="meta">尚無作答紀錄。</p>');
  } catch {
    // ignore
  }
}

// ============================================================================
// Admin Portal: Auth, Quiz Publishing Form, JSON/Draft Import, Manage, Goals, Records & Backup
// ============================================================================
function storageBadgeHtml() {
  const labels = {
    'local-file': { cls: 'ok', text: '本機檔案儲存（data/db.json）：新發布題卷與作答紀錄會持久保存於本機。' },
    upstash: { cls: 'ok', text: '已連線 Upstash Redis 雲端資料庫：線上發布題卷與作答紀錄皆永久保存。' },
    turso: { cls: 'ok', text: '已連線 Turso (libSQL) 雲端資料庫：線上發布題卷與作答紀錄皆永久保存。' },
    'vercel-ephemeral': {
      cls: 'warn',
      text: '⚠️ 目前為 Vercel 暫存模式（未設定雲端資料庫）：重啟後新資料會重置。請於 Vercel 專案新增 Upstash Redis 或 Turso 環境變數。',
    },
  };
  const info = labels[config.storageMode] || labels['local-file'];
  const authNote = config.adminAuthRequired
    ? '管理密碼保護：已啟用'
    : '管理密碼保護：未設定（本機測試免密碼；部署至 Vercel 建議設定 ADMIN_PASSWORD）';
  return `<div class="banner ${info.cls}"><div><b>${info.text}</b></div><div class="meta" style="color:inherit;opacity:.85">${authNote}</div></div>`;
}

function suggestNextQuizMeta(allQuizzes) {
  let maxNum = 0;
  for (const q of allQuizzes) {
    const m = /^exam3-(\d+)$/.exec(q.id);
    if (m) maxNum = Math.max(maxNum, Number(m[1]));
  }
  const nextNum = maxNum + 1;
  const padded = String(nextNum).padStart(2, '0');
  return {
    id: `exam3-${padded}`,
    course: '三段（第八課）',
    title: `每日三段英文練習｜第${nextNum}回`,
    created_date: taipeiToday(),
    scope: '第八課 Elephant Abuse: The Thai Tourism Industry’s Dark Secret｜範圍：',
  };
}

function makeEmptyQuestion(isMcq = true) {
  return isMcq
    ? { q: '', a: '', c: ['', '', '', ''], e: '' }
    : { q: '', a: '', c: [], e: '' };
}

function ensureDraftQuiz() {
  if (draftQuiz) return draftQuiz;
  const meta = suggestNextQuizMeta(adminQuizzes);
  draftQuiz = {
    ...meta,
    questions: [makeEmptyQuestion(true), makeEmptyQuestion(false)],
  };
  return draftQuiz;
}

function syncDraftFromDom() {
  const form = document.querySelector('#quizPublishForm');
  if (!form || !draftQuiz) return;
  draftQuiz.id = (form.querySelector('#q_id')?.value || '').trim();
  draftQuiz.course = (form.querySelector('#q_course')?.value || '').trim();
  draftQuiz.title = (form.querySelector('#q_title')?.value || '').trim();
  draftQuiz.created_date = (form.querySelector('#q_date')?.value || '').trim();
  draftQuiz.scope = (form.querySelector('#q_scope')?.value || '').trim();

  draftQuiz.questions = draftQuiz.questions.map((item, idx) => {
    const card = form.querySelector(`[data-q-index="${idx}"]`);
    if (!card) return item;
    const type = card.querySelector('.q-type')?.value || 'mcq';
    const q = (card.querySelector('.q-prompt')?.value || '').trim();
    const e = (card.querySelector('.q-explain')?.value || '').trim();
    if (type === 'mcq') {
      const choices = Array.from(card.querySelectorAll('.q-choice-text')).map((el) => el.value.trim());
      const checkedRadio = card.querySelector(`input[name="correct_${idx}"]:checked`);
      const checkedIdx = checkedRadio ? Number(checkedRadio.value) : -1;
      let a = checkedIdx >= 0 && choices[checkedIdx] ? choices[checkedIdx] : (item.a || '').trim();
      if (!a && choices.some(Boolean)) a = choices.find(Boolean) || '';
      return { q, a, c: choices, e };
    } else {
      const a = (card.querySelector('.q-fill-answer')?.value || '').trim();
      return { q, a, c: [], e };
    }
  });
}

function renderAdminLogin() {
  const app = document.querySelector('#app');
  app.innerHTML = `
    <button type="button" class="secondary" onclick="goBackHome()">← 返回入口</button>
    <section class="panel">
      <span class="tag">管理後台</span>
      <h2>管理員登入</h2>
      <p class="meta">此網站已啟用管理密碼保護。請輸入部署時設定的 <code>ADMIN_PASSWORD</code>。</p>
      <div id="loginMsg"></div>
      <label>管理員密碼
        <input id="adminPwInput" type="password" autocomplete="current-password" placeholder="請輸入管理員密碼" onkeydown="if(event.key==='Enter')submitAdminLogin()">
      </label>
      <button type="button" class="primary-blue" onclick="submitAdminLogin()">登入後台</button>
    </section>
  `;
}

window.submitAdminLogin = async function () {
  const pw = (document.querySelector('#adminPwInput')?.value || '').trim();
  const msg = document.querySelector('#loginMsg');
  if (!pw) {
    msg.innerHTML = '<div class="banner error">請輸入密碼。</div>';
    return;
  }
  try {
    await api('/api/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: pw }),
    });
    sessionStorage.setItem('adminToken', pw);
    await renderAdmin();
  } catch (err) {
    msg.innerHTML = `<div class="banner error">${esc(err.message)}</div>`;
  }
};

window.adminLogout = function () {
  sessionStorage.removeItem('adminToken');
  renderAdmin();
};

async function renderAdmin() {
  await refreshConfig();
  await renderGoals();

  if (config.adminAuthRequired && !adminToken()) {
    renderAdminLogin();
    return;
  }

  try {
    adminQuizzes = await api('/api/admin/quizzes', { admin: true });
  } catch (err) {
    if (err.status === 401) {
      sessionStorage.removeItem('adminToken');
      renderAdminLogin();
      return;
    }
    document.querySelector('#app').innerHTML = `<div class="banner error">載入後台失敗：${esc(err.message)}</div>`;
    return;
  }

  ensureDraftQuiz();
  const app = document.querySelector('#app');
  const flashHtml = adminFlash
    ? `<div class="banner ${adminFlash.type}">${esc(adminFlash.text)}</div>`
    : '';
  adminFlash = null;

  app.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
      <button type="button" class="btn-inline secondary" onclick="goBackHome()">← 返回入口</button>
      ${config.adminAuthRequired ? '<button type="button" class="btn-inline secondary" onclick="adminLogout()">登出管理員</button>' : ''}
    </div>
    ${storageBadgeHtml()}
    ${flashHtml}
    <nav class="tabs" aria-label="後台功能分頁">
      <button type="button" class="tab-btn ${adminTab === 'publish' ? 'active' : ''}" onclick="setAdminTab('publish')">${editingQuizId ? '編輯題卷' : '發布新題卷'}</button>
      <button type="button" class="tab-btn ${adminTab === 'manage' ? 'active' : ''}" onclick="setAdminTab('manage')">題卷管理與封存 (${adminQuizzes.length})</button>
      <button type="button" class="tab-btn ${adminTab === 'goals' ? 'active' : ''}" onclick="setAdminTab('goals')">學習目標</button>
      <button type="button" class="tab-btn ${adminTab === 'records' ? 'active' : ''}" onclick="setAdminTab('records')">練習紀錄與備份</button>
    </nav>
    <div id="adminTabBody"></div>
  `;

  if (adminTab === 'publish') renderPublishTab();
  else if (adminTab === 'manage') await renderManageTab();
  else if (adminTab === 'goals') await renderGoalsTab();
  else if (adminTab === 'records') await renderRecordsTab();
}

window.setAdminTab = function (tab) {
  if (adminTab === 'publish' && publishSubMode === 'form') syncDraftFromDom();
  adminTab = tab;
  renderAdmin();
};

window.setPublishSubMode = function (mode) {
  if (publishSubMode === 'form') syncDraftFromDom();
  publishSubMode = mode;
  renderPublishTab();
};

// ---------------- Tab 1: Publish / Edit Quiz ----------------
function renderPublishTab() {
  const box = document.querySelector('#adminTabBody');
  if (!box) return;
  const d = ensureDraftQuiz();

  box.innerHTML = `
    <section class="panel">
      <div class="badges">
        <span class="tag">${editingQuizId ? '編輯既有題卷' : '線上發布題卷'}</span>
        <span class="tag subtle">免改原始碼・即時寫入資料庫</span>
      </div>
      <h2>${editingQuizId ? `正在編輯：${esc(editingQuizId)}` : '建立並發布新測驗卷'}</h2>
      <p class="meta">可直接用表單出題、貼上草稿或 JSON 批次匯入；送出後立即上架至題卷入口，不需修改程式碼或重新部署。</p>

      <div class="subtabs">
        <button type="button" class="${publishSubMode === 'form' ? 'active' : ''}" onclick="setPublishSubMode('form')">表單出題／編輯</button>
        <button type="button" class="${publishSubMode === 'import' ? 'active' : ''}" onclick="setPublishSubMode('import')">JSON／文字草稿快速匯入</button>
      </div>
      <div id="publishSubBody"></div>
    </section>
  `;

  if (publishSubMode === 'form') {
    renderPublishForm(d);
  } else {
    renderImportPanel();
  }
}

function renderPublishForm(d) {
  const sub = document.querySelector('#publishSubBody');
  if (!sub) return;

  const qCards = d.questions
    .map((item, idx) => {
      const isMcq = Array.isArray(item.c) && item.c.length > 0;
      const choices = isMcq
        ? [item.c[0] || '', item.c[1] || '', item.c[2] || '', item.c[3] || '']
        : ['', '', '', ''];
      const correctIndex = isMcq
        ? choices.findIndex((opt) => opt && normalizeAnswer(opt) === normalizeAnswer(item.a))
        : -1;

      return `
        <div class="q-editor" data-q-index="${idx}">
          <div class="q-editor-head">
            <b>第 ${idx + 1} 題</b>
            <div class="item-actions">
              <select class="q-type" style="width:auto;margin:0;padding:5px 8px;font-size:.85rem" onchange="changeQuestionType(${idx}, this.value)">
                <option value="mcq" ${isMcq ? 'selected' : ''}>四選一選擇題</option>
                <option value="fill" ${!isMcq ? 'selected' : ''}>填空題</option>
              </select>
              <button type="button" class="btn-sm secondary" onclick="moveQuestion(${idx}, -1)" ${idx === 0 ? 'disabled' : ''}>↑</button>
              <button type="button" class="btn-sm secondary" onclick="moveQuestion(${idx}, 1)" ${idx === d.questions.length - 1 ? 'disabled' : ''}>↓</button>
              <button type="button" class="btn-sm danger" onclick="removeQuestion(${idx})" ${d.questions.length <= 1 ? 'disabled' : ''}>刪除</button>
            </div>
          </div>
          <label>題幹
            <input type="text" class="q-prompt" value="${esc(item.q)}" placeholder="例如：The rescued elephant showed signs of ______ after years of abuse.">
          </label>
          ${
            isMcq
              ? `<div style="margin-top:8px"><span class="meta"><b>選項（點選左側圓鈕指定正確答案）：</b></span>
                  <div class="choice-grid">
                    ${choices
                      .map(
                        (opt, cIdx) => `
                        <div class="choice-row">
                          <input type="radio" name="correct_${idx}" value="${cIdx}" ${correctIndex === cIdx || (correctIndex === -1 && cIdx === 0) ? 'checked' : ''} aria-label="設選項 ${String.fromCharCode(65 + cIdx)} 為正解">
                          <input type="text" class="q-choice-text" value="${esc(opt)}" placeholder="選項 ${String.fromCharCode(65 + cIdx)}">
                        </div>`
                      )
                      .join('')}
                  </div>
                 </div>`
              : `<label style="margin-top:8px">正確答案（不區分大小寫）
                  <input type="text" class="q-fill-answer" value="${esc(item.a)}" placeholder="例如：exhaustion">
                 </label>`
          }
          <label style="margin-top:8px">中文解析
            <input type="text" class="q-explain" value="${esc(item.e)}" placeholder="簡短說明詞性、中文意義與用法">
          </label>
        </div>`;
    })
    .join('');

  sub.innerHTML = `
    <form id="quizPublishForm" onsubmit="event.preventDefault(); savePublishedQuiz();">
      <div class="row">
        <label>題卷 ID（英數字、- 或 _）
          <input id="q_id" value="${esc(d.id)}" ${editingQuizId ? 'readonly style="background:#eef3f6"' : ''} placeholder="例如：exam3-37" required>
        </label>
        <label>建立日期
          <input id="q_date" type="date" value="${esc(d.created_date)}" required>
        </label>
      </div>
      <div class="row">
        <label>課次／分類
          <input id="q_course" list="courseSuggestions" value="${esc(d.course)}" placeholder="例如：三段（第八課）" required>
          <datalist id="courseSuggestions">
            <option value="三段（第八課）"></option>
            <option value="三段（第七課）"></option>
            <option value="二段（第四～六課）"></option>
            <option value="第四課"></option>
            <option value="第五課"></option>
          </datalist>
        </label>
        <label>題卷標題
          <input id="q_title" value="${esc(d.title)}" placeholder="例如：每日三段英文練習｜第37回" required>
        </label>
      </div>
      <label>出題範圍（學生端預設折疊，點擊顯示）
        <textarea id="q_scope" rows="2" placeholder="例如：第八課 Elephant Abuse｜範圍：abuse、highlight、...">${esc(d.scope)}</textarea>
      </label>

      <div class="btn-group">
        <button type="button" class="btn-inline secondary" onclick="addQuestion(true)">+ 新增選擇題</button>
        <button type="button" class="btn-inline secondary" onclick="addQuestion(false)">+ 新增填空題</button>
        <button type="button" class="btn-inline secondary" onclick="applyStandard10Template()">套用標準 10 題模板（5 選擇＋5 填空）</button>
      </div>

      ${qCards}

      <div id="publishFormMsg"></div>

      <div class="btn-group">
        <button type="button" class="btn-inline secondary" onclick="previewDraftQuiz()">即時預覽題卷</button>
        <button type="submit" class="btn-inline primary-blue">${editingQuizId ? '儲存題卷修改' : '立即發布至題卷入口'}</button>
        <button type="button" class="btn-inline secondary" onclick="resetDraftQuiz()">${editingQuizId ? '取消編輯' : '清空重設'}</button>
      </div>
    </form>
  `;
}

window.addQuestion = function (isMcq) {
  syncDraftFromDom();
  draftQuiz.questions.push(makeEmptyQuestion(isMcq));
  renderPublishForm(draftQuiz);
};

window.applyStandard10Template = function () {
  syncDraftFromDom();
  if (draftQuiz.questions.some((q) => q.q.trim()) && !confirm('將替換目前編輯中的題目為 5 題選擇＋5 題填空空白模板，確定嗎？')) {
    return;
  }
  draftQuiz.questions = [
    ...Array.from({ length: 5 }, () => makeEmptyQuestion(true)),
    ...Array.from({ length: 5 }, () => makeEmptyQuestion(false)),
  ];
  renderPublishForm(draftQuiz);
};

window.changeQuestionType = function (idx, type) {
  syncDraftFromDom();
  const q = draftQuiz.questions[idx];
  if (type === 'mcq') {
    const existingChoices = Array.isArray(q.c) && q.c.length ? q.c : [q.a || '', '', '', ''];
    q.c = [existingChoices[0] || '', existingChoices[1] || '', existingChoices[2] || '', existingChoices[3] || ''];
  } else {
    q.c = [];
  }
  renderPublishForm(draftQuiz);
};

window.moveQuestion = function (idx, delta) {
  syncDraftFromDom();
  const next = idx + delta;
  if (next < 0 || next >= draftQuiz.questions.length) return;
  const tmp = draftQuiz.questions[idx];
  draftQuiz.questions[idx] = draftQuiz.questions[next];
  draftQuiz.questions[next] = tmp;
  renderPublishForm(draftQuiz);
};

window.removeQuestion = function (idx) {
  syncDraftFromDom();
  if (draftQuiz.questions.length <= 1) return;
  draftQuiz.questions.splice(idx, 1);
  renderPublishForm(draftQuiz);
};

window.resetDraftQuiz = function () {
  editingQuizId = null;
  draftQuiz = null;
  ensureDraftQuiz();
  renderAdmin();
};

function buildPayloadFromDraft() {
  syncDraftFromDom();
  return {
    id: draftQuiz.id,
    course: draftQuiz.course,
    title: draftQuiz.title,
    created_date: draftQuiz.created_date,
    scope: draftQuiz.scope,
    questions: draftQuiz.questions.map((x) => ({
      q: x.q,
      a: x.a,
      c: Array.isArray(x.c) ? x.c.filter(Boolean) : [],
      e: x.e,
    })),
  };
}

window.previewDraftQuiz = function () {
  const payload = buildPayloadFromDraft();
  const body = document.querySelector('#previewBody');
  document.querySelector('#previewTitle').textContent = `即時預覽：${payload.title || '未命名題卷'}`;
  body.innerHTML = `
    <div class="panel" style="margin-top:0">
      <div class="badges">
        <span class="tag">${esc(payload.course || '未填課次')}</span>
        <span class="tag subtle">${esc(quizSummaryLabel(payload))}</span>
      </div>
      <p class="meta">ID：${esc(payload.id)}｜建立日期：${esc(payload.created_date)}</p>
      <p class="meta"><b>出題範圍：</b>${esc(payload.scope || '未填')}</p>
    </div>
    ${payload.questions
      .map((x, i) => {
        const isMcq = x.c.length > 0;
        return `
          <div class="card">
            <b>${i + 1}. ${esc(x.q || '（尚未輸入題幹）')}</b>
            ${
              isMcq
                ? x.c.map((opt, j) => `<div class="opt"><b>${String.fromCharCode(65 + j)}.</b> ${esc(opt)}</div>`).join('')
                : '<input type="text" disabled placeholder="學生填空作答區">'
            }
            <p class="meta" style="margin-top:8px"><b>正解：</b>${esc(x.a || '未填')}${x.e ? '｜' + esc(x.e) : ''}</p>
          </div>`;
      })
      .join('')}
  `;
  document.querySelector('#previewModal').classList.remove('hidden');
};

window.closePreviewModal = function () {
  document.querySelector('#previewModal').classList.add('hidden');
};

window.savePublishedQuiz = async function () {
  const payload = buildPayloadFromDraft();
  const msgBox = document.querySelector('#publishFormMsg');
  msgBox.innerHTML = '';

  try {
    if (editingQuizId) {
      await api('/api/admin/quizzes/' + encodeURIComponent(editingQuizId), {
        method: 'PUT',
        admin: true,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      adminFlash = { type: 'ok', text: `已儲存題卷修改：${payload.title}（${payload.id}）` };
    } else {
      await api('/api/admin/quizzes', {
        method: 'POST',
        admin: true,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      adminFlash = { type: 'ok', text: `已成功發布新題卷：${payload.title}（${payload.id}），學生端現已可立即作答！` };
    }
    editingQuizId = null;
    draftQuiz = null;
    await renderAdmin();
  } catch (err) {
    msgBox.innerHTML = `<div class="banner error">${esc(err.message)}</div>`;
  }
};

// ---------------- Tab 1 Submode: JSON / Markdown Draft Quick Import ----------------
function renderImportPanel() {
  const sub = document.querySelector('#publishSubBody');
  if (!sub) return;
  const sampleJson = JSON.stringify(
    {
      id: suggestNextQuizMeta(adminQuizzes).id,
      course: '三段（第八課）',
      title: suggestNextQuizMeta(adminQuizzes).title,
      created_date: taipeiToday(),
      scope: '第八課 Elephant Abuse｜範圍：abuse、highlight',
      questions: [
        {
          q: 'The report aims to ______ the dangers of elephant abuse.',
          c: ['highlight', 'lure', 'strike', 'commit'],
          a: 'highlight',
          e: 'highlight 表示「強調；凸顯」。',
        },
        {
          q: 'The organization works to end animal ______.（虐待）',
          c: [],
          a: 'abuse',
          e: 'abuse 為名詞，表示「虐待」。',
        },
      ],
    },
    null,
    2
  );

  sub.innerHTML = `
    <p class="meta">支援貼上 <b>JSON（單份或陣列）</b>、上傳 <code>.json</code> 檔，或貼上 <b>Sheldon 題目草稿（Markdown 編號 1–10 題＋答案解析）</b>。</p>
    <div style="margin-bottom:10px">
      <label>從本機選擇 JSON 檔案（選用）
        <input type="file" id="importFileInput" accept=".json,application/json,.md,.txt" onchange="loadImportFile(this)">
      </label>
    </div>
    <label>貼上 JSON 或文字題目草稿
      <textarea id="importTextArea" rows="12" placeholder="貼上 JSON 物件／陣列，或貼上包含 1. ... A. ... B. ... 與「## 答案與解析」的題目草稿"></textarea>
    </label>
    <label style="display:flex;align-items:center;gap:8px;margin-top:8px;font-weight:500">
      <input type="checkbox" id="importOverwrite" style="width:auto;margin:0"> 若題卷 ID 已存在則覆寫更新
    </label>
    <div id="importMsg"></div>
    <div class="btn-group">
      <button type="button" class="btn-inline secondary" onclick="parseImportIntoForm()">解析並載入到表單檢查</button>
      <button type="button" class="btn-inline primary-blue" onclick="directPublishImport()">直接匯入並發布</button>
    </div>
    <details style="margin-top:16px">
      <summary>檢視 JSON 格式範例與自動化 API 說明</summary>
      <p class="meta">未來自動化排程可直接 <code>POST /api/admin/quizzes</code>（若設定密碼請加 <code>Authorization: Bearer &lt;ADMIN_PASSWORD&gt;</code>），免改程式碼即可自動上架：</p>
      <div class="code-block">${esc(sampleJson)}</div>
    </details>
  `;
}

window.loadImportFile = function (input) {
  const file = input.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const area = document.querySelector('#importTextArea');
    if (area) area.value = String(reader.result || '');
  };
  reader.readAsText(file, 'utf-8');
};

function parseMarkdownDraft(text) {
  const lines = text.split(/\r?\n/);
  const meta = suggestNextQuizMeta(adminQuizzes);
  const titleMatch = text.match(/^#\s+(.+)$/m);
  if (titleMatch) meta.title = titleMatch[1].trim();
  const dateMatch = text.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (dateMatch) meta.created_date = dateMatch[1];
  const scopeMatch = text.match(/^範圍[：:]\s*(.+)$/m);
  if (scopeMatch) meta.scope = scopeMatch[1].trim();

  const ansIdx = lines.findIndex((l) => /^##\s*答案/.test(l.trim()));
  const qLines = ansIdx >= 0 ? lines.slice(0, ansIdx) : lines;
  const aLines = ansIdx >= 0 ? lines.slice(ansIdx + 1) : [];

  const qMap = new Map();
  let curNum = null;
  for (const raw of qLines) {
    const line = raw.trim();
    const qm = line.match(/^(\d+)\.\s+(.+)$/);
    if (qm) {
      curNum = Number(qm[1]);
      qMap.set(curNum, { q: qm[2].trim(), c: [], a: '', e: '' });
      continue;
    }
    if (curNum !== null && /^A[\.．]/.test(line)) {
      const parts = line
        .split(/(?=[A-D][\.．]\s*)/)
        .map((s) => s.replace(/^[A-D][\.．]\s*/, '').replace(/[　\s]+$/, '').trim())
        .filter(Boolean);
      if (parts.length >= 2) {
        qMap.get(curNum).c = parts;
      }
    }
  }

  for (const raw of aLines) {
    const line = raw.trim();
    const am = line.match(/^(\d+)\.\s+(.+)$/);
    if (!am) continue;
    const num = Number(am[1]);
    const entry = qMap.get(num);
    if (!entry) continue;
    const body = am[2].trim();
    const colonIdx = body.search(/[：:]/);
    let ansPart = colonIdx >= 0 ? body.slice(0, colonIdx).trim() : body;
    const expPart = colonIdx >= 0 ? body.slice(colonIdx + 1).trim() : '';
    ansPart = ansPart.replace(/^[A-D][\.．]\s*/, '').trim();
    entry.a = ansPart;
    entry.e = expPart;
  }

  const questions = Array.from(qMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);

  if (!questions.length) {
    throw new Error('無法辨識題目格式；請確認為有效 JSON 或含「1. 題目」與「## 答案與解析」的文字草稿。');
  }
  return [{ ...meta, questions }];
}

function parseImportText(rawText) {
  const text = rawText.trim();
  if (!text) throw new Error('請先貼上 JSON 或文字草稿。');
  if (text.startsWith('{') || text.startsWith('[')) {
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed.quizzes)
        ? parsed.quizzes
        : [parsed];
    if (!list.length) throw new Error('JSON 陣列為空。');
    return list;
  }
  return parseMarkdownDraft(text);
}

window.parseImportIntoForm = function () {
  const msg = document.querySelector('#importMsg');
  try {
    const list = parseImportText(document.querySelector('#importTextArea')?.value || '');
    const first = list[0];
    const defaults = suggestNextQuizMeta(adminQuizzes);
    editingQuizId = null;
    draftQuiz = {
      id: first.id || defaults.id,
      course: first.course || defaults.course,
      title: first.title || defaults.title,
      created_date: first.created_date || first.createdDate || defaults.created_date,
      scope: first.scope || '',
      questions: (first.questions || []).map((x) => ({
        q: x.q || x.question || '',
        a: x.a || x.answer || '',
        c: Array.isArray(x.c || x.choices) ? x.c || x.choices : [],
        e: x.e || x.explanation || '',
      })),
    };
    publishSubMode = 'form';
    renderPublishTab();
  } catch (err) {
    msg.innerHTML = `<div class="banner error">${esc(err.message)}</div>`;
  }
};

window.directPublishImport = async function () {
  const msg = document.querySelector('#importMsg');
  msg.innerHTML = '';
  try {
    const list = parseImportText(document.querySelector('#importTextArea')?.value || '');
    const overwrite = Boolean(document.querySelector('#importOverwrite')?.checked);
    const res = await api('/api/admin/quizzes', {
      method: 'POST',
      admin: true,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ quizzes: list, overwrite }),
    });
    const parts = [];
    if (res.created?.length) parts.push(`新增 ${res.created.length} 份（${res.created.join('、')}）`);
    if (res.updated?.length) parts.push(`更新 ${res.updated.length} 份（${res.updated.join('、')}）`);
    if (res.conflicts?.length) parts.push(`略過已存在 ${res.conflicts.length} 份`);
    adminFlash = { type: 'ok', text: `匯入完成：${parts.join('；')}。` };
    draftQuiz = null;
    await renderAdmin();
  } catch (err) {
    msg.innerHTML = `<div class="banner error">${esc(err.message)}</div>`;
  }
};

// ---------------- Tab 2: Manage & Archive Quizzes ----------------
async function renderManageTab() {
  const box = document.querySelector('#adminTabBody');
  if (!box) return;
  const archiveInfo = await api('/api/admin/archive', { admin: true });

  const filtered = adminQuizzes.filter((q) => {
    const isArch = Boolean(q.archived_at);
    if (adminFilter === 'active' && isArch) return false;
    if (adminFilter === 'archived' && !isArch) return false;
    if (adminSearch) {
      const hay = `${q.id} ${q.title} ${q.course} ${q.created_date} ${q.scope}`.toLowerCase();
      if (!hay.includes(adminSearch)) return false;
    }
    return true;
  });

  box.innerHTML = `
    <section class="panel">
      <span class="tag">題卷封存</span>
      <h2>批次封存管理</h2>
      <p class="meta">目前使用中：<b>${archiveInfo.activeCount}</b> 份｜已封存：<b>${archiveInfo.archivedCount}</b> 份${archiveInfo.lastArchivedAt ? '｜上次封存：' + esc(archiveInfo.lastArchivedAt) : ''}</p>
      <button type="button" class="btn-inline" onclick="archiveAllActive()">封存目前所有使用中題卷</button>
    </section>

    <section class="panel">
      <div class="toolbar" style="margin-top:0">
        <b>全部題卷（顯示 ${filtered.length} 份）</b>
        <div class="toolbar-right">
          <input type="search" class="search-input" value="${esc(adminSearch)}" placeholder="搜尋 ID、標題或課次…" oninput="onAdminSearch(this.value)">
          <div class="sort-buttons">
            <button type="button" class="${adminFilter === 'all' ? 'active' : ''}" onclick="setAdminFilter('all')">全部</button>
            <button type="button" class="${adminFilter === 'active' ? 'active' : ''}" onclick="setAdminFilter('active')">使用中</button>
            <button type="button" class="${adminFilter === 'archived' ? 'active' : ''}" onclick="setAdminFilter('archived')">已封存</button>
          </div>
        </div>
      </div>

      ${
        filtered.length
          ? filtered
              .map((q) => {
                const isArch = Boolean(q.archived_at);
                return `
                  <div class="item-row">
                    <div>
                      <div class="badges">
                        <span class="tag">${esc(q.course)}</span>
                        <span class="tag ${isArch ? 'archived' : 'subtle'}">${isArch ? '已封存 ' + esc(q.archived_at) : '使用中'}</span>
                        <span class="meta" style="margin:0">${esc(q.id)}</span>
                      </div>
                      <b>${esc(q.title)}</b>
                      <div class="meta">建立：${esc(q.created_date)}｜${esc(quizSummaryLabel(q))}｜作答 ${q.attempt_count || 0} 次</div>
                    </div>
                    <div class="item-actions">
                      <button type="button" class="btn-sm primary-blue" onclick="editExistingQuiz('${esc(q.id)}')">編輯</button>
                      <button type="button" class="btn-sm secondary" onclick="openAdminPreview('${esc(q.id)}')">預覽</button>
                      <button type="button" class="btn-sm secondary" onclick="exportSingleQuiz('${esc(q.id)}')">匯出</button>
                      ${
                        isArch
                          ? `<button type="button" class="btn-sm secondary" onclick="restoreQuiz('${esc(q.id)}')">解除封存</button>`
                          : `<button type="button" class="btn-sm secondary" onclick="archiveSingleQuiz('${esc(q.id)}')">封存</button>`
                      }
                      <button type="button" class="btn-sm danger" onclick="deleteExistingQuiz('${esc(q.id)}', '${esc(q.title)}')">刪除</button>
                    </div>
                  </div>`;
              })
              .join('')
          : '<p class="meta">沒有符合條件的題卷。</p>'
      }
    </section>
  `;
}

window.setAdminFilter = function (f) {
  adminFilter = f;
  renderManageTab();
};

window.onAdminSearch = function (v) {
  adminSearch = v.trim().toLowerCase();
  renderManageTab();
};

window.editExistingQuiz = function (id) {
  const found = adminQuizzes.find((q) => q.id === id);
  if (!found) return;
  editingQuizId = found.id;
  draftQuiz = {
    id: found.id,
    course: found.course,
    title: found.title,
    created_date: found.created_date,
    scope: found.scope,
    questions: getQuestions(found).map((x) => ({
      q: x.q,
      a: x.a,
      c: Array.isArray(x.c) ? x.c.slice() : [],
      e: x.e || '',
    })),
  };
  adminTab = 'publish';
  publishSubMode = 'form';
  renderAdmin();
};

window.openAdminPreview = function (id) {
  const found = adminQuizzes.find((q) => q.id === id);
  if (!found) return;
  activeQuizBackRoute = 'admin';
  openQuiz(id, adminQuizzes);
};

window.exportSingleQuiz = function (id) {
  const found = adminQuizzes.find((q) => q.id === id);
  if (!found) return;
  const data = {
    id: found.id,
    course: found.course,
    title: found.title,
    created_date: found.created_date,
    scope: found.scope,
    questions: getQuestions(found),
  };
  downloadJson(data, `${found.id}.json`);
};

window.archiveAllActive = async function () {
  if (!confirm('確定要將目前所有「使用中」題卷一併移入封存題庫嗎？')) return;
  const d = await api('/api/admin/archive', { method: 'POST', admin: true });
  adminFlash = {
    type: 'ok',
    text: d.count ? `已封存 ${d.count} 份題卷。` : '目前沒有可封存的新題卷。',
  };
  await renderAdmin();
};

window.archiveSingleQuiz = async function (id) {
  await api('/api/admin/archive', {
    method: 'POST',
    admin: true,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ quizId: id }),
  });
  adminFlash = { type: 'ok', text: `已封存題卷 ${id}。` };
  await renderAdmin();
};

window.restoreQuiz = async function (id) {
  await api('/api/admin/archive/' + encodeURIComponent(id), { method: 'DELETE', admin: true });
  adminFlash = { type: 'ok', text: `已解除封存題卷 ${id}。` };
  await renderAdmin();
};

window.deleteExistingQuiz = async function (id, title) {
  if (!confirm(`確定要刪除題卷「${title}」（${id}）嗎？此動作無法復原。`)) return;
  await api('/api/admin/quizzes/' + encodeURIComponent(id), { method: 'DELETE', admin: true });
  adminFlash = { type: 'ok', text: `已刪除題卷 ${id}。` };
  await renderAdmin();
};

// ---------------- Tab 3: Learning Goals ----------------
async function renderGoalsTab() {
  const box = document.querySelector('#adminTabBody');
  if (!box) return;
  const g = await api('/api/goals');

  box.innerHTML = `
    <section class="panel">
      <span class="tag">學習目標</span>
      <h2>設定學習目標</h2>
      <p class="meta">可建立多個目標；底部會固定顯示最近目標，並提供左右鍵切換。</p>
      <div class="row">
        <label>目標名稱
          <input id="goalName" maxlength="80" placeholder="例如：三段／期末考">
        </label>
        <label>目標日期
          <input id="goalDate" type="date">
        </label>
      </div>
      <button type="button" class="btn-inline primary-blue" onclick="addGoal()">新增目標</button>
    </section>

    <section class="panel">
      <h2>目前目標</h2>
      ${
        g.length
          ? g
              .map(
                (x) => `
                <div class="item-row">
                  <div><b>${esc(x.name)}</b><div class="meta">${esc(x.target_date)}</div></div>
                  <button type="button" class="btn-sm danger" onclick="deleteGoal(${x.id})">刪除</button>
                </div>`
              )
              .join('')
          : '<p class="meta">尚未設定目標。</p>'
      }
    </section>
  `;
}

window.addGoal = async function () {
  const name = (document.querySelector('#goalName')?.value || '').trim();
  const targetDate = (document.querySelector('#goalDate')?.value || '').trim();
  if (!name || !targetDate) {
    alert('請輸入目標名稱與日期。');
    return;
  }
  await api('/api/goals', {
    method: 'POST',
    admin: true,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, targetDate }),
  });
  adminFlash = { type: 'ok', text: `已新增學習目標：${name}（${targetDate}）。` };
  await renderAdmin();
};

window.deleteGoal = async function (id) {
  await api('/api/goals/' + id, { method: 'DELETE', admin: true });
  adminFlash = { type: 'ok', text: '已刪除該學習目標。' };
  await renderAdmin();
};

// ---------------- Tab 4: Practice Records (10/page pagination) & Full Backup ----------------
function pageLinks(page, total) {
  if (total < 2) return '';
  const wanted = [1, 2, page - 1, page, page + 1, total - 1, total]
    .filter((n) => n >= 1 && n <= total)
    .filter((n, i, a) => a.indexOf(n) === i)
    .sort((a, b) => a - b);
  let links = '';
  let last = 0;
  wanted.forEach((n) => {
    if (n - last > 1) links += '<span class="page-gap">…</span>';
    links += `<button type="button" class="${n === page ? 'active' : ''}" ${n === page ? 'aria-current="page"' : ''} onclick="changeRecordPage(${n})">${n}</button>`;
    last = n;
  });
  return `<nav class="pagination" aria-label="練習紀錄頁碼"><button type="button" aria-label="上一頁" onclick="changeRecordPage(${page - 1})" ${page === 1 ? 'disabled' : ''}>‹</button>${links}<button type="button" aria-label="下一頁" onclick="changeRecordPage(${page + 1})" ${page === total ? 'disabled' : ''}>›</button></nav>`;
}

async function renderRecordsTab() {
  const box = document.querySelector('#adminTabBody');
  if (!box) return;
  const q = recordFilter ? '?code=' + encodeURIComponent(recordFilter) : '';
  const records = await api('/api/admin/attempts' + q, { admin: true });
  const totalPages = Math.max(1, Math.ceil(records.length / 10));
  recordPage = Math.max(1, Math.min(recordPage, totalPages));
  const visible = records.slice((recordPage - 1) * 10, recordPage * 10);

  box.innerHTML = `
    <section class="panel">
      <div class="toolbar" style="margin-top:0">
        <div>
          <h2 style="margin:0">練習紀錄（共 ${records.length} 筆）</h2>
          <p class="meta">格式：代號：練習名稱：日期｜每頁 10 筆</p>
        </div>
        <input type="search" class="search-input" value="${esc(recordFilter)}" placeholder="依學習代號篩選…" oninput="onRecordFilter(this.value)">
      </div>
      ${
        visible.length
          ? visible
              .map(
                (x) =>
                  `<div class="record"><b>${esc(x.learner_code)}：${esc(x.title)}：${esc(x.submitted_at)}</b><br><span class="meta">得分 ${x.score}/${x.total}</span>${formatStageStatsLine(x.stage_stats)}${formatAudioStatsLine(x.audio_stats)}</div>`
              )
              .join('') + pageLinks(recordPage, totalPages)
          : '<p class="meta">尚無符合條件的練習紀錄。</p>'
      }
    </section>

    <section class="panel">
      <span class="tag">資料備份與搬移</span>
      <h2>完整資料庫匯出／還原</h2>
      <p class="meta">包含全部題卷、封存狀態、學習目標與作答紀錄，方便本機測試後搬移至 Vercel 正式站，或定期留存備份。</p>
      <div class="btn-group">
        <button type="button" class="btn-inline primary-blue" onclick="downloadFullBackup()">下載完整備份（JSON）</button>
      </div>
      <div style="margin-top:14px;border-top:1px solid var(--line);padding-top:12px">
        <label>選擇備份檔進行還原或合併
          <input type="file" id="backupFileInput" accept=".json,application/json">
        </label>
        <div class="btn-group">
          <button type="button" class="btn-inline secondary" onclick="uploadBackup('merge')">安全合併匯入（不覆寫既有）</button>
          <button type="button" class="btn-inline danger" onclick="uploadBackup('replace')">完整取代現有資料</button>
        </div>
      </div>
    </section>
  `;
}

window.changeRecordPage = function (page) {
  if (page < 1) return;
  recordPage = page;
  renderRecordsTab();
};

window.onRecordFilter = function (val) {
  recordFilter = val.trim();
  recordPage = 1;
  renderRecordsTab();
};

function downloadJson(obj, filename) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

window.downloadFullBackup = async function () {
  const data = await api('/api/admin/backup', { admin: true });
  downloadJson(data, `english-quiz-portal-backup-${taipeiToday()}.json`);
};

window.uploadBackup = async function (mode) {
  const input = document.querySelector('#backupFileInput');
  const file = input?.files?.[0];
  if (!file) {
    alert('請先選擇備份 JSON 檔案。');
    return;
  }
  if (mode === 'replace' && !confirm('「完整取代」將以備份檔內容覆蓋目前全部資料，確定執行嗎？')) {
    return;
  }
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const res = await api('/api/admin/backup', {
      method: 'POST',
      admin: true,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode, data: parsed }),
    });
    adminFlash = {
      type: 'ok',
      text:
        mode === 'replace'
          ? `已完整還原：${res.quizzes} 份題卷、${res.goals} 個目標、${res.attempts} 筆作答紀錄。`
          : `已合併匯入：新增 ${res.addedQuizzes} 份題卷、${res.addedGoals} 個目標、${res.addedAttempts} 筆作答紀錄。`,
    };
    await renderAdmin();
  } catch (err) {
    alert('匯入備份失敗：' + err.message);
  }
};

// ============================================================================
// Router
// ============================================================================
async function route() {
  const r = currentRoute();
  updateNavHighlight(r);
  if (r === 'admin') {
    await renderAdmin();
  } else if (r === 'archive') {
    await renderArchive();
  } else {
    await renderHome();
  }
}

window.addEventListener('hashchange', route);
refreshConfig().then(route);
