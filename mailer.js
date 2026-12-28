/**
 * Asana Dash — scheduled manager email.
 *
 * Emails each team's manager their OWN team's work records (total & overdue
 * tasks till date + tracked-time utilisation for the previous working day /
 * last 7 / last 30 days). Leadership gets the whole-company roll-up.
 *
 * Data comes from snapshot.computeWorkRecords() (the same roster engine the
 * Previous Work Records tab uses), so the email and the dashboard always agree.
 * Sending is via SMTP (nodemailer) so it works unattended on the server.
 *
 * Who receives what is read LIVE from settings.js on every send, so edits made
 * on the Settings screen take effect without a restart:
 *   • mail.smtp            — host / port / secure / user / pass / from
 *   • mail.enabled         — master on/off
 *   • mail.dashboardUrl    — the "Open Asana Dash" button target in the email
 *   • mail.globalCc        — Cc added to every team email
 *   • mail.teams[key]      — { enabled, to (manager), cc } per team
 *   • mail.testTo          — where a manual TEST send is routed instead
 */

'use strict';

const nodemailer = require('nodemailer');
const Roster = require('./public/js/roster.js');

// `getSettings` returns the effective settings object (settings.js `load`).
// A plain object may also be passed (handy for tests).
function createMailer(deps = {}) {
  const getSettings = typeof deps.getSettings === 'function'
    ? deps.getSettings
    : () => (deps.settings || { mail: {} });

  const mailCfg = () => (getSettings().mail || {});
  const smtpCfg = () => (mailCfg().smtp || {});

  function configured() {
    const m = mailCfg(), s = smtpCfg();
    return !!(m.enabled !== false && s.host && s.user && s.pass);
  }
  function transportFor(s) {
    const port = +(s.port || 587) || 587;
    const secure = s.secure === true || port === 465;
    return nodemailer.createTransport({ host: s.host, port, secure, auth: { user: s.user, pass: s.pass } });
  }

  /* ─── HTML building ─────────────────────────────────────────── */
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const utilColor = (p) => p >= 90 ? '#16a34a' : p >= 60 ? '#d97706' : '#dc2626';

  function utilTd(min, cap) {
    const p = Roster.utilPct(min, cap);
    return `<td align="right" style="padding:7px 10px;border-bottom:1px solid #eee;color:${utilColor(p)};font-weight:600">${p}%</td>`;
  }
  function memberRow(r, i) {
    const m = r.member;
    const name = esc(r.name) + (m && m.lead ? ' <span style="color:#6d5efc;font-weight:600">(Lead)</span>' : '');
    const sub = m ? `<div style="font-size:11px;color:#888">${esc(m.ec)} · ${esc(m.role)}</div>` : `<div style="font-size:11px;color:#888">Not in roster</div>`;
    const bg = i % 2 ? '#fafafa' : '#ffffff';
    const overdue = r.overdue ? `<span style="color:#dc2626;font-weight:700">${r.overdue}</span>` : '0';
    return `<tr style="background:${bg}">
      <td style="padding:7px 10px;border-bottom:1px solid #eee">${name}${sub}</td>
      <td align="right" style="padding:7px 10px;border-bottom:1px solid #eee">${r.totalTasks || 0}</td>
      <td align="right" style="padding:7px 10px;border-bottom:1px solid #eee">${overdue}</td>
      <td align="right" style="padding:7px 10px;border-bottom:1px solid #eee">${Roster.hrs(r.prevMin)}</td>${utilTd(r.prevMin, Roster.CAP_DAY)}
      <td align="right" style="padding:7px 10px;border-bottom:1px solid #eee">${Roster.hrs(r.min7)}</td>${utilTd(r.min7, Roster.CAP_7)}
      <td align="right" style="padding:7px 10px;border-bottom:1px solid #eee">${Roster.hrs(r.min30)}</td>${utilTd(r.min30, Roster.CAP_30)}
    </tr>`;
  }
  function teamTable(team) {
    const cols = ['Associate', 'Total open task as on date', 'Over due task as on date', 'Actual hrs prev. wd', `Util /${Roster.CAP_DAY}h`, 'Actual hrs last 7 wd', `Util /${Roster.CAP_7}h`, 'Actual hrs last 30 wd', `Util /${Roster.CAP_30}h`];
    const header = cols.map((c, i) => `<th align="${i ? 'right' : 'left'}" style="padding:8px 10px;background:#f3f2fb;border-bottom:2px solid #ddd;font-size:12px;color:#555">${esc(c)}</th>`).join('');
    const t = team.totals;
    const totalRow = `<tr style="background:#f3f2fb;font-weight:700">
      <td style="padding:8px 10px;border-top:2px solid #ddd">Team total · ${t.members} people</td>
      <td align="right" style="padding:8px 10px;border-top:2px solid #ddd">${t.totalTasks}</td>
      <td align="right" style="padding:8px 10px;border-top:2px solid #ddd">${t.overdue}</td>
      <td align="right" style="padding:8px 10px;border-top:2px solid #ddd">${Roster.hrs(t.prevMin)}</td><td></td>
      <td align="right" style="padding:8px 10px;border-top:2px solid #ddd">${Roster.hrs(t.min7)}</td><td></td>
      <td align="right" style="padding:8px 10px;border-top:2px solid #ddd">${Roster.hrs(t.min30)}</td><td></td>
    </tr>`;
    return `<h2 style="font-size:16px;margin:22px 0 8px">${esc(team.label)}${team.managerName ? ` <span style="font-weight:400;color:#888;font-size:13px">· lead: ${esc(team.managerName)}</span>` : ''}</h2>
      <table cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;font-size:13px;border:1px solid #eee">
        <thead><tr>${header}</tr></thead>
        <tbody>${team.members.map(memberRow).join('')}${totalRow}</tbody>
      </table>`;
  }

  // A tappable button that opens the dashboard. Rendered as a bulletproof
  // table so it survives Outlook/Gmail; falls back to a plain link if no URL
  // is configured.
  function ctaButton(url) {
    if (!url) return '';
    const u = esc(url);
    return `<table cellspacing="0" cellpadding="0" style="margin:18px 0 4px"><tr>
      <td style="border-radius:8px;background:#6d5efc">
        <a href="${u}" target="_blank" style="display:inline-block;padding:11px 22px;font-family:Inter,Arial,sans-serif;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px">Open Asana Dash →</a>
      </td></tr></table>`;
  }

  function wrap(title, intro, bodyHtml, asOfLabel, dashboardUrl) {
    const brandLink = dashboardUrl ? `<a href="${esc(dashboardUrl)}" target="_blank" style="color:#ffffff;text-decoration:none">Asana<b>Dash</b></a>` : 'Asana<b>Dash</b>';
    return `<div style="background:#f4f4f8;padding:22px 0;font-family:Inter,Arial,sans-serif">
      <div style="max-width:880px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #eceaf6">
        <div style="background:#1b1830;padding:16px 26px;color:#ffffff;font-size:15px;font-weight:700;letter-spacing:.2px">${brandLink}</div>
        <div style="padding:22px 26px 28px;color:#1a1a1a">
          <h1 style="font-size:20px;margin:0 0 4px">${esc(title)}</h1>
          <p style="color:#777;margin:0 0 2px;font-size:13px">${esc(asOfLabel)}</p>
          <p style="color:#555;font-size:13px;margin:10px 0 0">${intro}</p>
          ${ctaButton(dashboardUrl)}
          ${bodyHtml}
          <p style="color:#999;font-size:11px;margin-top:26px;border-top:1px solid #eee;padding-top:10px">
            Total open task &amp; over due are counted as on the date (open tasks only). Hours = tracked time credited to whoever logged it in Asana.
            Utilisation vs capacity: ${Roster.CAP_DAY}h/day · ${Roster.CAP_7}h/7 days · ${Roster.CAP_30}h/30 days. Sent automatically by Asana Dash.</p>
        </div>
      </div>
    </div>`;
  }

  const dateLabel = () => `As of ${new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}`;

  /* ─── Build one manager's message ──────────────────────────── */
  // A regular manager gets ONLY their own team. Leadership (rollup) gets every
  // team plus any unmatched "others".
  function messageForTeam(team, records, dashboardUrl) {
    const asOf = dateLabel();
    if (team.rollup) {
      const bodyTeams = records.teams.map(teamTable).join('');
      const others = records.others.length
        ? `<h2 style="font-size:16px;margin:22px 0 8px">${esc(Roster.OTHERS_TEAM)}</h2>
           <table cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;font-size:13px;border:1px solid #eee"><tbody>${records.others.map(memberRow).join('')}</tbody></table>`
        : '';
      return {
        subject: `Company work records (all teams) — ${new Date().toLocaleDateString('en-IN')}`,
        html: wrap('Company work records — all teams', 'Full roll-up across every team.', bodyTeams + others, asOf, dashboardUrl),
      };
    }
    const found = records.teams.find((t) => t.key === team.key);
    if (!found) return null;
    return {
      subject: `${team.label} — work records ${new Date().toLocaleDateString('en-IN')}`,
      html: wrap(`${team.label} — work records`, `Hi ${esc((team.managerName || '').split(' ')[0] || 'there')}, here is your team's latest snapshot.`, teamTable(found), asOf, dashboardUrl),
    };
  }

  /* ─── Send to all managers ───────────────────────────────────
   * onlyTeam : restrict to a single team key.
   * test     : route EVERYTHING to mail.testTo (and prefix [TEST]); used by
   *            the "Send test" button so real managers aren't mailed. */
  async function sendTeamReports(records, { onlyTeam, test } = {}) {
    const m = mailCfg(), s = smtpCfg();
    if (m.enabled === false) return { sent: 0, skipped: 'Email is turned off in Settings.', results: [] };
    if (!(s.host && s.user && s.pass)) return { sent: 0, skipped: 'SMTP not configured — fill it in under Settings.', results: [] };
    const testTo = (m.testTo || '').trim();
    if (test && !testTo) return { sent: 0, skipped: 'No test recipient set — add one under Settings.', results: [] };

    const transport = transportFor(s);
    const from = s.from || s.user;
    const teamsCfg = m.teams || {};
    const globalCc = (m.globalCc || '').trim();
    const results = [];
    let sent = 0;

    for (const team of Roster.TEAMS) {
      if (onlyTeam && team.key !== onlyTeam) continue;
      const cfg = teamsCfg[team.key] || {};
      if (!test && cfg.enabled === false) { results.push({ team: team.key, ok: false, error: 'disabled in settings' }); continue; }

      const to = test ? testTo : (cfg.to || team.managerEmail || '');
      const cc = test ? '' : [cfg.cc, globalCc].map((x) => (x || '').trim()).filter(Boolean).join(',');
      if (!to) { results.push({ team: team.key, ok: false, error: 'no recipient (To) set' }); continue; }

      const msg = messageForTeam(team, records, m.dashboardUrl);
      if (!msg) { results.push({ team: team.key, ok: false, error: 'no data for team' }); continue; }
      try {
        const info = await transport.sendMail({
          from, to, cc: cc || undefined,
          subject: (test ? '[TEST] ' : '') + msg.subject,
          html: msg.html,
        });
        sent++;
        results.push({ team: team.key, ok: true, to, cc: cc || undefined, id: info.messageId });
      } catch (e) {
        results.push({ team: team.key, ok: false, to, error: String(e && e.message || e) });
      }
    }
    return { sent, testMode: !!test, results };
  }

  async function verify() {
    const s = smtpCfg();
    if (!(s.host && s.user && s.pass)) return { ok: false, error: 'SMTP not configured' };
    try { await transportFor(s).verify(); return { ok: true }; }
    catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  }

  return { configured, sendTeamReports, verify, messageForTeam };
}

module.exports = { createMailer };
