// Checks two server guards against a LOCAL stack (holds a row lock with docker compose exec).
// Usage, from the repo root: node deploy/guards-test.mjs http://localhost ADMIN_PASSWORD
//  1. an answer that arrives while the attempt is being finalized waits for it, is refused (409) and is not stored,
//     so a stored answer is always a graded answer; a heartbeat after the end saves nothing
//  3. the violation that ends the test carries the unsent answers and they are graded
//  4. a double-clicked first registration gives both clicks the same attempt; one email for two rolls at once gets a 409
//  2. results.csv ranks completed attempts with the Results tab's rule (score, fewer violations, earlier submission),
//     keeps global rank numbers under a department filter, lists unfinished attempts last without a rank,
//     and ?top=N returns the first N ranked rows after the department filter
import { execSync, spawn } from 'child_process';
const [base, pw] = process.argv.slice(2);
const psql = (sql) => execSync(`docker compose exec -T db psql -U exam -d exam -tAc "${sql}"`).toString().trim();
const call = async (path, { method = 'GET', body, token } = {}) => {
  const r = await fetch(base + '/api' + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, data: await r.json().catch(() => null) };
};
const adm = (await call('/admin/login', { method: 'POST', body: { password: pw } })).data.token;
if (!adm) { console.log('admin login failed'); process.exit(1); }
const out = {};

// ---- 1. answer racing a finalize
const wasOpen = (await call('/admin/settings', { token: adm })).data.exam_open;
await call('/admin/settings', { method: 'PUT', token: adm, body: { exam_open: true } });
const stamp = Date.now().toString().slice(-7);
const who = { name: 'Guard Test', email: `guard-${stamp}@example.com`, rollNo: `GT${stamp}`, department: 'CSE', phone: '7' + stamp + '01' };
const reg = (await call('/register', { method: 'POST', body: who })).data.token;
const st = (await call('/start', { method: 'POST', token: reg })).data;
const [q1, q2] = st.sections.flatMap((s) => s.questions);
await call('/answer', { method: 'POST', token: st.token, body: { questionId: q1.id, selected: 0 } });
const id = Number(psql(`select a.id from attempts a join students s on s.id = a.student_id where s.roll_no = '${who.rollNo}'`));
// a "finalize" holding the attempt row for 3 s
const locker = spawn('docker', ['compose', 'exec', '-T', 'db', 'psql', '-U', 'exam', '-d', 'exam', '-c',
  `begin; update attempts set status = 'submitted', submitted_at = now() where id = ${id}; select pg_sleep(3); commit;`]);
const lockerDone = new Promise((r) => locker.on('close', r));
await new Promise((r) => setTimeout(r, 1200));
const t0 = Date.now();
const raced = await call('/answer', { method: 'POST', token: st.token, body: { questionId: q2.id, selected: 1 } });
out.racedAnswerStatus = raced.status;
out.racedAnswerWaitedMs = Date.now() - t0;
await lockerDone;
out.storedAnswers = Number(psql(`select count(*) from answers where attempt_id = ${id}`));
const hb = await call('/heartbeat', { method: 'POST', token: st.token, body: { answers: { [q2.id]: 2 } } });
out.heartbeatAfterEndSaved = hb.data && hb.data.saved;
await call('/admin/attempt/' + id + '/end', { method: 'POST', token: adm }); // grade the attempt the simulated finalize left ungraded
out.gradedAfter = psql(`select score is not null from attempts where id = ${id}`);

// ---- 3. the violation that ends the test carries the unsent answers, and they are graded
const max = (await call('/admin/settings', { token: adm })).data.max_violations;
const key = new Map((await call('/admin/questions', { token: adm })).data.map((q) => [q.id, q.correct]));
const who3 = { name: 'Guard Test Viol', email: `guardv-${stamp}@example.com`, rollNo: `GV${stamp}`, department: 'CSE', phone: '7' + stamp + '02' };
const st3 = (await call('/start', { method: 'POST', token: (await call('/register', { method: 'POST', body: who3 })).data.token })).data;
const q3 = st3.sections.flatMap((s) => s.questions)[0];
let last;
for (let i = 1; i <= max; i++) {
  last = await call('/violation', { method: 'POST', token: st3.token, body: { type: 'tab_switch', answers: i === max ? { [q3.id]: key.get(q3.id) } : {} } });
  if (i < max) await new Promise((r) => setTimeout(r, 2200)); // the server counts at most one violation per 2 s
}
out.finalViolationStatus = last.data.status;
out.finalViolationSaved = last.data.saved;
out.autoEndedScore = Number(psql(`select a.score from attempts a join students s on s.id = a.student_id where s.roll_no = '${who3.rollNo}'`));

// ---- 4. the same first registration sent twice at once (double click, two tabs)
const who4 = { name: 'Guard Test Double', email: `guardd-${stamp}@example.com`, rollNo: `GD${stamp}`, department: 'CSE', phone: '7' + stamp + '03' };
const twice = await Promise.all([1, 2].map(() => call('/register', { method: 'POST', body: who4 })));
out.doubleRegisterStatuses = twice.map((r) => r.status).join(',');
const aid = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()).aid;
out.doubleRegisterSameAttempt = twice.every((r) => r.data && r.data.token) && aid(twice[0].data.token) === aid(twice[1].data.token);
const other = await Promise.all(['A', 'B'].map((x) => call('/register', { method: 'POST', body: { ...who4, rollNo: who4.rollNo + x, email: `guarde-${stamp}@example.com` } })));
out.sameEmailTwoRollsAtOnce = other.map((r) => r.status).sort().join(',');
out.sameEmailMessage = (other.find((r) => r.status === 409) || {}).data?.error;
await call('/admin/settings', { method: 'PUT', token: adm, body: { exam_open: wasOpen } });

// ---- 2. CSV ranking
const parse = (text) => {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h.replace(/^﻿/, ''), r[i]])));
};
const csv = async (qs) => parse(await (await fetch(base + '/api/admin/results.csv?t=' + adm + qs)).text());
// the Results tab's rule, applied to /api/admin/results exactly as Admin.jsx does
const results = (await call('/admin/results', { token: adm })).data;
const ui = [...results].map((r) => ({ ...r, score: r.score ?? 0 }))
  .sort((x, y) => y.score - x.score || x.violations - y.violations || new Date(x.submitted_at) - new Date(y.submitted_at))
  .map((r, i) => ({ roll: r.roll_no, dept: r.department, rank: String(i + 1) }));
const all = await csv('');
const ranked = all.filter((r) => r.Rank);
const unranked = all.filter((r) => !r.Rank);
out.csvRows = all.length;
out.csvRanked = ranked.length;
out.csvUnrankedAllUnfinished = unranked.every((r) => !['submitted', 'auto_ended', 'time_up'].includes(r.Status));
out.unrankedListedLast = all.findIndex((r) => !r.Rank) === -1 || all.slice(all.findIndex((r) => !r.Rank)).every((r) => !r.Rank);
out.csvRanksMatchResultsTab = ranked.length === ui.length && ranked.every((r, i) => r['Roll No'] === ui[i].roll && r.Rank === ui[i].rank);
const dept = [...new Set(ui.map((u) => u.dept))].find((d) => ui.filter((u) => u.dept === d).length >= 3);
const deptRows = (await csv('&department=' + encodeURIComponent(dept))).filter((r) => r.Rank);
const uiDept = ui.filter((u) => u.dept === dept);
out.deptKeepsGlobalRanks = deptRows.length === uiDept.length && deptRows.every((r, i) => r.Rank === uiDept[i].rank);
const top3 = await csv('&top=3&department=' + encodeURIComponent(dept));
out.top3InDeptMatchesTab = top3.length === 3 && top3.every((r, i) => r['Roll No'] === uiDept[i].roll && r.Rank === uiDept[i].rank);

console.log(out);
const pass = out.racedAnswerStatus === 409 && out.racedAnswerWaitedMs > 1000 && out.storedAnswers === 1
  && Array.isArray(out.heartbeatAfterEndSaved) && out.heartbeatAfterEndSaved.length === 0
  && out.csvRanked > 0 && out.csvUnrankedAllUnfinished && out.unrankedListedLast
  && out.csvRanksMatchResultsTab && out.deptKeepsGlobalRanks && out.top3InDeptMatchesTab
  && out.finalViolationStatus === 'auto_ended' && Array.isArray(out.finalViolationSaved) && out.finalViolationSaved.includes(q3.id) && out.autoEndedScore === 1
  && out.doubleRegisterStatuses === '200,200' && out.doubleRegisterSameAttempt && out.sameEmailTwoRollsAtOnce === '200,409';
console.log(pass ? 'ALL PASS' : 'FAIL');
process.exit(pass ? 0 : 1);
