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
 * Config (all via env — nothing is sent unless SMTP is configured):
 *   SMTP_HOST, SMTP_PORT (default 587), SMTP_SECURE ("true" for 465),
 *   SMTP_USER, SMTP_PASS, SMTP_FROM (defaults to SMTP_USER),
 *   MAIL_ENABLED ("false" to disable even when SMTP is set),
 *   MAIL_TEST_TO (if set, ALL team emails go here instead of the managers —
 *                 use this to verify before going live),
 *   MAIL_CC (optional, added as Cc to every team email).
 */

'use strict';

const nodemailer = require('nodemailer');
const Roster = require('./public/js/roster.js');

function createMailer(opts = {}) {
  const host = opts.host || process.env.SMTP_HOST || '';
  const port = +(opts.port || process.env.SMTP_PORT || 587);
  const secure = String(opts.secure != null ? opts.secure : process.env.SMTP_SECURE).toLowerCase() === 'true' || port === 465;
  const user = opts.user || process.env.SMTP_USER || '';
  const pass = opts.pass || process.env.SMTP_PASS || '';
  const from = opts.from || process.env.SMTP_FROM || user;
  const testTo = (opts.testTo || process.env.MAIL_TEST_TO || '').trim();
  const cc = (opts.cc || process.env.MAIL_CC || '').trim();
  const enabled = String(process.env.MAIL_ENABLED || 'true').toLowerCase() !== 'false' && !!host && !!user && !!pass;

  let transport = null;
  if (enabled) {
    transport = nodemailer.createTransport({ host, port, secure, auth: { user, pass } });
  }

  function configured() { return enabled; }

  /* ─── HTML building ─────────────────────────────────────────── */
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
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
    const cols = ['Associate', 'Total tasks', 'Overdue', 'Hrs prev-day', 'Util /9h', 'Hrs 7d', 'Util /44h', 'Hrs 30d', 'Util /190h'];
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
  function wrap(title, intro, bodyHtml, asOfLabel) {
    return `<div style="font-family:Inter,Arial,sans-serif;color:#1a1a1a;max-width:860px;margin:0 auto;padding:4px">
      <h1 style="font-size:20px;margin:0 0 4px">${esc(title)}</h1>
      <p style="color:#777;margin:0 0 2px;font-size:13px">${esc(asOfLabel)}</p>
      <p style="color:#555;font-size:13px;margin:10px 0 0">${intro}</p>
      ${bodyHtml}
      <p style="color:#999;font-size:11px;margin-top:26px;border-top:1px solid #eee;padding-top:10px">
        Total tasks &amp; overdue are counted till date (all tasks since Jan 2026). Hours = tracked time credited to whoever logged it in Asana.
        Utilisation vs capacity: 9h/day · 44h/7 days · 190h/30 days. Sent automatically by Asana Dash.</p>
    </div>`;
  }

  const dateLabel = () => `As of ${new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}`;

  /* ─── Build one manager's message ──────────────────────────── */
  // A regular manager gets ONLY their own team. Leadership (rollup) gets every
  // team plus any unmatched "others".
  function messageForTeam(team, records) {
    const asOf = dateLabel();
    if (team.rollup) {
      const bodyTeams = records.teams.map(teamTable).join('');
      const others = records.others.length
        ? `<h2 style="font-size:16px;margin:22px 0 8px">${esc(Roster.OTHERS_TEAM)}</h2>
           <table cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;font-size:13px;border:1px solid #eee"><tbody>${records.others.map(memberRow).join('')}</tbody></table>`
        : '';
      return {
        subject: `Company work records (all teams) — ${new Date().toLocaleDateString('en-IN')}`,
        html: wrap('Company work records — all teams', 'Full roll-up across every team.', bodyTeams + others, asOf),
      };
    }
    const found = records.teams.find((t) => t.key === team.key);
    if (!found) return null;
    return {
      subject: `${team.label} — work records ${new Date().toLocaleDateString('en-IN')}`,
      html: wrap(`${team.label} — work records`, `Hi ${esc((team.managerName || '').split(' ')[0] || 'there')}, here is your team's latest snapshot.`, teamTable(found), asOf),
    };
  }

  /* ─── Send to all managers ─────────────────────────────────── */
  async function sendTeamReports(records, { onlyTeam } = {}) {
    if (!enabled) return { sent: 0, skipped: 'SMTP not configured (set SMTP_HOST/USER/PASS)', results: [] };
    const results = [];
    let sent = 0;
    for (const team of Roster.TEAMS) {
      if (onlyTeam && team.key !== onlyTeam) continue;
      const to = testTo || team.managerEmail;
      if (!to) { results.push({ team: team.key, ok: false, error: 'no manager email' }); continue; }
      const msg = messageForTeam(team, records);
      if (!msg) { results.push({ team: team.key, ok: false, error: 'no data for team' }); continue; }
      try {
        const info = await transport.sendMail({
          from, to, cc: cc || undefined,
          subject: (testTo ? '[TEST] ' : '') + msg.subject,
          html: msg.html,
        });
        sent++;
        results.push({ team: team.key, ok: true, to, id: info.messageId });
      } catch (e) {
        results.push({ team: team.key, ok: false, to, error: String(e && e.message || e) });
      }
    }
    return { sent, testMode: !!testTo, results };
  }

  async function verify() {
    if (!enabled) return { ok: false, error: 'SMTP not configured' };
    try { await transport.verify(); return { ok: true }; }
    catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  }

  return { configured, sendTeamReports, verify, messageForTeam };
}

module.exports = { createMailer };
