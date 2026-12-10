// Crash/resume + answer-leak check. Usage: node deploy/resume-test.mjs http://HOST
const base = process.argv[2] || 'http://localhost';
const call = async (p, body, tok, method) => {
  const r = await fetch(base + '/api' + p, { method: method || (body ? 'POST' : 'GET'), headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: body && JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};
const tag = Date.now().toString(36).toUpperCase();
const who = { name: 'Resume Tester', email: `resume-${tag}@example.com`, rollNo: `RES-${tag}`, department: 'CSE', phone: '9000000010' };
const a = (await call('/register', who)).data.token;
const s1 = (await call('/start', {}, a)).data;
const q = s1.sections[0].questions[0];
await call('/answer', { questionId: q.id, selected: 1 }, a, 'PUT');
// takeover guard: while the first session is alive, re-registering must be refused
const live = (await call('/register', who)).status;
// "crash": after the live window (45 s without a heartbeat) the student may re-register with the same roll + email + phone
await new Promise((r) => setTimeout(r, 47000));
const wrongPhone = (await call('/register', { ...who, phone: '9000000099' })).status;
const b = (await call('/register', who)).data.token;
const s2 = (await call('/exam', null, b)).data;
const order = (s) => s.sections.map((x) => x.questions.map((y) => y.id));
// tampering attempts with a valid student token
const badQ = await call('/answer', { questionId: 999999, selected: 0 }, b, 'PUT');
const badOpt = await call('/answer', { questionId: q.id, selected: 9 }, b, 'PUT');
const adminWithStudent = await call('/admin/results', null, b);
const out = {
  reRegisterWhileLive: live, reRegisterWrongPhone: wrongPhone,
  sameOrder: JSON.stringify(order(s1)) === JSON.stringify(order(s2)),
  sameEndsAt: s1.endsAt === s2.endsAt,
  answerKept: s2.answers[q.id] === 1,
  correctLeaked: JSON.stringify(s2).includes('"correct"'),
  badQuestion: badQ.status, badOption: badOpt.status, studentTokenOnAdmin: adminWithStudent.status,
};
await call('/submit', {}, b);
console.log(out);
const pass = out.reRegisterWhileLive === 409 && out.reRegisterWrongPhone === 409 && out.sameOrder && out.sameEndsAt && out.answerKept && !out.correctLeaked && out.badQuestion === 400 && out.badOption === 400 && out.studentTokenOnAdmin === 401;
console.log(pass ? 'ALL PASS' : 'FAIL');
process.exit(pass ? 0 : 1);
