/* ═══════════════════════════════════════════════════════════
   Asana Dash — on-demand time analytics + AI custom reports
   Data is fetched live per selected scope (no full pre-scan).
   Talks only to our own /api/* proxy (keys stay server-side).
   ═══════════════════════════════════════════════════════════ */

'use strict';

const state = {
  me: null, config: {}, workspaces: [], workspaceGid: null,
  projects: [], users: [],
  selectedProjects: new Set(),
  selectedEmployees: new Set(), // empty = everyone
  cache: { projectTasks: {}, taskEntries: {} },
  net: { tasks: 0, entries: 0 },
  report: null,     // { tasks, entries, method, projectGids, scopeLabel, precise, tookMs }
  runId: 0,         // increments per report run so a stale run can't overwrite a newer one
  filters: { basis: 'tracked', range: 'all', from: null, to: null, metric: 'time', search: '', person: 'all', tab: 'summary', sort: { col: 'minutes', dir: 'desc' } },
  selectedPortfolio: 'all', portfolios: [], portfolioItems: {}, projectIndex: new Map(),
  charts: {}, ai: { model: null },
  snapshot: { ready: false }, // server-side pre-loaded data for the current workspace
  panel: null, // memoised { sig, entries, rendered:Set } so tab-toggling is instant
  daily: { loaded: false, people: [], dates: [], target: 12000, sheetName: '' }, // Daily Target sheet
  prev: null,                                    // Previous Work Records: { scope, builtAt, asOf }
  prevFilter: { search: '', team: 'all' },       // search text + team dropdown for that tab
};

const settings = (() => { try { return { theme: 'dark', accent: '#6d5efc', fieldMap: {}, ...JSON.parse(localStorage.getItem('asanaDash.v4') || '{}') }; } catch { return { theme: 'dark', accent: '#6d5efc', fieldMap: {} }; } })();
if (!settings.fieldMap) settings.fieldMap = {};
const saveSettings = () => localStorage.setItem('asanaDash.v4', JSON.stringify(settings));

/* ─── Helpers ──────────────────────────────────────────────── */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const initials = (n) => !n ? '?' : n.trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DAY = 86400000;
// Only live-fetch tasks touched on/after this floor (mirrors the server's
// FETCH_SINCE, so the browser fallback stays in sync). Overwritten in boot()
// from /api/me config. Default: Jan 2026 → now.
let FETCH_SINCE_ISO = '2026-01-01T00:00:00.000Z';
const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
function fmtDuration(min) { min = Math.round(min || 0); if (!min) return '0m'; const h = Math.floor(min / 60), m = min % 60; return h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`; }
function fmtDate(d) { return d ? new Date(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '—'; }
function fmtDateTime(d) { return d ? new Date(d).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—'; }
function parseDate(s) { return s ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? s + 'T00:00:00' : s) : null; }
// <input type="date"> uses local YYYY-MM-DD; convert to/from a local
// start-of-day ms so the as-of picker lines up with the day boundary.
function toDateInput(ms) { const d = new Date(ms); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; }
function dateInputToMs(s) { if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return null; const d = new Date(s + 'T00:00:00'); return isNaN(d) ? null : +d; }

async function mapPool(items, size, fn, onProgress) {
  const out = new Array(items.length); let i = 0, done = 0;
  const worker = async () => { while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); if (onProgress) onProgress(++done, items.length); } };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return out;
}

/* ─── API ──────────────────────────────────────────────────── */
async function apiJson(url, opts) {
  const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...opts });
  if (res.status === 401 && res.headers.get('X-Auth-Required')) { window.location.href = '/login.html'; throw new Error('auth'); }
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  if (!res.ok) { const msg = (json.errors && json.errors[0] && json.errors[0].message) || json.error || `HTTP ${res.status}`; const e = new Error(msg); e.status = res.status; throw e; }
  return json;
}
const asana = (pq) => apiJson('/api/asana/' + pq);
async function asanaRetry(pq, tries = 5) {
  for (let a = 0; ; a++) {
    try { return await asana(pq); }
    catch (e) { if (e.status === 429 && a < tries) { await sleep(1200 * (a + 1)); continue; } if (e.status >= 500 && a < 2) { await sleep(700); continue; } throw e; }
  }
}
async function asanaAll(path, query) {
  let out = [], offset = null;
  do { const q = query + (offset ? `&offset=${encodeURIComponent(offset)}` : ''); const res = await asanaRetry(`${path}?${q}`); out = out.concat(res.data || []); offset = res.next_page ? res.next_page.offset : null; } while (offset);
  return out;
}
function banner(msg, kind) { const b = $('#banner'); if (!msg) { b.hidden = true; return; } b.hidden = false; b.className = 'banner ' + (kind || 'info'); b.textContent = msg; }

/* ─── Persistent cache (IndexedDB) ─────────────────────────────
 * Once a project's tasks / a task's time entries are scraped, they're
 * stored so reloads and re-runs don't re-hit the Asana API. Keys:
 *   t:{workspace}:{projectGid}  → processed task array
 *   e:{workspace}:{taskGid}     → raw time-entry array
 * The ⟳ Refresh button clears the current workspace's cache.
 */
const DB_NAME = 'asanaDash', STORE = 'cache';
let _dbPromise = null;
function idb() {
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((res, rej) => {
    if (!('indexedDB' in window)) return rej(new Error('no-idb'));
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore(STORE); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return _dbPromise;
}
async function idbSet(key, val) { try { const db = await idb(); await new Promise((res, rej) => { const tx = db.transaction(STORE, 'readwrite'); tx.objectStore(STORE).put(val, key); tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); } catch { /* memory-only fallback */ } }
// Write many key/value pairs in ONE transaction. Persisting a big pre-loaded
// scope with a separate idbSet() per task would open tens of thousands of
// transactions and freeze weak laptops; this does it in a single tx instead.
async function idbSetMany(pairs) { if (!pairs || !pairs.length) return; try { const db = await idb(); await new Promise((res, rej) => { const tx = db.transaction(STORE, 'readwrite'); const st = tx.objectStore(STORE); for (const [k, v] of pairs) st.put(v, k); tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); } catch { /* memory-only fallback */ } }
async function idbGetPrefix(prefix) { try { const db = await idb(); return await new Promise((res, rej) => { const out = {}; const cur = db.transaction(STORE, 'readonly').objectStore(STORE).openCursor(); cur.onsuccess = (e) => { const c = e.target.result; if (c) { if (String(c.key).startsWith(prefix)) out[c.key] = c.value; c.continue(); } else res(out); }; cur.onerror = () => rej(cur.error); }); } catch { return {}; } }
async function idbDeletePrefix(prefix) { try { const db = await idb(); await new Promise((res, rej) => { const tx = db.transaction(STORE, 'readwrite'); const st = tx.objectStore(STORE); const cur = st.openCursor(); cur.onsuccess = (e) => { const c = e.target.result; if (c) { if (String(c.key).startsWith(prefix)) st.delete(c.key); c.continue(); } }; tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); } catch { /* ignore */ } }
async function idbClearAll() { try { const db = await idb(); await new Promise((res, rej) => { const tx = db.transaction(STORE, 'readwrite'); tx.objectStore(STORE).clear(); tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); } catch { /* ignore */ } }

/* Daily freshness: the server rebuilds its pre-loaded snapshot at 12:00 AM IST
 * and exposes the current day via /api/cache-day. The snapshot is now the source
 * of truth for freshness — selectWorkspace overlays it on top of whatever is in
 * IndexedDB — so we no longer wipe the local cache on a new day (that only made
 * mornings slow). We just record the day for reference. */
const CACHE_DAY_KEY = 'asanaDash.cacheDay';

/* One-time local-cache migration: when the data policy changes (e.g. the Jan
 * 2026 fetch floor), old IndexedDB entries can still hold pre-floor tasks. Wipe
 * the local cache once per policy version so it repopulates with floored data. */
const CACHE_VER_KEY = 'asanaDash.cacheVer';
const CACHE_VER = 'since-2026-01';
async function migrateCache() {
  let v = null;
  try { v = localStorage.getItem(CACHE_VER_KEY); } catch { /* ignore */ }
  if (v === CACHE_VER) return;
  await idbClearAll();
  try { localStorage.setItem(CACHE_VER_KEY, CACHE_VER); } catch { /* ignore */ }
}

async function enforceCacheDay() {
  let day;
  try { day = (await apiJson('/api/cache-day')).day; } catch { return; }
  if (!day) return;
  try { localStorage.setItem(CACHE_DAY_KEY, day); } catch { /* ignore */ }
}

// Warm the in-memory cache from IndexedDB for a workspace.
async function loadCache(ws) {
  const t = await idbGetPrefix(`t3:${ws}:`);
  Object.entries(t).forEach(([k, v]) => { state.cache.projectTasks[k.slice(k.lastIndexOf(':') + 1)] = v; });
  const e = await idbGetPrefix(`e:${ws}:`);
  Object.entries(e).forEach(([k, v]) => { state.cache.taskEntries[k.slice(k.lastIndexOf(':') + 1)] = v; });
}

/* ─── Boot ─────────────────────────────────────────────────── */
async function boot() {
  applyTheme(); wireChrome();
  let me; try { me = await apiJson('/api/me'); } catch { window.location.href = '/login.html'; return; }
  if (!me.authenticated) { window.location.href = '/login.html'; return; }
  state.config = me.config;
  if (me.config && me.config.fetchSince) { const d = new Date(me.config.fetchSince); if (!isNaN(d)) FETCH_SINCE_ISO = d.toISOString(); }
  $('#user-label').textContent = me.user || ''; $('#user-avatar').textContent = initials(me.user);
  // Developer accounts get a shortcut back to the data preloader.
  if (me.role === 'dev' && !$('#dev-link')) {
    const a = document.createElement('a'); a.id = 'dev-link'; a.href = '/dev.html'; a.className = 'link-btn'; a.textContent = 'Preloader'; a.title = 'Fetch & save all data';
    const pill = $('#logout-btn'); if (pill && pill.parentNode) pill.parentNode.insertBefore(a, pill);
  }
  $('#gate').hidden = true; $('#app').hidden = false;
  if (!me.config.asana) { banner('Asana token not configured (.env → ASANA_TOKEN). Add it and restart.', 'error'); return; }

  await migrateCache();    // drop pre-2026 local cache once, so it repopulates floored
  await enforceCacheDay(); // drop stale cache once the IST day has rolled over

  try {
    const [who, workspaces] = await Promise.all([
      asana('users/me?opt_fields=name,email').then((r) => r.data).catch(() => null),
      asanaAll('workspaces', 'opt_fields=name&limit=100'),
    ]);
    state.me = who; state.workspaces = workspaces;
    $('#workspace-select').innerHTML = workspaces.map((w) => `<option value="${w.gid}">${esc(w.name)}</option>`).join('');
    if (workspaces[0]) await selectWorkspace(workspaces[0].gid);
  } catch (e) {
    const authish = /not auth|unauthor|401|invalid.*token/i.test(e.message);
    banner(authish ? `Asana rejected the token (${e.message}). Put a valid ASANA_TOKEN in .env and restart.` : `Could not reach Asana: ${e.message}`, 'error');
  }
  if (state.config.groq) loadModels();
}

async function selectWorkspace(gid) {
  state.workspaceGid = gid; state.report = null; state.selectedProjects = new Set(); state.selectedEmployees = new Set();
  state.selectedPortfolio = 'all'; state.portfolioItems = {}; state.projectIndex = new Map();
  state.cache = { projectTasks: {}, taskEntries: {} };
  banner('');
  const [projects, users, portfolios] = await Promise.all([
    asanaAll(`workspaces/${gid}/projects`, 'opt_fields=name,archived,color&limit=100').catch(() => []),
    loadUsers(gid),
    loadPortfolios(gid),
  ]);
  state.projects = projects.filter((p) => !p.archived);
  state.users = users;
  state.portfolios = portfolios;
  state.projects.forEach((p) => state.projectIndex.set(p.gid, p.name));
  // Populate the Department (portfolio) dropdown.
  $('#portfolio-select').innerHTML = `<option value="all">All departments</option>` + portfolios.map((p) => `<option value="${p.gid}">${esc(p.name)}</option>`).join('');
  await loadCache(gid).catch(() => {}); // warm in-memory cache from IndexedDB
  buildProjectMenu();
  buildEmployeeMenu();
  $('#dash-body').innerHTML = `<div class="placeholder"><div class="placeholder-icon">⏱️</div><h3>Pick a project or a person to start</h3><p class="muted">Optionally choose a department first, then a project (to see its people) or a person (to see their projects) — then click “Show me the report”.</p></div>`;
}

/* Pull the selected projects' tasks + time entries from the SERVER cache (warmed
 * nightly + on demand) into our in-memory cache, so fetchScope then finds them
 * locally and the report opens instantly with no Asana round-trips. Projects the
 * server couldn't serve are returned in `missing` and fall through to the normal
 * live fetch. Safe no-op on any error. Returns the set of gids served instantly. */
async function loadCachedScope(gids, onProgress) {
  const ws = state.workspaceGid;
  const need = gids.filter((g) => !state.cache.projectTasks[g]); // skip what we already have locally
  if (!need.length) return new Set(gids);
  const served = new Set();
  // Fetch the pre-loaded data in SMALL BATCHES rather than one giant request.
  // One big response can be tens of MB, and parsing it in a single shot freezes
  // weak laptops ("page unresponsive"). Chunking keeps each JSON.parse small and
  // we yield to the browser between batches so the tab stays responsive.
  const CHUNK = 15;
  for (let i = 0; i < need.length; i += CHUNK) {
    const batch = need.slice(i, i + CHUNK);
    if (onProgress) onProgress(`Loading pre-saved data… ${Math.min(i + CHUNK, need.length)}/${need.length} projects`);
    let snap;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), Math.max(30000, batch.length * 4000));
      try {
        snap = await apiJson('/api/cached-scope', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspace: ws, projects: batch }), signal: ctrl.signal });
      } finally { clearTimeout(timer); }
    } catch { continue; } // this batch falls through to the live fetch
    if (!snap || !snap.have) { await sleep(0); continue; }
    const byProj = {};
    (snap.tasks || []).forEach((t) => { (byProj[t._projectGid] || (byProj[t._projectGid] = [])).push(t); });
    const taskPairs = [];
    snap.have.forEach((pg) => { const arr = byProj[pg] || []; state.cache.projectTasks[pg] = arr; taskPairs.push([`t3:${ws}:${pg}`, arr]); served.add(pg); });
    const entryPairs = [];
    Object.entries(snap.entries || {}).forEach(([tg, v]) => { if (!state.cache.taskEntries[tg]) state.cache.taskEntries[tg] = v; entryPairs.push([`e:${ws}:${tg}`, v]); });
    // Persist batched (one transaction each), off the render path.
    setTimeout(() => { idbSetMany(taskPairs); idbSetMany(entryPairs); }, 0);
    await sleep(0); // let the browser paint / stay responsive between batches
  }
  return served;
}

// Portfolios (departments) — org workspaces only; Asana lists those you own.
async function loadPortfolios(gid) {
  const owner = state.me && state.me.gid;
  if (!owner) return [];
  try { return await asanaAll('portfolios', `workspace=${gid}&owner=${owner}&opt_fields=name&limit=100`); } catch { return []; }
}
async function getPortfolioProjects(pfGid) {
  if (state.portfolioItems[pfGid]) return state.portfolioItems[pfGid];
  let items = [];
  try { items = await asanaAll(`portfolios/${pfGid}/items`, 'opt_fields=name,resource_type,archived&limit=100'); } catch { items = []; }
  const projects = items.filter((i) => i.name && i.resource_type !== 'portfolio' && !i.archived);
  projects.forEach((p) => state.projectIndex.set(p.gid, p.name));
  state.portfolioItems[pfGid] = projects;
  return projects;
}
// Projects to show in the picker, based on the selected department.
function visibleProjects() {
  const pf = state.selectedPortfolio;
  if (!pf || pf === 'all') return state.projects;
  return state.portfolioItems[pf] || [];
}

/* ─── Project multi-select ─────────────────────────────────── */
function buildProjectMenu() {
  const menu = $('#proj-menu');
  menu.innerHTML = `<input class="pm-search input" placeholder="🔍 Search projects…" />
    <div class="pm-actions"><button id="pm-all">Select all</button><button id="pm-none">Clear</button></div>
    <div class="pm-list">${visibleProjects().map((p) => `<label><input type="checkbox" value="${p.gid}" ${state.selectedProjects.has(p.gid) ? 'checked' : ''}/> ${esc(p.name)}</label>`).join('') || '<div class="pm-empty">No projects in this department.</div>'}</div>`;
  wireMenuSearch(menu);
  const boxes = () => $$('#proj-menu .pm-list input');
  const sync = () => {
    state.selectedProjects = new Set(boxes().filter((b) => b.checked).map((b) => b.value));
    const n = state.selectedProjects.size;
    $('#proj-btn').textContent = (n === 0 ? 'Select projects' : n === 1 ? projName([...state.selectedProjects][0]) : `${n} projects`) + ' ▾';
    $('#proj-count').textContent = n ? `· ${n} selected` : '';
  };
  boxes().forEach((b) => b.addEventListener('change', sync));
  // Select all / Clear act on the currently visible (searched) items.
  $('#pm-all').addEventListener('click', () => { boxes().forEach((b) => { if (b.closest('label').style.display !== 'none') b.checked = true; }); sync(); });
  $('#pm-none').addEventListener('click', () => { boxes().forEach((b) => (b.checked = false)); sync(); });
  sync();
}
const projName = (gid) => state.projectIndex.get(gid) || (state.projects.find((x) => x.gid === gid) || {}).name || gid;

// Filter the checkbox labels inside a dropdown as the user types.
function wireMenuSearch(menu) {
  const inp = menu.querySelector('.pm-search');
  if (!inp) return;
  inp.addEventListener('input', () => {
    const q = inp.value.trim().toLowerCase();
    menu.querySelectorAll('.pm-list label').forEach((l) => { l.style.display = l.textContent.toLowerCase().includes(q) ? '' : 'none'; });
  });
  inp.addEventListener('click', (e) => e.stopPropagation());
}
const userName = (gid) => { const u = state.users.find((x) => x.gid === gid); return u ? u.name : gid; };

// Load workspace members, trying both documented endpoints.
async function loadUsers(gid) {
  try { const u = await asanaAll(`workspaces/${gid}/users`, 'opt_fields=name&limit=100'); if (u.length) return u; } catch { /* try next */ }
  try { const u = await asanaAll('users', `workspace=${gid}&opt_fields=name&limit=100`); if (u.length) return u; } catch { /* give up */ }
  return [];
}

// Add anyone who appears in a report (created_by / assignee) to the people list.
function mergeUsersFromReport() {
  if (!state.report) return;
  const known = new Set(state.users.map((u) => u.gid));
  state.report.entries.forEach((e) => { if (e.userGid && !known.has(e.userGid) && e.userName) { state.users.push({ gid: e.userGid, name: e.userName }); known.add(e.userGid); } });
  state.users.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
}

function reportScopeLabel(gids, mode) {
  const n = state.selectedEmployees.size;
  const who = n === 0 ? '' : n === 1 ? userName([...state.selectedEmployees][0]) : `${n} people`;
  if (mode === 'employee') return `${who} · across all projects`;
  const proj = gids.length === 1 ? projName(gids[0]) : `${gids.length} projects`;
  return proj + (who ? ` · ${who}` : '');
}

function buildEmployeeMenu() {
  const menu = $('#emp-menu');
  const emptyNote = state.users.length ? '' : `<div class="pm-empty">No members loaded yet from Asana. Leave this on <b>Everyone</b> and click “Show me the report” — the people who logged time will then appear here to pick from.</div>`;
  menu.innerHTML = `${state.users.length ? '<input class="pm-search input" placeholder="🔍 Search people…" />' : ''}
    <div class="pm-actions"><button id="em-all">Select all</button><button id="em-none">Everyone</button></div>` + emptyNote +
    `<div class="pm-list">${state.users.map((u) => `<label><input type="checkbox" value="${u.gid}" ${state.selectedEmployees.has(u.gid) ? 'checked' : ''}/> ${esc(u.name)}</label>`).join('')}</div>`;
  wireMenuSearch(menu);
  $('#emp-count').textContent = state.selectedEmployees.size ? `· ${state.selectedEmployees.size} selected` : (state.users.length ? '· everyone' : '· (loads after first report)');
  const boxes = () => $$('#emp-menu .pm-list input');
  const sync = () => {
    state.selectedEmployees = new Set(boxes().filter((b) => b.checked).map((b) => b.value));
    const n = state.selectedEmployees.size;
    $('#emp-btn').textContent = (n === 0 ? 'Everyone' : n === 1 ? userName([...state.selectedEmployees][0]) : `${n} people`) + ' ▾';
    $('#emp-count').textContent = n ? `· ${n} selected` : '· everyone';
  };
  boxes().forEach((b) => b.addEventListener('change', sync));
  $('#em-all').addEventListener('click', () => { boxes().forEach((b) => { if (b.closest('label').style.display !== 'none') b.checked = true; }); sync(); });
  $('#em-none').addEventListener('click', () => { boxes().forEach((b) => (b.checked = false)); sync(); });
  sync();
}

/* ─── Fetch scope (on demand) ──────────────────────────────── */
const TASK_FIELDS = ['name', 'completed', 'completed_at', 'created_at', 'due_on', 'due_at', 'assignee.name', 'assignee.gid', 'num_subtasks', 'permalink_url', 'actual_time_minutes', 'memberships.section.name', 'memberships.project.gid', 'custom_fields.name', 'custom_fields.gid', 'custom_fields.display_value', 'custom_fields.number_value', 'custom_fields.text_value', 'custom_fields.people_value.name', 'custom_fields.type'].join(',');

async function getProjectTasks(projectGid, name) {
  if (state.cache.projectTasks[projectGid]) return state.cache.projectTasks[projectGid];
  const tasks = await asanaAll(`projects/${projectGid}/tasks`, `opt_fields=${TASK_FIELDS}&limit=100&modified_since=${encodeURIComponent(FETCH_SINCE_ISO)}`);
  tasks.forEach((t) => { const m = (t.memberships || []).find((mm) => mm.project && mm.project.gid === projectGid) || (t.memberships || [])[0]; t._section = (m && m.section && m.section.name) || 'No section'; t._projectGid = projectGid; t._projectName = name; });
  state.cache.projectTasks[projectGid] = tasks;
  state.net.tasks++;                                              // network fetch (not cache)
  idbSet(`t3:${state.workspaceGid}:${projectGid}`, tasks);        // persist
  return tasks;
}

async function fetchScope(projectGids, precise, onProgress, onPartial) {
  state.net = { tasks: 0, entries: 0 };                           // count network fetches this run
  const tasks = [];
  await mapPool(projectGids, 8, async (gid) => { try { tasks.push(...await getProjectTasks(gid, projName(gid))); } catch { /* skip */ } }, (d, t) => onProgress(`Loading tasks… ${d}/${t} projects`));
  const timed = tasks.filter((t) => (t.actual_time_minutes || 0) > 0);

  // Fast estimate: credit each task's logged time to its assignee. Needs zero
  // per-task requests, so it's ready the moment tasks are in.
  const estimate = () => timed.length
    ? { method: 'assignee', entries: timed.map((t) => mkEntry(t, t.assignee && t.assignee.gid, (t.assignee && t.assignee.name) || 'Unassigned', t.actual_time_minutes || 0, null)) }
    : { method: 'none', entries: tasks.map((t) => mkEntry(t, t.assignee && t.assignee.gid, (t.assignee && t.assignee.name) || 'Unassigned', 0, null)) };

  // The slow part is one time_tracking_entries request per timed task. If any of
  // those still need the network, paint the estimate NOW and refine in the
  // background — otherwise (all cached / not precise) we already have it fast.
  const needFetch = precise ? timed.filter((t) => !state.cache.taskEntries[t.gid]).length : 0;
  if (onPartial && needFetch > 0) { const est = estimate(); onPartial({ tasks, entries: est.entries, method: est.method, timed: timed.length }); }

  let entries = [], method;
  const sinceDate = FETCH_SINCE_ISO.slice(0, 10); // YYYY-MM-DD floor for entered_on
  if (precise && timed.length) {
    let used = false;
    await mapPool(timed, 12, async (t) => {
      let data = state.cache.taskEntries[t.gid];
      if (!data) { try { const res = await asanaRetry(`tasks/${t.gid}/time_tracking_entries?opt_fields=duration_minutes,entered_on,created_by.name`); data = res.data || []; state.cache.taskEntries[t.gid] = data; state.net.entries++; idbSet(`e:${state.workspaceGid}:${t.gid}`, data); } catch { data = []; } }
      // Credit each logged entry to whoever LOGGED it (created_by), keeping only
      // time logged on/after the floor date.
      data.forEach((e) => { if (e.entered_on && e.entered_on < sinceDate) return; used = true; const u = e.created_by || {}; entries.push(mkEntry(t, u.gid, u.name || 'Unknown', e.duration_minutes || 0, e.entered_on)); });
    }, (d, t) => onProgress(`Refining exact time… ${d}/${t} tasks`, true));
    if (used && entries.length) method = 'entries';
  }
  if (!method) { const est = estimate(); method = est.method; entries = est.entries; }
  return { tasks, entries, method, timed: timed.length };
}

function mkEntry(t, userGid, userName, minutes, enteredOn) {
  const today = startOfToday(); const due = parseDate(t.due_at || t.due_on);
  return {
    taskGid: t.gid, taskName: t.name, permalink: t.permalink_url,
    projectGid: t._projectGid, projectName: t._projectName, section: t._section,
    userGid: userGid || ('name:' + userName), userName,
    minutes, enteredOn: enteredOn ? parseDate(enteredOn) : (t.created_at ? parseDate(t.created_at) : null),
    taskCreated: parseDate(t.created_at), taskCompleted: parseDate(t.completed_at),
    completed: !!t.completed, overdue: !t.completed && due && due < today, due,
  };
}

/* ─── Date range ───────────────────────────────────────────── */
function rangeBounds(range, from, to) {
  const now = new Date(); const t = startOfToday();
  const sow = (d) => { const x = new Date(d); const day = (x.getDay() + 6) % 7; x.setDate(x.getDate() - day); x.setHours(0, 0, 0, 0); return x; };
  switch (range) {
    case 'week': { const s = sow(t); return [s, new Date(+s + 7 * DAY)]; }
    case 'last_week': { const s = sow(t); return [new Date(+s - 7 * DAY), s]; }
    case 'month': return [new Date(now.getFullYear(), now.getMonth(), 1), new Date(now.getFullYear(), now.getMonth() + 1, 1)];
    case 'last_month': return [new Date(now.getFullYear(), now.getMonth() - 1, 1), new Date(now.getFullYear(), now.getMonth(), 1)];
    case 'quarter': { const q = Math.floor(now.getMonth() / 3); return [new Date(now.getFullYear(), q * 3, 1), new Date(now.getFullYear(), q * 3 + 3, 1)]; }
    case 'year': return [new Date(now.getFullYear(), 0, 1), new Date(now.getFullYear() + 1, 0, 1)];
    case 'custom': return [from ? parseDate(from) : null, to ? new Date(+parseDate(to) + DAY) : null];
    default: return [null, null];
  }
}
const dateFor = (e, basis) => basis === 'created' ? e.taskCreated : basis === 'completed' ? e.taskCompleted : basis === 'due' ? e.due : e.enteredOn; // 'tracked' → enteredOn
function inBounds(d, [a, b]) { if (!a && !b) return true; if (!d) return false; if (a && d < a) return false; if (b && d >= b) return false; return true; }

function applyFilters(entries, f = state.filters) {
  const bounds = rangeBounds(f.range, f.from, f.to);
  const dateFilter = !(bounds[0] === null && bounds[1] === null);
  const q = f.search.trim().toLowerCase();
  return entries.filter((e) => {
    if (f.people && f.people.size && !f.people.has(e.userGid)) return false;
    if (f.person !== 'all' && e.userGid !== f.person) return false;
    if (dateFilter && !inBounds(dateFor(e, f.basis), bounds)) return false;
    if (q && !((e.taskName || '').toLowerCase().includes(q) || (e.projectName || '').toLowerCase().includes(q) || (e.userName || '').toLowerCase().includes(q))) return false;
    return true;
  });
}

/* ─── Aggregation ──────────────────────────────────────────── */
function aggBy(entries, keyFn, nameFn) {
  const m = new Map();
  entries.forEach((e) => { const k = keyFn(e); if (k == null) return; let r = m.get(k); if (!r) { r = { key: k, name: nameFn(e), minutes: 0, tasks: new Set(), projects: new Set(), users: new Set(), count: 0 }; m.set(k, r); } r.minutes += e.minutes; r.tasks.add(e.taskGid); r.projects.add(e.projectGid); r.users.add(e.userGid); r.count++; });
  return [...m.values()].map((r) => ({ key: r.key, name: r.name, minutes: r.minutes, tasks: r.tasks.size, projects: r.projects.size, users: r.users.size, count: r.count }));
}
const metricVal = (r, m) => m === 'time' ? r.minutes : m === 'tasks' ? r.tasks : m === 'contributors' ? r.users : r.count;
const metricText = (r, m) => m === 'time' ? fmtDuration(r.minutes) : String(metricVal(r, m));
const groupKey = {
  employee: [(e) => e.userGid, (e) => e.userName],
  project: [(e) => e.projectGid, (e) => e.projectName],
  section: [(e) => e.projectGid + '::' + e.section, (e) => e.section],
  status: [(e) => statusOf(e), (e) => statusOf(e)],
  month: [(e) => +monthStart(e.enteredOn), (e) => monthLabel(e.enteredOn)],
};
function statusOf(e) { return e.completed ? 'Completed' : e.overdue ? 'Incomplete task' : 'Open'; }
function monthStart(d) { if (!d) return 0; const x = new Date(d); x.setDate(1); x.setHours(0, 0, 0, 0); return x; }
function monthLabel(d) { return d ? new Date(d).toLocaleDateString(undefined, { year: 'numeric', month: 'short' }) : 'Undated'; }

/* ═══ Run report (Time Report tab) ═════════════════════════ */
async function runReport() {
  const body = $('#dash-body');
  const emps = [...state.selectedEmployees];
  let gids = [...state.selectedProjects];
  let mode = 'projects';
  // Employee-first: picked people but no project → look across every project in
  // scope (the chosen department, or all) to show all their projects.
  if (!gids.length && emps.length) { gids = visibleProjects().map((p) => p.gid); mode = 'employee'; }
  if (!gids.length && !emps.length) { body.innerHTML = `<div class="banner warn" style="margin:0">Pick at least one project <b>or</b> one person, then click “Show me the report”.</div>`; return; }

  const precise = true; // always exact (per-person time entries)
  const t0 = Date.now();
  const myRun = ++state.runId;               // guard: a newer run must win
  $('#run-btn').disabled = true;

  // Reset result-view filters once for this new report.
  state.filters.search = ''; state.filters.person = 'all';
  state.filters.people = new Set(state.selectedEmployees); // apply the picked people

  let painted = false; // has the report shell been drawn (vs. the loading spinner)?
  const draw = (scope, refining) => {
    if (myRun !== state.runId) return;       // superseded by a newer run — drop it
    state.report = { ...scope, net: state.net, projectGids: gids, precise, mode, scopeLabel: reportScopeLabel(gids, mode), tookMs: Date.now() - t0 };
    mergeUsersFromReport(); buildEmployeeMenu();
    buildReportShell(body);
    if (refining) showRefineNote(); else hideRefineNote();
    painted = true;
  };
  const onProgress = (msg, refine) => {
    if (myRun !== state.runId) return;
    if (painted && refine) { updateRefineNote(msg); return; } // keep the shown report, just update the chip
    const cur = body.querySelector('.progress-note > span'); // reuse the spinner, only swap text
    if (cur) cur.textContent = msg;
    else body.innerHTML = `<div class="card"><div class="progress-note"><div class="spinner"></div><span>${esc(msg)}</span></div></div>`;
  };
  try {
    if (mode === 'employee' && gids.length > 20) body.innerHTML = `<div class="card"><div class="progress-note"><div class="spinner"></div><span>Looking through all ${gids.length} projects for the selected people… (cached after the first time)</span></div></div>`;
    await loadCachedScope(gids, (m) => onProgress(m)).catch(() => {}); // warm from server cache first (instant when pre-loaded)
    if (myRun !== state.runId) return;
    const scope = await fetchScope(gids, precise, onProgress, (partial) => draw(partial, true));
    draw(scope, false);
  } catch (e) { if (myRun === state.runId && e.message !== 'auth') body.innerHTML = `<div class="banner error" style="margin:0">Fetch failed: ${esc(e.message)}</div>`; }
  finally { if (myRun === state.runId) $('#run-btn').disabled = false; }
}

// Small non-blocking chip shown while precise time is still loading in the
// background over an already-visible (estimated) report.
function showRefineNote() {
  hideRefineNote();
  const el = document.createElement('div');
  el.id = 'refine-note'; el.className = 'refine-note';
  el.innerHTML = `<span class="spinner sm"></span><span class="refine-text">Showing a quick estimate — refining exact tracked time…</span>`;
  $('#dash-body').prepend(el);
}
function updateRefineNote(msg) { const t = document.querySelector('#refine-note .refine-text'); if (t) t.textContent = msg + ' — numbers update automatically'; }
function hideRefineNote() { const el = $('#refine-note'); if (el) el.remove(); }

function methodTag(m) { return m === 'entries' ? 'Precise' : m === 'assignee' ? 'Estimated' : 'No time data'; }
function methodSub(r) {
  const bits = [`${r.tasks.length} tasks`];
  if (r.timed) bits.push(`${r.timed} with time`);
  if (r.method === 'assignee') bits.push('estimated by assignee');
  if (r.method === 'none') bits.push('no logged time');
  return bits.join(' · ');
}

function buildReportShell(container) {
  const r = state.report, f = state.filters;
  destroyAllCharts();   // the shell's canvases are about to be replaced
  state.panel = null;   // fresh shell → all panels must re-render once
  const contentReady = scopeHasContent();
  if (f.tab === 'content' && !contentReady) f.tab = 'summary';
  const methodBanner = r.method === 'assignee' ? `<div class="banner warn" style="margin:0 0 16px">Estimated: per-person time entries weren’t available, so each task’s Actual time is credited to its assignee.</div>` : r.method === 'none' ? `<div class="banner warn" style="margin:0 0 16px">No logged time in this scope — showing task counts (time totals are 0).</div>` : '';
  container.innerHTML = methodBanner +
    reportHead(r.scopeLabel, methodSub(r), methodTag(r.method)) +
    `<div id="kpi-row" class="stat-grid"></div>
     <div class="result-toolbar">
       <div class="tabs" id="tabs">
         <button data-tab="summary" class="${f.tab === 'summary' ? 'active' : ''}">📋 Overview</button>
         ${contentReady ? `<button data-tab="content" class="${f.tab === 'content' ? 'active' : ''}">✍️ Content</button>` : ''}
         <button data-tab="charts" class="${f.tab === 'charts' ? 'active' : ''}">📊 Summary report 1</button>
         <button data-tab="matrix" class="${f.tab === 'matrix' ? 'active' : ''}">🧑‍🤝‍🧑 Summary report 2</button>
         <button data-tab="sheet" class="${f.tab === 'sheet' ? 'active' : ''}">🔢 Table view</button>
       </div>
     </div>
     <div id="panel-summary" data-panel></div>
     ${contentReady ? '<div id="panel-content" data-panel hidden></div>' : ''}
     <div id="panel-charts" data-panel hidden></div>
     <div id="panel-matrix" data-panel hidden></div>
     <div id="panel-sheet" data-panel hidden></div>`;

  $$('#tabs button').forEach((b) => b.addEventListener('click', () => { f.tab = b.dataset.tab; $$('#tabs button').forEach((x) => x.classList.toggle('active', x === b)); updatePanels(); }));
  updatePanels();
}

function syncQueryToFilters() {
  const f = state.filters;
  f.basis = $('#date-basis').value; f.range = $('#date-range').value;
  f.from = $('#range-from').value || null; f.to = $('#range-to').value || null;
}

// Signature of everything that affects a panel's CONTENT (not which tab is
// shown). While this is unchanged, switching tabs is just show/hide — no
// re-filtering, no re-aggregating, no chart rebuild — so toggling is instant.
function panelSig(f) {
  return [state.runId, state.report && state.report.method, f.basis, f.range, f.from, f.to, f.person, f.metric, [...(f.people || [])].sort().join('|')].join('~');
}
function updatePanels() {
  if (!state.report) return;
  syncQueryToFilters();
  const f = state.filters;

  // Recompute (filter + KPIs) ONLY when the underlying data/filters change.
  const sig = panelSig(f);
  if (!state.panel || state.panel.sig !== sig) {
    destroyAllCharts();
    state.panel = { sig, entries: applyFilters(state.report.entries), rendered: new Set() };
    updateKpis(state.panel.entries);
  }
  const P = state.panel;

  const contentPanel = $('#panel-content');
  const tab = (f.tab === 'content' && !contentPanel) ? 'summary' : f.tab;
  $('#panel-summary').hidden = tab !== 'summary';
  if (contentPanel) contentPanel.hidden = tab !== 'content';
  $('#panel-charts').hidden = tab !== 'charts';
  $('#panel-sheet').hidden = tab !== 'sheet';
  $('#panel-matrix').hidden = tab !== 'matrix';

  // Render the visible panel at most once per signature; a repeat visit while
  // the signature is unchanged is a no-op (the panel is already in the DOM).
  if (P.rendered.has(tab)) return;
  if (tab === 'summary') renderOverview($('#panel-summary'), P.entries);
  else if (tab === 'content') renderContent(contentPanel);
  else if (tab === 'charts') renderCharts($('#panel-charts'), P.entries);
  else if (tab === 'sheet') renderSheet($('#panel-sheet'), P.entries);
  else if (tab === 'matrix') renderMatrix($('#panel-matrix'), P.entries, f.metric);
  else renderOverview($('#panel-summary'), P.entries);
  P.rendered.add(tab);
}

function updateKpis(entries) {
  const noTime = state.report.method === 'none';
  const totalMin = entries.reduce((s, e) => s + e.minutes, 0);
  const people = new Set(entries.filter((e) => e.minutes > 0 || noTime).map((e) => e.userGid)).size;
  const projects = new Set(entries.map((e) => e.projectGid)).size;
  const tasksWorked = new Set(entries.filter((e) => e.minutes > 0 || noTime).map((e) => e.taskGid)).size;
  $('#kpi-row').innerHTML =
    kpiCard(noTime ? '—' : fmtDuration(totalMin), 'Actual time', 'accent', 'sum-people') +
    kpiCard(people, people === 1 ? 'Person' : 'People', '', 'sum-people') +
    kpiCard(projects, projects === 1 ? 'Project' : 'Projects', '', 'sum-projects') +
    kpiCard(tasksWorked, 'Tasks', '', 'sum-projects');
  $$('#kpi-row .stat[data-jump]').forEach((c) => c.addEventListener('click', () => {
    state.filters.tab = 'summary';
    $$('#tabs button').forEach((x) => x.classList.toggle('active', x.dataset.tab === 'summary'));
    updatePanels();
    setTimeout(() => { const el = $('#' + c.dataset.jump); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 60);
  }));
}
function kpiCard(val, label, cls, jump, desc) {
  return `<div class="stat ${cls || ''} ${jump ? 'clickable' : ''}" ${jump ? `data-jump="${esc(jump)}"` : ''}><div class="s-val">${val}</div><div class="s-label">${esc(label)}</div>${desc ? `<div class="s-sub muted">${esc(desc)}</div>` : ''}</div>`;
}

/* ─── Overview: project-wise & employee-wise rich tables ───── */
// Word-count / quality columns come from Asana custom fields. Different
// projects often use DIFFERENT custom fields (different names AND different
// gids) for the same idea, so we match by the field NAME on each task rather
// than locking onto one field — "Editor Word Count" in one project and
// "Editorial WC" in another both feed the Editor column. A field only counts
// when it actually has a number, so text fields never inflate a total.
const QUALITY_RE = /qualit|rating|\brate\b|grade|score|\bqc\b|star/i;
const EDITOR_RE = /\bedit/i;            // editor / editorial / edited
const WRITER_RE = /\bwrit|\bauthor/i;   // writer / written / author
const WORDS_RE = /\bwords?\b|\bwc\b|word\s*count/i; // generic "Word Count" / "Words"

function cfVal(f) {
  if (!f) return null;
  if (typeof f.number_value === 'number') return f.number_value;
  const v = parseFloat(String(f.display_value == null ? '' : f.display_value).replace(/[^0-9.\-]/g, ''));
  return isNaN(v) ? null : v;
}
function cfNum(t, gid) {
  if (!gid) return null;
  return cfVal((t.custom_fields || []).find((x) => x.gid === gid));
}
// Every custom field present across the tasks: gid → name.
function allCustomFields(tasks) {
  const m = new Map();
  tasks.forEach((t) => (t.custom_fields || []).forEach((f) => { if (f && f.gid) m.set(f.gid, f.name || '(unnamed field)'); }));
  return m;
}
// Build a matcher per column: a manual gid override if the user picked one,
// otherwise a name pattern that matches across every project.
function resolveFieldSpecs(tasks) {
  const all = allCustomFields(tasks);
  const saved = settings.fieldMap[state.workspaceGid] || {};
  const spec = (key, re) => {
    const v = saved[key];
    if (v === 'none') return null;
    if (v && v !== 'auto' && all.has(v)) return { gid: v, name: all.get(v) };
    return { re };
  };
  return {
    quality: spec('quality', QUALITY_RE),
    editor: spec('editor', EDITOR_RE),
    writer: spec('writer', WRITER_RE),
    words: spec('words', WORDS_RE), // generic word-count catch-all
    all,
  };
}
// "Writer" / "editor" as an explicit ROLE word (not just any name containing
// the substring "edit", which would swallow "Editorial Writer" into editor).
const STRONG_WRITER_RE = /\bwriter\b|\bauthor\b|\bwritten\b|\bwrote\b/i;
const STRONG_EDITOR_RE = /\beditor\b|\bedited\b|\bedits\b/i;
// Which column (if any) a task's custom field feeds. Priority prevents double-
// counting: quality → editor → writer → generic words. When a field name
// matches BOTH editor and writer patterns (e.g. "Editorial Writer" matches
// editor via "edit" and writer via "writer"), the blind editor-first order
// mislabels it — so we disambiguate by the explicit role word first. A manual
// gid override (spec.gid) is unambiguous and skips this entirely.
function classifyField(f, specs) {
  const name = f.name || '';
  const hit = (spec) => spec && (spec.gid ? spec.gid === f.gid : spec.re.test(name));
  if (hit(specs.quality)) return 'quality';
  const isE = hit(specs.editor), isW = hit(specs.writer);
  if (isE && isW) {
    const strongW = STRONG_WRITER_RE.test(name), strongE = STRONG_EDITOR_RE.test(name);
    if (strongW && !strongE) return 'writer';
    if (strongE && !strongW) return 'editor';
    return 'editor'; // truly ambiguous → prior behavior (editor wins)
  }
  if (isE) return 'editor';
  if (isW) return 'writer';
  if (hit(specs.words)) return 'words';
  return null;
}
// Overview aggregation — the same simple columns for every project: task
// counts + logged (Actual) time. No word-count / writer / editor / quality
// here; those belong to the Content tab only.
function richAgg(tasks, keyFn, nameFn, timeFn) {
  const m = new Map();
  tasks.forEach((t) => {
    const k = keyFn(t); if (k == null) return;
    let r = m.get(k); if (!r) { r = { key: k, name: nameFn(t), minutes: 0, assigned: 0, done: 0, overdue: 0 }; m.set(k, r); }
    r.minutes += timeFn(t); r.assigned++; if (t.completed) r.done++; if (t._overdue) r.overdue++;
  });
  return [...m.values()].sort((a, b) => b.minutes - a.minutes || b.assigned - a.assigned);
}
// Aggregate TIME-TRACKING ENTRIES by a key (person = who logged the time, or
// project). This is the actual tracked time: each entry's minutes are credited
// to whoever LOGGED it (created_by), never to the task's current assignee — so
// if A logs time then the task is reassigned to B, the time stays with A.
// Task counts are distinct tasks the key appears on within the current filter.
function entryAgg(entries, keyFn, nameFn) {
  const m = new Map();
  entries.forEach((e) => {
    const k = keyFn(e); if (k == null) return;
    let r = m.get(k);
    if (!r) { r = { key: k, name: nameFn(e), minutes: 0, tasks: new Set(), done: new Set(), over: new Set() }; m.set(k, r); }
    r.minutes += e.minutes; r.tasks.add(e.taskGid);
    if (e.completed) r.done.add(e.taskGid);
    if (e.overdue) r.over.add(e.taskGid);
  });
  return [...m.values()]
    .map((r) => ({ key: r.key, name: r.name, minutes: r.minutes, assigned: r.tasks.size, done: r.done.size, overdue: r.over.size }))
    .sort((a, b) => b.minutes - a.minutes || b.assigned - a.assigned);
}
function richTable(rows, label, showTime) {
  if (!rows.length) return '<p class="empty">No data for this selection.</p>';
  const th = `<th>${esc(label)}</th><th class="num">Tasks</th><th class="num">Completed</th><th class="num">Incomplete task</th>` +
    (showTime ? '<th class="num">Actual time</th>' : '');
  return `<div class="table-wrap card-scroll"><table class="data">
    <thead><tr>${th}</tr></thead>
    <tbody>${rows.map((r) => `<tr>
      <td>${label === 'Project' ? '📁 ' : `<span class="avatar">${esc(initials(r.name))}</span>`}${esc(r.name)}</td>
      <td class="num">${r.assigned}</td>
      <td class="num">${r.done}</td>
      <td class="num">${r.overdue ? `<span style="color:var(--danger)">${r.overdue}</span>` : 0}</td>
      ${showTime ? `<td class="num">${fmtDuration(r.minutes)}</td>` : ''}
    </tr>`).join('')}</tbody></table></div>`;
}
function exportRich(rows, label, showTime) {
  const header = [label, 'Tasks', 'Completed', 'Incomplete task'];
  if (showTime) header.push('Actual time (minutes)', 'Actual time');
  downloadCsv(`asana-${label.toLowerCase()}-${Date.now()}.csv`, header, rows.map((r) => {
    const row = [r.name, r.assigned, r.done, r.overdue];
    if (showTime) row.push(Math.round(r.minutes), fmtDuration(r.minutes));
    return row;
  }));
}

function renderOverview(panel, entries) {
  const r = state.report, f = state.filters;
  const showTime = r.method !== 'none';
  // Single source of truth = the filtered time-tracking entries (already scoped
  // by people / person / date-basis in applyFilters). Time is credited to the
  // person who LOGGED it (created_by → e.userGid), not the task's assignee.
  const fe = entries || applyFilters(r.entries);

  const byProject = entryAgg(fe, (e) => e.projectGid, (e) => e.projectName);
  const byPerson = entryAgg(fe, (e) => e.userGid, (e) => e.userName);

  const totalMin = fe.reduce((s, e) => s + e.minutes, 0);
  const taskCount = new Set(fe.map((e) => e.taskGid)).size;
  const sentence = `<b>${byPerson.length}</b> ${byPerson.length === 1 ? 'person' : 'people'} · <b>${byProject.length}</b> project${byProject.length !== 1 ? 's' : ''} · <b>${taskCount}</b> task${taskCount !== 1 ? 's' : ''}${showTime ? ` · <b>${fmtDuration(totalMin)}</b> tracked` : ''}.`;

  panel.innerHTML =
    `<div class="summary-hero">${sentence}</div>
     <div class="card" id="sum-projects" style="margin-bottom:18px"><div class="ov-head"><h3>📁 By project <span class="muted">· click a row to drill in</span></h3><div class="ov-tools"><input class="input ov-search" placeholder="🔍 Find a project…"><button class="export-btn" id="ov-proj-csv">⬇ Excel/CSV</button></div></div>${drillList(byProject, 'project', showTime)}</div>
     <div class="card" id="sum-people"><div class="ov-head"><h3>👥 By person <span class="muted">· time credited to who logged it · click to drill in</span></h3><div class="ov-tools"><input class="input ov-search" placeholder="🔍 Find a person…"><button class="export-btn" id="ov-emp-csv">⬇ Excel/CSV</button></div></div>${drillList(byPerson, 'person', showTime)}</div>`;
  $('#ov-proj-csv').addEventListener('click', () => exportRich(byProject, 'Project', showTime));
  $('#ov-emp-csv').addEventListener('click', () => exportRich(byPerson, 'Person', showTime));
  // Lazy drill-down: fill each row's body (who worked / their tasks) on first open.
  wireDrill($('#sum-projects'), (key) => projectBody(fe, key, !showTime));
  wireDrill($('#sum-people'), (key) => personBody(fe, key, !showTime));
  // Live row filter — hide non-matching rows without re-rendering (keeps focus).
  panel.querySelectorAll('.ov-search').forEach((inp) => inp.addEventListener('input', () => {
    const card = inp.closest('.card'), q = inp.value.trim().toLowerCase();
    card.querySelectorAll('.detail-row').forEach((row) => { const n = row.querySelector('.detail-name'); row.hidden = !!q && !((n && n.textContent) || '').toLowerCase().includes(q); });
  }));
}

/* A clickable accordion list from entryAgg rows. Each header shows the name and
   its key numbers; clicking it reveals a lazily-built detail body. Used by the
   Overview (By project / By person) so every number can be drilled into. */
function drillList(rows, kind, showTime) {
  if (!rows.length) return '<p class="empty">No data for this selection.</p>';
  return `<div class="drill">${rows.map((r) => {
    const bits = [];
    if (showTime) bits.push(fmtDuration(r.minutes));
    bits.push(`${r.assigned} task${r.assigned !== 1 ? 's' : ''}`);
    if (r.done) bits.push(`${r.done} done`);
    if (r.overdue) bits.push(`<span style="color:var(--danger)">${r.overdue} incomplete</span>`);
    const icon = kind === 'project' ? '<span class="proj-dot">📁</span>' : `<span class="mini-avatar">${esc(initials(r.name))}</span>`;
    return `<div class="detail-row" data-key="${esc(r.key)}"><div class="detail-head">${icon}<span class="detail-name">${esc(r.name)}</span><span class="detail-meta">${bits.join(' · ')}</span><span class="chev">▾</span></div><div class="detail-body"></div></div>`;
  }).join('')}</div>`;
}
// Toggle open/closed and fill the body once, on first open, via bodyFn(key).
function wireDrill(root, bodyFn) {
  if (!root) return;
  root.querySelectorAll('.detail-row').forEach((row) => {
    const head = row.querySelector('.detail-head'), body = row.querySelector('.detail-body');
    head.addEventListener('click', () => {
      const open = row.classList.toggle('open');
      if (open && !body.dataset.filled) { body.innerHTML = bodyFn(row.dataset.key); body.dataset.filled = '1'; }
    });
  });
}

/* ─── Content report (editorial teams only) ─────────────────
   A dedicated per-piece view for content projects: one row per task with the
   writer, editor, word count, time logged and quality score. It only surfaces
   when the current scope actually carries content custom fields — other
   projects never see this tab. Writer/editor come from custom fields whose
   VALUE is a name (a people/enum/text field); word count comes from the numeric
   editor/writer/word-count fields; quality from the quality field. */
// The textual value of a custom field. "Writer's Name" / "Editor's Name" are
// PEOPLE fields — their value is in people_value (an array of users), NOT
// display_value — so read that first, then fall back to enum/text.
function cfName(f) {
  if (f.people_value && f.people_value.length) return f.people_value.map((p) => p && p.name).filter(Boolean).join(', ');
  if (f.display_value != null && f.display_value !== '') return String(f.display_value);
  if (f.text_value != null && f.text_value !== '') return String(f.text_value);
  return '';
}
// Real-world editorial schemas annotate MANY field names with "Editor"/"Writer"
// (e.g. "Status(One select Field-Editor)", "…(Date Field- Pallavi / Lead
// Editor)"). Those are statuses/dates, not identities — so we take the WRITER
// and EDITOR names ONLY from Asana People fields, and skip factchecker/reviewer.
const FACTCHECK_RE = /factcheck|review/i;
const WC_RE = /word\s*count|\bwc\b|\bwords?\b/i;
function contentFields(t, specs) {
  let writer = '', editor = '', writerWords = 0, editorWords = 0, otherWords = 0;
  let wQ = null, wQL = '', eQ = null, eQL = '', gQ = null, gQL = '';
  (t.custom_fields || []).forEach((f) => {
    if (!f || !f.gid) return;
    const name = f.name || '';
    const isPeople = f.type === 'people' || (f.people_value && f.people_value.length > 0);
    const num = cfVal(f);
    const isWriter = /\bwriter/i.test(name), isEditor = /\beditor/i.test(name);
    // Names — People fields only, ignoring factchecker/reviewer.
    if (isPeople && !FACTCHECK_RE.test(name)) {
      const nm = cfName(f);
      if (nm) { if (isWriter) { if (!writer) writer = nm; } else if (isEditor) { if (!editor) editor = nm; } }
    }
    // Word count — number fields whose name says "word count / words / wc".
    if (num != null && WC_RE.test(name)) {
      if (isEditor) editorWords = editorWords || num;
      else if (isWriter) writerWords = writerWords || num;
      else otherWords = otherWords || num;
    }
    // Quality — split writer-rating vs editor-rating vs a generic quality field.
    if (classifyField(f, specs) === 'quality') {
      const lbl = cfName(f), isTextLbl = lbl && isNaN(parseFloat(lbl));
      if (isWriter) { if (num != null && wQ == null) wQ = num; else if (!wQL && isTextLbl) wQL = lbl; }
      else if (isEditor) { if (num != null && eQ == null) eQ = num; else if (!eQL && isTextLbl) eQL = lbl; }
      else { if (num != null && gQ == null) gQ = num; else if (!gQL && isTextLbl) gQL = lbl; }
    }
  });
  return {
    writer, editor,
    writerWords, editorWords, words: editorWords || writerWords || otherWords,
    writerQ: wQ != null ? wQ : gQ, writerQLbl: wQL || gQL,
    editorQ: eQ != null ? eQ : gQ, editorQLbl: eQL || gQL,
  };
}
// True for a content project: some task carries a Writer / Editor name value.
function scopeHasContent() {
  const r = state.report;
  if (!r || !r.tasks || !r.tasks.length) return false;
  if (r._hasContent !== undefined) return r._hasContent; // computed once per report
  const specs = resolveFieldSpecs(r.tasks);
  r._hasContent = r.tasks.some((t) => { const c = contentFields(t, specs); return !!(c.writer || c.editor); });
  return r._hasContent;
}
// Tasks in the current selection (people / person / date filters), plus a
// per-task time function — mirrors the Overview's scoping so numbers agree.
function buildTaskScope() {
  const r = state.report, f = state.filters;
  const today = startOfToday();
  const bounds = rangeBounds(f.range, f.from, f.to);
  const dateFilter = !(bounds[0] === null && bounds[1] === null);
  const basis = f.basis;
  const ebt = new Map();
  r.entries.forEach((e) => { let a = ebt.get(e.taskGid); if (!a) { a = []; ebt.set(e.taskGid, a); } a.push(e); });
  const taskDate = (t) => basis === 'created' ? parseDate(t.created_at) : basis === 'completed' ? parseDate(t.completed_at) : basis === 'due' ? parseDate(t.due_at || t.due_on) : null;
  const inScope = (t) => {
    if (f.people && f.people.size && (!t.assignee || !f.people.has(t.assignee.gid))) return false;
    if (f.person !== 'all' && (!t.assignee || t.assignee.gid !== f.person)) return false;
    if (!dateFilter) return true;
    if (basis === 'tracked') return (ebt.get(t.gid) || []).some((e) => inBounds(e.enteredOn, bounds));
    return inBounds(taskDate(t), bounds);
  };
  const timeFn = (t) => {
    if (basis === 'tracked' && dateFilter) return (ebt.get(t.gid) || []).filter((e) => inBounds(e.enteredOn, bounds)).reduce((s, e) => s + e.minutes, 0);
    return t.actual_time_minutes || 0;
  };
  const tasks = r.tasks.filter(inScope);
  tasks.forEach((t) => { const due = parseDate(t.due_at || t.due_on); t._overdue = !t.completed && due && due < today; });
  return { tasks, timeFn, showTime: r.method !== 'none' };
}
function contentQualityCell(row) {
  if (row.qNum != null) return String(Math.round(row.qNum * 10) / 10);
  return row.qLbl ? esc(row.qLbl) : '—';
}
// Aggregate the per-task content rows into one row PER PERSON (writer/editor):
// name, total word count, total actual time — the three fields the report shows.
// Each person keeps their tasks so a click can drill into the detail.
function aggRole(map, name, row) {
  if (!name && !(row.words > 0)) return;
  const key = name || '(unassigned)';
  let r = map.get(key);
  if (!r) { r = { name: key, words: 0, minutes: 0, q: [], tasks: [] }; map.set(key, r); }
  r.words += row.words || 0; r.minutes += row.minutes || 0;
  if (row.qNum != null) r.q.push(row.qNum);
  r.tasks.push(row);
}
function renderContent(panel) {
  const { tasks, timeFn, showTime } = buildTaskScope();
  const specs = resolveFieldSpecs(state.report.tasks);
  const wMap = new Map(), eMap = new Map();
  tasks.forEach((t) => {
    const c = contentFields(t, specs);
    const base = { task: t.name || '(untitled)', project: t._projectName || '', minutes: timeFn(t) };
    if (c.writer || c.writerWords > 0 || c.writerQ != null || c.writerQLbl)
      aggRole(wMap, c.writer, { ...base, words: c.writerWords, qNum: c.writerQ, qLbl: c.writerQLbl });
    if (c.editor || c.editorWords > 0 || c.editorQ != null || c.editorQLbl)
      aggRole(eMap, c.editor, { ...base, words: c.editorWords, qNum: c.editorQ, qLbl: c.editorQLbl });
  });
  const writers = [...wMap.values()], editors = [...eMap.values()];

  panel.innerHTML =
    roleAgg('writer', 'Writer', writers, showTime) +
    roleAgg('editor', 'Editor', editors, showTime);
  $('#writer-csv').addEventListener('click', () => exportRoleAgg(writers, 'Writer', showTime));
  $('#editor-csv').addEventListener('click', () => exportRoleAgg(editors, 'Editor', showTime));
  // Click a person to reveal their per-task detail (built once, on first open).
  wireDrill($('#role-writer'), (key) => roleTaskTable(writers.find((r) => r.name === key), showTime));
  wireDrill($('#role-editor'), (key) => roleTaskTable(editors.find((r) => r.name === key), showTime));
  // Each card's search filters only its own rows.
  panel.querySelectorAll('.ov-search').forEach((inp) => inp.addEventListener('input', () => {
    const card = inp.closest('.card'), q = inp.value.trim().toLowerCase();
    card.querySelectorAll('.detail-row').forEach((row) => { const n = row.querySelector('.detail-name'); row.hidden = !!q && !((n && n.textContent) || '').toLowerCase().includes(q); });
  }));
}
// One role card (Writer / Editor): a clickable accordion of people, each header
// showing the three fields — Name · Word count · Actual time.
function roleAgg(role, roleLabel, rows, showTime) {
  rows.sort((a, b) => b.words - a.words || b.minutes - a.minutes);
  const totalWords = rows.reduce((s, r) => s + (r.words || 0), 0);
  const totalMin = rows.reduce((s, r) => s + (r.minutes || 0), 0);
  const hero = `<b>${rows.length}</b> ${roleLabel.toLowerCase()}${rows.length !== 1 ? 's' : ''}` +
    (totalWords > 0 ? ` · <b>${totalWords.toLocaleString()}</b> words` : '') +
    (showTime ? ` · <b>${fmtDuration(totalMin)}</b>` : '') + '.';
  const icon = role === 'writer' ? '✍️' : '📝';
  const list = rows.length ? `<div class="drill">${rows.map((r) => {
    const meta = `<span class="rm-wc">${(r.words || 0).toLocaleString()} words</span>` + (showTime ? `<span class="rm-time">${fmtDuration(r.minutes)}</span>` : '');
    return `<div class="detail-row" data-key="${esc(r.name)}"><div class="detail-head"><span class="mini-avatar">${esc(initials(r.name))}</span><span class="detail-name">${esc(r.name)}</span><span class="detail-meta role-meta">${meta}</span><span class="chev">▾</span></div><div class="detail-body"></div></div>`;
  }).join('')}</div>` : '<p class="empty">No ' + roleLabel.toLowerCase() + ' data in this selection.</p>';
  return `<div class="card" id="role-${role}" style="margin-bottom:22px">
     <div class="ov-head"><h3>${icon} ${esc(roleLabel)} <span class="muted" style="font-weight:400">· ${hero}</span></h3>
       <div class="ov-tools"><input class="input ov-search" placeholder="🔍 Find…"><button class="export-btn" id="${role}-csv">⬇ Excel/CSV</button></div></div>
     <div class="role-cols muted"><span>Name</span><span class="rm-wc">Word count</span>${showTime ? '<span class="rm-time">Actual time</span>' : ''}</div>
     ${list}
   </div>`;
}
// The per-task detail shown when a writer/editor row is expanded.
function roleTaskTable(r, showTime) {
  if (!r || !r.tasks.length) return '<div class="muted">No tasks.</div>';
  const rows = r.tasks.slice().sort((a, b) => (b.words || 0) - (a.words || 0) || (b.minutes || 0) - (a.minutes || 0));
  const showQ = rows.some((x) => x.qNum != null || x.qLbl);
  const th = `<th>Task</th><th>Project</th><th class="num">Word count</th>${showTime ? '<th class="num">Actual time</th>' : ''}${showQ ? '<th class="num">Quality</th>' : ''}`;
  const body = rows.map((x) => `<tr>
      <td class="wrap">${esc(x.task)}</td>
      <td>${esc(x.project) || '—'}</td>
      <td class="num">${x.words ? Math.round(x.words).toLocaleString() : '—'}</td>
      ${showTime ? `<td class="num">${x.minutes ? fmtDuration(x.minutes) : '—'}</td>` : ''}
      ${showQ ? `<td class="num">${contentQualityCell(x)}</td>` : ''}
    </tr>`).join('');
  return `<div class="table-wrap card-scroll" style="margin-top:6px"><table class="data"><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table></div>`;
}
function exportRoleAgg(rows, roleLabel, showTime) {
  const header = [roleLabel, 'Word count'];
  if (showTime) header.push('Actual time (minutes)', 'Actual time');
  header.push('Tasks');
  downloadCsv(`asana-${roleLabel.toLowerCase()}-summary-${Date.now()}.csv`, header, rows.map((r) => {
    const row = [r.name, Math.round(r.words) || 0];
    if (showTime) row.push(Math.round(r.minutes) || 0, fmtDuration(r.minutes));
    row.push(r.tasks.length);
    return row;
  }));
}

/* ─── (legacy drill-down helpers, kept for reference) ──────── */
function taskAgg(entries) {
  const m = new Map();
  entries.forEach((e) => { let r = m.get(e.taskGid); if (!r) { r = { name: e.taskName, project: e.projectName, url: e.permalink, minutes: 0, completed: e.completed, overdue: e.overdue }; m.set(e.taskGid, r); } r.minutes += e.minutes; });
  return [...m.values()].sort((a, b) => b.minutes - a.minutes);
}
function statusWord(t) { return t.completed ? '<span class="status-word done">Done</span>' : t.overdue ? '<span class="status-word late">Late</span>' : '<span class="status-word open">Open</span>'; }

function personRow(p, noTime) {
  const meta = noTime ? `${p.tasks} task${p.tasks !== 1 ? 's' : ''}` : `${fmtDuration(p.minutes)} · ${p.tasks} task${p.tasks !== 1 ? 's' : ''} · ${p.projects} project${p.projects !== 1 ? 's' : ''}`;
  return `<div class="detail-row" data-key="${esc(p.key)}"><div class="detail-head"><span class="mini-avatar">${esc(initials(p.name))}</span><span class="detail-name">${esc(p.name)}</span><span class="detail-meta">${meta}</span><span class="chev">▾</span></div><div class="detail-body" data-kind="person"></div></div>`;
}
function projectRow(p, noTime) {
  const meta = noTime ? `${p.tasks} task${p.tasks !== 1 ? 's' : ''} · ${p.users} ${p.users !== 1 ? 'people' : 'person'}` : `${fmtDuration(p.minutes)} · ${p.users} ${p.users !== 1 ? 'people' : 'person'} · ${p.tasks} task${p.tasks !== 1 ? 's' : ''}`;
  return `<div class="detail-row" data-key="${esc(p.key)}"><div class="detail-head"><span class="proj-dot">📁</span><span class="detail-name">${esc(p.name)}</span><span class="detail-meta">${meta}</span><span class="chev">▾</span></div><div class="detail-body" data-kind="project"></div></div>`;
}
function personBody(entries, userGid, noTime) {
  const mine = entries.filter((e) => e.userGid === userGid);
  const byProject = aggBy(mine, (e) => e.projectGid, (e) => e.projectName).sort((a, b) => b.minutes - a.minutes);
  const tasks = taskAgg(mine);
  const projLines = byProject.map((p) => `<div class="db-line"><span>📁 ${esc(p.name)}</span><span class="db-val">${noTime ? p.tasks + ' tasks' : fmtDuration(p.minutes)}</span></div>`).join('');
  const taskLines = taskAggLines(tasks, noTime);
  return `<div class="db-section"><div class="db-label">Projects they worked on</div>${projLines || '<div class="muted">None</div>'}</div>
          <div class="db-section"><div class="db-label">Their tasks (${tasks.length})</div>${taskLines}</div>`;
}
function projectBody(entries, projectGid, noTime) {
  const mine = entries.filter((e) => e.projectGid === projectGid);
  const byPerson = aggBy(mine, (e) => e.userGid, (e) => e.userName).sort((a, b) => b.minutes - a.minutes);
  const tasks = taskAgg(mine);
  const peopleLines = byPerson.map((p) => `<div class="db-line"><span><span class="mini-avatar">${esc(initials(p.name))}</span>${esc(p.name)}</span><span class="db-val">${noTime ? p.tasks + ' tasks' : fmtDuration(p.minutes)}</span></div>`).join('');
  const taskLines = taskAggLines(tasks, noTime);
  return `<div class="db-section"><div class="db-label">People who worked on it</div>${peopleLines || '<div class="muted">Nobody logged time.</div>'}</div>
          <div class="db-section"><div class="db-label">Tasks (${tasks.length})</div>${taskLines}</div>`;
}
function personProjectRows(entries) {
  const m = new Map();
  entries.forEach((e) => { const k = e.userGid + '|' + e.projectGid; let r = m.get(k); if (!r) { r = { person: e.userName, project: e.projectName, minutes: 0, tasks: new Set(), done: new Set() }; m.set(k, r); } r.minutes += e.minutes; r.tasks.add(e.taskGid); if (e.completed) r.done.add(e.taskGid); });
  return [...m.values()].map((r) => ({ person: r.person, project: r.project, minutes: r.minutes, tasks: r.tasks.size, done: r.done.size }))
    .sort((a, b) => a.person.localeCompare(b.person) || b.minutes - a.minutes);
}
function personProjectTable(entries, noTime) {
  const rows = personProjectRows(entries);
  if (!rows.length) return '<p class="empty">No data for this selection.</p>';
  return `<div class="table-wrap"><table class="data">
    <thead><tr><th>Person</th><th>Project</th>${noTime ? '' : '<th class="num">Time spent</th>'}<th class="num">Tasks</th><th class="num">Done</th></tr></thead>
    <tbody>${rows.map((r) => `<tr><td><span class="avatar">${esc(initials(r.person))}</span>${esc(r.person)}</td><td>${esc(r.project)}</td>${noTime ? '' : `<td class="num">${fmtDuration(r.minutes)}</td>`}<td class="num">${r.tasks}</td><td class="num">${r.done}</td></tr>`).join('')}</tbody>
  </table></div>`;
}
function exportPersonProject(entries) {
  const rows = personProjectRows(entries);
  downloadCsv(`asana-person-project-${Date.now()}.csv`, ['Person', 'Project', 'Minutes', 'Hours', 'Tasks', 'Tasks done'], rows.map((r) => [r.person, r.project, Math.round(r.minutes), round1(r.minutes / 60), r.tasks, r.done]));
}

function taskAggLines(tasks, noTime) {
  if (!tasks.length) return '<div class="muted">No tasks.</div>';
  const shown = tasks.slice(0, 40);
  const lines = shown.map((t) => `<div class="db-line"><span class="link-plain">${esc(t.name)}</span><span class="db-val">${noTime ? statusWord(t) : fmtDuration(t.minutes) + ' ' + statusWord(t)}</span></div>`).join('');
  return lines + (tasks.length > 40 ? `<div class="muted" style="padding:6px 10px">…and ${tasks.length - 40} more</div>` : '');
}

/* ─── Charts panel ─────────────────────────────────────────── */
function renderCharts(panel, entries) {
  const f = state.filters, metric = f.metric;
  const people = aggBy(entries.filter((e) => e.minutes > 0 || state.report.method === 'none'), (e) => e.userGid, (e) => e.userName).sort((a, b) => metricVal(b, metric) - metricVal(a, metric));
  const projects = aggBy(entries.filter((e) => e.minutes > 0 || state.report.method === 'none'), (e) => e.projectGid, (e) => e.projectName).sort((a, b) => metricVal(b, metric) - metricVal(a, metric));
  const pMax = people[0] ? metricVal(people[0], metric) : 1;

  panel.innerHTML = `<div class="chart-grid">
      <div class="card"><h3>By employee <span class="muted">· click to filter</span></h3>${barList(people.slice(0, 14).map((r) => ({ key: r.key, label: r.name, value: metricVal(r, metric), max: pMax, text: metricText(r, metric), sub: `${r.tasks}t`, avatar: true, click: true, active: f.person === r.key })))}</div>
      <div class="card"><h3>By project</h3><canvas id="c-proj" height="230"></canvas></div>
      <div class="card wide"><h3>Trend — time logged over time</h3><canvas id="c-trend" height="150"></canvas></div>
      <div class="card"><h3>Task status</h3><canvas id="c-status" height="220"></canvas></div>
      <div class="card"><h3>Top tasks by time</h3>${topTasks(entries)}</div>
    </div>`;

  // Click-to-filter on employee bars
  $$('#panel-charts .bar-row.click').forEach((el) => el.addEventListener('click', () => { f.person = (f.person === el.dataset.key) ? 'all' : el.dataset.key; updatePanels(); }));

  // Project donut
  const pr = projects.slice(0, 8);
  drawDoughnut('c-proj', pr.map((r) => r.name), pr.map((r) => metric === 'time' ? round1(r.minutes / 60) : metricVal(r, metric)), null, metric === 'time' ? 'h' : '');

  // Trend line
  const tr = trendData(entries, f.basis);
  if (tr) drawLine('c-trend', tr.labels, tr.data);
  else { const c = $('#c-trend'); if (c) c.replaceWith(Object.assign(document.createElement('p'), { className: 'empty', textContent: 'No dated time to trend.' })); }

  // Status donut (distinct tasks in scope)
  const seen = new Set(); let done = 0, over = 0, open = 0;
  entries.forEach((e) => { if (seen.has(e.taskGid)) return; seen.add(e.taskGid); if (e.completed) done++; else if (e.overdue) over++; else open++; });
  drawDoughnut('c-status', ['Completed', 'Incomplete task', 'Open'], [done, over, open], [cssv('--ok'), cssv('--danger'), cssv('--accent')]);
}
function topTasks(entries) {
  const m = new Map();
  entries.forEach((e) => { let r = m.get(e.taskGid); if (!r) { r = { name: e.taskName, project: e.projectName, minutes: 0, url: e.permalink }; m.set(e.taskGid, r); } r.minutes += e.minutes; });
  const rows = [...m.values()].filter((r) => r.minutes > 0).sort((a, b) => b.minutes - a.minutes).slice(0, 8);
  if (!rows.length) return '<p class="empty">No time on tasks.</p>';
  const max = rows[0].minutes;
  return barList(rows.map((r) => ({ label: r.name, value: r.minutes, max, text: fmtDuration(r.minutes) })));
}
function trendData(entries, basis) {
  const dated = entries.filter((e) => e.minutes > 0 && dateFor(e, basis));
  if (!dated.length) return null;
  let mn = Infinity, mx = -Infinity;
  for (const e of dated) { const t = +dateFor(e, basis); if (t < mn) mn = t; if (t > mx) mx = t; }
  const span = (mx - mn) / DAY;
  const unit = span <= 45 ? 'day' : span <= 220 ? 'week' : 'month';
  const bucket = new Map();
  dated.forEach((e) => { const k = +bucketStart(dateFor(e, basis), unit); bucket.set(k, (bucket.get(k) || 0) + e.minutes); });
  const keys = [...bucket.keys()].sort((a, b) => a - b);
  const fmt = unit === 'month' ? { month: 'short', year: '2-digit' } : { month: 'short', day: 'numeric' };
  return { labels: keys.map((k) => new Date(k).toLocaleDateString(undefined, fmt)), data: keys.map((k) => round1(bucket.get(k) / 60)) };
}
function bucketStart(d, unit) { const x = new Date(d); if (unit === 'day') x.setHours(0, 0, 0, 0); else if (unit === 'week') { const day = (x.getDay() + 6) % 7; x.setDate(x.getDate() - day); x.setHours(0, 0, 0, 0); } else { x.setDate(1); x.setHours(0, 0, 0, 0); } return x; }
const round1 = (n) => Math.round(n * 10) / 10;

/* ─── Spreadsheet panel ────────────────────────────────────── */
const SHEET_COLS = [
  { key: 'taskName', label: 'Task', type: 'str', cls: 'wrap' },
  { key: 'projectName', label: 'Project', type: 'str' },
  { key: 'section', label: 'Section', type: 'str' },
  { key: 'userName', label: 'Assignee', type: 'str' },
  { key: 'minutes', label: 'Actual time', type: 'num' },
  { key: 'enteredOn', label: 'Logged on', type: 'date' },
  { key: 'status', label: 'Status', type: 'str' },
  { key: 'due', label: 'Due date', type: 'date' },
];
function sheetRows(entries) {
  const s = state.filters.sort;
  const col = SHEET_COLS.find((c) => c.key === s.col) || SHEET_COLS[4];
  const val = (e) => col.key === 'status' ? statusOf(e) : e[col.key];
  const rows = entries.slice().sort((a, b) => {
    let va = val(a), vb = val(b);
    if (col.type === 'num') { va = +va || 0; vb = +vb || 0; }
    else if (col.type === 'date') { va = va ? +va : 0; vb = vb ? +vb : 0; }
    else { va = String(va || '').toLowerCase(); vb = String(vb || '').toLowerCase(); }
    return va < vb ? -1 : va > vb ? 1 : 0;
  });
  return s.dir === 'desc' ? rows.reverse() : rows;
}
function renderSheet(panel, entries) {
  const s = state.filters.sort;
  const rows = sheetRows(entries);
  const cap = 800;
  const head = '<tr>' + SHEET_COLS.map((c) => `<th data-col="${c.key}"${c.type === 'num' ? ' class="num"' : ''}>${esc(c.label)} ${s.col === c.key ? `<span class="arrow">${s.dir === 'desc' ? '▼' : '▲'}</span>` : ''}</th>`).join('') + '</tr>';
  const cell = (e, c) => {
    if (c.key === 'taskName') return `<td class="wrap">${esc(e.taskName)}</td>`;
    if (c.key === 'minutes') return `<td class="num">${fmtDuration(e.minutes)}</td>`;
    if (c.key === 'status') return `<td>${statusOf(e)}</td>`;
    if (c.type === 'date') return `<td>${e[c.key] ? fmtDate(e[c.key]) : '—'}</td>`;
    return `<td>${esc(e[c.key] || '—')}</td>`;
  };
  const bodyRows = rows.slice(0, cap).map((e) => '<tr>' + SHEET_COLS.map((c) => cell(e, c)).join('') + '</tr>').join('');
  panel.innerHTML = `<div class="sheet-wrap"><table class="sheet"><thead>${head}</thead><tbody>${bodyRows || `<tr><td colspan="${SHEET_COLS.length}" class="empty">No rows.</td></tr>`}</tbody></table></div>
    <div class="sheet-foot"><span>${rows.length} row${rows.length !== 1 ? 's' : ''}${rows.length > cap ? ` (showing first ${cap})` : ''}</span><button class="export-btn" id="sheet-csv">⬇ Export all as CSV</button></div>`;
  $$('#panel-sheet thead th').forEach((th) => th.addEventListener('click', () => { const c = th.dataset.col; if (s.col === c) s.dir = s.dir === 'desc' ? 'asc' : 'desc'; else { s.col = c; s.dir = SHEET_COLS.find((x) => x.key === c).type === 'str' ? 'asc' : 'desc'; } renderSheet(panel, entries); }));
  $('#sheet-csv').addEventListener('click', () => exportRowsCsv(rows));
}

/* ─── Matrix panel ─────────────────────────────────────────── */
function renderMatrix(panel, entries, metric) {
  panel.innerHTML = `<div class="card"><h3>Actual time by assignee × project</h3><p class="muted" style="margin:-8px 0 14px">Rows = assignees, columns = projects. Darker = more.</p>${matrixTable(entries, metric)}</div>`;
}
function matrixTable(entries, metric) {
  const people = aggBy(entries, (e) => e.userGid, (e) => e.userName).sort((a, b) => b.minutes - a.minutes).slice(0, 25);
  const projects = aggBy(entries, (e) => e.projectGid, (e) => e.projectName).sort((a, b) => b.minutes - a.minutes).slice(0, 14);
  if (!people.length || !projects.length) return '<p class="empty">No data.</p>';
  const cell = new Map();
  entries.forEach((e) => { const k = e.userGid + '|' + e.projectGid; let r = cell.get(k); if (!r) { r = { minutes: 0, tasks: new Set() }; cell.set(k, r); } r.minutes += e.minutes; r.tasks.add(e.taskGid); });
  const valOf = (u, p) => { const r = cell.get(u + '|' + p); if (!r) return 0; return metric === 'time' ? r.minutes : r.tasks.size; };
  const disp = (v) => v === 0 ? '·' : (metric === 'time' ? fmtDuration(v) : v);
  let max = 0; people.forEach((u) => projects.forEach((p) => { max = Math.max(max, valOf(u.key, p.key)); }));
  const head = `<thead><tr><th class="corner">Person \\ Project</th>${projects.map((p) => `<th title="${esc(p.name)}">${esc(trunc(p.name, 15))}</th>`).join('')}<th class="total-col">Total</th></tr></thead>`;
  const body = '<tbody>' + people.map((u) => {
    const cells = projects.map((p) => { const v = valOf(u.key, p.key); const a = max ? v / max : 0; const bg = v ? ` style="background:color-mix(in srgb, var(--accent) ${Math.round(a * 55)}%, transparent)"` : ''; return `<td class="${v ? '' : 'cell-0'}"${bg}>${disp(v)}</td>`; }).join('');
    return `<tr><th>${esc(u.name)}</th>${cells}<td class="total-col">${metric === 'time' ? fmtDuration(u.minutes) : metricVal(u, metric)}</td></tr>`;
  }).join('') + '</tbody>';
  const foot = `<tfoot><tr><th>Total</th>${projects.map((p) => { let m = 0; people.forEach((u) => (m += valOf(u.key, p.key))); return `<td>${disp(m)}</td>`; }).join('')}<td class="total-col"></td></tr></tfoot>`;
  return `<div class="matrix-wrap"><table class="matrix">${head}${body}${foot}</table></div>`;
}
const trunc = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

/* ─── CSV export ───────────────────────────────────────────── */
function downloadCsv(name, header, rows) {
  const q = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  const csv = [header.map(q).join(','), ...rows.map((r) => r.map(q).join(','))].join('\r\n');
  const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(a.href);
}
function exportRowsCsv(rows) {
  const header = ['Task', 'Project', 'Section', 'Person', 'Minutes', 'Hours', 'Logged on', 'Status', 'Due'];
  const data = rows.map((e) => [e.taskName, e.projectName, e.section, e.userName, Math.round(e.minutes), round1(e.minutes / 60), e.enteredOn ? fmtDate(e.enteredOn) : '', statusOf(e), e.due ? fmtDate(e.due) : '']);
  downloadCsv(`asana-time-${Date.now()}.csv`, header, data);
}

/* ─── Shared render bits ───────────────────────────────────── */
function reportHead(title, sub, tag) { return `<div class="report-head"><div><h2>${esc(title)}</h2><div class="rh-sub">${esc(sub)}</div></div><span class="report-tag">${esc(tag)}</span></div>`; }
function stat(val, label, cls, sub) { return `<div class="stat ${cls || ''}"><div class="s-val">${val}</div><div class="s-label">${esc(label)}</div>${sub ? `<div class="s-sub muted">${sub}</div>` : ''}</div>`; }
function barList(items) {
  if (!items.length) return '<p class="empty">No data.</p>';
  const max = Math.max(1, ...items.map((i) => i.max || i.value || 0));
  return `<div class="bar-list">${items.map((it) => {
    const m = it.max || max; const w = m ? Math.max(2, Math.round((it.value / m) * 100)) : 0;
    return `<div class="bar-row ${it.click ? 'click' : ''} ${it.active ? 'active' : ''}" ${it.key != null ? `data-key="${esc(it.key)}"` : ''}><span class="bar-name">${it.avatar ? `<span class="mini-avatar">${esc(initials(it.label))}</span>` : ''}${esc(it.label)}</span><span class="bar-track"><span class="bar-fill" style="width:${w}%"></span></span><span class="bar-val">${esc(String(it.text))}${it.sub ? ` <small>${esc(it.sub)}</small>` : ''}</span></div>`;
  }).join('')}</div>`;
}

/* ═══ Charts (Chart.js) ════════════════════════════════════ */
function cssv(v) { return getComputedStyle(document.documentElement).getPropertyValue(v).trim(); }
function destroy(id) { if (state.charts[id]) { state.charts[id].destroy(); delete state.charts[id]; } }
function destroyAllCharts() { Object.keys(state.charts).forEach(destroy); }
// Turn OFF chart animations and cap the canvas pixel ratio. Animated canvas
// redraws (which also re-run on every tab switch / filter change) are a big
// jank/"page unresponsive" source on weak laptops; static charts are instant.
let _chartCfg = false;
function chartDefaults() {
  if (_chartCfg || typeof Chart === 'undefined') return;
  _chartCfg = true;
  Chart.defaults.animation = false;
  Chart.defaults.animations = { colors: false, x: false, y: false };
  Chart.defaults.devicePixelRatio = Math.min(window.devicePixelRatio || 1, 1.75);
}
function drawDoughnut(id, labels, data, colors, unit) {
  if (typeof Chart === 'undefined' || !$('#' + id)) return; chartDefaults(); destroy(id);
  const palette = colors || [cssv('--accent'), cssv('--accent-2'), cssv('--ok'), cssv('--warn'), cssv('--danger'), cssv('--info'), '#ec4899', '#14b8a6', '#f97316'];
  state.charts[id] = new Chart($('#' + id), { type: 'doughnut', data: { labels, datasets: [{ data, backgroundColor: palette, borderWidth: 0 }] }, options: { cutout: '60%', plugins: { legend: { position: 'right', labels: { color: cssv('--text-dim'), boxWidth: 11, padding: 9, font: { size: 11 } } }, tooltip: { callbacks: unit === 'h' ? { label: (c) => `${c.label}: ${c.parsed}h` } : {} } } } });
}
function drawLine(id, labels, data) {
  if (typeof Chart === 'undefined' || !$('#' + id)) return; chartDefaults(); destroy(id);
  state.charts[id] = new Chart($('#' + id), { type: 'line', data: { labels, datasets: [{ data, borderColor: cssv('--accent'), backgroundColor: cssv('--accent') + '22', fill: true, tension: 0.32, pointRadius: 2, borderWidth: 2 }] }, options: { plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => `${c.parsed.y}h` } } }, scales: { x: { ticks: { color: cssv('--text-dim'), maxRotation: 0, autoSkip: true }, grid: { display: false } }, y: { beginAtZero: true, ticks: { color: cssv('--text-dim'), callback: (v) => v + 'h' }, grid: { color: cssv('--border') } } } } });
}

/* ═══════════════════════════════════════════════════════════
   CUSTOM REPORT (AI planner → scoped fetch → deterministic render)
   ═══════════════════════════════════════════════════════════ */
async function loadModels() {
  try {
    const res = await apiJson('/api/groq/models');
    const models = (res.data || []).map((m) => m.id).filter((id) => !/whisper|tts|guard|embedding|prompt-guard/i.test(id)).sort();
    if (!models.length) return;
    state.ai.model = models.find((m) => /gpt-oss-120b/.test(m)) || models.find((m) => /llama-3\.3-70b/.test(m)) || models.find((m) => /gpt-oss-20b/.test(m)) || models[0];
    $('#ai-model-tag').textContent = state.ai.model;
  } catch { $('#ai-model-tag').textContent = 'AI unavailable'; }
}

const SPEC_SCHEMA = `Return ONLY a JSON object:
{
 "understood": boolean,
 "title": string,
 "interpretation": string,
 "group_by": [string],   // 1-2 of: "employee","project","section","status","month"
 "metric": string,       // "time" | "tasks" | "contributors"
 "date_basis": string,   // "logged" | "created" | "completed"
 "range": string,        // "all","week","last_week","month","last_month","quarter","year"
 "filter_status": string,// "all","incomplete","complete","overdue"
 "employee_contains": string|null,
 "project_contains": string|null,
 "chart": string,        // "bar","doughnut","table","matrix"
 "sort": string,         // "desc"|"asc"
 "limit": number
}
"done by"/"worked on" = anyone who LOGGED TIME (created_by), not who completed. Use 2 group_by + "matrix" for cross-tabs like employee-by-project.`;

function aiExamples() {
  const ex = ['Time each person spent this month', 'Time per project this quarter', 'Employee vs project time matrix', 'Who worked the most on marketing', 'Tasks done by each person last week'];
  $('#chat-examples').innerHTML = ex.map((e) => `<button class="example-chip">${esc(e)}</button>`).join('');
  $$('#chat-examples .example-chip').forEach((b) => b.addEventListener('click', () => { $('#chat-text').value = b.textContent; runCustom(); }));
}

// 🥚 Easter eggs — playful replies for non-report chatter.
function funnyResponse(qRaw) {
  const q = qRaw.trim().toLowerCase();
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  const eggs = [
    { t: /meow|kitty|kitten|🐱|🐈/, r: () => pick(['🐱 Meow! I logged 3 hours chasing a laser pointer. Sadly Asana can’t track that.', '🐈 Meow meow. Translation: “feed me, then generate a report.”', '😼 A cat’s timesheet: 18h napping · 2h judging you · 0h on tasks.']) },
    { t: /woof|bark|puppy|doggo|🐶|🐕/, r: () => pick(['🐶 Woof! Good hooman. Here’s a treat: try “time per project this week”.', '🐕 Bark bark! I fetched… nothing, because you typed woof.', '🦴 Dogs log 10h/day of pure loyalty. Untracked, tragically.']) },
    { t: /^(hi|hii+|hello+|hey+|yo|hola|namaste|sup|howdy)\b/, r: () => pick(['👋 Hello! I’m your time-report genie. Ask me for a report!', '😊 Hey there! Try “who worked the most this month”.']) },
    { t: /how are you|how r u|how are u|how's it going/, r: 'I’m 100% caffeine-free and still buzzing. ☕ Ask me for a report!' },
    { t: /who are you|what are you|your name|are you (a )?(bot|ai|robot)/, r: '🤖 I’m the Asana Dash assistant. I turn plain words into real reports. Small talk is a bonus feature.' },
    { t: /i love you|marry me|love u|will you be mine/, r: '❤️ Aww. I love a clean, well-filtered dataset too. Let’s take it slow — start with “time per project”.' },
    { t: /joke|make me laugh|funny|lol|haha/, r: () => pick(['Why did the task cross the road? To reach the “Done” column. 🚦', 'I promised my manager I’d finish “on time.” Now I’m just a time-tracking entry. ⏱️', 'There are 10 kinds of people: those who log time, and those who guess. 😅']) },
    { t: /\b42\b|meaning of life/, r: '42 — the meaning of life, the universe, and roughly how many hours are missing from everyone’s timesheet. 🌌' },
    { t: /coffee|chai|\btea\b|espresso/, r: '☕ Best I can brew is a fresh report. Try “time per person this week”.' },
    { t: /raise|promotion|fire me|salary|bonus/, r: '💸 I can show who logged the most hours — build your case with “who worked the most this month”. 😉' },
    { t: /^ping\b/, r: '🏓 Pong!' },
    { t: /knock knock/, r: '🚪 Knock knock. Who’s there? A report you haven’t generated yet. Try “time per project”.' },
    { t: /sing|song|music/, r: '🎵 “Nine to five, what a way to make a livin’…” 🎶 Okay, I’ll stop. Ask me for a report!' },
    { t: /\bboss\b|manager/, r: '🧑‍💼 Tell the boss the data’s ready. Try “time by person and project”.' },
    { t: /weather|raining|sunny/, r: '🌤️ Forecast: 100% chance of insightful reports. Try “overdue tasks this month”.' },
    { t: /help|what can you do|how (do i|to) use|examples/, r: '💡 Ask in plain words! Examples: “time per project this month” · “who worked most on marketing” · “employee vs project matrix”.' },
    { t: /thank|thanks|thx|ty\b/, r: '🙏 Anytime! Now go make a chart look important in a meeting.' },
    { t: /boo|👻/, r: '👻 Boo! Did I scare up any overtime? Try “time this week”.' },
    { t: /\bfire\b|🔥|lit|awesome|cool/, r: '🔥 This report’s about to be fire. Give me something to work with!' },
    { t: /good (morning|night|evening|afternoon)/, r: '😌 And a lovely one to you! Shall we peek at “time this week”?' },
    { t: /bored|boring/, r: '🥱 Bored? Let’s spice it up — “employee vs project time matrix” is basically a fireworks show.' },
    { t: /moo|🐮|cow/, r: '🐮 Moo! I herd you like reports. Try “time per project”.' },
  ];
  for (const e of eggs) if (e.t.test(q)) return typeof e.r === 'function' ? e.r() : e.r;
  if (q.length <= 3 && !/\d/.test(q) && !/^(all|me)$/.test(q)) return '🤔 That’s short and mysterious. Try something like “time per project this month”.';
  return null;
}

async function runCustom() {
  const query = $('#chat-text').value.trim();
  const out = $('#custom-output');
  if (!query) return;
  const egg = funnyResponse(query);   // 🥚 fun replies before we bother the AI
  if (egg) { out.innerHTML = `<div class="egg-card"><div class="egg-text">${egg}</div><div class="egg-hint">…but I do real reports too — tap an example below or ask me anything. 👇</div></div>`; return; }
  if (!state.config.groq) { out.innerHTML = `<div class="banner error" style="margin:0">Groq key not configured (.env → GROQ_API_KEY).</div>`; return; }
  if (!state.ai.model) { out.innerHTML = `<div class="banner warn" style="margin:0">No Groq model available.</div>`; return; }
  const btn = $('#chat-send'); btn.disabled = true; btn.textContent = 'Thinking…';
  out.innerHTML = `<div class="card"><div class="progress-note"><div class="spinner"></div><span>Understanding your request…</span></div></div>`;
  try {
    const spec = await planReport(query);
    if (!spec.understood) { out.innerHTML = `<div class="ai-interpret"><b>I couldn’t map that to the data.</b> ${esc(spec.interpretation || 'Try e.g. “time per project this month”.')}</div>`; return; }
    // Resolve scope + fetch just that.
    let gids;
    if (spec.project_contains) { const q = spec.project_contains.toLowerCase(); gids = state.projects.filter((p) => p.name.toLowerCase().includes(q)).map((p) => p.gid); }
    if (!gids || !gids.length) gids = state.projects.map((p) => p.gid);
    const precise = gids.length <= 8;
    await loadCachedScope(gids, (m) => { const s = out.querySelector('span'); if (s) s.textContent = m; }).catch(() => {});
    const scope = await fetchScope(gids, precise, (msg) => { const s = out.querySelector('span'); if (s) s.textContent = msg; });
    renderCustomResult(out, spec, scope, query);
  } catch (e) { out.innerHTML = `<div class="banner error" style="margin:0">AI request failed: ${esc(e.message)}</div>`; }
  finally { btn.disabled = false; btn.textContent = 'Ask ✦'; }
}

async function planReport(query) {
  const sys = `You translate a plain-language request into a strict report spec for an Asana time-analytics tool. ${SPEC_SCHEMA}
Available projects: ${JSON.stringify(state.projects.slice(0, 80).map((p) => p.name))}
Available people: ${JSON.stringify(state.users.slice(0, 100).map((u) => u.name))}
Map loose names to project_contains/employee_contains substrings. JSON only.`;
  const body = { model: state.ai.model, temperature: 0.1, max_tokens: 500, messages: [{ role: 'system', content: sys }, { role: 'user', content: query }], response_format: { type: 'json_object' } };
  let content;
  try { const res = await apiJson('/api/groq/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); content = res.choices && res.choices[0] && res.choices[0].message.content; }
  catch { delete body.response_format; const res = await apiJson('/api/groq/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); content = res.choices && res.choices[0] && res.choices[0].message.content; }
  return normalizeSpec(extractJson(content));
}
function extractJson(text) { if (!text) return {}; try { return JSON.parse(text); } catch {} const a = text.indexOf('{'), b = text.lastIndexOf('}'); if (a >= 0 && b > a) { try { return JSON.parse(text.slice(a, b + 1)); } catch {} } return {}; }
function normalizeSpec(s) {
  const oneOf = (v, arr, d) => arr.includes(v) ? v : d;
  const gb = (Array.isArray(s.group_by) ? s.group_by : [s.group_by]).filter(Boolean).map((x) => oneOf(x, ['employee', 'project', 'section', 'status', 'month'], null)).filter(Boolean);
  return {
    understood: s.understood !== false && gb.length > 0,
    title: s.title || 'Custom report', interpretation: s.interpretation || '',
    group_by: gb.length ? gb.slice(0, 2) : ['employee'],
    metric: oneOf(s.metric, ['time', 'tasks', 'contributors'], 'time'),
    date_basis: oneOf(s.date_basis, ['logged', 'created', 'completed'], 'logged'),
    range: oneOf(s.range, ['all', 'week', 'last_week', 'month', 'last_month', 'quarter', 'year'], 'all'),
    filter_status: oneOf(s.filter_status, ['all', 'incomplete', 'complete', 'overdue'], 'all'),
    employee_contains: s.employee_contains || null, project_contains: s.project_contains || null,
    chart: oneOf(s.chart, ['bar', 'doughnut', 'table', 'matrix'], gb.length > 1 ? 'matrix' : 'bar'),
    sort: oneOf(s.sort, ['desc', 'asc'], 'desc'), limit: Math.min(50, Math.max(3, +s.limit || 15)),
  };
}

function renderCustomResult(out, spec, scope, query) {
  const f = { basis: spec.date_basis, range: spec.range, from: null, to: null, metric: spec.metric, search: '', person: 'all' };
  let entries = applyFilters(scope.entries, f);
  if (spec.employee_contains) { const q = spec.employee_contains.toLowerCase(); entries = entries.filter((e) => (e.userName || '').toLowerCase().includes(q)); }
  if (spec.filter_status !== 'all') entries = entries.filter((e) => spec.filter_status === 'complete' ? e.completed : spec.filter_status === 'incomplete' ? !e.completed : spec.filter_status === 'overdue' ? e.overdue : true);

  const header = `<div class="ai-interpret"><b>Understood as:</b> ${esc(spec.interpretation || query)} <span class="muted">· metric: ${spec.metric} · basis: ${spec.date_basis} · range: ${spec.range}${scope.method !== 'entries' ? ' · ' + methodTag(scope.method).toLowerCase() : ''}</span></div>`;
  if (!entries.length) { out.innerHTML = header + '<p class="empty">No matching data for that request.</p>'; return; }

  let viz;
  if (spec.group_by.length >= 2 && spec.chart === 'matrix') {
    viz = `<div class="card"><h3>${esc(spec.title)}</h3>${matrixByDims(entries, spec)}</div>`;
  } else {
    const [kf, nf] = groupKey[spec.group_by[0]];
    let rows = aggBy(entries, kf, nf).sort((a, b) => (spec.sort === 'asc' ? 1 : -1) * (metricVal(a, spec.metric) - metricVal(b, spec.metric))).slice(0, spec.limit);
    if (spec.chart === 'doughnut') viz = `<div class="card"><h3>${esc(spec.title)}</h3><canvas id="c-cust" height="240"></canvas></div>`;
    else { const max = rows[0] ? metricVal(rows[0], spec.metric) : 1; viz = `<div class="card"><h3>${esc(spec.title)}</h3>${barList(rows.map((r) => ({ label: r.name, value: metricVal(r, spec.metric), max, text: metricText(r, spec.metric), avatar: spec.group_by[0] === 'employee' })))}</div>`; }
    setTimeout(() => { if (spec.chart === 'doughnut') drawDoughnut('c-cust', rows.map((r) => r.name), rows.map((r) => spec.metric === 'time' ? round1(r.minutes / 60) : metricVal(r, spec.metric)), null, spec.metric === 'time' ? 'h' : ''); }, 0);
  }

  // Spreadsheet of the underlying entries + CSV
  const sorted = entries.slice().sort((a, b) => b.minutes - a.minutes);
  const sheet = `<div class="card" style="margin-top:18px"><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px"><h3 style="margin:0">Underlying data <span class="muted">· ${sorted.length} rows</span></h3><button class="export-btn" id="cust-csv">⬇ CSV</button></div><div class="sheet-wrap" style="max-height:360px"><table class="sheet"><thead><tr><th>Task</th><th>Project</th><th>Assignee</th><th>Actual time</th><th>Logged on</th><th>Status</th></tr></thead><tbody>${sorted.slice(0, 400).map((e) => `<tr><td class="wrap">${esc(e.taskName)}</td><td>${esc(e.projectName)}</td><td>${esc(e.userName)}</td><td class="num">${fmtDuration(e.minutes)}</td><td>${e.enteredOn ? fmtDate(e.enteredOn) : '—'}</td><td>${statusOf(e)}</td></tr>`).join('')}</tbody></table></div></div>`;

  out.innerHTML = header + reportHead(spec.title, spec.group_by.join(' × ') + ' · ' + spec.metric, 'AI report') + viz + sheet;
  $('#cust-csv').addEventListener('click', () => exportRowsCsv(sorted));
}

function matrixByDims(entries, spec) {
  const dims = spec.group_by;
  const rowDim = dims.includes('employee') ? 'employee' : dims[0];
  const colDim = dims.find((d) => d !== rowDim) || (rowDim === 'employee' ? 'project' : 'employee');
  const [rk, rn] = groupKey[rowDim], [ck, cn] = groupKey[colDim];
  const rowAgg = aggBy(entries, rk, rn).sort((a, b) => b.minutes - a.minutes).slice(0, 22);
  const colAgg = aggBy(entries, ck, cn).sort((a, b) => b.minutes - a.minutes).slice(0, 13);
  const cell = new Map();
  entries.forEach((e) => { const k = rk(e) + '|' + ck(e); let r = cell.get(k); if (!r) { r = { minutes: 0, tasks: new Set() }; cell.set(k, r); } r.minutes += e.minutes; r.tasks.add(e.taskGid); });
  const valOf = (r, c) => { const x = cell.get(r + '|' + c); if (!x) return 0; return spec.metric === 'time' ? x.minutes : x.tasks.size; };
  const disp = (v) => v === 0 ? '·' : (spec.metric === 'time' ? fmtDuration(v) : v);
  let max = 0; rowAgg.forEach((r) => colAgg.forEach((c) => { max = Math.max(max, valOf(r.key, c.key)); }));
  const head = `<thead><tr><th class="corner">${esc(cap(rowDim))} \\ ${esc(cap(colDim))}</th>${colAgg.map((c) => `<th title="${esc(c.name)}">${esc(trunc(c.name, 15))}</th>`).join('')}</tr></thead>`;
  const body = '<tbody>' + rowAgg.map((r) => `<tr><th>${esc(r.name)}</th>${colAgg.map((c) => { const v = valOf(r.key, c.key); const a = max ? v / max : 0; const bg = v ? ` style="background:color-mix(in srgb, var(--accent) ${Math.round(a * 55)}%, transparent)"` : ''; return `<td class="${v ? '' : 'cell-0'}"${bg}>${disp(v)}</td>`; }).join('')}</tr>`).join('') + '</tbody>';
  return `<div class="matrix-wrap"><table class="matrix">${head}${body}</table></div>`;
}
const cap = (s) => s ? s[0].toUpperCase() + s.slice(1) : s;

/* ═══════════════════════════════════════════════════════════
   DAILY TARGET (content team) — driven by the day-wise WC sheet.
   Each person's daily output is converted to editing-equivalent
   words via the "calc" and compared to the daily target (12,000).
     calc = Edit×1 + On-page×1.5 + Off-page÷3×1.5 + Review÷4
            + Additional-hours×1,500
   Layout: rows = people, columns = days. Every cell is clickable
   to reveal that day's breakdown and the calc that produced it.
   ═══════════════════════════════════════════════════════════ */
const DAILY_SHEET_URL = '/data/day-wise-wc.csv';
// The "calc": convert a day's raw work into editing-equivalent words.
function dailyCalc(b) {
  return (b.edit || 0) * 1 + (b.onpage || 0) * 1.5 + ((b.offpage || 0) / 3) * 1.5 + (b.review || 0) / 4 + (b.additional || 0) * 1500;
}
// Minimal CSV parser: handles quoted fields, embedded commas and newlines, CRLF.
function parseCsv(text) {
  const rows = []; let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c === '\r') { /* skip */ }
    else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}
// Month-aware date parsing. The day-wise WC sheet was previously hard-coded to
// "September", so any other month's sheet parsed to nothing. These helpers
// recognise ANY month name (full or 3-letter), and build an ORDER key
// (month×31 + day) so columns sort correctly even across a month boundary.
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const dayNumRe = new RegExp('(\\d+)\\s*(?:st|nd|rd|th)?\\s*' + MONTH_RE, 'i');
const MONTH3 = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function monthOrd(monStr) { const k = String(monStr || '').slice(0, 3).toLowerCase(); return MONTH3[k] != null ? MONTH3[k] : 0; }
function dayOrdOf(dayNum, monStr) { return monthOrd(monStr) * 31 + (+dayNum || 0); }
function shortDayLabel(text) {
  const m = String(text || '').match(dayNumRe);
  if (!m) return String(text || '').trim();
  const mon = m[2].slice(0, 3);
  return (+m[1]) + ' ' + mon.charAt(0).toUpperCase() + mon.slice(1);
}
function dailyNum(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s || /leave|off|absent|holiday|na\b/i.test(s)) return null;
  const n = parseFloat(s.replace(/,/g, '').replace(/[^0-9.\-]/g, ''));
  return isNaN(n) ? null : n;
}
// Turn the two header rows into an ordered list of day columns. A day is either
// a single "N September" total column, or a 7-column breakdown block whose date
// sits in the top (date) row above its "Edit" column.
function dailyColumns(dateRow, headRow) {
  const cols = [];
  let i = 1;
  while (i < headRow.length) {
    const h = (headRow[i] || '').trim().toLowerCase();
    if (h === 'edit') { // start of a 7-col breakdown block
      const dcell = (dateRow[i] || '').trim();
      const m = dcell.match(dayNumRe);
      if (m) cols.push({ kind: 'block', ord: dayOrdOf(m[1], m[2]), label: dcell, start: i });
      // else: the leading summary block (date row says e.g. "September 2026") — skip
      i += 7; continue;
    }
    const m = (headRow[i] || '').match(dayNumRe);
    if (m) { cols.push({ kind: 'day', ord: dayOrdOf(m[1], m[2]), label: (headRow[i] || '').trim(), idx: i }); i++; continue; }
    i++;
  }
  return cols.sort((a, b) => a.ord - b.ord);
}
function parseDailySheet(text) {
  const rows = parseCsv(text);
  if (rows.length < 3) return { people: [], dates: [] };
  const dateRow = rows[0], headRow = rows[1];
  const cols = dailyColumns(dateRow, headRow);
  const dates = cols.map((c) => ({ ord: c.ord, label: shortDayLabel(c.label) }));
  const people = [];
  for (let r = 2; r < rows.length; r++) {
    const row = rows[r];
    const name = (row[0] || '').trim();
    if (!name || /^name$/i.test(name)) continue; // skip blanks / notes rows (no name)
    const days = {};
    cols.forEach((c) => {
      if (c.kind === 'day') {
        const v = dailyNum(row[c.idx]);
        if (v != null) days[c.ord] = { equiv: v, breakdown: null };
      } else {
        const b = {
          edit: dailyNum(row[c.start]), review: dailyNum(row[c.start + 1]), onpage: dailyNum(row[c.start + 2]),
          paid: dailyNum(row[c.start + 3]), offpage: dailyNum(row[c.start + 4]), additional: dailyNum(row[c.start + 5]),
          total: dailyNum(row[c.start + 6]),
        };
        const any = ['edit', 'review', 'onpage', 'paid', 'offpage', 'additional', 'total'].some((k) => b[k] != null);
        if (any) days[c.ord] = { equiv: b.total != null ? b.total : dailyCalc(b), breakdown: b };
      }
    });
    if (Object.keys(days).length) people.push({ name, days });
  }
  return { people, dates };
}

async function loadDailySheet(file) {
  const body = $('#daily-body');
  body.innerHTML = `<div class="card"><div class="progress-note"><div class="spinner"></div><span>Loading the day-wise WC sheet…</span></div></div>`;
  try {
    let text, sheetName;
    if (file) { text = await file.text(); sheetName = file.name; }
    else { const res = await fetch(DAILY_SHEET_URL, { cache: 'no-store' }); if (!res.ok) throw new Error('HTTP ' + res.status); text = await res.text(); sheetName = 'Day wise WC (bundled)'; }
    const { people, dates } = parseDailySheet(text);
    state.daily = { ...state.daily, loaded: true, people, dates, sheetName, target: +$('#daily-target').value || 12000 };
    if (!people.length) { body.innerHTML = `<div class="banner warn" style="margin:0">Couldn’t find any people/days in that sheet. Check the CSV format (a “Name” column, then day columns).</div>`; return; }
    renderDaily();
  } catch (e) {
    body.innerHTML = `<div class="banner error" style="margin:0">Couldn’t load the sheet (${esc(e.message)}). Upload the day-wise WC CSV using the picker above.</div>`;
  }
}

function renderDaily() {
  const body = $('#daily-body'), d = state.daily;
  const target = d.target || 12000;
  const dates = d.dates;
  // KPI strip.
  let hitCells = 0, totalCells = 0, sumEquiv = 0;
  d.people.forEach((p) => dates.forEach((dt) => { const c = p.days[dt.ord]; if (c && c.equiv != null) { totalCells++; sumEquiv += c.equiv; if (c.equiv >= target) hitCells++; } }));
  const hitPct = totalCells ? Math.round((hitCells / totalCells) * 100) : 0;
  const kpis = `<div class="stat-grid" style="margin-bottom:18px">
      ${stat(d.people.length, 'Content team', 'accent')}
      ${stat(dates.length, 'Days tracked', '')}
      ${stat(target.toLocaleString(), 'Daily target', '')}
      ${stat(hitPct + '%', 'Person-days on target', hitPct >= 50 ? 'ok' : 'warn')}
    </div>`;

  const head = `<tr><th class="corner">Person</th>${dates.map((dt) => `<th title="${esc(dt.label)}">${esc(dt.label)}</th>`).join('')}<th class="total-col">Avg / day</th></tr>`;
  const rows = d.people.map((p) => {
    let sum = 0, n = 0;
    const cells = dates.map((dt) => {
      const c = p.days[dt.ord];
      if (!c || c.equiv == null) return `<td class="cell-0">·</td>`;
      sum += c.equiv; n++;
      const ratio = target ? c.equiv / target : 0;
      const cls = c.equiv >= target ? 'hit' : ratio >= 0.8 ? 'near' : 'miss';
      return `<td class="dcell ${cls}" data-p="${esc(p.name)}" data-d="${dt.ord}" title="${esc(p.name)} · ${esc(dt.label)}">${Math.round(c.equiv).toLocaleString()}</td>`;
    }).join('');
    const avg = n ? Math.round(sum / n) : 0;
    const avgCls = avg >= target ? 'hit' : avg >= target * 0.8 ? 'near' : 'miss';
    return `<tr><th class="rowhead dperson" data-p="${esc(p.name)}">${esc(p.name)}</th>${cells}<td class="total-col ${avgCls}">${avg.toLocaleString()}</td></tr>`;
  }).join('');

  body.innerHTML = kpis +
    `<div class="card"><div class="ov-head"><h3>🎯 Daily editing-equivalent words <span class="muted" style="font-weight:400">· vs ${target.toLocaleString()}/day · ${esc(d.sheetName)}</span></h3><div class="ov-tools"><input class="input ov-search" id="daily-search" placeholder="🔍 Find a person…"><button class="export-btn" id="daily-csv">⬇ Excel/CSV</button></div></div>
       <p class="hint">🟢 on/above target · 🟠 within 20% · 🔴 below. Click any cell for the day’s breakdown &amp; calc, or a name for their week.</p>
       <div class="matrix-wrap daily-grid"><table class="matrix">${'<thead>' + head + '</thead>'}<tbody>${rows}</tbody></table></div>
     </div>
     <div id="daily-detail"></div>`;

  $('#daily-csv').addEventListener('click', exportDaily);
  $('#daily-search').addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    $$('#daily-body tbody tr').forEach((tr) => { const h = tr.querySelector('.rowhead'); tr.hidden = !!q && !((h && h.textContent) || '').toLowerCase().includes(q); });
  });
  $$('#daily-body .dcell[data-p]').forEach((td) => td.addEventListener('click', () => showDailyDetail(td.dataset.p, +td.dataset.d)));
  $$('#daily-body .dperson').forEach((th) => th.addEventListener('click', () => showPersonDetail(th.dataset.p)));
}

function dailyBreakdownLines(b, target) {
  if (!b) return '<div class="muted">Only a daily total was recorded for this day (no work breakdown in the sheet).</div>';
  const rowsDef = [
    ['Edited', b.edit, '×1', (b.edit || 0) * 1],
    ['Written (on-page)', b.onpage, '×1.5', (b.onpage || 0) * 1.5],
    ['Written (off-page)', b.offpage, '÷3 ×1.5', ((b.offpage || 0) / 3) * 1.5],
    ['Reviewed', b.review, '÷4', (b.review || 0) / 4],
    ['Additional time (hrs)', b.additional, '×1,500', (b.additional || 0) * 1500],
  ];
  const lines = rowsDef.filter((r) => r[1] != null).map((r) => `<div class="db-line"><span>${esc(r[0])} <span class="muted">(${Number(r[1]).toLocaleString()} ${esc(r[2])})</span></span><span class="db-val">${Math.round(r[3]).toLocaleString()} equiv</span></div>`).join('');
  const total = dailyCalc(b);
  return `<div class="db-section"><div class="db-label">Calc breakdown</div>${lines || '<div class="muted">No work logged.</div>'}
      <div class="db-line" style="border-top:1px solid var(--border);margin-top:6px;padding-top:10px"><span><b>Total (calc)</b></span><span class="db-val">${Math.round(total).toLocaleString()} / ${target.toLocaleString()}</span></div></div>`;
}
function showDailyDetail(name, ord) {
  const d = state.daily, target = d.target || 12000;
  const p = d.people.find((x) => x.name === name); if (!p) return;
  const dt = d.dates.find((x) => x.ord === ord);
  const c = p.days[ord] || {};
  const pct = c.equiv != null && target ? Math.round((c.equiv / target) * 100) : 0;
  const state_ = c.equiv == null ? 'no data' : c.equiv >= target ? `on target (${pct}%)` : `${pct}% of target`;
  const el = $('#daily-detail');
  el.innerHTML = `<div class="card" style="margin-top:16px">
      <div class="ov-head"><h3><span class="mini-avatar">${esc(initials(name))}</span> ${esc(name)} — ${esc(dt ? dt.label : 'Day')}</h3><span class="report-tag">${esc(state_)}</span></div>
      <div class="summary-hero" style="margin-bottom:14px"><b>${c.equiv != null ? Math.round(c.equiv).toLocaleString() : '—'}</b> editing-equivalent words · target <b>${target.toLocaleString()}</b>.</div>
      ${dailyBreakdownLines(c.breakdown, target)}
    </div>`;
  el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
function showPersonDetail(name) {
  const d = state.daily, target = d.target || 12000;
  const p = d.people.find((x) => x.name === name); if (!p) return;
  let sum = 0, n = 0, hit = 0;
  const lines = d.dates.map((dt) => {
    const c = p.days[dt.ord];
    if (!c || c.equiv == null) return `<div class="db-line"><span>${esc(dt.label)}</span><span class="db-val muted">—</span></div>`;
    sum += c.equiv; n++; if (c.equiv >= target) hit++;
    const cls = c.equiv >= target ? 'ok' : 'warn';
    return `<div class="db-line"><span>${esc(dt.label)}</span><span class="db-val" style="color:var(--${cls})">${Math.round(c.equiv).toLocaleString()}</span></div>`;
  }).join('');
  const avg = n ? Math.round(sum / n) : 0;
  const el = $('#daily-detail');
  el.innerHTML = `<div class="card" style="margin-top:16px">
      <div class="ov-head"><h3><span class="mini-avatar">${esc(initials(name))}</span> ${esc(name)} — full period</h3><span class="report-tag">${hit}/${n} days on target</span></div>
      <div class="summary-hero" style="margin-bottom:14px">Avg <b>${avg.toLocaleString()}</b>/day · <b>${Math.round(sum).toLocaleString()}</b> total over ${n} day${n !== 1 ? 's' : ''}.</div>
      <div class="db-section"><div class="db-label">Day by day</div>${lines}</div>
    </div>`;
  el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
function exportDaily() {
  const d = state.daily;
  const header = ['Person', ...d.dates.map((dt) => dt.label), 'Avg/day'];
  const rows = d.people.map((p) => {
    let sum = 0, n = 0;
    const cells = d.dates.map((dt) => { const c = p.days[dt.ord]; if (c && c.equiv != null) { sum += c.equiv; n++; return Math.round(c.equiv); } return ''; });
    return [p.name, ...cells, n ? Math.round(sum / n) : 0];
  });
  downloadCsv(`daily-target-${Date.now()}.csv`, header, rows);
}

/* ═══════════════════════════════════════════════════════════
   PREVIOUS WORK RECORDS (team-wise) — per-associate totals +
   tracked-time utilisation, grouped by team.
     • Total tasks  : every task assigned to the person TILL DATE.
     • Overdue      : incomplete tasks past their due date, TILL DATE.
     • Hours        : tracked time credited to whoever LOGGED it
                      (created_by), for the previous working day,
                      the last 7 days and the last 30 days.
     • Utilisation  : hours ÷ fixed capacity (9h day · 44h week · 190h month).
   People are matched to the roster by EMAIL / GID first, then name — see
   public/js/roster.js, which also powers the scheduled manager email so the
   two always agree.
   ═══════════════════════════════════════════════════════════ */

// Totals & overdue are counted TILL DATE: tasks are fetched from the Jan-2026
// fetch floor (FETCH_SINCE_ISO) to now. Time entries are only read for timed
// tasks touched in the last ~35 days — enough to fill the 30-day hours window
// without the whole year's entry calls.
// The report only ever shows the previous working day / last 7 / last 30 days,
// so we fetch just a 30-day window of tasks (those modified in the 30 days up
// to the as-of date) instead of every task since the Jan-2026 floor. On first
// load that's the last 30 days from today; pick an earlier date and it fetches
// that date's 30-day window. Far fewer tasks per project → much faster load.
const PREV_WINDOW_DAYS = 30;
const PREV_TASK_FIELDS = 'name,completed,completed_at,created_at,due_on,due_at,modified_at,permalink_url,assignee.name,assignee.email,assignee.gid,actual_time_minutes';

// Re-shape the raw tasks to how they looked AS OF a chosen date, so picking a
// past date (e.g. 1 Nov) shows that day's reality rather than today's:
//   • drop tasks created after the as-of date (they didn't exist yet);
//   • a task counts as "completed" only if it was completed on/before as-of —
//     otherwise it was still open then, so overdue is judged against as-of too.
// Tracked-time windows are handled by the engine (it buckets by entered_on
// relative to as-of), so they need no change here.
function asOfSnapshot(tasks, asOfMs) {
  const end = asOfMs + DAY; // include the whole chosen day
  return (tasks || []).reduce((out, t) => {
    const created = t.created_at ? +new Date(t.created_at) : null;
    if (created != null && created >= end) return out; // not created yet
    const completedThen = t.completed && t.completed_at && +new Date(t.completed_at) < end;
    out.push(completedThen === t.completed ? t : { ...t, completed: !!completedThen });
    return out;
  }, []);
}

// `asOf` (ms, start-of-day) defaults to today. Only tasks modified within the
// 30-day window ending on the as-of date are fetched — enough to fill every
// column (prev working day / 7 / 30 days) while staying light.
async function loadPrevRecords(asOf) {
  const asOfMs = asOf != null ? +asOf : +startOfToday();
  const body = $('#prev-body');
  if (!state.projects.length) { body.innerHTML = `<div class="banner warn" style="margin:0">No projects loaded for this workspace yet.</div>`; return; }
  const gids = state.projects.map((p) => p.gid);
  const onProgress = (msg) => { const s = body.querySelector('.progress-note > span'); if (s) s.textContent = msg; else body.innerHTML = `<div class="card"><div class="progress-note"><div class="spinner"></div><span>${esc(msg)}</span></div></div>`; };
  // 30-day window up to the as-of date, never earlier than the server floor.
  const windowStartMs = Math.max(asOfMs - PREV_WINDOW_DAYS * DAY, Date.parse(FETCH_SINCE_ISO) || 0);
  const sinceIso = new Date(windowStartMs).toISOString();
  try {
    // 1) Tasks modified in the 30-day window — few fields, no per-task calls.
    //    Gives the open-task + overdue counts and the set to read time from.
    const tasks = []; const seenT = new Set(); let done = 0;
    await mapPool(gids, 10, async (gid) => {
      let arr;
      try { arr = await asanaAll(`projects/${gid}/tasks`, `opt_fields=${PREV_TASK_FIELDS}&limit=100&modified_since=${encodeURIComponent(sinceIso)}`); }
      catch { arr = []; }
      arr.forEach((t) => { if (!seenT.has(t.gid)) { seenT.add(t.gid); tasks.push(t); } });
      onProgress(`Scanning tasks (last 30 days)… ${++done}/${gids.length} projects`);
    });
    // 2) Time entries for the tasks in that window that logged any time.
    const timed = tasks.filter((t) => (t.actual_time_minutes || 0) > 0);
    const entriesByTask = {};
    let eDone = 0;
    await mapPool(timed, 12, async (t) => {
      let data;
      try { const res = await asanaRetry(`tasks/${t.gid}/time_tracking_entries?opt_fields=duration_minutes,entered_on,created_by.name,created_by.email,created_by.gid`); data = res.data || []; }
      catch { data = []; }
      entriesByTask[t.gid] = data;
      onProgress(`Reading tracked time… ${++eDone}/${timed.length} tasks`);
    });
    state.prev = { tasks, entriesByTask, builtAt: Date.now(), asOf: asOfMs, scanned: tasks.length, timed: timed.length };
    renderPrev();
  } catch (e) {
    body.innerHTML = `<div class="banner error" style="margin:0">Couldn’t load previous work records: ${esc(e.message)}</div>`;
  }
}

const PREV_COLS = [
  'Associate', 'Total open task as on date', 'Over due task as on date',
  'Actual hrs from previous working day', `Util % (/${Roster.CAP_DAY}h)`,
  'Actual hrs from last 7 wd', `Util % (/${Roster.CAP_7}h)`,
  'Actual hrs from last 30 wd', `Util % (/${Roster.CAP_30}h)`,
];
const utilCls = (p) => p >= 90 ? 'u-hi' : p >= 60 ? 'u-mid' : 'u-lo';
// `bucket` (optional) makes the cell a clickable drill target for that column.
function prevUtilCell(min, cap, bucket) {
  const p = Roster.utilPct(min, cap);
  const drill = bucket && min > 0;
  return `<td class="num ${utilCls(p)}${drill ? ' drill-cell' : ''}"${drill ? ` data-bucket="${bucket}"` : ''}>${p}%</td>`;
}

function prevMemberRow(r) {
  const m = r.member;
  const sub = m ? `<div class="pr-sub">${esc(m.ec)}${m.lead ? ' · <b>Lead</b>' : ''} · ${esc(m.role)}</div>` : '<div class="pr-sub muted">Not in the team roster</div>';
  const search = ((r.name || '') + ' ' + (m ? m.role + ' ' + m.ec + ' ' + (m.emails || []).join(' ') : '')).toLowerCase();
  // A numeric cell is clickable (opens the task detail panel) only when it has
  // something to show; `bucket` names which task list that column drills into.
  const dc = (bucket, has, extra) => `class="num${has ? ' drill-cell' : ''}${extra ? ' ' + extra : ''}"${has ? ` data-bucket="${bucket}"` : ''}`;
  const hasTasks = (r.totalTasks || 0) > 0;
  const nameDrill = hasTasks ? ' drill-cell' : '';
  return `<tr class="pr-row" data-drill="${esc(r.key || '')}" data-pname="${esc(r.name || '')}" data-name="${esc((r.name || '').toLowerCase())}" data-search="${esc(search)}">
    <td class="pr-firstcol${nameDrill}"${hasTasks ? ' data-bucket="assigned"' : ''}><div class="pr-name"><span class="mini-avatar">${esc(initials(r.name))}</span><span>${esc(r.name)}${sub}</span></div></td>
    <td ${dc('assigned', hasTasks)}>${r.totalTasks || 0}</td>
    <td ${dc('overdue', (r.overdue || 0) > 0)}>${r.overdue ? `<span style="color:var(--danger);font-weight:700">${r.overdue}</span>` : '0'}</td>
    <td ${dc('prev', r.prevMin > 0)}>${Roster.hrs(r.prevMin)}</td>${prevUtilCell(r.prevMin, Roster.CAP_DAY, 'prev')}
    <td ${dc('d7', r.min7 > 0)}>${Roster.hrs(r.min7)}</td>${prevUtilCell(r.min7, Roster.CAP_7, 'd7')}
    <td ${dc('d30', r.min30 > 0)}>${Roster.hrs(r.min30)}</td>${prevUtilCell(r.min30, Roster.CAP_30, 'd30')}
  </tr>`;
}

/* ─── Drill-down: a person's tasks behind one cell ──────────────
   Clicking a cell (overdue count, hours, total tasks…) opens a side panel
   listing exactly those tasks for that person. The per-person task lists are
   derived here in the browser from the same raw tasks + time entries the
   table is built from, bucketed identically to Roster.computeRecords so the
   numbers always match the cell you clicked. */
function buildPrevDrill() {
  const { entriesByTask, asOf } = state.prev;
  // Use the same as-of-adjusted task set the table is built from.
  const tasks = (state._prevView && state._prevView.asOf === asOf) ? state._prevView.tasks : asOfSnapshot(state.prev.tasks, asOf);
  const asOfD = new Date(asOf); asOfD.setHours(0, 0, 0, 0);
  const todayMs = +asOfD;
  const prevDay = Roster.previousWorkingDay(todayMs);
  const win7 = todayMs - 7 * DAY, win30 = todayMs - 30 * DAY;
  const getEntries = (gid) => (entriesByTask && entriesByTask[gid]) || [];
  const keyOf = (person) => {
    const mm = Roster.matchPerson(person);
    if (mm) return 'ec:' + mm.ec;
    const k = (person && (person.gid || person.email || person.name)) ? String(person.gid || person.email || person.name) : 'Unknown';
    return 'oth:' + k;
  };
  const drill = new Map();
  const slot = (key) => { let d = drill.get(key); if (!d) { d = { assigned: [], overdue: [], prev: [], d7: [], d30: [] }; drill.set(key, d); } return d; };
  (tasks || []).forEach((t) => {
    const a = t.assignee;
    if (a && (a.name || a.email || a.gid)) {
      const d = slot(keyOf(a));
      // Only open-as-of-date tasks, to match the "Total open task" column.
      if (!t.completed) {
        d.assigned.push(t);
        const due = Roster.parseDate(t.due_at || t.due_on); if (due && +due < todayMs) d.overdue.push(t);
      }
    }
    getEntries(t.gid).forEach((en) => {
      const dd = en.entered_on ? Roster.parseDate(en.entered_on) : null; if (!dd) return;
      const mins = en.duration_minutes || 0; if (!mins) return;
      const ms = +dd;
      const d = slot(keyOf(en.created_by));
      const row = { gid: t.gid, name: t.name, permalink_url: t.permalink_url, minutes: mins, loggedOn: dd };
      if (ms >= prevDay.start && ms < prevDay.end) d.prev.push(row);
      if (ms >= win7 && ms < todayMs) d.d7.push(row);
      if (ms >= win30 && ms < todayMs) d.d30.push(row);
    });
  });
  return drill;
}
const PREV_BUCKETS = {
  assigned: { title: 'Open tasks as on date', kind: 'task' },
  overdue: { title: 'Overdue tasks as on date', kind: 'task', overdue: true },
  prev: { title: 'Tasks worked on — previous working day', kind: 'time' },
  d7: { title: 'Tasks worked on — last 7 working days', kind: 'time' },
  d30: { title: 'Tasks worked on — last 30 working days', kind: 'time' },
};
function taskCellLink(name, url) {
  return url ? `<a href="${esc(url)}" target="_blank" rel="noopener" class="drill-link">${esc(name || '(untitled)')} <span class="ext">↗</span></a>` : `<span>${esc(name || '(untitled)')}</span>`;
}
function prevDrillTable(bucket, list) {
  const meta = PREV_BUCKETS[bucket] || PREV_BUCKETS.assigned;
  if (!list.length) {
    const msg = bucket === 'overdue' ? 'No overdue tasks 🎉' : meta.kind === 'time' ? 'No time logged in this window.' : 'No tasks.';
    return `<p class="empty">${msg}</p>`;
  }
  if (meta.kind === 'time') {
    const m = new Map();
    list.forEach((row) => { let x = m.get(row.gid); if (!x) { x = { name: row.name, url: row.permalink_url, minutes: 0 }; m.set(row.gid, x); } x.minutes += row.minutes; });
    const rows = [...m.values()].sort((a, b) => b.minutes - a.minutes);
    const total = rows.reduce((s, x) => s + x.minutes, 0);
    return `<table class="data drill-table"><thead><tr><th>Task</th><th class="num">Time logged</th></tr></thead>
      <tbody>${rows.map((x) => `<tr><td class="wrap">${taskCellLink(x.name, x.url)}</td><td class="num">${fmtDuration(x.minutes)}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td>${rows.length} task${rows.length !== 1 ? 's' : ''}</td><td class="num">${fmtDuration(total)}</td></tr></tfoot></table>`;
  }
  const today = startOfToday();
  const rows = list.slice().sort((a, b) => {
    const da = parseDate(a.due_at || a.due_on), db = parseDate(b.due_at || b.due_on);
    return (da ? +da : Infinity) - (db ? +db : Infinity);
  });
  const overdueCol = meta.overdue;
  const th = `<th>Task</th><th>Due date</th>${overdueCol ? '<th class="num">Days overdue</th>' : '<th>Status</th>'}<th class="num">Actual time</th>`;
  const bodyRows = rows.map((t) => {
    const due = parseDate(t.due_at || t.due_on);
    const dcell = overdueCol
      ? `<td class="num"><span style="color:var(--danger);font-weight:700">${due ? Math.max(0, Math.floor((+today - +due) / DAY)) : '—'}</span></td>`
      : `<td>${statusWord({ completed: t.completed, overdue: !t.completed && due && due < today })}</td>`;
    return `<tr><td class="wrap">${taskCellLink(t.name, t.permalink_url)}</td><td>${due ? fmtDate(due) : '—'}</td>${dcell}<td class="num">${t.actual_time_minutes ? fmtDuration(t.actual_time_minutes) : '—'}</td></tr>`;
  }).join('');
  return `<table class="data drill-table"><thead><tr>${th}</tr></thead><tbody>${bodyRows}</tbody></table>`;
}
function openPrevDrill(key, bucket, pname) {
  if (!key || !bucket) return;
  if (!state._prevDrill) state._prevDrill = buildPrevDrill();
  const d = state._prevDrill.get(key) || { assigned: [], overdue: [], prev: [], d7: [], d30: [] };
  const meta = PREV_BUCKETS[bucket] || PREV_BUCKETS.assigned;
  const list = d[bucket] || [];
  const count = meta.kind === 'time' ? new Set(list.map((x) => x.gid)).size : list.length;
  closePrevDrill();
  const overlay = document.createElement('div');
  overlay.className = 'drill-overlay'; overlay.id = 'drill-overlay';
  overlay.innerHTML = `<aside class="drill-drawer" role="dialog" aria-modal="true" aria-label="Task details">
      <div class="drill-head">
        <div class="drill-head-text"><div class="drill-person">${esc(pname || 'Person')}</div>
          <div class="drill-col">${esc(meta.title)} <span class="drill-count">· ${count}</span></div></div>
        <button class="drill-close" aria-label="Close" title="Close">✕</button>
      </div>
      <div class="drill-body">${prevDrillTable(bucket, list)}</div>
    </aside>`;
  document.body.appendChild(overlay);
  requestAnimationFrame(() => overlay.classList.add('open'));
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closePrevDrill(); });
  overlay.querySelector('.drill-close').addEventListener('click', closePrevDrill);
}
function closePrevDrill() { const el = $('#drill-overlay'); if (el) el.remove(); }

// A bold summing row shown at the END of each team — team totals for tasks,
// overdue and tracked hours, with utilisation measured against the team's
// combined capacity (per-person cap × member count).
function prevTeamTotalRow(t, label) {
  const n = t.members || 1;
  return `<tr class="pr-team-total">
    <td class="pr-firstcol"><span class="pr-total-label">${esc(label || 'Team total')}</span><span class="pr-total-sub">${t.members} member${t.members !== 1 ? 's' : ''}</span></td>
    <td class="num">${t.totalTasks || 0}</td>
    <td class="num">${t.overdue ? `<span style="color:var(--danger);font-weight:700">${t.overdue}</span>` : '0'}</td>
    <td class="num">${Roster.hrs(t.prevMin)}</td>${prevUtilCell(t.prevMin, Roster.CAP_DAY * n)}
    <td class="num">${Roster.hrs(t.min7)}</td>${prevUtilCell(t.min7, Roster.CAP_7 * n)}
    <td class="num">${Roster.hrs(t.min30)}</td>${prevUtilCell(t.min30, Roster.CAP_30 * n)}
  </tr>`;
}

function renderPrev() {
  const body = $('#prev-body');
  state._prevDrill = null; // rebuilt lazily on first cell click of this render
  // Snapshot the tasks as of the chosen date (default today), then compute.
  const viewTasks = asOfSnapshot(state.prev.tasks, state.prev.asOf);
  state._prevView = { asOf: state.prev.asOf, tasks: viewTasks };
  const res = Roster.computeRecords(viewTasks, state.prev.entriesByTask, state.prev.asOf);

  const sectionFor = (team) => {
    const rows = team.members;
    const t = team.totals;
    const meta = `${t.members} member${t.members !== 1 ? 's' : ''} · ${t.totalTasks} open · ${t.overdue} overdue · ${Roster.hrs(t.min30)}h in 30d`;
    const mgr = team.managerName ? ` · lead: ${esc(team.managerName)}` : '';
    return `<tbody class="pr-team" data-team="${esc(team.key)}">
      <tr class="pr-team-head"><td class="pr-firstcol" colspan="${PREV_COLS.length}"><span class="pr-team-name">${esc(team.label)}</span><span class="pr-team-meta">${esc(meta)}${mgr}</span></td></tr>
      ${rows.map(prevMemberRow).join('')}
      ${prevTeamTotalRow(t, team.label + ' total')}
    </tbody>`;
  };

  // "Others" — people with activity who aren't in the roster.
  const otherSection = res.others.length ? `<tbody class="pr-team" data-team="__others__">
      <tr class="pr-team-head"><td class="pr-firstcol" colspan="${PREV_COLS.length}"><span class="pr-team-name">${esc(Roster.OTHERS_TEAM)}</span><span class="pr-team-meta">${res.others.length} with activity but not mapped to a team</span></td></tr>
      ${res.others.map(prevMemberRow).join('')}
      ${prevTeamTotalRow(Roster.totalsOf(res.others), 'Total')}
    </tbody>` : '';

  const teamOpts = ['all', ...res.teams.map((t) => t.key), ...(res.others.length ? ['__others__'] : [])]
    .map((k) => { const lbl = k === 'all' ? 'All teams' : k === '__others__' ? Roster.OTHERS_TEAM : (Roster.teamByKey(k) || {}).label || k; return `<option value="${esc(k)}">${esc(lbl)}</option>`; }).join('');

  const head = '<thead><tr>' + PREV_COLS.map((c, i) => `<th${i === 0 ? ' class="pr-firstcol"' : ' class="num"'}>${esc(c)}</th>`).join('') + '</tr></thead>';
  const asOf = fmtDate(state.prev.asOf);
  const prevLabel = new Date(res.prevDay.dateMs).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const scanNote = state.prev.scanned != null ? ` · ${state.prev.scanned.toLocaleString()} tasks in window` : '';
  const windowLabel = `${fmtDate(state.prev.asOf - PREV_WINDOW_DAYS * DAY)} – ${fmtDate(state.prev.asOf)}`;
  const isToday = state.prev.asOf === +startOfToday();
  const asOfInputVal = toDateInput(state.prev.asOf);
  const todayInputVal = toDateInput(+startOfToday());

  body.innerHTML = `
    <div class="card pr-card">
      <div class="ov-head pr-head">
        <div class="pr-title">
          <h3>Team-wise work records</h3>
          <span class="pr-asof">as of ${esc(asOf)} · 30-day window ${esc(windowLabel)} · prev. day ${esc(prevLabel)}${esc(scanNote)}${isToday ? '' : ' · <b>viewing a past date</b>'}</span>
        </div>
        <div class="ov-tools">
          <label class="pr-asof-pick" title="Show the data as it stood on this date">As of
            <input type="date" class="input" id="prev-asof" value="${esc(asOfInputVal)}" max="${esc(todayInputVal)}">
          </label>
          <button class="export-btn" id="prev-today" title="Jump back to today"${isToday ? ' disabled' : ''}>Today</button>
          <input class="input ov-search" id="prev-search" placeholder="Search associate…" value="${esc(state.prevFilter.search)}">
          <select class="select" id="prev-team">${teamOpts}</select>
          <button class="export-btn" id="prev-csv">⬇ CSV</button>
          <button class="export-btn" id="prev-reload" title="Reload from Asana">⟳</button>
        </div>
      </div>
      <div class="pr-legend">Utilisation vs ${Roster.CAP_DAY}h&nbsp;/&nbsp;${Roster.CAP_7}h&nbsp;/&nbsp;${Roster.CAP_30}h &nbsp;·&nbsp; <span class="dot u-hi"></span>≥90% <span class="dot u-mid"></span>60–89% <span class="dot u-lo"></span>&lt;60%</div>
      <div class="table-wrap pr-wrap"><table class="data pr-table">${head}${res.teams.map(sectionFor).join('')}${otherSection}</table></div>
    </div>`;

  $('#prev-team').value = (res.teams.some((t) => t.key === state.prevFilter.team) || state.prevFilter.team === '__others__') ? state.prevFilter.team : 'all';
  $('#prev-csv').addEventListener('click', () => exportPrev(res));
  $('#prev-reload').addEventListener('click', () => { const keep = state.prev.asOf; state.prev = null; loadPrevRecords(keep); });
  // As-of date: reload the window for the chosen date (entries are fetched
  // relative to it). Jumping dates mostly hits the daily cache, so it's quick.
  $('#prev-asof').addEventListener('change', (e) => {
    const picked = dateInputToMs(e.target.value);
    if (picked == null) return;
    const clamped = Math.min(picked, +startOfToday());
    state.prev = null; loadPrevRecords(clamped);
  });
  $('#prev-today').addEventListener('click', () => { if (state.prev.asOf !== +startOfToday()) { state.prev = null; loadPrevRecords(+startOfToday()); } });
  // Click any drillable cell → open that person's task list for that column.
  const tbl = body.querySelector('table.pr-table');
  if (tbl) tbl.addEventListener('click', (e) => {
    const cell = e.target.closest('.drill-cell'); if (!cell) return;
    const row = cell.closest('tr.pr-row'); if (!row || !row.dataset.drill) return;
    openPrevDrill(row.dataset.drill, cell.dataset.bucket, row.dataset.pname);
  });
  $('#prev-search').addEventListener('input', debounce((e) => { state.prevFilter.search = e.target.value; applyPrevFilter(); }, 120));
  $('#prev-team').addEventListener('change', (e) => { state.prevFilter.team = e.target.value; applyPrevFilter(); });
  applyPrevFilter();
}

// Live hide/show rows & whole teams by the search text + team dropdown.
function applyPrevFilter() {
  const q = state.prevFilter.search.trim().toLowerCase();
  const team = state.prevFilter.team;
  $$('#prev-body tbody.pr-team').forEach((tb) => {
    const teamMatch = team === 'all' || tb.dataset.team === team;
    let shown = 0;
    tb.querySelectorAll('tr.pr-row').forEach((tr) => {
      const hit = teamMatch && (!q || (tr.dataset.search || '').includes(q));
      tr.hidden = !hit; if (hit) shown++;
    });
    const headRow = tb.querySelector('tr.pr-team-head');
    if (headRow) headRow.hidden = shown === 0;
    // Team totals cover the whole team, so they'd be misleading beside a
    // search-filtered subset — show them only when no search is active.
    const totalRow = tb.querySelector('tr.pr-team-total');
    if (totalRow) totalRow.hidden = shown === 0 || !!q;
    tb.hidden = shown === 0;
  });
}

function exportPrev(res) {
  const header = ['Team', 'Associate', 'E-code', 'Role', 'Total open task as on date', 'Over due task as on date',
    'Actual hrs from previous working day', `Util% /${Roster.CAP_DAY}h`, 'Actual hrs from last 7 wd', `Util% /${Roster.CAP_7}h`, 'Actual hrs from last 30 wd', `Util% /${Roster.CAP_30}h`];
  const rows = [];
  const line = (team, r) => [
    team, r.name, r.member ? r.member.ec : '', r.member ? r.member.role : '',
    r.totalTasks || 0, r.overdue || 0,
    Roster.hrs(r.prevMin), Roster.utilPct(r.prevMin, Roster.CAP_DAY) + '%',
    Roster.hrs(r.min7), Roster.utilPct(r.min7, Roster.CAP_7) + '%',
    Roster.hrs(r.min30), Roster.utilPct(r.min30, Roster.CAP_30) + '%',
  ];
  res.teams.forEach((t) => t.members.forEach((r) => rows.push(line(t.label, r))));
  res.others.forEach((r) => rows.push(line(Roster.OTHERS_TEAM, r)));
  downloadCsv(`previous-work-records-${Date.now()}.csv`, header, rows);
}

/* ═══════════════════════════════════════════════════════════
   SETTINGS — automated manager email (SMTP, schedule, recipients).
   The form is built from /api/settings; the SMTP password is never
   sent to the browser (shown as "saved"), and leaving it blank on
   save keeps the stored one.
   ═══════════════════════════════════════════════════════════ */
let settingsData = null;

async function loadSettingsView() {
  const body = $('#settings-body');
  body.innerHTML = `<div class="card"><div class="progress-note"><div class="spinner"></div><span>Loading settings…</span></div></div>`;
  try { settingsData = await apiJson('/api/settings'); }
  catch (e) { body.innerHTML = `<div class="banner error" style="margin:0">Couldn’t load settings: ${esc(e.message)}</div>`; return; }
  renderSettings();
  refreshMailStatus();
}

// A daily "HH:MM" ⇄ cron "M H * * *" bridge for the friendly time input.
function timeFromCron(expr) { const m = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(String(expr || '').trim()); if (!m) return ''; const mm = String(m[1]).padStart(2, '0'), hh = String(m[2]).padStart(2, '0'); return `${hh}:${mm}`; }
function cronFromTime(hhmm) { const m = /^(\d{1,2}):(\d{1,2})$/.exec(hhmm || ''); if (!m) return null; return `${+m[2]} ${+m[1]} * * *`; }

function renderSettings() {
  const body = $('#settings-body');
  const m = settingsData.mail || {};
  const smtp = m.smtp || {};
  const teams = settingsData.teams || [];
  const teamCfg = m.teams || {};
  const dash = m.dashboardUrl || window.location.origin;
  const dailyTime = timeFromCron(m.schedule);

  const teamRow = (t) => {
    const c = teamCfg[t.key] || {};
    const to = c.to != null && c.to !== '' ? c.to : (t.managerEmail || '');
    const on = c.enabled !== false;
    return `<tr data-team="${esc(t.key)}">
      <td class="st-tcell"><label class="st-switch"><input type="checkbox" class="st-enabled" ${on ? 'checked' : ''}><span class="st-slider"></span></label></td>
      <td><div class="st-teamname">${esc(t.label)}${t.rollup ? ' <span class="report-tag">roll-up</span>' : ''}</div><div class="muted st-sm">${esc(t.managerName || 'No lead set')}</div></td>
      <td><input class="input st-to" type="text" value="${esc(to)}" placeholder="manager@company.com"></td>
      <td><input class="input st-cc" type="text" value="${esc(c.cc || '')}" placeholder="cc@company.com, another@…"></td>
    </tr>`;
  };

  body.innerHTML = `
    <div class="card st-card">
      <div class="st-top">
        <label class="st-switch lg"><input type="checkbox" id="st-master" ${m.enabled !== false ? 'checked' : ''}><span class="st-slider"></span></label>
        <div><div class="st-h">Automated daily email</div><div class="muted st-sm">When on, each team's report is emailed on the schedule below.</div></div>
        <span id="st-mailstatus" class="st-pill">checking…</span>
      </div>

      <div class="st-grid">
        <div class="ctrl"><label>Send every day at (IST)</label><input type="time" id="st-time" class="input" value="${esc(dailyTime)}"></div>
        <div class="ctrl grow"><label>Cron schedule <span class="muted">(advanced — overrides the time)</span></label><input type="text" id="st-cron" class="input" value="${esc(m.schedule || '')}" placeholder="30 9 * * *"></div>
        <div class="ctrl grow"><label>Dashboard link in the email</label><input type="url" id="st-dash" class="input" value="${esc(dash)}" placeholder="https://your-asana-dash.app"></div>
        <div class="ctrl grow"><label>Cc on every team email <span class="muted">(optional)</span></label><input type="text" id="st-globalcc" class="input" value="${esc(m.globalCc || '')}" placeholder="leadership@company.com"></div>
      </div>

      <h3 class="st-section">Who gets each team's report</h3>
      <p class="muted st-sm">The manager (<b>To</b>) is pre-filled from the roster. Add anyone to <b>Cc</b>, or turn a team off. Separate multiple addresses with commas.</p>
      <div class="table-wrap">
        <table class="data st-teams">
          <thead><tr><th>On</th><th>Team &amp; manager</th><th>To (manager)</th><th>Cc</th></tr></thead>
          <tbody>${teams.map(teamRow).join('')}</tbody>
        </table>
      </div>

      <h3 class="st-section">Email server (SMTP)</h3>
      <div class="st-grid">
        <div class="ctrl grow"><label>SMTP host</label><input type="text" id="st-host" class="input" value="${esc(smtp.host || '')}" placeholder="smtp.gmail.com"></div>
        <div class="ctrl"><label>Port</label><input type="number" id="st-port" class="input" value="${esc(smtp.port || 587)}" placeholder="587"></div>
        <div class="ctrl"><label>SSL (port 465)</label><label class="st-switch"><input type="checkbox" id="st-secure" ${smtp.secure ? 'checked' : ''}><span class="st-slider"></span></label></div>
        <div class="ctrl grow"><label>Username</label><input type="text" id="st-user" class="input" value="${esc(smtp.user || '')}" placeholder="you@company.com"></div>
        <div class="ctrl grow"><label>Password ${smtp.passSet ? '<span class="muted">(saved — leave blank to keep)</span>' : ''}</label><input type="password" id="st-pass" class="input" value="" placeholder="${smtp.passSet ? '•••••••• saved' : 'app password'}" autocomplete="new-password"></div>
        <div class="ctrl grow"><label>From address <span class="muted">(optional)</span></label><input type="text" id="st-from" class="input" value="${esc(smtp.from || '')}" placeholder="defaults to the username"></div>
        <div class="ctrl grow"><label>Test recipient <span class="muted">(for “Send test”)</span></label><input type="text" id="st-testto" class="input" value="${esc(m.testTo || '')}" placeholder="you@company.com"></div>
      </div>

      <div class="st-actions">
        <button class="primary-btn" id="st-save">Save settings</button>
        <button class="export-btn" id="st-verify">Verify connection</button>
        <button class="export-btn" id="st-test">Send test now</button>
        <button class="export-btn danger" id="st-sendnow">Send to everyone now</button>
      </div>
      <div id="st-result" class="st-result" hidden></div>
    </div>`;

  // Keep the cron field in step when the friendly time changes.
  $('#st-time').addEventListener('change', (e) => { const c = cronFromTime(e.target.value); if (c) $('#st-cron').value = c; });
  $('#st-save').addEventListener('click', saveEmailSettings);
  $('#st-verify').addEventListener('click', verifyMail);
  $('#st-test').addEventListener('click', () => sendReportsNow(true));
  $('#st-sendnow').addEventListener('click', () => sendReportsNow(false));
}

function collectSettings() {
  const teams = {};
  $$('#settings-body tbody tr[data-team]').forEach((tr) => {
    teams[tr.dataset.team] = {
      enabled: tr.querySelector('.st-enabled').checked,
      to: tr.querySelector('.st-to').value.trim(),
      cc: tr.querySelector('.st-cc').value.trim(),
    };
  });
  return {
    mail: {
      enabled: $('#st-master').checked,
      schedule: $('#st-cron').value.trim(),
      dashboardUrl: $('#st-dash').value.trim(),
      globalCc: $('#st-globalcc').value.trim(),
      testTo: $('#st-testto').value.trim(),
      smtp: {
        host: $('#st-host').value.trim(),
        port: +$('#st-port').value || 587,
        secure: $('#st-secure').checked,
        user: $('#st-user').value.trim(),
        pass: $('#st-pass').value, // blank = keep stored password
        from: $('#st-from').value.trim(),
      },
      teams,
    },
  };
}

async function saveEmailSettings() {
  const btn = $('#st-save'); btn.disabled = true; const t = btn.textContent; btn.textContent = 'Saving…';
  try {
    settingsData = await apiJson('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(collectSettings()) });
    banner('Settings saved.', 'info'); setTimeout(() => banner(''), 2000);
    renderSettings(); refreshMailStatus();
  } catch (e) {
    banner('Could not save: ' + e.message, 'error');
  } finally { btn.disabled = false; btn.textContent = t; }
}

async function refreshMailStatus() {
  const pill = $('#st-mailstatus'); if (!pill) return;
  try {
    const s = await apiJson('/api/mail-status');
    if (!s.configured) { pill.textContent = 'SMTP not set up'; pill.className = 'st-pill warn'; }
    else if (s.ok) { pill.textContent = '✓ SMTP connected'; pill.className = 'st-pill ok'; }
    else { pill.textContent = '✕ ' + (s.error || 'SMTP error'); pill.className = 'st-pill bad'; }
  } catch { pill.textContent = 'status unknown'; pill.className = 'st-pill'; }
}

async function verifyMail() {
  const btn = $('#st-verify'); btn.disabled = true;
  const pill = $('#st-mailstatus'); if (pill) { pill.textContent = 'checking…'; pill.className = 'st-pill'; }
  await refreshMailStatus();
  btn.disabled = false;
}

function showSendResult(out) {
  const el = $('#st-result'); if (!el) return;
  el.hidden = false;
  if (out.skipped) { el.className = 'st-result warn'; el.innerHTML = esc(out.skipped); return; }
  const rows = (out.results || []).map((r) => {
    const team = (settingsData.teams.find((t) => t.key === r.team) || {}).label || r.team;
    return r.ok
      ? `<li class="ok">✓ <b>${esc(team)}</b> → ${esc(r.to)}${r.cc ? ` <span class="muted">(cc ${esc(r.cc)})</span>` : ''}</li>`
      : `<li class="bad">✕ <b>${esc(team)}</b> — ${esc(r.error || 'failed')}</li>`;
  }).join('');
  el.className = 'st-result ' + (out.sent ? 'ok' : 'warn');
  el.innerHTML = `<div class="st-sm"><b>${out.sent || 0}</b> email${out.sent === 1 ? '' : 's'} sent${out.testMode ? ' (test mode)' : ''}.</div><ul class="st-reslist">${rows}</ul>`;
}

async function sendReportsNow(test) {
  if (!test && !window.confirm('Send the real report to every enabled team and their Cc list now?')) return;
  const btn = test ? $('#st-test') : $('#st-sendnow');
  btn.disabled = true; const label = btn.textContent; btn.textContent = 'Sending…';
  try {
    const out = await apiJson('/api/send-reports', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ test }) });
    showSendResult(out);
  } catch (e) {
    banner('Send failed: ' + e.message, 'error');
  } finally { btn.disabled = false; btn.textContent = label; }
}

/* ─── Views / theme / chrome ───────────────────────────────── */
function switchView(name) {
  $$('.nav-item').forEach((n) => n.classList.toggle('active', n.dataset.view === name));
  $('#view-dashboard').hidden = name !== 'dashboard';
  $('#view-custom').hidden = name !== 'custom';
  $('#view-daily').hidden = name !== 'daily';
  $('#view-prev').hidden = name !== 'prev';
  $('#view-settings').hidden = name !== 'settings';
  if (name === 'daily' && !state.daily.loaded) loadDailySheet(); // lazy first load
  if (name === 'prev' && !state.prev) loadPrevRecords();          // lazy first load
  if (name === 'settings') loadSettingsView();                    // always refresh
}
function applyTheme() { document.documentElement.setAttribute('data-theme', settings.theme); document.documentElement.style.setProperty('--accent', settings.accent); const p = $('#accent-picker'); if (p) p.value = settings.accent; }

function wireChrome() {
  $$('.nav-item').forEach((n) => n.addEventListener('click', () => switchView(n.dataset.view)));
  $('#workspace-select').addEventListener('change', (e) => selectWorkspace(e.target.value).catch((err) => banner(err.message, 'error')));
  $('#refresh-btn').addEventListener('click', async () => {
    const ws = state.workspaceGid;
    state.cache = { projectTasks: {}, taskEntries: {} };
    await idbDeletePrefix(`t3:${ws}:`); await idbDeletePrefix(`t2:${ws}:`); await idbDeletePrefix(`e:${ws}:`);
    if (state.report) runReport();
    else { banner('Cache cleared for this workspace — next Generate will re-scrape.', 'info'); setTimeout(() => banner(''), 2200); }
  });
  $('#logout-btn').addEventListener('click', async () => { await fetch('/api/logout', { method: 'POST' }); window.location.href = '/login.html'; });
  // Theme/accent change the chart colors, which are read at draw time — so
  // invalidate the panel cache to force a redraw (not just a show/hide).
  $('#theme-btn').addEventListener('click', () => { settings.theme = settings.theme === 'dark' ? 'light' : 'dark'; applyTheme(); saveSettings(); if (state.report) { state.panel = null; updatePanels(); } });
  $('#accent-picker').addEventListener('input', (e) => { settings.accent = e.target.value; applyTheme(); saveSettings(); if (state.report) { state.panel = null; updatePanels(); } });
  $('#accent-btn').addEventListener('click', (e) => { if (e.target.tagName !== 'INPUT') $('#accent-picker').click(); });

  const toggleMenu = (sel) => { ['#proj-menu', '#emp-menu'].forEach((s) => { if (s !== sel) $(s).hidden = true; }); const m = $(sel); m.hidden = !m.hidden; };
  $('#proj-btn').addEventListener('click', (e) => { e.stopPropagation(); toggleMenu('#proj-menu'); });
  $('#emp-btn').addEventListener('click', (e) => { e.stopPropagation(); toggleMenu('#emp-menu'); });
  document.addEventListener('click', (e) => { if (!e.target.closest('.proj-filter')) { $('#proj-menu').hidden = true; $('#emp-menu').hidden = true; } });
  $('#run-btn').addEventListener('click', runReport);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePrevDrill(); });

  // Department (portfolio) → limits the projects shown in the picker.
  $('#portfolio-select').addEventListener('change', async (e) => {
    state.selectedPortfolio = e.target.value;
    state.selectedProjects = new Set(); // reset project picks when the department changes
    if (e.target.value !== 'all' && !state.portfolioItems[e.target.value]) {
      $('#proj-btn').textContent = 'Loading department…';
      await getPortfolioProjects(e.target.value).catch(() => {});
    }
    buildProjectMenu();
  });

  // Date controls act as live filters once a report exists.
  $('#date-basis').addEventListener('change', () => { if (state.report) updatePanels(); });
  $('#date-range').addEventListener('change', (e) => { $('#custom-range').hidden = e.target.value !== 'custom'; if (state.report && e.target.value !== 'custom') updatePanels(); });
  $('#range-from').addEventListener('change', () => { if (state.report) updatePanels(); });
  $('#range-to').addEventListener('change', () => { if (state.report) updatePanels(); });

  $('#chat-send').addEventListener('click', runCustom);
  $('#chat-text').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) runCustom(); });
  aiExamples();

  // Daily Target controls.
  $('#daily-file').addEventListener('change', (e) => { const f = e.target.files && e.target.files[0]; if (f) loadDailySheet(f); });
  $('#daily-reload').addEventListener('click', () => { $('#daily-file').value = ''; loadDailySheet(); });
  $('#daily-target').addEventListener('input', debounce(() => { state.daily.target = +$('#daily-target').value || 12000; if (state.daily.loaded) renderDaily(); }, 250));
}

boot();
