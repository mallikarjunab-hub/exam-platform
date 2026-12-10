import pg from 'pg';

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://exam:exam@localhost:5432/exam',
  // on Vercel each server copy keeps one connection (Supabase's pooler caps clients at 200); Supabase's pooler shares them out
  max: Number(process.env.PG_POOL_MAX) || (process.env.VERCEL ? 1 : 25),
  // hosted databases (Supabase) need TLS; their certificate chain is not in Node's default store
  ssl: process.env.DB_SSL === '1' ? { rejectUnauthorized: false } : undefined,
  // close idle connections quickly so frozen server copies don't sit on Supabase's 200-client limit
  idleTimeoutMillis: process.env.VERCEL ? 5000 : 10000,
});
// Vercel: release idle clients before a server copy is suspended (package only installed for the Vercel build)
if (process.env.VERCEL) {
  const { attachDatabasePool } = await import('@vercel/functions');
  attachDatabasePool(pool);
}
// When Supabase's pooler is momentarily full (EMAXCONN), wait briefly and retry instead of failing the student.
const isFull = (e) => /EMAXCONN|max client connections|too many clients/i.test(String(e && e.message));
async function withRetry(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= 6 || !isFull(e)) throw e;
      await new Promise((r) => setTimeout(r, 200 * 2 ** i + Math.random() * 200));
    }
  }
}
const rawQuery = pool.query.bind(pool);
const rawConnect = pool.connect.bind(pool);
pool.query = (...args) => withRetry(() => rawQuery(...args));
// pg's own pool.query calls connect(callback) internally: leave that form untouched
pool.connect = (cb) => (cb ? rawConnect(cb) : withRetry(() => rawConnect()));
// an idle client dropped by Postgres emits 'error' on the pool; without a listener Node exits mid-exam
pool.on('error', (e) => console.error('pg idle client error:', e.message));

const DEFAULTS = {
  duration_minutes: 45,
  exam_open: true,
  max_violations: 5,
  per_section: 0, // 0 = use every question in the bank for that section
  show_result: false,
  section_names: ['Section 1', 'Section 2', 'Section 3'],
};

export async function init() {
  await pool.query(`
    create table if not exists settings (key text primary key, value jsonb not null);
    create table if not exists students (
      id serial primary key,
      name text not null,
      email text not null,
      roll_no text not null unique,
      college text not null,
      phone text,
      created_at timestamptz not null default now()
    );
    create table if not exists questions (
      id serial primary key,
      section int not null,
      text text not null,
      options jsonb not null,
      correct int not null
    );
    create table if not exists attempts (
      id serial primary key,
      student_id int not null unique references students(id),
      status text not null default 'registered',
      started_at timestamptz,
      ends_at timestamptz,
      submitted_at timestamptz,
      end_reason text,
      violations int not null default 0,
      score int,
      total int,
      section_scores jsonb,
      question_order jsonb,
      last_seen timestamptz,
      ip text,
      user_agent text
    );
    create table if not exists answers (
      attempt_id int not null references attempts(id),
      question_id int not null,
      selected int,
      updated_at timestamptz not null default now(),
      primary key (attempt_id, question_id)
    );
    create table if not exists violations (
      id serial primary key,
      attempt_id int not null references attempts(id),
      type text not null,
      counted boolean not null,
      created_at timestamptz not null default now()
    );
    alter table students add column if not exists department text;
    alter table students alter column college drop not null;
    create index if not exists idx_attempts_status on attempts(status);
    create index if not exists idx_violations_attempt on violations(attempt_id);
  `);
  // one person = one attempt: emails must be unique. Guarded separately so a database that already holds
  // duplicate emails (from before this rule) still boots; the register route enforces the rule either way.
  try {
    await pool.query('create unique index if not exists idx_students_email on students(email)');
  } catch (e) {
    console.warn('email uniqueness index not created (duplicate emails exist):', e.message);
  }
}

let cache = null;
let cacheAt = 0;

export async function getSettings() {
  if (cache && Date.now() - cacheAt < 3000) return cache;
  const r = await pool.query('select key, value from settings');
  const s = { ...DEFAULTS };
  for (const row of r.rows) s[row.key] = row.value;
  cache = s;
  cacheAt = Date.now();
  return s;
}

export const SETTING_KEYS = Object.keys(DEFAULTS);

export async function setSettings(patch) {
  for (const k of Object.keys(DEFAULTS)) {
    if (patch[k] === undefined) continue;
    await pool.query(
      `insert into settings(key, value) values ($1, $2::jsonb)
       on conflict (key) do update set value = excluded.value`,
      [k, JSON.stringify(patch[k])]
    );
  }
  cache = null;
  return getSettings();
}
