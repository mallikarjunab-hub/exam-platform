// Checks the submit/token fixes from the 2026-11-13 review against a LOCAL stack (moves deadlines with docker compose exec).
// Usage, from the repo root: node deploy/late-submit-test.mjs http://localhost ADMIN_PASSWORD
//  1. submit arriving after the server closed the attempt as time_up (within 60 s of the deadline) keeps its answers
//  2. the same submit 90 s after the deadline is ignored (score unchanged)
//  3. a normal in-time submit still saves and grades the answers it carries
//  4. /start returns a fresh 6 h token; registration tokens last 24 h; a bad token gets 401
import { execSync } from 'child_process';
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
const claims = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString());

const adm = (await call('/admin/login', { method: 'POST', body: { password: pw } })).data.token;
if (!adm) { console.log('admin login failed'); process.exit(1); }
const wasOpen = (await call('/admin/settings', { token: adm })).data.exam_open;
await call('/admin/settings', { method: 'PUT', token: adm, body: { exam_open: true } });
const key = new Map((await call('/admin/questions', { token: adm })).data.map((q) => [q.id, q.correct]));

const stamp = Date.now().toString().slice(-7);
async function student(tag) {
  const who = { name: 'Late Test ' + tag, email: `late-${tag}-${stamp}@example.com`, rollNo: `LT${tag}${stamp}`, department: 'CSE', phone: '9' + stamp + '00' + ' ABC'.indexOf(tag) };
  const reg = (await call('/register', { method: 'POST', body: who })).data.token;
  const st = (await call('/start', { method: 'POST', token: reg })).data;
  const qs = st.sections.flatMap((s) => s.questions).slice(0, 3);
  const correct = Object.fromEntries(qs.map((q) => [q.id, key.get(q.id)]));
  const id = Number(psql(`select a.id from attempts a join students s on s.id = a.student_id where s.roll_no = '${who.rollNo}'`));
  return { reg, token: st.token, correct, id };
}
const score = (id) => Number(psql(`select coalesce(score, -1) from attempts where id = ${id}`));
const status = (id) => psql(`select status from attempts where id = ${id}`);

const out = {};
// 1. late by 10 s: auth closes it as time_up with 0 answers, then the slow submit arrives with 3 correct answers
const a = await student('A');
psql(`update attempts set ends_at = now() - interval '10 seconds' where id = ${a.id}`);
await call('/heartbeat', { method: 'POST', token: a.token });
out.lateClosedFirst = status(a.id) + '/' + score(a.id);
const subA = await call('/submit', { method: 'POST', token: a.token, body: { answers: a.correct } });
out.lateSubmitStatus = subA.data && subA.data.status;
out.lateSubmitScore = score(a.id);

// 2. late by 90 s: outside the window, answers ignored
const b = await student('B');
psql(`update attempts set ends_at = now() - interval '90 seconds' where id = ${b.id}`);
await call('/heartbeat', { method: 'POST', token: b.token });
await call('/submit', { method: 'POST', token: b.token, body: { answers: b.correct } });
out.tooLateScore = score(b.id);

// 3. normal submit in time
const c = await student('C');
const subC = await call('/submit', { method: 'POST', token: c.token, body: { answers: c.correct } });
out.normalStatus = subC.data && subC.data.status;
out.normalScore = score(c.id);

// 4. tokens
out.startTokenHours = a.token ? (claims(a.token).exp - claims(a.token).iat) / 3600 : null;
out.registerTokenHours = (claims(a.reg).exp - claims(a.reg).iat) / 3600;
out.badTokenStatus = (await call('/heartbeat', { method: 'POST', token: 'nope' })).status;

await call('/admin/settings', { method: 'PUT', token: adm, body: { exam_open: wasOpen } });
console.log(out);
const pass = out.lateClosedFirst === 'time_up/0' && out.lateSubmitStatus === 'time_up' && out.lateSubmitScore === 3
  && out.tooLateScore === 0 && out.normalStatus === 'submitted' && out.normalScore === 3
  && out.startTokenHours === 6 && out.registerTokenHours === 24 && out.badTokenStatus === 401;
console.log(pass ? 'ALL PASS' : 'FAIL');
process.exit(pass ? 0 : 1);
