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
  filters: { basis: 'tracked', range: 'all', from: null, to: null, metric: 'time', search: '', person: 'all', team: 'all', tab: 'summary', sort: { col: 'minutes', dir: 'desc' } },
  selectedPortfolio: 'all', portfolios: [], portfolioItems: {}, projectIndex: new Map(),
  charts: {},
  snapshot: { ready: false }, // server-side pre-loaded data for the current workspace
  panel: null, // memoised { sig, entries, rendered:Set } so tab-toggling is instant
  prev: null,                                    // Work progress report: { scope, builtAt, asOf }
  prevFilter: { search: '', team: 'all' },       // search text + team dropdown for that tab
};

const ACCENT_GOLD = '#f2b705'; // premium "easy yellow" default accent
const settings = (() => { try { return { theme: 'dark', accent: ACCENT_GOLD, fieldMap: {}, ...JSON.parse(localStorage.getItem('asanaDash.v4') || '{}') }; } catch { return { theme: 'dark', accent: ACCENT_GOLD, fieldMap: {} }; } })();
if (!settings.fieldMap) settings.fieldMap = {};
// Migrate anyone still on the old purple accent to the new yellow palette.
if (settings.accent === '#6d5efc') settings.accent = ACCENT_GOLD;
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

// Fill the Standard Report's "Filter by team" dropdown from the shared roster.
function populateTeamFilter() {
  const sel = $('#team-select'); if (!sel || !window.Roster) return;
  sel.innerHTML = `<option value="all">All teams</option>` +
    Roster.TEAMS.map((t) => `<option value="${esc(t.key)}">${esc(t.label)}</option>`).join('');
  sel.value = state.filters.team || 'all';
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
  populateTeamFilter();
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
  // Currently-picked projects come first, so they're easy to un-tick / re-tick.
  const projs = [...visibleProjects()].sort((a, b) => (state.selectedProjects.has(b.gid) ? 1 : 0) - (state.selectedProjects.has(a.gid) ? 1 : 0));
  menu.innerHTML = `<input class="pm-search input" placeholder="🔍 Search projects…" />
    <div class="pm-actions"><button id="pm-all">Select all</button><button id="pm-none">Clear</button></div>
    <div class="pm-list">${projs.map((p) => `<label><input type="checkbox" value="${p.gid}" ${state.selectedProjects.has(p.gid) ? 'checked' : ''}/> ${esc(p.name)}</label>`).join('') || '<div class="pm-empty">No projects in this department.</div>'}</div>`;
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
  // Currently-picked people come first, so they're easy to un-tick / re-tick.
  const people = [...state.users].sort((a, b) => (state.selectedEmployees.has(b.gid) ? 1 : 0) - (state.selectedEmployees.has(a.gid) ? 1 : 0));
  menu.innerHTML = `${state.users.length ? '<input class="pm-search input" placeholder="🔍 Search people…" />' : ''}
    <div class="pm-actions"><button id="em-all">Select all</button><button id="em-none">Everyone</button></div>` + emptyNote +
    `<div class="pm-list">${people.map((u) => `<label><input type="checkbox" value="${u.gid}" ${state.selectedEmployees.has(u.gid) ? 'checked' : ''}/> ${esc(u.name)}</label>`).join('')}</div>`;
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
  // A task that is a member of several of the selected projects is returned once
  // per project — so dedupe by gid before we read its time entries. Without this,
  // such a task's logged minutes were credited once PER project it sits in, which
  // over-counted a person's tracked time (e.g. ~1h too much). The server-side
  // Previous Work Records already dedupes by gid, which is why it stayed correct.
  if (tasks.length) {
    const seen = new Set(); let w = 0;
    for (let i = 0; i < tasks.length; i++) { const t = tasks[i]; if (seen.has(t.gid)) continue; seen.add(t.gid); tasks[w++] = t; }
    tasks.length = w;
  }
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

  // Everyone with tasks in scope should appear — not only the people who logged
  // tracked time. Add a 0-minute "presence" entry for each task's assignee, so
  // assignees with no logged time still show up (and the Team filter can reach
  // the whole team, not just the few who tracked time). Tracked minutes stay
  // credited to whoever logged them; a presence row is skipped when that person
  // already has a real entry on the task, so there is exactly one row per
  // (task, person) and the time totals don't move.
  const have = new Set(entries.map((e) => e.taskGid + '|' + e.userGid));
  (tasks || []).forEach((t) => {
    const a = t.assignee; if (!a || !(a.gid || a.name)) return;
    const uid = a.gid || ('name:' + (a.name || 'Unassigned'));
    if (have.has(t.gid + '|' + uid)) return;
    have.add(t.gid + '|' + uid);
    entries.push(mkEntry(t, a.gid, a.name || 'Unassigned', 0, null, true));
  });
  return { tasks, entries, method, timed: timed.length };
}

function mkEntry(t, userGid, userName, minutes, enteredOn, presence) {
  const today = startOfToday(); const due = parseDate(t.due_at || t.due_on);
  return {
    taskGid: t.gid, taskName: t.name, permalink: t.permalink_url,
    projectGid: t._projectGid, projectName: t._projectName, section: t._section,
    userGid: userGid || ('name:' + userName), userName,
    // A presence row carries no tracked time and no tracked-date, so a
    // "tracked time" date range narrows to people who actually logged time.
    minutes, enteredOn: presence ? null : (enteredOn ? parseDate(enteredOn) : (t.created_at ? parseDate(t.created_at) : null)),
    presence: !!presence,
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
  const team = f.team && f.team !== 'all' ? f.team : null;
  return entries.filter((e) => {
    if (f.people && f.people.size && !f.people.has(e.userGid)) return false;
    if (f.person !== 'all' && e.userGid !== f.person) return false;
    if (team) { const m = Roster.matchPerson({ gid: e.userGid, name: e.userName }); if (!m || m.team !== team) return false; }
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
  if (f.tab === 'sheet') f.tab = 'matrix'; // Table view folded into Summary report 2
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
       </div>
     </div>
     <div id="panel-summary" data-panel></div>
     ${contentReady ? '<div id="panel-content" data-panel hidden></div>' : ''}
     <div id="panel-charts" data-panel hidden></div>
     <div id="panel-matrix" data-panel hidden></div>`;

  $$('#tabs button').forEach((b) => b.addEventListener('click', () => { f.tab = b.dataset.tab; $$('#tabs button').forEach((x) => x.classList.toggle('active', x === b)); updatePanels(); }));
  updatePanels();
}

function syncQueryToFilters() {
  const f = state.filters;
  f.basis = $('#date-basis').value; f.range = $('#date-range').value;
  f.from = $('#range-from').value || null; f.to = $('#range-to').value || null;
  const team = $('#team-select'); if (team) f.team = team.value;
}

// Signature of everything that affects a panel's CONTENT (not which tab is
// shown). While this is unchanged, switching tabs is just show/hide — no
// re-filtering, no re-aggregating, no chart rebuild — so toggling is instant.
function panelSig(f) {
  return [state.runId, state.report && state.report.method, f.basis, f.range, f.from, f.to, f.person, f.team, f.metric, [...(f.people || [])].sort().join('|')].join('~');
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
  let tab = (f.tab === 'content' && !contentPanel) ? 'summary' : f.tab;
  if (tab === 'sheet') tab = 'matrix'; // Table view folded into Summary report 2
  $('#panel-summary').hidden = tab !== 'summary';
  if (contentPanel) contentPanel.hidden = tab !== 'content';
  $('#panel-charts').hidden = tab !== 'charts';
  $('#panel-matrix').hidden = tab !== 'matrix';

  // Render the visible panel at most once per signature; a repeat visit while
  // the signature is unchanged is a no-op (the panel is already in the DOM).
  if (P.rendered.has(tab)) return;
  if (tab === 'summary') renderOverview($('#panel-summary'), P.entries);
  else if (tab === 'content') renderContent(contentPanel);
  else if (tab === 'charts') renderCharts($('#panel-charts'), P.entries);
  else if (tab === 'matrix') renderMatrix($('#panel-matrix'), P.entries, f.metric);
  else renderOverview($('#panel-summary'), P.entries);
  P.rendered.add(tab);
}

function updateKpis(entries) {
  const noTime = state.report.method === 'none';
  const totalMin = entries.reduce((s, e) => s + e.minutes, 0);
  // Count everyone / every task in scope (incl. people assigned work but with no
  // logged time), so the headline numbers match the By-person / By-project lists.
  const people = new Set(entries.map((e) => e.userGid)).size;
  const projects = new Set(entries.map((e) => e.projectGid)).size;
  const tasksWorked = new Set(entries.map((e) => e.taskGid)).size;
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
// A field whose word-count value is a secondary one (invoicing / revision top-up),
// not the piece's main writer/editor word count.
const WC_ALT_RE = /invoic|addition|revision/i;
// Read a date custom field's value. Asana returns a date field's display_value
// as a full ISO string (e.g. "2026-12-29T00:00:00.000Z"); date_value.date is
// used when present. Either way we get a Date for the submission-date filter.
function cfDate(f) {
  if (!f) return null;
  if (f.date_value && f.date_value.date) return parseDate(f.date_value.date);
  if (f.display_value) { const d = new Date(f.display_value); if (!isNaN(d)) return d; }
  return null;
}
function contentFields(t, specs) {
  let writer = '', editor = '', writerWords = 0, editorWords = 0, otherWords = 0;
  let writerGid = '', editorGid = '';
  let writerWordsAlt = 0, editorWordsAlt = 0;
  let writerSubmit = null, editorDone = null, actualSubmit = null;
  let wQ = null, wQL = '', eQ = null, eQL = '', gQ = null, gQL = '';
  (t.custom_fields || []).forEach((f) => {
    if (!f || !f.gid) return;
    const name = f.name || '';
    const isPeople = f.type === 'people' || (f.people_value && f.people_value.length > 0);
    const num = cfVal(f);
    const isWriter = /\bwriter/i.test(name), isEditor = /\beditor/i.test(name);
    // The role a field belongs to is the role word that appears FIRST in its
    // name — so "Writer's word count(Number field-Editor for data entry)" is a
    // WRITER field (the "Editor" is just an annotation of who enters it), not an
    // editor field. This is what made writer/editor word counts come out wrong.
    const wi = name.search(/writer/i), ei = name.search(/editor/i);
    const role = (wi >= 0 && (ei < 0 || wi < ei)) ? 'writer' : (ei >= 0 ? 'editor' : null);
    // Names — People fields only, ignoring factchecker/reviewer.
    if (isPeople && !FACTCHECK_RE.test(name)) {
      const nm = cfName(f);
      const pg = (f.people_value && f.people_value[0] && f.people_value[0].gid) ? String(f.people_value[0].gid) : '';
      if (nm) { if (isWriter) { if (!writer) { writer = nm; writerGid = pg; } } else if (isEditor) { if (!editor) { editor = nm; editorGid = pg; } } }
    }
    // Word count — number fields whose name says "word count / words / wc".
    // Classified by the leading role word; the main field wins over an
    // invoicing / revision top-up field of the same role.
    if (num != null && WC_RE.test(name)) {
      const alt = WC_ALT_RE.test(name);
      if (role === 'writer') { if (alt) writerWordsAlt = writerWordsAlt || num; else writerWords = writerWords || num; }
      else if (role === 'editor') { if (alt) editorWordsAlt = editorWordsAlt || num; else editorWords = editorWords || num; }
      else otherWords = otherWords || num;
    }
    // Work dates — these drive the content date filter so each person's words
    // land on the day they actually did the work:
    //   • writer → "Writer Submission Date" (when the writer handed it over)
    //   • editor → "Date of Editing Completion" (when editing was finished);
    //     the final "Date of Actual Submission" is a fallback only, since a
    //     piece edited today may be client-submitted later or not yet at all —
    //     keying editors off actual-submission badly under-counts their output.
    if (f.type === 'date') {
      const dv = cfDate(f);
      if (dv) {
        if (/writer/i.test(name) && /submiss/i.test(name)) { if (!writerSubmit) writerSubmit = dv; }
        else if (/edit/i.test(name) && /complet/i.test(name)) { if (!editorDone) editorDone = dv; }
        else if (/actual/i.test(name) && /submiss/i.test(name)) { if (!actualSubmit) actualSubmit = dv; }
      }
    }
    // Quality — split writer-rating vs editor-rating vs a generic quality field.
    if (classifyField(f, specs) === 'quality') {
      const lbl = cfName(f), isTextLbl = lbl && isNaN(parseFloat(lbl));
      if (isWriter) { if (num != null && wQ == null) wQ = num; else if (!wQL && isTextLbl) wQL = lbl; }
      else if (isEditor) { if (num != null && eQ == null) eQ = num; else if (!eQL && isTextLbl) eQL = lbl; }
      else { if (num != null && gQ == null) gQ = num; else if (!gQL && isTextLbl) gQL = lbl; }
    }
  });
  writerWords = writerWords || writerWordsAlt;
  editorWords = editorWords || editorWordsAlt;
  // Editor rows fall back to the writer's submission date when the piece has no
  // separate actual-submission date recorded, so a date filter still catches them.
  return {
    writer, editor, writerGid, editorGid,
    writerWords, editorWords, words: editorWords || writerWords || otherWords,
    writerSubmit, editorSubmit: editorDone || actualSubmit || writerSubmit,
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
  const r = state.report, f = state.filters;
  const specs = resolveFieldSpecs(r.tasks);
  const bounds = rangeBounds(f.range, f.from, f.to);
  const dateFilter = !(bounds[0] === null && bounds[1] === null);
  const peopleSet = f.people && f.people.size ? f.people : null;
  const personFilter = f.person !== 'all' ? f.person : null;
  const teamFilter = f.team && f.team !== 'all' ? f.team : null;
  // CONTENT IS ATTRIBUTED BY ITS ROLE PEOPLE, NOT THE TASK ASSIGNEE.
  // A piece an editor worked on is almost always ASSIGNED to the writer (or to
  // nobody), so gating the task list by assignee silently dropped every editor's
  // words whose writer wasn't also in the selected people/team — which is exactly
  // why editors (and writers on someone else's task) came out badly under-counted.
  // Instead we resolve the writer / editor person from the role custom field and
  // apply the people / person / team filter to THAT person, per role.
  const anyFilter = !!(peopleSet || personFilter || teamFilter);
  // Pre-resolve the selected people/person to roster identities so a role person
  // named differently (display name vs email, secondary gid) still matches.
  const selPeople = peopleSet ? [...peopleSet].map((g) => Roster.matchPerson({ gid: g })).filter(Boolean) : null;
  const selPerson = personFilter ? Roster.matchPerson({ gid: personFilter }) : null;
  const sameP = (a, b) => !!(a && b && (a.ec ? a.ec === b.ec : a.name === b.name));
  const rolePasses = (name, gid) => {
    if (!anyFilter) return true;
    const m = Roster.matchPerson({ gid: gid || undefined, name: name || undefined });
    if (!m) return false; // can't attribute → excluded when a filter is active
    if (personFilter && !sameP(m, selPerson)) return false;
    if (peopleSet && !(selPeople && selPeople.some((p) => sameP(p, m)))) return false;
    if (teamFilter && m.team !== teamFilter) return false;
    return true;
  };
  const wMap = new Map(), eMap = new Map();
  r.tasks.forEach((t) => {
    const c = contentFields(t, specs);
    const base = { task: t.name || '(untitled)', project: t._projectName || '' };
    // Each role is filtered by ITS own person and ITS own work date.
    if ((c.writer || c.writerWords > 0 || c.writerQ != null || c.writerQLbl)
      && rolePasses(c.writer, c.writerGid) && (!dateFilter || inBounds(c.writerSubmit, bounds)))
      aggRole(wMap, c.writer, { ...base, words: c.writerWords, qNum: c.writerQ, qLbl: c.writerQLbl, submit: c.writerSubmit });
    if ((c.editor || c.editorWords > 0 || c.editorQ != null || c.editorQLbl)
      && rolePasses(c.editor, c.editorGid) && (!dateFilter || inBounds(c.editorSubmit, bounds)))
      aggRole(eMap, c.editor, { ...base, words: c.editorWords, qNum: c.editorQ, qLbl: c.editorQLbl, submit: c.editorSubmit });
  });
  const writers = [...wMap.values()], editors = [...eMap.values()];

  panel.innerHTML =
    `<div class="hint">Word count from the writer / editor custom fields · counted on the <b>work date</b> (writer → submission date, editor → editing-completion date)${dateFilter ? ' within the selected time period' : ', all dates'}.</div>` +
    roleAgg('writer', 'Writer', writers) +
    roleAgg('editor', 'Editor', editors);
  $('#writer-csv').addEventListener('click', () => exportRoleAgg(writers, 'Writer'));
  $('#editor-csv').addEventListener('click', () => exportRoleAgg(editors, 'Editor'));
  // Click a person to reveal their per-task detail (built once, on first open).
  wireDrill($('#role-writer'), (key) => roleTaskTable(writers.find((r) => r.name === key)));
  wireDrill($('#role-editor'), (key) => roleTaskTable(editors.find((r) => r.name === key)));
  // Each card's search filters only its own rows.
  panel.querySelectorAll('.ov-search').forEach((inp) => inp.addEventListener('input', () => {
    const card = inp.closest('.card'), q = inp.value.trim().toLowerCase();
    card.querySelectorAll('.detail-row').forEach((row) => { const n = row.querySelector('.detail-name'); row.hidden = !!q && !((n && n.textContent) || '').toLowerCase().includes(q); });
  }));
}
// One role card (Writer / Editor): a clickable accordion of people, each header
// showing Name · Word count (time removed).
function roleAgg(role, roleLabel, rows) {
  rows.sort((a, b) => b.words - a.words);
  const totalWords = rows.reduce((s, r) => s + (r.words || 0), 0);
  const hero = `<b>${rows.length}</b> ${roleLabel.toLowerCase()}${rows.length !== 1 ? 's' : ''}` +
    (totalWords > 0 ? ` · <b>${totalWords.toLocaleString()}</b> words` : '') + '.';
  const icon = role === 'writer' ? '✍️' : '📝';
  const list = rows.length ? `<div class="drill">${rows.map((r) => {
    const meta = `<span class="rm-wc">${(r.words || 0).toLocaleString()} words</span>`;
    return `<div class="detail-row" data-key="${esc(r.name)}"><div class="detail-head"><span class="mini-avatar">${esc(initials(r.name))}</span><span class="detail-name">${esc(r.name)}</span><span class="detail-meta role-meta">${meta}</span><span class="chev">▾</span></div><div class="detail-body"></div></div>`;
  }).join('')}</div>` : '<p class="empty">No ' + roleLabel.toLowerCase() + ' data in this selection.</p>';
  return `<div class="card" id="role-${role}" style="margin-bottom:22px">
     <div class="ov-head"><h3>${icon} ${esc(roleLabel)} <span class="muted" style="font-weight:400">· ${hero}</span></h3>
       <div class="ov-tools"><input class="input ov-search" placeholder="🔍 Find…"><button class="export-btn" id="${role}-csv">⬇ Excel/CSV</button></div></div>
     <div class="role-cols muted"><span>Name</span><span class="rm-wc">Word count</span></div>
     ${list}
   </div>`;
}
// The per-task detail shown when a writer/editor row is expanded.
function roleTaskTable(r) {
  if (!r || !r.tasks.length) return '<div class="muted">No tasks.</div>';
  const rows = r.tasks.slice().sort((a, b) => (b.words || 0) - (a.words || 0));
  const showQ = rows.some((x) => x.qNum != null || x.qLbl);
  const th = `<th>Task</th><th>Project</th><th>Work date</th><th class="num">Word count</th>${showQ ? '<th class="num">Quality</th>' : ''}`;
  const body = rows.map((x) => `<tr>
      <td class="wrap">${esc(x.task)}</td>
      <td>${esc(x.project) || '—'}</td>
      <td>${x.submit ? fmtDate(x.submit) : '—'}</td>
      <td class="num">${x.words ? Math.round(x.words).toLocaleString() : '—'}</td>
      ${showQ ? `<td class="num">${contentQualityCell(x)}</td>` : ''}
    </tr>`).join('');
  return `<div class="table-wrap card-scroll" style="margin-top:6px"><table class="data"><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table></div>`;
}
function exportRoleAgg(rows, roleLabel) {
  const header = [roleLabel, 'Word count', 'Tasks'];
  downloadCsv(`asana-${roleLabel.toLowerCase()}-summary-${Date.now()}.csv`, header, rows.map((r) => [r.name, Math.round(r.words) || 0, r.tasks.length]));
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
  const people = aggBy(entries, (e) => e.userGid, (e) => e.userName).sort((a, b) => metricVal(b, metric) - metricVal(a, metric));
  const projects = aggBy(entries, (e) => e.projectGid, (e) => e.projectName).sort((a, b) => metricVal(b, metric) - metricVal(a, metric));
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
  const bodyRows = rows.slice(0, cap).map((e) => `<tr class="sheet-row" data-task="${esc(e.taskGid)}">` + SHEET_COLS.map((c) => cell(e, c)).join('') + '</tr>').join('');
  panel.innerHTML = `<div class="sheet-wrap"><table class="sheet"><thead>${head}</thead><tbody>${bodyRows || `<tr><td colspan="${SHEET_COLS.length}" class="empty">No rows.</td></tr>`}</tbody></table></div>
    <div class="sheet-foot"><span>${rows.length} row${rows.length !== 1 ? 's' : ''}${rows.length > cap ? ` (showing first ${cap})` : ''}</span><button class="export-btn sheet-csv">⬇ Export all as CSV</button></div>`;
  panel.querySelectorAll('thead th').forEach((th) => th.addEventListener('click', () => { const c = th.dataset.col; if (s.col === c) s.dir = s.dir === 'desc' ? 'asc' : 'desc'; else { s.col = c; s.dir = SHEET_COLS.find((x) => x.key === c).type === 'str' ? 'asc' : 'desc'; } renderSheet(panel, entries); }));
  panel.querySelector('.sheet-csv').addEventListener('click', () => exportRowsCsv(rows));
  // Click a row → the task's per-person time breakdown.
  panel.querySelectorAll('tr.sheet-row').forEach((tr) => tr.addEventListener('click', () => openTaskDrill(tr.dataset.task, entries)));
}

// Overlay showing one task's logged time, broken down by who logged it.
function openTaskDrill(taskGid, entries) {
  const rows = (entries || []).filter((e) => e.taskGid === taskGid);
  if (!rows.length) return;
  const name = rows[0].taskName, project = rows[0].projectName;
  const byPerson = aggBy(rows, (e) => e.userGid, (e) => e.userName).sort((a, b) => b.minutes - a.minutes);
  const total = rows.reduce((s, e) => s + e.minutes, 0);
  const noTime = state.report && state.report.method === 'none';
  closePrevDrill();
  const overlay = document.createElement('div');
  overlay.className = 'drill-overlay'; overlay.id = 'drill-overlay';
  const body = byPerson.length
    ? `<table class="data drill-table"><thead><tr><th>Person</th><th class="num">${noTime ? 'Entries' : 'Actual time'}</th></tr></thead>
        <tbody>${byPerson.map((p) => `<tr><td><span class="mini-avatar">${esc(initials(p.name))}</span>${esc(p.name)}</td><td class="num">${noTime ? p.count : fmtDuration(p.minutes)}</td></tr>`).join('')}</tbody></table>`
    : '<p class="empty">No time logged on this task.</p>';
  overlay.innerHTML = `<aside class="drill-drawer" role="dialog" aria-modal="true" aria-label="Task details">
      <div class="drill-head"><div class="drill-head-text"><div class="drill-person">${esc(name || '(untitled task)')}</div>
        <div class="drill-col">${esc(project || '')}${noTime ? '' : ` <span class="drill-count">· ${fmtDuration(total)}</span>`}</div></div>
        <button class="drill-close" aria-label="Close" title="Close">✕</button></div>
      <div class="drill-body">${body}</div></aside>`;
  document.body.appendChild(overlay);
  requestAnimationFrame(() => overlay.classList.add('open'));
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closePrevDrill(); });
  overlay.querySelector('.drill-close').addEventListener('click', closePrevDrill);
}

/* ─── Matrix panel ─────────────────────────────────────────── */
function renderMatrix(panel, entries, metric) {
  panel.innerHTML = `<div class="card"><h3>Actual time by person × project</h3><p class="muted" style="margin:-8px 0 14px">Rows = people, columns = projects. Darker = more. Time credited to who logged it.</p>${matrixTable(entries, metric)}</div>
    <div class="card" id="matrix-sheet" style="margin-top:18px"><div class="ov-head"><h3>🔢 Table view <span class="muted">· every logged entry · click a row for the task breakdown</span></h3></div><div id="matrix-sheet-body"></div></div>`;
  // The grid above shows every assigned person; this table lists the actual
  // logged entries, so drop the 0-time presence rows (they'd just be noise) —
  // except under 'none', where there is no logged time and they're all we have.
  renderSheet($('#matrix-sheet-body'), entries.filter((e) => !e.presence));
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
// The records are computed SERVER-SIDE from the throttled disk cache and come
// back in one small payload (per-team aggregates + per-person drill lists), so
// the browser makes NO per-task Asana calls here — which is what used to blow
// past Asana's rate limit (429s). Projects not cached yet are warmed in the
// background on the server; while that happens we re-poll so the table fills in.
let _prevPoll = null;
async function loadPrevRecords(asOf) {
  const asOfMs = asOf != null ? +asOf : +startOfToday();
  const body = $('#prev-body');
  if (_prevPoll) { clearTimeout(_prevPoll); _prevPoll = null; }
  if (!state.workspaceGid) { body.innerHTML = `<div class="banner warn" style="margin:0">Pick a workspace first.</div>`; return; }
  if (!state.prev || state.prev.asOf !== asOfMs) {
    body.innerHTML = `<div class="card"><div class="progress-note"><div class="spinner"></div><span>Loading team work records…</span></div></div>`;
  }
  try {
    const q = `?workspace=${encodeURIComponent(state.workspaceGid)}&asOf=${encodeURIComponent(toDateInput(asOfMs))}`;
    const data = await apiJson('/api/work-records' + q);
    const cov = data.coverage || {};
    state.prev = {
      records: data.records, drill: (data.records && data.records.drill) || {},
      asOf: asOfMs, builtAt: Date.now(),
      coverage: cov, building: !!data.building,
    };
    renderPrev();
    // While the server is still warming projects, refresh so coverage grows.
    if ((data.building || (cov.known && cov.cached < cov.known)) && switchViewName() === 'prev') {
      _prevPoll = setTimeout(() => { if (state.prev && state.prev.asOf === asOfMs) loadPrevRecords(asOfMs); }, 5000);
    }
  } catch (e) {
    body.innerHTML = `<div class="banner error" style="margin:0">Couldn’t load work records: ${esc(e.message)}</div>`;
  }
}
// Which view is currently shown (so the poller stops when you navigate away).
function switchViewName() { const a = document.querySelector('.nav-item.active'); return a ? a.dataset.view : null; }

const PREV_COLS = [
  'Associate', 'Total open tasks as on date (incl. overdue)', 'Overdue tasks as on date',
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
  const sub = m ? `<div class="pr-sub">${esc(m.ec)}${m.lead ? ' · <b>Lead</b>' : ''} · ${esc(m.role)}</div>` : '';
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
   Clicking a cell opens a side panel listing exactly those tasks for that
   person. The per-person lists come from the server alongside the records
   (state.prev.drill), keyed identically to each row, so they always match the
   cell you clicked — and need no extra Asana calls. */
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
    list.forEach((row) => { let x = m.get(row.gid); if (!x) { x = { name: row.name, url: row.permalink_url, project: row.project || '', minutes: 0 }; m.set(row.gid, x); } x.minutes += row.minutes; });
    const rows = [...m.values()].sort((a, b) => b.minutes - a.minutes);
    const total = rows.reduce((s, x) => s + x.minutes, 0);
    return `<table class="data drill-table"><thead><tr><th>Task</th><th>Project</th><th class="num">Time logged</th></tr></thead>
      <tbody>${rows.map((x) => `<tr><td class="wrap">${taskCellLink(x.name, x.url)}</td><td>${esc(x.project) || '—'}</td><td class="num">${fmtDuration(x.minutes)}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td colspan="2">${rows.length} task${rows.length !== 1 ? 's' : ''}</td><td class="num">${fmtDuration(total)}</td></tr></tfoot></table>`;
  }
  const today = new Date(state.prev ? state.prev.asOf : +startOfToday());
  const rows = list.slice().sort((a, b) => {
    const da = parseDate(a.due_at || a.due_on), db = parseDate(b.due_at || b.due_on);
    return (da ? +da : Infinity) - (db ? +db : Infinity);
  });
  const overdueCol = meta.overdue;
  const th = `<th>Task</th><th>Project</th><th>Due date</th>${overdueCol ? '<th class="num">Days overdue</th>' : '<th>Status</th>'}<th class="num">Actual time</th>`;
  const bodyRows = rows.map((t) => {
    const due = parseDate(t.due_at || t.due_on);
    const dcell = overdueCol
      ? `<td class="num"><span style="color:var(--danger);font-weight:700">${due ? Math.max(0, Math.floor((+today - +due) / DAY)) : '—'}</span></td>`
      : `<td>${statusWord({ completed: t.completed, overdue: !t.completed && due && due < today })}</td>`;
    return `<tr><td class="wrap">${taskCellLink(t.name, t.permalink_url)}</td><td>${esc(t.project) || '—'}</td><td>${due ? fmtDate(due) : '—'}</td>${dcell}<td class="num">${t.actual_time_minutes ? fmtDuration(t.actual_time_minutes) : '—'}</td></tr>`;
  }).join('');
  return `<table class="data drill-table"><thead><tr>${th}</tr></thead><tbody>${bodyRows}</tbody></table>`;
}
function openPrevDrill(key, bucket, pname) {
  if (!key || !bucket) return;
  const d = (state.prev && state.prev.drill && state.prev.drill[key]) || { assigned: [], overdue: [], prev: [], d7: [], d30: [] };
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
  // Records (and drill data) are computed server-side and arrive ready to use.
  const res = state.prev.records;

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

  const teamOpts = ['all', ...res.teams.map((t) => t.key)]
    .map((k) => { const lbl = k === 'all' ? 'All teams' : (Roster.teamByKey(k) || {}).label || k; return `<option value="${esc(k)}">${esc(lbl)}</option>`; }).join('');

  const head = '<thead><tr>' + PREV_COLS.map((c, i) => `<th${i === 0 ? ' class="pr-firstcol"' : ' class="num"'}>${esc(c)}</th>`).join('') + '</tr></thead>';
  const asOf = fmtDate(state.prev.asOf);
  const prevLabel = new Date(res.prevDay.dateMs).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const cov = state.prev.coverage || {};
  const covNote = (cov.known && cov.cached < cov.known)
    ? ` · <b>warming cache ${cov.cached}/${cov.known} projects…</b>`
    : (state.prev.building ? ' · refreshing…' : '');
  const isToday = state.prev.asOf === +startOfToday();
  const asOfInputVal = toDateInput(state.prev.asOf);
  const todayInputVal = toDateInput(+startOfToday());

  // Preserve scroll across re-renders. The warming-cache poller re-renders this
  // table every few seconds; without this the page (and the table's own
  // horizontal scroll) jumped back to the top each time.
  const _scrollY = window.scrollY;
  const _oldWrap = body.querySelector('.pr-wrap');
  const _wrapScroll = _oldWrap ? { top: _oldWrap.scrollTop, left: _oldWrap.scrollLeft } : null;

  body.innerHTML = `
    <div class="card pr-card">
      <div class="ov-head pr-head">
        <div class="pr-title">
          <h3>Team-wise work records</h3>
          <span class="pr-asof">as of ${esc(asOf)} · prev. day ${esc(prevLabel)}${covNote}${isToday ? '' : ' · <b>viewing a past date</b>'}</span>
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
      <div class="table-wrap pr-wrap"><table class="data pr-table">${head}${res.teams.map(sectionFor).join('')}</table></div>
    </div>`;

  $('#prev-team').value = res.teams.some((t) => t.key === state.prevFilter.team) ? state.prevFilter.team : 'all';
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

  // Restore the scroll positions captured before the rebuild (done last, after
  // row filtering, so the heights are final).
  const newWrap = body.querySelector('.pr-wrap');
  if (newWrap && _wrapScroll) { newWrap.scrollTop = _wrapScroll.top; newWrap.scrollLeft = _wrapScroll.left; }
  if (_scrollY) window.scrollTo(0, _scrollY);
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
  $('#view-prev').hidden = name !== 'prev';
  $('#view-settings').hidden = name !== 'settings';
  if (name !== 'prev' && _prevPoll) { clearTimeout(_prevPoll); _prevPoll = null; } // stop the warm-cache poller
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
  // Rebuild the menu as it opens so the currently-picked items float to the top
  // (easy to un-tick / re-tick), then toggle it into view.
  $('#proj-btn').addEventListener('click', (e) => { e.stopPropagation(); if ($('#proj-menu').hidden) buildProjectMenu(); toggleMenu('#proj-menu'); });
  $('#emp-btn').addEventListener('click', (e) => { e.stopPropagation(); if ($('#emp-menu').hidden) buildEmployeeMenu(); toggleMenu('#emp-menu'); });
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
  const teamSel = $('#team-select'); if (teamSel) teamSel.addEventListener('change', () => { if (state.report) updatePanels(); });
}

boot();
