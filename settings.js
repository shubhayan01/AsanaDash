/**
 * Asana Dash — persisted runtime settings (currently: the automated
 * manager email).
 *
 * Why this exists: the SMTP connection, the send schedule, and WHO each
 * team's report goes to (manager = "To", plus any "Cc") used to live only
 * in environment variables, so changing a recipient meant a redeploy. This
 * module stores those choices in a small JSON file so they can be edited
 * live from the Settings screen and survive restarts.
 *
 * Precedence: a saved value in the file wins; anything not saved falls back
 * to the matching environment variable (so an existing env-only setup keeps
 * working with nothing to migrate). The SMTP password is stored but NEVER
 * returned to the browser — see publicView().
 *
 * Storage: process.env.SETTINGS_FILE, else ./data/settings.json. Keep it OFF
 * the Asana cache directory on purpose — the developer "purge cache" wipes
 * that whole tree, and settings must outlive a cache rebuild. Point
 * SETTINGS_FILE at your persistent volume to keep settings across redeploys.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const Roster = require('./public/js/roster.js');

const FILE = (process.env.SETTINGS_FILE || path.join(__dirname, 'data', 'settings.json')).trim();

function envBool(v, dflt) {
  if (v == null || v === '') return dflt;
  return String(v).toLowerCase() === 'true';
}

// The baseline, built fresh from the environment + the team roster. Anything
// the user has saved is layered on top of this.
function envDefaults() {
  const teams = {};
  Roster.TEAMS.forEach((t) => {
    teams[t.key] = { enabled: true, to: t.managerEmail || '', cc: '' };
  });
  return {
    mail: {
      enabled: envBool(process.env.MAIL_ENABLED, true),
      schedule: process.env.MAIL_CRON || '30 9 * * *',
      dashboardUrl: process.env.APP_URL || process.env.PUBLIC_URL || '',
      testTo: (process.env.MAIL_TEST_TO || '').trim(),
      globalCc: (process.env.MAIL_CC || '').trim(),
      teams,
      smtp: {
        host: process.env.SMTP_HOST || '',
        port: +(process.env.SMTP_PORT || 587) || 587,
        secure: envBool(process.env.SMTP_SECURE, false),
        user: process.env.SMTP_USER || '',
        pass: process.env.SMTP_PASS || '',
        from: process.env.SMTP_FROM || '',
      },
    },
  };
}

// Deep-merge plain objects (arrays/scalars replace). Used to layer the saved
// file over the env defaults.
function merge(base, over) {
  if (over == null) return base;
  if (typeof base !== 'object' || typeof over !== 'object' || Array.isArray(base) || Array.isArray(over)) return over;
  const out = { ...base };
  for (const k of Object.keys(over)) out[k] = merge(base[k], over[k]);
  return out;
}

let _saved = null; // the parsed file contents (what the user explicitly set)
function readFile() {
  if (_saved) return _saved;
  try { _saved = JSON.parse(fs.readFileSync(FILE, 'utf8')); }
  catch { _saved = {}; }
  return _saved;
}

// The effective settings: env defaults with the saved file layered on top.
// Always ensures every roster team has an entry (new teams inherit defaults).
function load() {
  const defaults = envDefaults();
  const eff = merge(defaults, readFile());
  eff.mail = eff.mail || {};
  eff.mail.teams = eff.mail.teams || {};
  Roster.TEAMS.forEach((t) => {
    const d = defaults.mail.teams[t.key];
    eff.mail.teams[t.key] = merge(d, eff.mail.teams[t.key] || {});
    // A blank "To" always falls back to the roster's manager email.
    if (!eff.mail.teams[t.key].to) eff.mail.teams[t.key].to = t.managerEmail || '';
  });
  return eff;
}

// Persist a partial update. The SMTP password is special: an empty incoming
// password means "leave what's stored unchanged" (so the browser, which never
// receives the real password, can re-save the form without wiping it).
function save(patch) {
  const current = readFile();
  const incomingPass = patch && patch.mail && patch.mail.smtp ? patch.mail.smtp.pass : undefined;
  const next = merge(current, patch || {});
  if ((incomingPass === '' || incomingPass == null) && next.mail && next.mail.smtp) {
    // keep the previously stored password (or the env one if none stored)
    const prior = (current.mail && current.mail.smtp && current.mail.smtp.pass);
    if (prior) next.mail.smtp.pass = prior;
    else delete next.mail.smtp.pass; // nothing stored → fall back to env
  }
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, FILE);
  _saved = next;
  return load();
}

// A browser-safe view: the SMTP password is replaced by a boolean so the key
// never leaves the server. Includes the roster team labels/managers so the UI
// can render each team's row with its manager pre-filled.
function publicView() {
  const s = load();
  const smtp = { ...s.mail.smtp };
  const passSet = !!smtp.pass;
  delete smtp.pass;
  return {
    mail: { ...s.mail, smtp: { ...smtp, passSet } },
    teams: Roster.TEAMS.map((t) => ({ key: t.key, label: t.label, managerName: t.managerName || '', managerEmail: t.managerEmail || '', rollup: !!t.rollup })),
    file: FILE,
  };
}

module.exports = { load, save, publicView, FILE };
