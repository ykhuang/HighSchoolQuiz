import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_PATH = path.resolve(__dirname, '../data/seed.json');
const LOCAL_DB_PATH = process.env.LOCAL_DB_PATH
  ? path.resolve(process.env.LOCAL_DB_PATH)
  : path.resolve(__dirname, '../data/db.json');
const VERCEL_TMP_DB_PATH = '/tmp/english-quiz-portal-db.json';

let cachedSeed = null;
export function loadSeedData() {
  if (!cachedSeed) {
    cachedSeed = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
  }
  return structuredClone(cachedSeed);
}

export function normalizeState(raw) {
  const state = raw && typeof raw === 'object' ? raw : {};
  return {
    version: 1,
    quizzes: Array.isArray(state.quizzes) ? state.quizzes : [],
    archives: state.archives && typeof state.archives === 'object' ? state.archives : {},
    goals: Array.isArray(state.goals) ? state.goals : [],
    attempts: Array.isArray(state.attempts) ? state.attempts : [],
  };
}

// ============================================================================
// Adapter 1: Local JSON file (or ephemeral /tmp on Vercel if no cloud DB set)
// ============================================================================
class FileStore {
  constructor(filePath, mode, persisted) {
    this.filePath = filePath;
    this.mode = mode;
    this.persisted = persisted;
    this.writeQueue = Promise.resolve();
  }

  async ensureInitialized() {
    if (!fs.existsSync(this.filePath)) {
      const seed = normalizeState(loadSeedData());
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(seed, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    }
  }

  async readState() {
    await this.ensureInitialized();
    const text = fs.readFileSync(this.filePath, 'utf8');
    return normalizeState(JSON.parse(text));
  }

  async writeState(nextState) {
    const clean = normalizeState(nextState);
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(clean, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
    return clean;
  }

  async mutate(mutator) {
    const run = this.writeQueue.then(async () => {
      const current = await this.readState();
      const result = await mutator(current);
      await this.writeState(current);
      return result;
    });
    this.writeQueue = run.catch(() => {});
    return run;
  }
}

// ============================================================================
// Adapter 2: Upstash Redis / Vercel KV REST API (zero external dependencies)
// ============================================================================
class UpstashRestStore {
  constructor(url, token) {
    this.baseUrl = url.replace(/\/+$/, '');
    this.token = token;
    this.mode = 'upstash';
    this.persisted = true;
    this.keys = {
      seeded: 'eqp:v1:seeded',
      quizzes: 'eqp:v1:quizzes',
      archives: 'eqp:v1:archives',
      goals: 'eqp:v1:goals',
      attempts: 'eqp:v1:attempts',
    };
  }

  async pipeline(commands) {
    const resp = await fetch(`${this.baseUrl}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(commands),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`Upstash REST error (${resp.status}): ${txt.slice(0, 200)}`);
    }
    const items = await resp.json();
    for (const item of items) {
      if (item && item.error) {
        throw new Error(`Upstash command error: ${item.error}`);
      }
    }
    return items.map((x) => x.result);
  }

  async ensureInitialized() {
    const [seeded] = await this.pipeline([['GET', this.keys.seeded]]);
    if (seeded) return;
    const seed = normalizeState(loadSeedData());
    await this.pipeline([
      ['SET', this.keys.quizzes, JSON.stringify(seed.quizzes)],
      ['SET', this.keys.archives, JSON.stringify(seed.archives)],
      ['SET', this.keys.goals, JSON.stringify(seed.goals)],
      ['SET', this.keys.attempts, JSON.stringify(seed.attempts)],
      ['SET', this.keys.seeded, '1'],
    ]);
  }

  async readState() {
    await this.ensureInitialized();
    const [quizzesRaw, archivesRaw, goalsRaw, attemptsRaw] = await this.pipeline([
      ['GET', this.keys.quizzes],
      ['GET', this.keys.archives],
      ['GET', this.keys.goals],
      ['GET', this.keys.attempts],
    ]);
    return normalizeState({
      quizzes: quizzesRaw ? JSON.parse(quizzesRaw) : [],
      archives: archivesRaw ? JSON.parse(archivesRaw) : {},
      goals: goalsRaw ? JSON.parse(goalsRaw) : [],
      attempts: attemptsRaw ? JSON.parse(attemptsRaw) : [],
    });
  }

  async writeState(nextState) {
    const clean = normalizeState(nextState);
    await this.pipeline([
      ['SET', this.keys.quizzes, JSON.stringify(clean.quizzes)],
      ['SET', this.keys.archives, JSON.stringify(clean.archives)],
      ['SET', this.keys.goals, JSON.stringify(clean.goals)],
      ['SET', this.keys.attempts, JSON.stringify(clean.attempts)],
      ['SET', this.keys.seeded, '1'],
    ]);
    return clean;
  }

  async mutate(mutator) {
    const current = await this.readState();
    const result = await mutator(current);
    await this.writeState(current);
    return result;
  }
}

// ============================================================================
// Adapter 3: Turso / libSQL HTTP v2 Pipeline API (zero external dependencies)
// ============================================================================
class TursoHttpStore {
  constructor(url, token) {
    this.httpUrl = url
      .replace(/^libsql:\/\//i, 'https://')
      .replace(/^wss:\/\//i, 'https://')
      .replace(/\/+$/, '');
    this.token = token;
    this.mode = 'turso';
    this.persisted = true;
    this.initialized = false;
  }

  toArg(v) {
    if (v === null || v === undefined) return { type: 'null' };
    if (typeof v === 'number' && Number.isInteger(v)) return { type: 'integer', value: String(v) };
    if (typeof v === 'number') return { type: 'float', value: v };
    return { type: 'text', value: String(v) };
  }

  async exec(statements) {
    const requests = statements.map((s) => ({
      type: 'execute',
      stmt: {
        sql: s.sql,
        args: (s.args || []).map((v) => this.toArg(v)),
      },
    }));
    requests.push({ type: 'close' });

    const resp = await fetch(`${this.httpUrl}/v2/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ requests }),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`Turso HTTP error (${resp.status}): ${txt.slice(0, 200)}`);
    }
    const data = await resp.json();
    const out = [];
    for (let i = 0; i < statements.length; i++) {
      const res = data.results?.[i];
      if (!res || res.type === 'error') {
        throw new Error(`Turso SQL error: ${res?.error?.message || 'unknown error'}`);
      }
      const cols = res.response.result.cols.map((c) => c.name);
      const rows = res.response.result.rows.map((r) => {
        const obj = {};
        cols.forEach((col, idx) => {
          const cell = r[idx];
          if (!cell || cell.type === 'null') obj[col] = null;
          else if (cell.type === 'integer') obj[col] = Number(cell.value);
          else if (cell.type === 'float') obj[col] = Number(cell.value);
          else obj[col] = cell.value;
        });
        return obj;
      });
      out.push(rows);
    }
    return out;
  }

  async ensureInitialized() {
    if (this.initialized) return;
    await this.exec([
      { sql: 'CREATE TABLE IF NOT EXISTS kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)' },
    ]);
    const [rows] = await this.exec([
      { sql: 'SELECT key FROM kv_state WHERE key = ?', args: ['seeded'] },
    ]);
    if (!rows.length) {
      const seed = normalizeState(loadSeedData());
      await this.writeState(seed);
    }
    this.initialized = true;
  }

  async readState() {
    await this.ensureInitialized();
    const [rows] = await this.exec([
      { sql: 'SELECT key, value FROM kv_state WHERE key IN (?,?,?,?)', args: ['quizzes', 'archives', 'goals', 'attempts'] },
    ]);
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    return normalizeState({
      quizzes: map.quizzes ? JSON.parse(map.quizzes) : [],
      archives: map.archives ? JSON.parse(map.archives) : {},
      goals: map.goals ? JSON.parse(map.goals) : [],
      attempts: map.attempts ? JSON.parse(map.attempts) : [],
    });
  }

  async writeState(nextState) {
    const clean = normalizeState(nextState);
    await this.exec([
      { sql: 'CREATE TABLE IF NOT EXISTS kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)' },
      { sql: 'INSERT OR REPLACE INTO kv_state (key, value) VALUES (?, ?)', args: ['quizzes', JSON.stringify(clean.quizzes)] },
      { sql: 'INSERT OR REPLACE INTO kv_state (key, value) VALUES (?, ?)', args: ['archives', JSON.stringify(clean.archives)] },
      { sql: 'INSERT OR REPLACE INTO kv_state (key, value) VALUES (?, ?)', args: ['goals', JSON.stringify(clean.goals)] },
      { sql: 'INSERT OR REPLACE INTO kv_state (key, value) VALUES (?, ?)', args: ['attempts', JSON.stringify(clean.attempts)] },
      { sql: 'INSERT OR REPLACE INTO kv_state (key, value) VALUES (?, ?)', args: ['seeded', '1'] },
    ]);
    this.initialized = true;
    return clean;
  }

  async mutate(mutator) {
    const current = await this.readState();
    const result = await mutator(current);
    await this.writeState(current);
    return result;
  }
}

let singletonStore = null;

function findPrefixedPair(urlSuffix, tokenSuffix) {
  const keys = Object.keys(process.env).sort();
  for (const key of keys) {
    if (!key.endsWith(urlSuffix)) continue;
    const prefix = key.slice(0, key.length - urlSuffix.length);
    const tokenKey = prefix + tokenSuffix;
    const url = (process.env[key] || '').trim();
    const token = (process.env[tokenKey] || '').trim();
    if (url && token) {
      return { url, token, urlKey: key, tokenKey };
    }
  }
  return null;
}

export function resolveRestRedisConfig() {
  const directPairs = [
    ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
    ['KV_REST_API_URL', 'KV_REST_API_TOKEN'],
  ];
  for (const [uKey, tKey] of directPairs) {
    const url = (process.env[uKey] || '').trim();
    const token = (process.env[tKey] || '').trim();
    if (url && token) return { url, token, urlKey: uKey, tokenKey: tKey };
  }
  return (
    findPrefixedPair('_UPSTASH_REDIS_REST_URL', '_UPSTASH_REDIS_REST_TOKEN') ||
    findPrefixedPair('_KV_REST_API_URL', '_KV_REST_API_TOKEN')
  );
}

export function resolveTursoConfig() {
  const directUrl = (process.env.TURSO_DATABASE_URL || '').trim();
  const directToken = (process.env.TURSO_AUTH_TOKEN || '').trim();
  if (directUrl && directToken) {
    return { url: directUrl, token: directToken, urlKey: 'TURSO_DATABASE_URL', tokenKey: 'TURSO_AUTH_TOKEN' };
  }
  return findPrefixedPair('_TURSO_DATABASE_URL', '_TURSO_AUTH_TOKEN');
}

export function getStore() {
  if (singletonStore) return singletonStore;

  const redisCfg = resolveRestRedisConfig();
  if (redisCfg) {
    singletonStore = new UpstashRestStore(redisCfg.url, redisCfg.token);
    return singletonStore;
  }

  const tursoCfg = resolveTursoConfig();
  if (tursoCfg) {
    singletonStore = new TursoHttpStore(tursoCfg.url, tursoCfg.token);
    return singletonStore;
  }

  if (process.env.VERCEL) {
    singletonStore = new FileStore(VERCEL_TMP_DB_PATH, 'vercel-ephemeral', false);
    return singletonStore;
  }

  singletonStore = new FileStore(LOCAL_DB_PATH, 'local-file', true);
  return singletonStore;
}
