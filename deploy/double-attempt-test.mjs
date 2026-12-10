// Checks that one student cannot attempt twice. Usage: node deploy/double-attempt-test.mjs http://localhost ADMIN_PASSWORD
const base = process.argv[2] || 'http://localhost';
const adminPw = process.argv[3] || 'admin123';
const call = async (p, body, tok, method) => {
  const r = await fetch(base + '/api' + p, { method: method || (body ? 'POST' : 'GET'), headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: body && JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};
const tag = Date.now().toString(36).toUpperCase();
const A = { name: 'Dup Tester', email: `dup-${tag}@example.com`, rollNo: `DUP-${tag}`, department: 'CSE', phone: '9000000001' };
const out = {};

// 1. register, start, submit → finished
const t1 = (await call('/register', A)).data.token;
await call('/start', {}, t1);
const sub = (await call('/submit', {}, t1)).data;
out.firstAttemptStatus = sub.status;

// 2. same roll + email again → same attempt, still finished, /start does not reopen it
const t2 = (await call('/register', A)).data.token;
const again = (await call('/start', {}, t2)).data;
out.reRegisterStatus = again.status;
out.reRegisterGotQuestions = !!again.sections;

// 3. same roll, different email → 409
out.sameRollOtherEmail = (await call('/register', { ...A, email: `other-${tag}@example.com` })).status;

// 4. same email, different roll → 409
out.sameEmailOtherRoll = (await call('/register', { ...A, rollNo: `DUP2-${tag}` })).status;


console.log(out);
const pass = out.firstAttemptStatus === 'submitted' && out.reRegisterStatus === 'submitted' && !out.reRegisterGotQuestions
  && out.sameRollOtherEmail === 409 && out.sameEmailOtherRoll === 409;
console.log(pass ? 'ALL PASS' : 'FAIL');
process.exit(pass ? 0 : 1);
