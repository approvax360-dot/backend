#!/usr/bin/env node
/**
 * Free concurrent load runner — same journey as ApprovaX-UserJourney.postman_collection.json,
 * no Postman plan needed. Node 18+ (built-in fetch), no dependencies.
 *
 *   node loadtest/run.js                              # 100 users, 5 min, read-only, testing server
 *   node loadtest/run.js --users 25 --duration 120
 *   node loadtest/run.js --writes --tasks 15          # + create/edit/delete own [load-test] tasks
 *   node loadtest/run.js --base https://api.approvax360.cloud/api
 *
 * Auth is automatic: accounts come from users.csv, tokens are cached in .tokens.json
 * (JWTs last 7 days) and refreshed on 401, so repeat runs don't re-hit login.
 * Prints a live progress line and a per-endpoint table (count, errors, p50, p95, max);
 * full results go to loadtest/results-<timestamp>.json.
 */

const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const flag = (name) => argv.includes(`--${name}`);

const BASE = opt('base', 'https://api-testing.approvax360.cloud/api').replace(/\/$/, '');
const USERS = parseInt(opt('users', '100'), 10);
const DURATION_S = parseInt(opt('duration', '300'), 10);
const RAMP_S = parseInt(opt('ramp', '60'), 10);
const THINK_MS = parseInt(opt('think', '800'), 10);
const WRITES = flag('writes');
const TASKS_PER_USER = parseInt(opt('tasks', '15'), 10);
const DELETE_BATCH = parseInt(opt('delete-batch', '5'), 10);
const DELETE_PAUSE_MS = parseInt(opt('delete-pause', '1500'), 10);
const TIMEOUT_MS = parseInt(opt('timeout', '30000'), 10);
const TASK_PREFIX = '[load-test]';
// Matches LOADTEST_BYPASS_KEY on the server so 100 virtual users on one IP aren't rate-limited as one client.
const BYPASS_KEY = opt('bypass-key', process.env.LOADTEST_BYPASS_KEY || '');
// --skip dashboard,snag  → leave out requests whose path contains any of these
const SKIP = opt('skip', '').split(',').map((s) => s.trim()).filter(Boolean);

const DIR = __dirname;
const TOKEN_FILE = path.join(DIR, '.tokens.json');

// ── metrics ────────────────────────────────────────────────────────────────────
const stats = new Map(); // label -> { times: number[], errors, codes: {} }
let totalReq = 0;
let totalErr = 0;
let rateLimited = 0;

function record(label, ms, status) {
  let s = stats.get(label);
  if (!s) stats.set(label, (s = { times: [], errors: 0, codes: {} }));
  s.times.push(ms);
  s.codes[status] = (s.codes[status] || 0) + 1;
  totalReq++;
  if (!(status >= 200 && status < 300)) {
    s.errors++;
    totalErr++;
  }
}

const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : 0);

// ── http ───────────────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let stopping = false;

async function call(vu, label, method, url, body, { auth = true, retryAuth = true } = {}) {
  if (SKIP.length && SKIP.some((s) => url.includes(s))) return { status: 0, data: null };
  const headers = { 'Content-Type': 'application/json' };
  if (auth && vu.token) headers.Authorization = `Bearer ${vu.token}`;
  if (BYPASS_KEY) headers['x-loadtest-key'] = BYPASS_KEY;
  const t0 = performance.now();
  let status = 0;
  let data = null;
  try {
    const res = await fetch(BASE + url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = res.status;
    const text = await res.text();
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
  } catch (err) {
    status = err && err.name === 'TimeoutError' ? 599 : 598;
  }
  record(label, performance.now() - t0, status);
  if (status === 429) {
    // back off like a real client instead of spinning on a blocked limiter
    rateLimited++;
    await sleep(3000 + Math.random() * 3000);
  }
  if (status === 401 && auth && retryAuth) {
    await login(vu, true);
    return call(vu, label, method, url, body, { auth, retryAuth: false });
  }
  return { status, data };
}

// ── auth (cached tokens) ───────────────────────────────────────────────────────
let tokenCache = {};
try {
  tokenCache = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
} catch {
  tokenCache = {};
}
let tokenCacheDirty = false;

async function login(vu, force = false) {
  const cached = tokenCache[`${BASE}|${vu.email}`];
  if (!force && cached) {
    vu.token = cached.token;
    vu.userId = cached.userId;
    return true;
  }
  const { status, data } = await call(vu, 'POST /auth/login', 'POST', '/auth/login', { email: vu.email, password: vu.password }, { auth: false });
  if (status !== 200 || !data || !data.token) return false;
  vu.token = data.token;
  vu.userId = data.user && data.user.id;
  tokenCache[`${BASE}|${vu.email}`] = { token: vu.token, userId: vu.userId };
  tokenCacheDirty = true;
  return true;
}

// ── journey ────────────────────────────────────────────────────────────────────
const think = () => sleep(THINK_MS * (0.5 + Math.random()));

async function readJourney(vu) {
  // app shell
  await Promise.all([
    call(vu, 'GET /auth/verify', 'GET', '/auth/verify'),
    call(vu, 'GET /organizations/current', 'GET', '/organizations/current'),
    call(vu, 'GET /organizations/features', 'GET', '/organizations/features'),
    call(vu, 'POST /events/ticket', 'POST', '/events/ticket'),
    call(vu, 'GET /broadcasts/active', 'GET', '/broadcasts/active'),
    call(vu, 'GET /notifications/unread', 'GET', '/notifications/unread'),
    call(vu, 'GET /approvals/count', 'GET', '/approvals/count'),
    call(vu, 'GET /tasks/counts', 'GET', '/tasks/counts'),
  ]);
  await think();

  // tasks workspace
  const [, list] = await Promise.all([
    call(vu, 'GET /workspace/focus', 'GET', '/workspace/focus'),
    call(vu, 'GET /tasks/summary p1', 'GET', '/tasks/summary?page=1&pageSize=50'),
    call(vu, 'GET /projects', 'GET', '/projects'),
    call(vu, 'GET /settings/flags', 'GET', '/settings/flags'),
  ]);
  await call(vu, 'GET /tasks (full rows)', 'GET', '/tasks?page=1&pageSize=50');
  await call(vu, 'GET /tasks/summary p2', 'GET', '/tasks/summary?page=2&pageSize=50');
  await think();

  // open a visible task
  const items = (list.data && (list.data.items || list.data.tasks)) || [];
  const pick = items.length ? items[Math.floor(Math.random() * Math.min(items.length, 10))] : null;
  if (pick && pick.id) {
    const id = pick.id;
    await call(vu, 'GET /tasks/:id overview', 'GET', `/tasks/${id}?view=overview`);
    await Promise.all([
      call(vu, 'GET /tasks/:id/workspace', 'GET', `/tasks/${id}/workspace`),
      call(vu, 'GET /tasks/:id/timeline', 'GET', `/tasks/${id}/timeline`),
      call(vu, 'GET /tasks/:id/approvers', 'GET', `/tasks/${id}/approvers`),
      call(vu, 'GET /tasks/:id/attachments', 'GET', `/tasks/${id}/attachments`),
      call(vu, 'GET /tasks/:id/checklist', 'GET', `/tasks/${id}/checklist`),
      call(vu, 'GET /subtasks/tasks/:id/subtasks', 'GET', `/subtasks/tasks/${id}/subtasks`),
    ]);
    await think();
  }

  // approval bucket & other buckets
  await Promise.all([
    call(vu, 'GET /approvals/pending', 'GET', '/approvals/pending?limit=20'),
    call(vu, 'GET /approvals/history', 'GET', '/approvals/history?limit=20'),
  ]);
  await think();
  await Promise.all([
    call(vu, 'GET /tasks/resubmission', 'GET', '/tasks/resubmission'),
    call(vu, 'GET /tasks/waiting-on', 'GET', '/tasks/waiting-on'),
    call(vu, 'GET /subtasks/pending-review', 'GET', '/subtasks/pending-review'),
    call(vu, 'GET /subtasks/my-subtasks', 'GET', '/subtasks/my-subtasks'),
  ]);
  await think();
  await Promise.all([
    call(vu, 'GET /notifications', 'GET', '/notifications'),
    call(vu, 'GET /dashboard', 'GET', '/dashboard'),
    call(vu, 'GET /users', 'GET', '/users'),
  ]);
  await think();

  // snagger
  const projects = await call(vu, 'GET /snag/projects', 'GET', '/snag/projects');
  const plist = Array.isArray(projects.data) ? projects.data : (projects.data && (projects.data.projects || projects.data.items)) || [];
  const snagId = plist[0] && (plist[0].id || (plist[0].project && plist[0].project.id));
  if (snagId) await call(vu, 'GET /snag/projects/:id lite', 'GET', `/snag/projects/${snagId}?lite=1`);
}

/** Writes only on tasks this VU creates in this cycle (server enforces the same). */
async function writeJourney(vu) {
  const created = [];
  const due = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
  for (let n = 1; n <= TASKS_PER_USER && !stopping; n++) {
    const r = await call(vu, 'POST /tasks (test)', 'POST', '/tasks', {
      title: `${TASK_PREFIX} ${vu.userId} #${n} ${Date.now()}`,
      description: 'Created by load test',
      approvalType: 'none',
      assigneeId: vu.userId,
      assigneeType: 'user',
      dueDate: due,
    });
    if (r.status === 201 && r.data && r.data.id) created.push(r.data.id);
    await sleep(THINK_MS / 4);
  }
  await call(vu, 'GET /tasks/summary [load-test]', 'GET', `/tasks/summary?page=1&pageSize=50&search=${encodeURIComponent(TASK_PREFIX)}`);

  for (const id of created) {
    await call(vu, 'PATCH /tasks/:id (test)', 'PATCH', `/tasks/${id}`, {
      title: `${TASK_PREFIX} edited ${id}`,
      description: `Edited by load test at ${new Date().toISOString()}`,
    });
    await sleep(THINK_MS / 4);
  }
  if (created.length) await call(vu, 'GET /tasks/:id (test)', 'GET', `/tasks/${created[created.length - 1]}?view=overview`);
  await call(vu, 'GET /tasks/summary [load-test]', 'GET', `/tasks/summary?page=1&pageSize=50&search=${encodeURIComponent(TASK_PREFIX)}`);

  // always delete what was created, even when the run is stopping
  for (let i = 0; i < created.length; i++) {
    if (i > 0 && i % DELETE_BATCH === 0) await sleep(DELETE_PAUSE_MS);
    await call(vu, 'DELETE /tasks/:id (test)', 'DELETE', `/tasks/${created[i]}`);
  }
}

/** --cleanup: delete this account's own leftover "[load-test]" tasks (server re-checks ownership). */
async function cleanupUser(vu) {
  if (!(await login(vu))) return 0;
  let deleted = 0;
  for (let round = 0; round < 50; round++) {
    const r = await call(vu, 'GET /tasks/summary [load-test]', 'GET', `/tasks/summary?page=1&pageSize=100&search=${encodeURIComponent(TASK_PREFIX)}`);
    const items = ((r.data && (r.data.items || r.data.tasks)) || []).filter(
      (t) => typeof t.title === 'string' && t.title.startsWith(TASK_PREFIX) && (!t.creatorId || t.creatorId === vu.userId),
    );
    if (!items.length) break;
    let progressed = false;
    for (const t of items) {
      const d = await call(vu, 'DELETE /tasks/:id (cleanup)', 'DELETE', `/tasks/${t.id}`);
      if (d.status >= 200 && d.status < 300) {
        deleted++;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return deleted;
}

async function virtualUser(vu, endAt) {
  if (!(await login(vu))) {
    console.warn(`  login failed for ${vu.email}`);
    return;
  }
  while (!stopping && Date.now() < endAt) {
    await readJourney(vu);
    if (WRITES && !stopping) await writeJourney(vu);
    await think();
  }
}

// ── main ───────────────────────────────────────────────────────────────────────
function readUsers() {
  const lines = fs.readFileSync(path.join(DIR, 'users.csv'), 'utf8').split(/\r?\n/).filter(Boolean);
  const [header, ...rows] = lines;
  const cols = header.split(',').map((c) => c.trim().toLowerCase());
  const ei = cols.indexOf('email');
  const pi = cols.indexOf('password');
  return rows.map((r) => {
    const parts = r.split(',');
    return { email: parts[ei].trim(), password: parts[pi].trim() };
  });
}

function printTable() {
  const rows = [...stats.entries()].map(([label, s]) => {
    const sorted = [...s.times].sort((a, b) => a - b);
    return { label, count: s.times.length, errors: s.errors, p50: pct(sorted, 50), p95: pct(sorted, 95), max: sorted[sorted.length - 1] || 0, codes: s.codes };
  });
  rows.sort((a, b) => b.p95 - a.p95);
  const w = Math.max(...rows.map((r) => r.label.length), 8);
  console.log(`\n${'endpoint'.padEnd(w)}  ${'count'.padStart(6)}  ${'errors'.padStart(6)}  ${'p50 ms'.padStart(7)}  ${'p95 ms'.padStart(7)}  ${'max ms'.padStart(7)}  codes`);
  console.log('-'.repeat(w + 52));
  for (const r of rows) {
    const codes = Object.entries(r.codes).map(([c, n]) => `${c}:${n}`).join(' ');
    console.log(
      `${r.label.padEnd(w)}  ${String(r.count).padStart(6)}  ${String(r.errors).padStart(6)}  ${String(Math.round(r.p50)).padStart(7)}  ${String(Math.round(r.p95)).padStart(7)}  ${String(Math.round(r.max)).padStart(7)}  ${codes}`,
    );
  }
  return rows;
}

async function main() {
  const accounts = readUsers().slice(0, USERS);
  if (!accounts.length) throw new Error('users.csv has no accounts');

  if (flag('cleanup')) {
    console.log(`Cleanup on ${BASE}: deleting leftover ${TASK_PREFIX} tasks owned by ${accounts.length} test accounts`);
    let total = 0;
    for (let i = 0; i < accounts.length; i += 10) {
      const counts = await Promise.all(accounts.slice(i, i + 10).map((a) => cleanupUser({ ...a, token: null, userId: null })));
      total += counts.reduce((s, n) => s + n, 0);
      console.log(`  accounts ${Math.min(i + 10, accounts.length)}/${accounts.length}  deleted so far ${total}`);
    }
    if (tokenCacheDirty) fs.writeFileSync(TOKEN_FILE, JSON.stringify(tokenCache, null, 2));
    console.log(`Cleanup done: ${total} test tasks deleted.`);
    return;
  }
  console.log(`Target ${BASE}${BYPASS_KEY ? '  (rate-limit bypass key set)' : ''}`);
  console.log(`${accounts.length} users, ramp ${RAMP_S}s, duration ${DURATION_S}s, writes ${WRITES ? `on (${TASKS_PER_USER}/user)` : 'off'}`);

  const startedAt = Date.now();
  const endAt = startedAt + DURATION_S * 1000;
  const progress = setInterval(() => {
    const secs = Math.round((Date.now() - startedAt) / 1000);
    const rps = (totalReq / Math.max(1, secs)).toFixed(1);
    console.log(`  t=${secs}s  requests=${totalReq}  errors=${totalErr}  rate-limited=${rateLimited}  avg rps=${rps}`);
  }, 15_000);

  process.on('SIGINT', () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log('\nStopping — finishing in-flight cycles and deleting created test tasks (Ctrl+C again to force)...');
  });

  const gap = accounts.length > 1 ? (RAMP_S * 1000) / (accounts.length - 1) : 0;
  const runs = accounts.map(async (acc, i) => {
    await sleep(i * gap);
    if (stopping) return;
    await virtualUser({ ...acc, token: null, userId: null }, endAt);
  });
  await Promise.all(runs);
  clearInterval(progress);

  if (tokenCacheDirty) fs.writeFileSync(TOKEN_FILE, JSON.stringify(tokenCache, null, 2));

  const secs = (Date.now() - startedAt) / 1000;
  const rows = printTable();
  console.log(`\nTotal ${totalReq} requests in ${secs.toFixed(0)}s (${(totalReq / secs).toFixed(1)} req/s), errors ${totalErr} (${((100 * totalErr) / Math.max(1, totalReq)).toFixed(2)}%)`);

  const out = path.join(DIR, `results-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(out, JSON.stringify({ base: BASE, users: accounts.length, durationS: secs, writes: WRITES, totalReq, totalErr, endpoints: rows }, null, 2));
  console.log(`Saved ${out}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
