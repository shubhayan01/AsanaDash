/* ═══════════════════════════════════════════════════════════
   Shared roster + team work-records engine.

   Loaded BOTH in the browser (as window.Roster, via <script>) AND in
   Node (require('./public/js/roster.js')) so the Previous Work Records
   tab and the scheduled manager email compute IDENTICAL numbers.

   • People are matched to the roster by Asana EMAIL and GID first, then
     by name as a fallback. Many people have more than one Asana account
     (a @justwords.in one and a personal Gmail, and some accounts show up
     as an email string instead of a name) — matching on any known email
     or gid is what makes the data come out right.
   • "Total open task" and "Overdue" are counted AS ON the as-of date:
     only tasks still open then (callers pass tasks whose completed flag
     already reflects the date), overdue being the past-due open subset.
     Tracked hours are split into the previous working day, the last 7
     days and the last 30 days.
   ═══════════════════════════════════════════════════════════ */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Roster = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DAY = 86400000;

  // Capacity denominators for the utilisation columns (hours).
  // A working day is 8 productive hours; the 7- / 30-day caps are the
  // business-day rollups used across the dashboard and the manager email.
  const CAP_DAY = 8, CAP_7 = 45, CAP_30 = 190;

  // Teams, in display order. `managerEmail` is who receives that team's
  // scheduled report. Leadership gets the whole-company roll-up.
  const TEAMS = [
    { key: 'leadership', label: 'Leadership',          managerName: 'Payel Mukherjee',  managerEmail: 'payel@justwords.in',          rollup: true },
    { key: 'content',    label: 'Content Team',        managerName: 'Nikita Gupta',     managerEmail: 'nikita.gupta@justwords.in' },
    { key: 'digital',    label: 'Digital Team',        managerName: 'Saurav Jha',       managerEmail: 'saurav.jha@justwords.in' },
    { key: 'smm',        label: 'SMM Team',            managerName: 'Paarth Sharma',    managerEmail: 'parth.sharma@justwords.in' },
    { key: 'hr',         label: 'HR Team',             managerName: 'Rushika Papreja',  managerEmail: 'rushika.hr@justwords.in' },
    { key: 'bd',         label: 'BD Team',             managerName: 'Princy Jain',      managerEmail: 'princy.jain@justwords.in' },
    { key: 'admin',      label: 'Admin Team',          managerName: 'Amlan Mukherjee',  managerEmail: 'amlan@justwords.in' },
  ];
  const OTHERS_TEAM = '— Not in the team roster';

  // E-code · name · role · team · all known Asana emails · all known Asana gids.
  // `aliases` lists other spellings Asana has shown. `lead:true` marks the
  // person who heads that team. Emails/gids verified live against Asana.
  const TEAM_ROSTER = [
    // Leadership
    { ec: 'JW101', name: 'Payel Mukherjee', role: 'CEO & Founder', team: 'leadership', lead: true, emails: ['payel@justwords.in', 'payel@justwordstrainings.com'], gids: ['494509542874216', '1210914923332780'] },

    // Content — Nikita Gupta
    { ec: 'JW154', name: 'Nikita Gupta', role: 'Sr. Manager - Content', team: 'content', lead: true, emails: ['nikita.gupta@justwords.in'], gids: ['1207745180760115'] },
    { ec: 'JW113', name: 'Rishabh Sinha', role: 'Sr Content Specialist - BFSI', team: 'content', emails: ['rishabh.sinha@justwords.in'], gids: [] },
    { ec: 'JW185', name: 'Qayoom Shiekh', role: 'Sr. Content Editor', team: 'content', emails: [], gids: [], aliases: ['Abdul Qayyum', 'Qayyum', 'Abdul Qayoom'] },
    { ec: 'JW187', name: 'Shyla Sharma', role: 'Sr. Content Editor', team: 'content', emails: ['shyla.sharma@justwords.in'], gids: ['1208684228075370'] },
    { ec: 'JW195', name: 'Abhijeet Pratap', role: 'Content Associate', team: 'content', emails: ['omegamind01@gmail.com', 'abhijeet.pratap@justwords.in'], gids: ['1208735902972837'] },
    { ec: 'JW209', name: 'Ankita Joshi', role: 'Content Editor', team: 'content', emails: ['ankitaajoshi05@gmail.com'], gids: ['1208973297185286'], aliases: ['Ankita Awasthi'] },
    { ec: 'JW211', name: 'Darshita Daga', role: 'Content Editor', team: 'content', emails: ['darshitadaga29@gmail.com', 'darshita.daga@justwords.in'], gids: ['1209908407501648'] },
    { ec: 'JW214', name: 'Suryansh Gupta', role: 'Content Specialist - BFSI', team: 'content', emails: ['suryanshgofficial@gmail.com', 'suryansh.gupta@justwords.in'], gids: ['1210122722538595', '1210193669380093'] },
    { ec: 'JW216', name: 'Abhinav Pandey', role: 'Project Coordinator - Content & Digital', team: 'content', emails: ['pandeyabhii320@gmail.com', 'abhinav.pandey@justwords.in'], gids: ['1210437047403013', '1210532541497738'] },
    { ec: 'JW222', name: 'Suhani Bishnoi', role: 'Content Editor', team: 'content', emails: ['suhanibishnoi03@gmail.com', 'suhani.bishnoi@justwords.in'], gids: ['1211298962424089', '1211313494065407'], aliases: ['Suhani Bushnoi'] },
    { ec: 'JW230', name: 'Jahanvi Bakshi', role: 'Content Writer', team: 'content', emails: ['jahanvibakshi73@gmail.com', 'jahanvi.bakshi@justwords.in'], gids: ['1211738469453298', '1211857296360960'] },
    { ec: 'JW233', name: 'Duttatreya Dalai', role: 'Content Marketer', team: 'content', emails: ['duttatreyadalai1999@gmail.com', 'duttatreya.dalai@justwords.in'], gids: ['1211966875458271', '1212302965142700'], aliases: ['Duttatreya', 'Dattatreya Dalai'] },
    { ec: 'JW258', name: 'Gusheen Kaur', role: 'Content Associate', team: 'content', emails: ['gursheenkaur3711@gmail.com', 'gursheen.kaur@justwords.in'], gids: ['1217100636241307', '1217569456180061'], aliases: ['Gursheen Kaur', 'Gursheen'] },

    // Digital — Saurav Jha
    { ec: 'JW249', name: 'Saurav Jha', role: 'GM – Digital Operations & Business Growth', team: 'digital', lead: true, emails: ['saurav.jha@justwords.in'], gids: ['1215279479320758'] },
    { ec: 'JW168', name: 'Meenaxi Badola', role: 'Team Lead - Web Development', team: 'digital', emails: ['meenaxi.badola@justwords.in'], gids: ['1208516371761357'] },
    { ec: 'JW200', name: 'Sneha Singh', role: 'Sr. SEO Executive', team: 'digital', emails: ['sneha.singh@justwords.in'], gids: ['1209096356112359'] },
    { ec: 'JW210', name: 'Anurag Tomer', role: 'Social Media Manager', team: 'smm', emails: ['anurag.tomer@justwords.in'], gids: ['1209578773473929'] },
    { ec: 'JW236', name: 'Anjali Singh', role: 'Social Media Executive', team: 'smm', emails: ['anjali.singh@justwords.in'], gids: ['1212864922939458'] },
    { ec: 'JW239', name: 'Rutba Khan', role: 'Social Media Specialist', team: 'smm', emails: ['rutba.khan@justwords.in'], gids: ['1214072507722149'] },
    { ec: 'JW256', name: 'Akhil Kumar', role: 'Senior Web Developer', team: 'digital', emails: ['akhil.kumar@justwords.in'], gids: ['1216554122595657'] },
    { ec: 'JW260', name: 'Anjali Sharma', role: 'Quality Analyst Intern', team: 'digital', emails: ['anjali.sharma@justwordstrainings.com', 'anjali.sharma@justwords.in'], gids: ['1218081165390881'] },
    { ec: 'JW263', name: 'Bhavesh Parihar', role: 'Project Manager - Digital Marketing', team: 'digital', emails: [], gids: [] },
    { ec: 'JW265', name: 'Bablu Pal', role: 'Web Developer', team: 'digital', emails: ['bablu.pal@justwords.in'], gids: ['1220374473057044'] },
    { ec: 'JW268', name: 'Neha Thakur', role: 'Performance Marketing Manager', team: 'digital', emails: ['neha.thakur@justwords.in'], gids: ['1220930413788829'] },
    { ec: 'JW240', name: 'Shubhayan Banerjee', role: 'AI Automation Specialist', team: 'digital', emails: ['shubhayan.banerjee@justwordstrainings.com', 'shubhayan.banerjee@justwords.ca', 'shubhayan.work@gmail.com'], gids: ['1216551524790557', '1213611619412049', '1213608386468739'] },

    // Web Dev / SEO / Performance Marketing (Abhishek Chauhan + team) — merged into Digital under Saurav
    { ec: 'JW267', name: 'Abhishek Chauhan', role: 'AGM - Digital Marketing', team: 'digital', emails: ['abhishek.chauhan@justwords.in'], gids: ['1202507697045953'] },
    { ec: 'JW142', name: 'Nitesh Shekhawat', role: 'SEO Executive', team: 'digital', emails: ['nitesh.shekhawat@justwords.in'], gids: ['1208446898405587'] },
    { ec: 'JW155', name: 'Rajeev Kumar', role: 'SEO Executive & Guestblogger', team: 'digital', emails: ['krajeev1976@gmail.com', 'rajeev.kumar@justwords.in'], gids: ['1214124095115524', '1208605483726210'] },
    { ec: 'JW194', name: 'Nutan Chaba', role: 'Sr. SEO Executive', team: 'digital', emails: ['nutan.chaba@justwords.in'], gids: ['1208627268221491'] },
    { ec: 'JW232', name: 'Himanshu Kabdwal', role: 'SEO Executive', team: 'digital', emails: ['himanshu.kabdwal@justwords.in'], gids: ['1212157852139710'] },
    { ec: 'JW237', name: 'Krishan Kumar', role: 'Sr. SEO Specialist', team: 'digital', emails: ['krishan.kumar@justwords.in'], gids: ['1213486317833951'] },
    { ec: 'JW264', name: 'Suraj Purohit', role: 'Sr. Digital Marketing Specialist', team: 'digital', emails: ['suraj.purohit@justwords.in'], gids: ['1219805967813270'] },
    { ec: 'JW266', name: 'Prince Verma', role: 'Sr. Digital Marketing Specialist', team: 'digital', emails: ['prince.verma@justwords.in'], gids: ['1220600732837718'] },
    { ec: 'JW167', name: 'Bhawna Verma', role: 'Key Account Manager - Digital', team: 'digital', emails: ['bhawna.verma@justwords.in'], gids: ['1208517993450232'] },
    { ec: 'JW198', name: 'Samarpan Masih', role: 'Junior SEO Executive', team: 'digital', emails: ['samarpan.masih@justwords.in'], gids: ['1208834705531550'] },
    { ec: 'JW231', name: 'Nirankar Chauhan', role: 'Sr. SEO Executive', team: 'digital', emails: ['nirankar.chauhan@justwords.in'], gids: ['1212011010043441'] },
    { ec: 'JW254', name: 'Monika Yadav', role: 'SEO Trainee', team: 'digital', emails: ['monika.yadav@justwords.in'], gids: ['1216614583765585'] },

    // SMM — Paarth Sharma
    { ec: 'JW183', name: 'Paarth Sharma', role: 'Team Lead - Design', team: 'smm', lead: true, emails: ['parth.sharma@justwords.in'], gids: ['1208704860863879'], aliases: ['Parth Sharma'] },
    { ec: 'JW238', name: 'Jahanvi Raj', role: 'Graphic Design Intern', team: 'smm', emails: ['jahanvi.raj@justwords.in'], gids: ['1214145715437936'] },
    { ec: 'JW253', name: 'Vipin Kumar', role: 'Graphic Designer', team: 'smm', emails: ['roshankumar.88j@gmail.com', 'vipin.kumar@justwords.in'], gids: ['1216255202942735', '1216512008561772'] },

    // HR — Rushika Papreja
    { ec: 'JW123', name: 'Rushika Papreja', role: 'Manager - HR & Admin', team: 'hr', lead: true, emails: ['rushika.hr@justwords.in', 'rushika.kumari@justwords.in', 'rushikapapreja27@gmail.com'], gids: ['1202504635577526', '1208787538942945', '1211041873142984'] },
    { ec: 'JW215', name: 'Gouri Singla', role: 'HR Executive', team: 'hr', emails: ['gouri.singla@justwords.in'], gids: ['1210225467143468'] },

    // BD — Princy Jain
    { ec: 'JW224', name: 'Princy Jain', role: 'Business Head - Sales & Growth', team: 'bd', lead: true, emails: ['princy.jain@justwords.in'], gids: ['1211633748931646'] },
    { ec: 'JW228', name: 'Adarsh Saxena', role: 'Sr. Business Development Manager', team: 'bd', emails: ['adarsh.saxena@justwords.in'], gids: ['1211661404492288'] },

    // Admin — Amlan Mukherjee
    { ec: 'JW102', name: 'Amlan Mukherjee', role: 'Director', team: 'admin', lead: true, emails: ['amlan@justwords.in', 'amlan76@gmail.com'], gids: ['1168194216315067', '1205913952400403'] },
  ];

  /* ─── Matching ─────────────────────────────────────────────── */
  function normName(s) {
    return String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
  }

  let _idx = null;
  function index() {
    if (_idx) return _idx;
    const byEmail = new Map(), byGid = new Map(), exact = new Map(), tok = new Map(), tokDupe = new Set();
    TEAM_ROSTER.forEach((m) => {
      (m.emails || []).forEach((e) => { const k = String(e || '').toLowerCase().trim(); if (k) byEmail.set(k, m); });
      (m.gids || []).forEach((g) => { const k = String(g || '').trim(); if (k) byGid.set(k, m); });
      [m.name, ...(m.aliases || [])].forEach((nm) => {
        const n = normName(nm); if (!n) return;
        exact.set(n, m);
        const t = n.split(' ');
        if (t.length >= 2) { const kk = t[0] + '|' + t[t.length - 1]; if (tok.has(kk) && tok.get(kk) !== m) tokDupe.add(kk); else tok.set(kk, m); }
      });
    });
    tokDupe.forEach((k) => tok.delete(k));
    _idx = { byEmail, byGid, exact, tok };
    return _idx;
  }

  // Match an Asana person object { name, email, gid } to a roster member.
  // Email/GID win over name; name is the fallback for accounts we didn't map.
  function matchPerson(p) {
    if (!p) return null;
    const idx = index();
    const gid = p.gid != null ? String(p.gid).trim() : '';
    if (gid && idx.byGid.has(gid)) return idx.byGid.get(gid);
    const email = p.email ? String(p.email).toLowerCase().trim() : '';
    if (email && idx.byEmail.has(email)) return idx.byEmail.get(email);
    const n = normName(p.name);
    if (!n) return null;
    if (idx.exact.has(n)) return idx.exact.get(n);
    const t = n.split(' ');
    if (t.length >= 2) { const m = idx.tok.get(t[0] + '|' + t[t.length - 1]); if (m) return m; }
    return null;
  }

  /* ─── Date helpers ─────────────────────────────────────────── */
  function parseDate(s) { return s ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? s + 'T00:00:00' : s) : null; }
  // Previous working day (Mon–Sat): step back from today, skipping Sundays.
  function previousWorkingDay(todayMs) {
    const d = new Date(todayMs);
    do { d.setDate(d.getDate() - 1); } while (d.getDay() === 0);
    d.setHours(0, 0, 0, 0);
    return { start: +d, end: +d + DAY, dateMs: +d };
  }

  /* ─── Aggregation ──────────────────────────────────────────────
   * tasks:         every task TILL DATE (since the fetch floor), each
   *                { gid, completed, due_on|due_at, assignee:{name,email,gid} }.
   * entriesByTask: gid → [{ duration_minutes, entered_on, created_by:{name,email,gid} }]
   *                (only recent/timed tasks need entries).
   * asOfMs:        start-of-today in ms.
   *
   * Totals + overdue are counted till date (over every task). Hours are
   * credited to whoever LOGGED the time, split into the previous working
   * day / last 7 / last 30 days. */
  function blankStat(name, member) {
    return { name, member, team: member ? member.team : null, totalTasks: 0, overdue: 0, prevMin: 0, min7: 0, min30: 0 };
  }
  // Trim a task / time entry to just what the drill-down UI needs, so the
  // per-person task lists can travel from the server to the browser cheaply.
  function taskRow(t) { return { gid: t.gid, name: t.name, permalink_url: t.permalink_url, due_on: t.due_on, due_at: t.due_at, completed: !!t.completed, actual_time_minutes: t.actual_time_minutes || 0 }; }
  function timeRow(t, mins) { return { gid: t.gid, name: t.name, permalink_url: t.permalink_url, minutes: mins }; }

  // opts.drill: also return per-person task lists for the drill-down, keyed by
  // the same key as each row (so the UI can look them up without re-fetching).
  function computeRecords(tasks, entriesByTask, asOfMs, opts) {
    opts = opts || {};
    const wantDrill = !!opts.drill;
    const asOf = new Date(asOfMs); asOf.setHours(0, 0, 0, 0);
    const todayMs = +asOf;
    const end = todayMs + DAY; // include the whole as-of day
    const prevDay = previousWorkingDay(todayMs);
    const win7 = todayMs - 7 * DAY, win30 = todayMs - 30 * DAY;
    const getEntries = (gid) => (entriesByTask && (typeof entriesByTask.get === 'function' ? entriesByTask.get(gid) : entriesByTask[gid])) || [];

    const byEc = new Map();     // roster ec → stat
    const others = new Map();   // unmatched person → stat (keyed by email|name)
    const drill = wantDrill ? new Map() : null;
    const dslot = (key) => { let d = drill.get(key); if (!d) { d = { assigned: [], overdue: [], prev: [], d7: [], d30: [] }; drill.set(key, d); } return d; };
    const bump = (person, fn) => {
      const m = matchPerson(person);
      if (m) { let r = byEc.get(m.ec); if (!r) { r = blankStat(m.name, m); r.key = 'ec:' + m.ec; byEc.set(m.ec, r); } fn(r); return; }
      const nm = (person && person.name && String(person.name).trim()) || (person && person.email) || 'Unknown';
      const k = (person && (person.gid || person.email || person.name)) ? String(person.gid || person.email || person.name) : 'Unknown';
      let r = others.get(k); if (!r) { r = blankStat(nm, null); r.key = 'oth:' + k; others.set(k, r); } fn(r);
    };

    (tasks || []).forEach((t) => {
      // AS ON the as-of date: skip tasks not yet created then, and treat a task
      // as open unless it was completed on/before that date.
      if (t.created_at && +new Date(t.created_at) >= end) return;
      const openThen = !(t.completed && t.completed_at && +new Date(t.completed_at) < end);
      const a = t.assignee;
      if (a && (a.name || a.email || a.gid) && openThen) {
        bump(a, (r) => {
          r.totalTasks++;
          const due = parseDate(t.due_at || t.due_on); const od = due && +due < todayMs;
          if (od) r.overdue++;
          if (wantDrill) { const d = dslot(r.key); d.assigned.push(taskRow(t)); if (od) d.overdue.push(taskRow(t)); }
        });
      }
      getEntries(t.gid).forEach((en) => {
        const d = en.entered_on ? parseDate(en.entered_on) : null; if (!d) return;
        const mins = en.duration_minutes || 0; if (!mins) return;
        const ms = +d;
        bump(en.created_by, (r) => {
          if (ms >= prevDay.start && ms < prevDay.end) { r.prevMin += mins; if (wantDrill) dslot(r.key).prev.push(timeRow(t, mins)); }
          if (ms >= win7 && ms < todayMs) { r.min7 += mins; if (wantDrill) dslot(r.key).d7.push(timeRow(t, mins)); }
          if (ms >= win30 && ms < todayMs) { r.min30 += mins; if (wantDrill) dslot(r.key).d30.push(timeRow(t, mins)); }
        });
      });
    });

    // Assemble into teams (roster order), filling zero rows for members with no activity.
    const teams = TEAMS.map((t) => {
      const members = TEAM_ROSTER.filter((m) => m.team === t.key)
        .map((m) => { const r = byEc.get(m.ec); if (r) return r; const z = blankStat(m.name, m); z.key = 'ec:' + m.ec; return z; })
        .sort((x, y) => (y.member && y.member.lead ? 1 : 0) - (x.member && x.member.lead ? 1 : 0) || y.min30 - x.min30 || x.name.localeCompare(y.name));
      return { ...t, members, totals: totalsOf(members) };
    });
    const otherRows = [...others.values()]
      .filter((r) => r.totalTasks || r.overdue || r.min30 || r.min7 || r.prevMin)
      .sort((a, b) => b.min30 - a.min30 || a.name.localeCompare(b.name));

    const result = { asOfMs: todayMs, prevDay, teams, others: otherRows };
    if (wantDrill) result.drill = Object.fromEntries(drill);
    return result;
  }
  function totalsOf(rows) {
    return rows.reduce((s, r) => ({
      members: s.members + 1, totalTasks: s.totalTasks + r.totalTasks, overdue: s.overdue + r.overdue,
      prevMin: s.prevMin + r.prevMin, min7: s.min7 + r.min7, min30: s.min30 + r.min30,
    }), { members: 0, totalTasks: 0, overdue: 0, prevMin: 0, min7: 0, min30: 0 });
  }

  /* ─── Formatting helpers (shared by UI + email) ───────────────── */
  const hrs = (min) => Math.round((min || 0) / 6) / 10;                     // minutes → hours, 1dp
  const utilPct = (min, capHrs) => capHrs ? Math.round(((min || 0) / 60 / capHrs) * 100) : 0;
  const teamByKey = (k) => TEAMS.find((t) => t.key === k) || null;

  return {
    DAY, CAP_DAY, CAP_7, CAP_30, TEAMS, TEAM_ROSTER, OTHERS_TEAM,
    normName, matchPerson, previousWorkingDay, parseDate,
    computeRecords, totalsOf, hrs, utilPct, teamByKey,
  };
});
