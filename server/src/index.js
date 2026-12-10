import express from 'express';
import compression from 'compression';
import helmet from 'helmet';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import * as XLSX from 'xlsx';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { pool, init, getSettings, setSettings } from './db.js';

const SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const PORT = process.env.PORT || 3000;
// a guessable JWT secret lets anyone mint an admin token and read the answer key: refuse to serve with dev defaults
if (process.env.NODE_ENV === 'production' && (SECRET === 'dev-secret-change-me' || SECRET.length < 16 || ADMIN_PASSWORD === 'admin123' || ADMIN_PASSWORD.length < 8)) {
  console.error('Refusing to start: set a long JWT_SECRET (>=16 chars) and ADMIN_PASSWORD (>=8 chars) in .env');
  process.exit(1);
}
const DEPARTMENTS = ['CSE', 'ISE', 'AI & ML', 'AI & DS', 'ECE', 'EEE', 'Mechanical', 'Civil', 'Other'];
const ACTIVE_WINDOW_MS = 45000; // a heartbeat newer than this means the attempt has a live browser session
const COUNTED = new Set(['fullscreen_exit', 'tab_switch', 'window_blur', 'extension_used', 'side_panel']);
// logged without adding a violation, but flagged for the admin to review
const FLAG_SQL = "(v.type like 'extension%' or v.type like 'side_panel%' or v.type like 'multiple_screens%')";
const GRACE_MS = 5000;

const app = express();
app.set('trust proxy', true);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(compression());
app.use(express.json({ limit: '1mb' }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------- helpers ----------
function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

let qCache = null;
let qCacheAt = 0;
// on Vercel many server copies run at once and an upload only clears the cache in one of them,
// so the cache also expires on its own after a few seconds
const Q_CACHE_MS = process.env.VERCEL ? 10000 : Infinity;
async function questionMap() {
  if (qCache && Date.now() - qCacheAt < Q_CACHE_MS) return qCache;
  const r = await pool.query('select id, section, text, options from questions order by id');
  qCache = new Map(r.rows.map((q) => [q.id, q]));
  qCacheAt = Date.now();
  return qCache;
}
const invalidateQuestions = () => { qCache = null; };

async function getAttempt(id) {
  const r = await pool.query(
    'select a.*, s.name, s.roll_no from attempts a join students s on s.id = a.student_id where a.id = $1',
    [id]
  );
  return r.rows[0];
}

// Computes score, total and section scores from the stored answers and writes them; runs inside the caller's transaction.
async function gradeInTx(client, a) {
  const order = a.question_order || {};
  const secScores = {};
  for (const [sec, ids] of Object.entries(order)) secScores[sec] = { score: 0, total: ids.length };
  const r = await client.query(
    `select q.section, (q.correct = an.selected) as ok
     from answers an join questions q on q.id = an.question_id
     where an.attempt_id = $1`,
    [a.id]
  );
  let score = 0;
  for (const row of r.rows) {
    if (row.ok && secScores[row.section]) {
      secScores[row.section].score++;
      score++;
    }
  }
  const total = Object.values(secScores).reduce((n, s) => n + s.total, 0);
  await client.query('update attempts set score = $2, total = $3, section_scores = $4 where id = $1', [
    a.id, score, total, JSON.stringify(secScores),
  ]);
}

async function finalize(aid, reason) {
  // reason: submitted | time_up | violations | admin_ended  → status: submitted | time_up | auto_ended | submitted
  // One transaction: the status flip and the grade land together, so a failure cannot leave a finished-but-ungraded row.
  // Also grades an attempt that somehow ended with score null (e.g. a crash before this change).
  const status = reason === 'violations' ? 'auto_ended' : reason === 'time_up' ? 'time_up' : 'submitted';
  const client = await pool.connect();
  try {
    await client.query('begin');
    const upd = await client.query(
      `update attempts set status = case when status = 'in_progress' then $2 else status end,
         end_reason = coalesce(end_reason, $3), submitted_at = coalesce(submitted_at, now())
       where id = $1 and (status = 'in_progress' or score is null) and status <> 'registered'
       returning *`,
      [aid, status, reason]
    );
    const a = upd.rows[0];
    if (!a) { await client.query('rollback'); return; }
    await gradeInTx(client, a);
    await client.query('commit');
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function buildState(a) {
  const s = await getSettings();
  const st = {
    status: a.status,
    name: a.name,
    rollNo: a.roll_no,
    serverNow: Date.now(),
    violations: a.violations,
    settings: {
      durationMinutes: s.duration_minutes,
      maxViolations: s.max_violations,
      sectionNames: s.section_names,
    },
  };
  if (a.status === 'in_progress') {
    st.endsAt = new Date(a.ends_at).getTime();
    const qs = await questionMap();
    st.sections = Object.entries(a.question_order).map(([sec, ids]) => ({
      index: Number(sec),
      name: s.section_names[sec - 1] || `Section ${sec}`,
      questions: ids.map((id) => qs.get(id)).filter(Boolean),
    }));
    const r = await pool.query('select question_id, selected from answers where attempt_id = $1', [a.id]);
    st.answers = Object.fromEntries(r.rows.map((x) => [x.question_id, x.selected]));
  } else if (a.status !== 'registered' && s.show_result) {
    st.result = { score: a.score, total: a.total, sectionScores: a.section_scores };
  }
  return st;
}

// ---------- student auth ----------
const auth = wrap(async (req, res, next) => {
  let aid;
  try {
    const t = (req.headers.authorization || '').replace('Bearer ', '');
    aid = jwt.verify(t, SECRET).aid;
  } catch {
    return res.status(401).json({ error: 'Session expired. Please register again.' });
  }
  let a = await getAttempt(aid);
  if (!a) return res.status(401).json({ error: 'Unknown attempt' });
  if (a.status === 'in_progress' && new Date(a.ends_at).getTime() + GRACE_MS < Date.now()) {
    await finalize(a.id, 'time_up');
    a = await getAttempt(aid);
  }
  req.attempt = a;
  next();
});

// ---------- student routes ----------
app.get('/api/health', (req, res) => res.json({ ok: true }));

// auto-submit sweep for serverless hosts, where no background timer runs. Call it every minute from a
// scheduler with header "Authorization: Bearer <CRON_SECRET>" or ?key=<CRON_SECRET>.
app.get('/api/cron/sweep', wrap(async (req, res) => {
  const want = process.env.CRON_SECRET;
  const got = (req.headers.authorization || '').replace(/^Bearer /, '') || req.query.key || '';
  const ok = want && want.length >= 16 && got.length === want.length &&
    crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
  if (!ok) return res.status(401).json({ error: 'Unauthorized' });
  res.json({ ok: true, submitted: await sweep() });
}));

app.get('/api/public', wrap(async (req, res) => {
  const s = await getSettings();
  const qs = [...(await questionMap()).values()];
  const perSec = [1, 2, 3].map((sec) => qs.filter((q) => q.section === sec).length);
  const questions = perSec.reduce((n, c) => n + (s.per_section > 0 ? Math.min(c, s.per_section) : c), 0);
  res.json({ open: s.exam_open, durationMinutes: s.duration_minutes, maxViolations: s.max_violations, questions, departments: DEPARTMENTS });
}));

app.post('/api/register', wrap(async (req, res) => {
  const clean = (v, n = 120) => String(v || '').trim().slice(0, n);
  const name = clean(req.body.name);
  const email = clean(req.body.email).toLowerCase();
  const roll = clean(req.body.rollNo, 40).toUpperCase();
  const department = clean(req.body.department, 40);
  const phone = clean(req.body.phone, 20);
  if (!name || !roll) return res.status(400).json({ error: 'Name and roll number are required.' });
  if (!DEPARTMENTS.includes(department)) return res.status(400).json({ error: 'Select your department.' });
  // "Other" must say which specialization; it is stored as "Other: <specialization>"
  const specialization = clean(req.body.specialization, 60);
  if (department === 'Other' && specialization.length < 2) return res.status(400).json({ error: 'Enter your specialization.' });
  const deptValue = department === 'Other' ? 'Other: ' + specialization : department;
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid university email.' });
  if (!/^[0-9+\- ]{10,15}$/.test(phone)) return res.status(400).json({ error: 'Enter a valid phone number.' });

  const s = await getSettings();
  let st = (await pool.query('select * from students where roll_no = $1', [roll])).rows[0];
  if (st) {
    // resuming an existing attempt: all three identifiers must match, and nobody else may be writing on it right now
    if (st.email !== email || (st.phone || '') !== phone) return res.status(409).json({ error: 'This roll number is already registered with different details. Use exactly the email and phone you registered with.' });
    const live = (await pool.query(
      `select 1 from attempts where student_id = $1 and status = 'in_progress' and last_seen > now() - ($2 || ' milliseconds')::interval`,
      [st.id, String(ACTIVE_WINDOW_MS)]
    )).rows[0];
    if (live) return res.status(409).json({ error: 'This attempt is open in another browser right now. Close it, wait a minute, and try again.' });
  } else {
    if (!s.exam_open) return res.status(403).json({ error: 'The exam is not open for registration right now.' });
    // one attempt per person: the same email cannot register a second roll number
    const byEmail = (await pool.query('select roll_no from students where email = $1', [email])).rows[0];
    if (byEmail) return res.status(409).json({ error: `This email is already registered with roll number ${byEmail.roll_no}.` });
    try {
      st = (await pool.query(
        'insert into students(name, email, roll_no, department, phone) values ($1,$2,$3,$4,$5) on conflict (roll_no) do nothing returning *',
        [name, email, roll, deptValue, phone]
      )).rows[0];
    } catch (e) {
      // the same email registered another roll number a moment ago
      if (e.code === '23505') return res.status(409).json({ error: 'This email is already registered with another roll number.' });
      throw e;
    }
    if (!st) {
      // the same roll number was registered a moment ago (double click, second tab): carry on as a resume
      st = (await pool.query('select * from students where roll_no = $1', [roll])).rows[0];
      if (st.email !== email || (st.phone || '') !== phone) return res.status(409).json({ error: 'This roll number is already registered with different details. Use exactly the email and phone you registered with.' });
    }
  }
  await pool.query(
    'insert into attempts(student_id, ip, user_agent) values ($1,$2,$3) on conflict (student_id) do nothing',
    [st.id, req.ip, clean(req.headers['user-agent'], 300)]
  );
  const a = (await pool.query('select id from attempts where student_id = $1', [st.id])).rows[0];
  res.json({ token: jwt.sign({ aid: a.id }, SECRET, { expiresIn: '24h' }) });
}));

app.get('/api/exam', auth, wrap(async (req, res) => res.json(await buildState(req.attempt))));

app.post('/api/start', auth, wrap(async (req, res) => {
  const a = req.attempt;
  if (a.status === 'registered') {
    const s = await getSettings();
    if (!s.exam_open) return res.status(403).json({ error: 'The exam is not open yet.' });
    const qs = [...(await questionMap()).values()];
    const order = {};
    for (const sec of [1, 2, 3]) {
      let ids = shuffle(qs.filter((q) => q.section === sec).map((q) => q.id));
      if (s.per_section > 0) ids = ids.slice(0, s.per_section);
      order[sec] = ids;
    }
    if (Object.values(order).every((v) => v.length === 0)) return res.status(500).json({ error: 'No questions have been loaded.' });
    await pool.query(
      `update attempts set status = 'in_progress', started_at = now(),
         ends_at = now() + ($2 || ' minutes')::interval, question_order = $3, last_seen = now()
       where id = $1 and status = 'registered'`,
      [a.id, String(s.duration_minutes), JSON.stringify(order)]
    );
  }
  res.json({ ...(await buildState(await getAttempt(a.id))), token: jwt.sign({ aid: a.id }, SECRET, { expiresIn: '6h' }) });
}));

// Validates and upserts a batch of answers {questionId: selected} for an in-progress attempt; returns the saved question ids.
// Used by the answer route, by the heartbeat (which carries unsent answers) and by submit (which carries them all).
async function saveAnswers(a, obj, { closedOk = false } = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  const qs = await questionMap();
  const saved = [];
  for (const [k, v] of Object.entries(obj).slice(0, 500)) {
    const qid = Number(k);
    const sel = v === null ? null : Number(v);
    const q = qs.get(qid);
    if (!q || !Object.values(a.question_order).some((ids) => ids.includes(qid))) continue;
    if (sel !== null && !(Number.isInteger(sel) && sel >= 0 && sel < q.options.length)) continue;
    // Stored only while the attempt is in progress (closedOk: the late-submit path, which re-grades right after).
    // FOR SHARE waits for a finalize that holds the attempt row, so an answer is either graded or refused,
    // never stored after the grade was computed.
    const r = await pool.query(
      closedOk
        ? `insert into answers(attempt_id, question_id, selected) values ($1,$2,$3)
           on conflict (attempt_id, question_id) do update set selected = excluded.selected, updated_at = now()`
        : `insert into answers(attempt_id, question_id, selected)
           select $1::int, $2::int, $3::int
           where exists (select 1 from attempts where id = $1::int and status = 'in_progress' for share)
           on conflict (attempt_id, question_id) do update set selected = excluded.selected, updated_at = now()`,
      [a.id, qid, sel]
    );
    if (r.rowCount) saved.push(qid);
  }
  return saved;
}

// A submit that arrives after the server already closed the attempt as time_up (auth/sweep act 5 s after the deadline)
// still carries the student's final answers: accept them up to LATE_SUBMIT_MS after the deadline and re-grade.
const LATE_SUBMIT_MS = 60000;
async function lateSubmit(a, answers) {
  if (a.status !== 'time_up' || !a.ends_at || Date.now() > new Date(a.ends_at).getTime() + LATE_SUBMIT_MS) return;
  if (!(await saveAnswers(a, answers, { closedOk: true })).length) return;
  const client = await pool.connect();
  try {
    await client.query('begin');
    const cur = (await client.query('select * from attempts where id = $1 for update', [a.id])).rows[0];
    if (cur && cur.status === 'time_up') await gradeInTx(client, cur);
    await client.query('commit');
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// POST and PUT both accepted (some networks block PUT)
const answerRoute = wrap(async (req, res) => {
  const a = req.attempt;
  if (a.status !== 'in_progress') return res.status(409).json({ status: a.status });
  const qid = Number(req.body.questionId);
  const sel = req.body.selected === null ? null : Number(req.body.selected);
  const q = (await questionMap()).get(qid);
  const inOrder = Object.values(a.question_order).some((ids) => ids.includes(qid));
  if (!q || !inOrder) return res.status(400).json({ error: 'Invalid question' });
  if (sel !== null && !(Number.isInteger(sel) && sel >= 0 && sel < q.options.length)) return res.status(400).json({ error: 'Invalid option' });
  // the attempt was closed between the status check above and the write: tell the client it is over
  if (!(await saveAnswers(a, { [qid]: sel })).length) return res.status(409).json({ status: 'closed' });
  res.json({ ok: true });
});
app.put('/api/answer', auth, answerRoute);
app.post('/api/answer', auth, answerRoute);

app.post('/api/violation', auth, wrap(async (req, res) => {
  const a = req.attempt;
  if (a.status !== 'in_progress') return res.json({ status: a.status, violations: a.violations, saved: [] });
  // saved before the violation is counted: if this one ends the test, these answers are part of the grade
  const saved = await saveAnswers(a, req.body && req.body.answers);
  const kind = String(req.body.type || 'unknown').slice(0, 40);
  const counted = COUNTED.has(kind);
  // stored as "kind: detail", e.g. "extension_detected: Monica AI", so the admin log says what was found
  const detail = String((req.body && req.body.detail) || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  const type = detail ? kind + ': ' + detail : kind;
  let v = a.violations;
  if (!counted) {
    await pool.query('insert into violations(attempt_id, type, counted) values ($1,$2,false)', [a.id, type]);
    return res.json({ status: 'in_progress', violations: v, saved });
  }
  // one physical action (alt-tab) fires several events; count at most one per 2 s even if the client reports each.
  // Reports for the same attempt are serialized with a row lock, so simultaneous ones cannot double-count or all cancel out.
  const client = await pool.connect();
  let countedNow;
  try {
    await client.query('begin');
    const cur = (await client.query('select violations from attempts where id = $1 for update', [a.id])).rows[0];
    const recent = await client.query(
      "select 1 from violations where attempt_id = $1 and counted and created_at > now() - interval '2 seconds' limit 1",
      [a.id]
    );
    countedNow = recent.rows.length === 0;
    await client.query('insert into violations(attempt_id, type, counted) values ($1,$2,$3)', [a.id, type, countedNow]);
    v = cur.violations;
    if (countedNow) {
      v = (await client.query('update attempts set violations = violations + 1 where id = $1 returning violations', [a.id])).rows[0].violations;
    }
    await client.query('commit');
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  if (countedNow) {
    const s = await getSettings();
    if (v >= s.max_violations) {
      await finalize(a.id, 'violations');
      return res.json({ status: 'auto_ended', violations: v, saved });
    }
  }
  res.json({ status: 'in_progress', violations: v, saved });
}));

app.post('/api/heartbeat', auth, wrap(async (req, res) => {
  const a = req.attempt;
  let saved = [];
  if (a.status === 'in_progress') {
    await pool.query('update attempts set last_seen = now() where id = $1', [a.id]);
    saved = await saveAnswers(a, req.body && req.body.answers);
  }
  res.json({ status: a.status, violations: a.violations, serverNow: Date.now(), saved });
}));

app.post('/api/submit', auth, wrap(async (req, res) => {
  // the client sends every answer it holds with the submit, so grading never depends on earlier saves having landed
  if (req.attempt.status === 'in_progress') await saveAnswers(req.attempt, req.body && req.body.answers);
  else await lateSubmit(req.attempt, req.body && req.body.answers);
  // a submit that arrives at/after the deadline is a time-up, not a voluntary submit
  const late = req.attempt.ends_at && new Date(req.attempt.ends_at).getTime() <= Date.now();
  await finalize(req.attempt.id, late ? 'time_up' : 'submitted');
  res.json(await buildState(await getAttempt(req.attempt.id)));
}));

// ---------- admin ----------
const loginHits = new Map(); // ip -> [timestamps]; 20 attempts per 10 min
app.post('/api/admin/login', (req, res) => {
  const now = Date.now();
  const hits = (loginHits.get(req.ip) || []).filter((t) => now - t < 600000);
  if (hits.length >= 20) return res.status(429).json({ error: 'Too many attempts. Try again in 10 minutes.' });
  hits.push(now);
  loginHits.set(req.ip, hits);
  const a = Buffer.from(String(req.body.password || ''));
  const b = Buffer.from(ADMIN_PASSWORD);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'Wrong password' });
  loginHits.delete(req.ip);
  res.json({ token: jwt.sign({ admin: true }, SECRET, { expiresIn: '12h' }) });
});

const admin = (req, res, next) => {
  try {
    const t = (req.headers.authorization || '').replace('Bearer ', '') || req.query.t;
    if (!jwt.verify(t, SECRET).admin) throw new Error();
    next();
  } catch {
    res.status(401).json({ error: 'Admin login required' });
  }
};

app.get('/api/admin/settings', admin, wrap(async (req, res) => res.json(await getSettings())));
app.put('/api/admin/settings', admin, wrap(async (req, res) => {
  const b = req.body;
  const patch = {};
  const int = (v, min) => { const n = Number(v); return Number.isInteger(n) && n >= min ? n : null; };
  if (b.duration_minutes !== undefined) { patch.duration_minutes = int(b.duration_minutes, 1); if (patch.duration_minutes === null) return res.status(400).json({ error: 'Duration must be a whole number of minutes, at least 1.' }); }
  if (b.max_violations !== undefined) { patch.max_violations = int(b.max_violations, 1); if (patch.max_violations === null) return res.status(400).json({ error: 'Violations must be a whole number, at least 1.' }); }
  if (b.per_section !== undefined) { patch.per_section = int(b.per_section, 0); if (patch.per_section === null) return res.status(400).json({ error: 'Questions per section must be a whole number (0 = all).' }); }
  if (b.exam_open !== undefined) patch.exam_open = !!b.exam_open;
  if (b.show_result !== undefined) patch.show_result = !!b.show_result;
  if (Array.isArray(b.section_names)) patch.section_names = b.section_names.slice(0, 3).map((x) => String(x).slice(0, 60));
  res.json(await setSettings(patch));
}));

const TEMPLATE = 'section,question,option_a,option_b,option_c,option_d,correct\n' +
  '1,"What is 2 + 2?",3,4,5,6,B\n' +
  '2,"Capital of France?",Berlin,Madrid,Paris,Rome,C\n' +
  '3,"HTML stands for?",Hyper Text Markup Language,High Tech Modern Language,Home Tool Markup Language,None,A\n';

app.get('/api/admin/template.csv', admin, (req, res) => {
  res.set({ 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename=questions-template.csv' });
  res.send(TEMPLATE);
});

app.get('/api/admin/questions', admin, wrap(async (req, res) => {
  const r = await pool.query('select id, section, text, options, correct from questions order by section, id');
  res.json(r.rows);
}));

app.post('/api/admin/questions/upload', admin, upload.single('file'), wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
  const parsed = [];
  const errors = [];
  rows.forEach((raw, i) => {
    const r = {};
    for (const [k, v] of Object.entries(raw)) r[k.trim().toLowerCase().replace(/\s+/g, '_')] = v;
    const sec = parseInt(String(r.section).replace(/\D/g, ''), 10);
    const text = String(r.question || '').trim();
    const cells = ['a', 'b', 'c', 'd', 'e', 'f'].map((l) => String(r['option_' + l] ?? '').trim());
    const options = cells.filter(Boolean);
    const contiguous = cells.findIndex((o) => !o) === -1 || cells.findIndex((o) => !o) === options.length; // blanks only at the end
    const c = String(r.correct || '').trim().toUpperCase();
    const correct = /^[A-F]$/.test(c) ? c.charCodeAt(0) - 65 : parseInt(c, 10) - 1;
    if (![1, 2, 3].includes(sec)) errors.push(`Row ${i + 2}: section must be 1, 2 or 3`);
    else if (!text) errors.push(`Row ${i + 2}: question is empty`);
    else if (!contiguous) errors.push(`Row ${i + 2}: options must be filled in order (no blank option before a filled one)`);
    else if (options.length < 2) errors.push(`Row ${i + 2}: need at least 2 options`);
    else if (!(correct >= 0 && correct < options.length)) errors.push(`Row ${i + 2}: invalid correct answer`);
    else parsed.push({ sec, text, options, correct });
  });
  if (errors.length) return res.status(400).json({ error: 'Fix these rows and re-upload', details: errors.slice(0, 20) });
  if (!parsed.length) return res.status(400).json({ error: 'File has no questions' });

  const client = await pool.connect();
  try {
    await client.query('begin');
    if (req.query.replace === '1') {
      const used = await client.query("select 1 from attempts where status <> 'registered' limit 1");
      if (used.rows.length && req.query.force !== '1') {
        await client.query('rollback');
        return res.status(409).json({ error: 'Students have already started. Replacing questions would break their results. Use force only for a fresh exam.' });
      }
      await client.query('delete from answers; delete from violations; delete from attempts; delete from questions;');
    }
    for (const q of parsed) {
      await client.query('insert into questions(section, text, options, correct) values ($1,$2,$3,$4)', [q.sec, q.text, JSON.stringify(q.options), q.correct]);
    }
    await client.query('commit');
  } catch (e) {
    await client.query('rollback');
    throw e;
  } finally {
    client.release();
  }
  invalidateQuestions();
  res.json({ added: parsed.length });
}));


app.delete('/api/admin/questions/:id', admin, wrap(async (req, res) => {
  // a question inside a started attempt's order must stay, or that student's total/palette break
  const used = await pool.query("select 1 from attempts where status <> 'registered' limit 1");
  if (used.rows.length) return res.status(409).json({ error: 'Students have already started; questions cannot be deleted now. Use "Replace existing questions" for a fresh exam.' });
  await pool.query('delete from questions where id = $1', [req.params.id]);
  invalidateQuestions();
  res.json({ ok: true });
}));

const LIST_SQL = `
  select s.id as student_id, s.name, s.email, s.roll_no, coalesce(s.department, s.college) as department, s.phone,
         a.id as attempt_id, a.status, a.end_reason, a.violations, a.started_at, a.submitted_at,
         a.score, a.total, a.section_scores, a.last_seen,
         (select count(*) from answers an where an.attempt_id = a.id and an.selected is not null)::int as answered,
         (select count(*) from violations v where v.attempt_id = a.id and ${FLAG_SQL})::int as flags
  from attempts a join students s on s.id = a.student_id`;

// the admin dashboard polls this every 5 s, so while it is open it also drives the auto-submit sweep
// (on Vercel no background timer runs; the external scheduler hitting /api/cron/sweep is the backup)
let lastSweep = 0;
app.get('/api/admin/live', admin, wrap(async (req, res) => {
  if (Date.now() - lastSweep > 10000) { lastSweep = Date.now(); await sweep(); }
  const r = await pool.query(LIST_SQL + ' order by a.id desc');
  const counts = { registered: 0, in_progress: 0, submitted: 0, auto_ended: 0, time_up: 0 };
  for (const x of r.rows) counts[x.status] = (counts[x.status] || 0) + 1;
  res.json({ counts, rows: r.rows, now: Date.now() });
}));

app.get('/api/admin/results', admin, wrap(async (req, res) => {
  const r = await pool.query(LIST_SQL + " where a.status in ('submitted','auto_ended','time_up') order by coalesce(a.score, 0) desc, a.violations, a.submitted_at, a.id");
  res.json(r.rows);
}));

const csvCell = (v) => {
  let s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // student-typed text must not become a spreadsheet formula
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

app.get('/api/admin/results.csv', admin, wrap(async (req, res) => {
  // Rank: global rank among completed attempts (score, then fewer violations, then earlier submission), the same rule
  // and the same numbers as the Results tab. Attempts not completed are listed after them with no rank.
  // ?department=CSE keeps those global rank values; ?top=50 keeps the first 50 completed rows after that filter.
  const top = Number(req.query.top);
  const dept = typeof req.query.department === 'string' && req.query.department ? req.query.department : null;
  const hasTop = Number.isInteger(top) && top > 0;
  const where = [];
  const params = [];
  if (dept === 'Other') where.push("(department = 'Other' or department like 'Other:%')");
  else if (dept) { params.push(dept); where.push('department = $' + params.length); }
  if (hasTop) where.push('rank is not null');
  let sql = `with base as (${LIST_SQL}),
    ranked as (
      select b.*, case when b.status in ('submitted','auto_ended','time_up') then
        row_number() over (partition by b.status in ('submitted','auto_ended','time_up')
                           order by coalesce(b.score, 0) desc, b.violations, b.submitted_at, b.attempt_id) end as rank
      from base b)
    select * from ranked` + (where.length ? ' where ' + where.join(' and ') : '') + ' order by rank nulls last, name';
  if (hasTop) { params.push(top); sql += ' limit $' + params.length; }
  const r = await pool.query(sql, params);
  const names = (await getSettings()).section_names;
  const head = ['Rank', 'Name', 'Roll No', 'Email', 'Phone', 'Department', 'Status', 'Violations', 'Cheating flags', 'Answered', 'Score', 'Total', 'Percent',
    ...names.map((n) => n + ' score'), 'Started', 'Submitted'];
  const lines = [head.map(csvCell).join(',')];
  r.rows.forEach((x) => {
    const ss = x.section_scores || {};
    lines.push([
      x.rank ?? '', x.name, x.roll_no, x.email, x.phone, x.department, x.status, x.violations, x.flags, x.answered, x.score, x.total,
      x.total ? ((x.score / x.total) * 100).toFixed(1) : '',
      ...[1, 2, 3].map((n) => (ss[n] ? `${ss[n].score}/${ss[n].total}` : '')),
      x.started_at, x.submitted_at,
    ].map(csvCell).join(','));
  });
  res.set({ 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename=exam-results' + (top ? '-top' + top : '') + (dept ? '-' + dept.replace(/[^A-Za-z0-9-]+/g, '_') : '') + '.csv' });
  res.send('﻿' + lines.join('\n'));
}));

app.get('/api/admin/attempt/:id', admin, wrap(async (req, res) => {
  const a = (await pool.query(LIST_SQL + ' where a.id = $1', [req.params.id])).rows[0];
  if (!a) return res.status(404).json({ error: 'Not found' });
  const order = (await pool.query('select question_order from attempts where id = $1', [req.params.id])).rows[0].question_order || {};
  const ans = await pool.query('select question_id, selected from answers where attempt_id = $1', [req.params.id]);
  const given = new Map(ans.rows.map((x) => [x.question_id, x.selected]));
  const ids = Object.values(order).flat();
  const qs = ids.length ? (await pool.query('select * from questions where id = any($1)', [ids])).rows : [];
  const byId = new Map(qs.map((q) => [q.id, q]));
  const items = ids.map((id, i) => {
    const q = byId.get(id);
    return q && { no: i + 1, section: q.section, text: q.text, options: q.options, correct: q.correct, selected: given.get(id) ?? null };
  }).filter(Boolean);
  const viol = (await pool.query('select type, counted, created_at from violations where attempt_id = $1 order by id', [req.params.id])).rows;
  res.json({ attempt: a, items, violations: viol });
}));

app.post('/api/admin/attempt/:id/end', admin, wrap(async (req, res) => {
  await finalize(Number(req.params.id), 'admin_ended');
  res.json({ ok: true });
}));

// ---------- static frontend ----------
const here = path.dirname(fileURLToPath(import.meta.url));
const dist = process.env.WEB_DIST || path.resolve(here, '../../web/dist');
if (fs.existsSync(dist)) {
  // hashed assets may be cached for long; index.html must always be fresh so a redeploy is picked up immediately
  app.use(express.static(dist, { maxAge: '7d', index: false, setHeaders: (res, p) => { if (p.endsWith('.html')) res.set('Cache-Control', 'no-cache'); } }));
  app.get(/^\/(?!api).*/, (req, res) => res.sendFile(path.join(dist, 'index.html'), { headers: { 'Cache-Control': 'no-cache' } }));
}

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

// auto-submit anything whose time ran out even if the student's browser is gone
async function sweep() {
  try {
    const r = await pool.query("select id from attempts where status = 'in_progress' and ends_at < now() - interval '5 seconds'");
    for (const x of r.rows) await finalize(x.id, 'time_up');
    return r.rows.length;
  } catch (e) {
    console.error('sweep failed', e.message);
    return 0;
  }
}

async function main() {
  for (let i = 0; ; i++) {
    try { await init(); break; } catch (e) {
      if (i > 20) throw e;
      console.log('waiting for database...', e.message);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  setInterval(sweep, 15000);
  app.listen(PORT, () => console.log('Exam server on :' + PORT));
}
// on Vercel the platform calls the exported app per request; the schema is created once with `npm run db:init`
if (!process.env.VERCEL) main();

export default app;
