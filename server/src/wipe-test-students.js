// Deletes the load-test / test students (emails ending in @example.com) and everything they wrote.
// Real students, questions and settings are kept.  Usage: DATABASE_URL=... DB_SSL=1 npm run wipe:test
import { pool } from './db.js';
const ids = "select a.id from attempts a join students s on s.id = a.student_id where s.email like '%@example.com'";
const c = await pool.connect();
try {
  await c.query('begin');
  await c.query(`delete from answers where attempt_id in (${ids})`);
  await c.query(`delete from violations where attempt_id in (${ids})`);
  await c.query("delete from attempts where student_id in (select id from students where email like '%@example.com')");
  const r = await c.query("delete from students where email like '%@example.com'");
  await c.query('commit');
  console.log(`Removed ${r.rowCount} test students`);
} catch (e) {
  await c.query('rollback');
  throw e;
} finally {
  c.release();
  await pool.end();
}
