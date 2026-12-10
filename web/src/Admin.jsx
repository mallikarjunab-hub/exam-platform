import React, { useEffect, useState } from 'react';
import { api } from './api.js';

// every admin request: a 401 (session expired, server secret changed) sends the admin back to the login form
const A = async (path, opts = {}) => {
  try {
    return await api(path, { ...opts, tokenKey: 'admin' });
  } catch (e) {
    if (e.status === 401) window.dispatchEvent(new Event('admin-logout'));
    throw e;
  }
};
const LoadError = ({ what, msg, retry }) => (
  <p className="err">Could not load {what}: {msg}. {retry && <button className="link" onClick={retry}>Try again</button>}</p>
);
const fmtT = (t) => (t ? new Date(t).toLocaleTimeString() : '-');

export default function Admin() {
  const [authed, setAuthed] = useState(!!localStorage.getItem('admin'));
  const [tab, setTab] = useState('live');
  const [pw, setPw] = useState('');
  const [err, setErr] = useState('');

  async function login(e) {
    e.preventDefault();
    try {
      const r = await api('/admin/login', { method: 'POST', body: { password: pw } });
      localStorage.setItem('admin', r.token);
      setErr('');
      setAuthed(true);
    } catch (e2) { setErr(e2.message); }
  }
  const logout = () => { localStorage.removeItem('admin'); setAuthed(false); };
  useEffect(() => {
    const expired = () => { localStorage.removeItem('admin'); setAuthed(false); setErr('Your admin session expired. Log in again.'); };
    window.addEventListener('admin-logout', expired);
    return () => window.removeEventListener('admin-logout', expired);
  }, []);

  if (!authed) {
    return (
      <div className="center"><div className="card">
        <h1>Admin login</h1>
        <form onSubmit={login}>
          <label>Password<input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus /></label>
          {err && <p className="err">{err}</p>}
          <button className="primary">Login</button>
        </form>
      </div></div>
    );
  }

  return (
    <div className="admin">
      <header>
        <strong>Exam admin</strong>
        <nav>
          {['live', 'results', 'questions', 'settings'].map((t) => (
            <button key={t} className={tab === t ? 'tab on' : 'tab'} onClick={() => setTab(t)}>{t[0].toUpperCase() + t.slice(1)}</button>
          ))}
        </nav>
        <button className="link" onClick={logout}>Logout</button>
      </header>
      <main className="admin-main">
        {tab === 'live' && <Live onAuthFail={logout} />}
        {tab === 'results' && <Results />}
        {tab === 'questions' && <Questions />}
        {tab === 'settings' && <Settings />}
      </main>
    </div>
  );
}

function Live({ onAuthFail }) {
  const [d, setD] = useState(null);
  const [open, setOpen] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let on = true;
    const f = () => A('/admin/live')
      .then((x) => { if (on) { setD(x); setErr(''); } })
      .catch((e) => { if (e.status === 401) onAuthFail(); else if (on) setErr(e.message); });
    f();
    const t = setInterval(f, 5000);
    return () => { on = false; clearInterval(t); };
  }, []);
  if (!d) return err ? <LoadError what="live data" msg={err} /> : <p>Loading...</p>;
  const c = d.counts;
  return (
    <>
      <div className="stats">
        <Stat n={d.rows.length} l="Registered" />
        <Stat n={c.in_progress} l="Writing now" />
        <Stat n={c.submitted} l="Submitted" />
        <Stat n={c.time_up} l="Time up" />
        <Stat n={c.auto_ended} l="Auto-ended (cheating)" hot />
        <Stat n={d.rows.filter((r) => r.flags).length} l="Flagged (extensions / screens)" hot />
      </div>
      {err && <p className="err">Live data is not updating ({err}). Retrying every 5 seconds.</p>}
      <p className="muted">Refreshes every 5 seconds. "Last seen" over 60 s ago while writing usually means the student lost connection.</p>
      <Table rows={d.rows} now={d.now} onOpen={setOpen} />
      {open && <AttemptModal id={open} onClose={() => setOpen(null)} />}
    </>
  );
}

const Stat = ({ n, l, hot }) => <div className={'stat' + (hot && n ? ' hot' : '')}><b>{n || 0}</b><span>{l}</span></div>;

function Table({ rows, now, onOpen, showScore, rank }) {
  const [q, setQ] = useState('');
  const f = rows.filter((r) => !q || [r.name, r.roll_no, r.email, r.department].join(' ').toLowerCase().includes(q.toLowerCase()));
  return (
    <>
      <input className="search" placeholder="Search name / roll no / department" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="tbl-wrap"><table>
        <thead><tr>
          {rank && <th>#</th>}<th>Name</th><th>Roll no</th><th>Department</th><th>Status</th><th>Answered</th><th>Violations</th><th title="Extensions, side panels or a second screen detected">Flags</th>
          {showScore ? <th>Score</th> : <th>Last seen</th>}<th>Started</th><th>Submitted</th><th></th>
        </tr></thead>
        <tbody>
          {f.map((r) => {
            const stale = r.status === 'in_progress' && r.last_seen && now - new Date(r.last_seen).getTime() > 60000;
            return (
              <tr key={r.attempt_id} className={r.status === 'auto_ended' ? 'bad' : ''}>
                {rank && <td className="rank">{r.rank}</td>}<td>{r.name}</td><td>{r.roll_no}</td><td>{r.department}</td>
                <td><span className={'pill ' + r.status}>{r.status.replace('_', ' ')}</span></td>
                <td>{r.answered}</td>
                <td className={r.violations >= 3 ? 'hot' : ''}>{r.violations}</td>
                <td className={r.flags ? 'hot' : ''}>{r.flags ? '⚠ ' + r.flags : '-'}</td>
                {showScore ? <td><b>{r.score ?? '-'}</b> / {r.total ?? '-'}</td>
                  : <td className={stale ? 'hot' : ''}>{r.status === 'in_progress' ? fmtT(r.last_seen) + (stale ? ' (offline?)' : '') : '-'}</td>}
                <td>{fmtT(r.started_at)}</td><td>{fmtT(r.submitted_at)}</td>
                <td><button className="link" onClick={() => onOpen(r.attempt_id)}>View</button></td>
              </tr>
            );
          })}
          {!f.length && <tr><td colSpan="11" className="muted">No students yet.</td></tr>}
        </tbody>
      </table></div>
    </>
  );
}

const SORTS = {
  score: ['Score: high to low', (x, y) => y.score - x.score || x.violations - y.violations || new Date(x.submitted_at) - new Date(y.submitted_at)],
  score_asc: ['Score: low to high', (x, y) => x.score - y.score],
  name: ['Name A-Z', (x, y) => x.name.localeCompare(y.name)],
  roll: ['Roll no', (x, y) => x.roll_no.localeCompare(y.roll_no, undefined, { numeric: true })],
  violations: ['Most violations', (x, y) => y.violations - x.violations],
  submitted: ['Submitted: earliest first', (x, y) => new Date(x.submitted_at) - new Date(y.submitted_at)],
};
const TOPS = [0, 10, 25, 50, 100, 200];

function Results() {
  const [rows, setRows] = useState(null);
  const [open, setOpen] = useState(null);
  const [sort, setSort] = useState('score');
  const [top, setTop] = useState(0);
  const [dept, setDept] = useState('');
  const [err, setErr] = useState('');
  const load = () => { setErr(''); A('/admin/results').then(setRows).catch((e) => setErr(e.message)); };
  useEffect(load, []);
  if (!rows) return err ? <LoadError what="results" msg={err} retry={load} /> : <p>Loading...</p>;
  const tok = localStorage.getItem('admin');
  // rank is always by score (ties: fewer violations, then earlier submission), whatever the table is sorted by
  const ranked = [...rows].map((r) => ({ ...r, score: r.score ?? 0 })).sort(SORTS.score[1]).map((r, i) => ({ ...r, rank: i + 1 }));
  const depts = [...new Set(rows.map((r) => r.department).filter(Boolean))].sort();
  let shown = ranked.filter((r) => !dept || r.department === dept);
  if (top) shown = shown.slice(0, top);
  shown = [...shown].sort(SORTS[sort][1]);
  const csv = '/api/admin/results.csv?t=' + tok + (top ? '&top=' + top : '') + (dept ? '&department=' + encodeURIComponent(dept) : '');
  return (
    <>
      <div className="row filters">
        <label>Show <select value={top} onChange={(e) => setTop(Number(e.target.value))}>{TOPS.map((n) => <option key={n} value={n}>{n ? 'Top ' + n : 'All'}</option>)}</select></label>
        <label>Department <select value={dept} onChange={(e) => setDept(e.target.value)}><option value="">All</option>{depts.map((d) => <option key={d} value={d}>{d}</option>)}</select></label>
        <label>Sort <select value={sort} onChange={(e) => setSort(e.target.value)}>{Object.entries(SORTS).map(([k, v]) => <option key={k} value={k}>{v[0]}</option>)}</select></label>
      </div>
      <div className="row">
        <a className="btn primary" href={csv} download>Download {top ? 'top ' + top : 'all'}{dept ? ' · ' + dept : ''} as CSV (Excel)</a>
        <span className="muted">{shown.length} of {rows.length} completed shown · ranked by score, ties by fewer violations then earlier submission</span>
      </div>
      <Table rows={shown} now={Date.now()} onOpen={setOpen} showScore rank />
      {open && <AttemptModal id={open} onClose={() => setOpen(null)} />}
    </>
  );
}

function AttemptModal({ id, onClose }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  const load = () => A('/admin/attempt/' + id).then((x) => { setD(x); setErr(''); }).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, [id]);
  async function end() {
    if (!confirm('Force-submit this student now? Their answers so far will be graded.')) return;
    try {
      await A(`/admin/attempt/${id}/end`, { method: 'POST' });
    } catch (e) {
      setErr('Force submit failed: ' + e.message);
      return;
    }
    load();
  }
  if (!d) {
    if (!err) return null;
    return (
      <div className="overlay" onClick={onClose}>
        <div className="card modal" onClick={(e) => e.stopPropagation()}>
          <LoadError what="this attempt" msg={err} retry={load} />
          <button className="link" onClick={onClose}>Close</button>
        </div>
      </div>
    );
  }
  const a = d.attempt;
  const L = (i) => String.fromCharCode(65 + i);
  return (
    <div className="overlay" onClick={onClose}>
      <div className="card modal" onClick={(e) => e.stopPropagation()}>
        <div className="row between">
          <h2>{a.name} <span className="muted">({a.roll_no})</span></h2>
          <button className="link" onClick={onClose}>Close</button>
        </div>
        <p className="muted">{a.email} · {a.phone} · {a.department}</p>
        {err && <p className="err">{err}</p>}
        <p>Status: <b>{a.status}</b>{a.end_reason ? ` (${a.end_reason})` : ''} · Violations: <b>{a.violations}</b>{a.flags ? <> · <span className="hot">Cheating flags: <b>{a.flags}</b></span></> : null}
          {a.score !== null && <> · Score: <b>{a.score}/{a.total}</b></>}
          {a.status === 'in_progress' && <> · <button className="link" onClick={end}>Force submit</button></>}
        </p>
        {a.section_scores && (
          <p>{Object.entries(a.section_scores).map(([s, v]) => <span key={s} className="pill">Section {s}: {v.score}/{v.total}</span>)}</p>
        )}
        {!!d.violations.length && (
          <details><summary>Violation log ({d.violations.length})</summary>
            <ul className="viol-log">{d.violations.map((v, i) => <li key={i} className={/^(extension|side_panel|multiple_screens)/.test(v.type) ? 'hot' : ''}>{fmtT(v.created_at)} — {v.type}{v.counted ? '' : ' (not counted)'}</li>)}</ul>
          </details>
        )}
        <h3>Answers</h3>
        {a.status === 'registered' ? <p className="muted">Not started yet.</p> : (
          <ol className="review">
            {d.items.map((it) => {
              const ok = it.selected === it.correct;
              return (
                <li key={it.no} className={it.selected === null ? 'skip' : ok ? 'ok' : 'wrong'}>
                  <div className="muted small">Section {it.section}</div>
                  <div>{it.text}</div>
                  <div className="small">
                    Chosen: <b>{it.selected === null ? 'Not answered' : L(it.selected) + '. ' + it.options[it.selected]}</b>
                    {!ok && <> · Correct: {L(it.correct)}. {it.options[it.correct]}</>}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </div>
  );
}

function Questions() {
  const [qs, setQs] = useState([]);
  const [msg, setMsg] = useState('');
  const [replace, setReplace] = useState(false);
  const load = () => A('/admin/questions').then(setQs).catch((e) => setMsg('Could not load questions: ' + e.message));
  useEffect(() => { load(); }, []);

  async function upload(e) {
    const file = e.target.files[0];
    if (!file) return;
    e.target.value = '';
    const form = new FormData();
    form.append('file', file);
    try {
      let url = '/admin/questions/upload' + (replace ? '?replace=1' : '');
      let r;
      try {
        r = await A(url, { method: 'POST', form });
      } catch (err) {
        if (err.status === 409 && confirm(err.message + '\n\nDelete ALL students, answers and questions and start fresh?')) {
          r = await A(url + '&force=1', { method: 'POST', form });
        } else throw err;
      }
      setMsg(`Added ${r.added} questions.`);
      load();
    } catch (err) {
      setMsg(err.message + (err.data && err.data.details ? '\n' + err.data.details.join('\n') : ''));
    }
  }

  async function del(id) {
    if (!confirm('Delete this question?')) return;
    try {
      await A('/admin/questions/' + id, { method: 'DELETE' });
    } catch (e) {
      setMsg('Not deleted: ' + e.message);
      return;
    }
    load();
  }

  const bySec = [1, 2, 3].map((s) => qs.filter((q) => q.section === s).length);
  const tok = localStorage.getItem('admin');
  return (
    <>
      <div className="stats">
        {bySec.map((n, i) => <Stat key={i} n={n} l={`Section ${i + 1} questions`} />)}
        <Stat n={qs.length} l="Total" />
      </div>
      <div className="card flat">
        <h3>Upload questions (CSV or Excel)</h3>
        <p className="muted">Columns: <code>section, question, option_a, option_b, option_c, option_d, correct</code>. "correct" is the letter (A–D). Up to option_f is allowed. <a href={'/api/admin/template.csv?t=' + tok} download>Download template</a></p>
        <label className="row"><input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} /> Replace existing questions (instead of adding)</label>
        <input type="file" accept=".csv,.xlsx,.xls" onChange={upload} />
        {msg && <pre className="msg">{msg}</pre>}
      </div>
      <div className="tbl-wrap"><table>
        <thead><tr><th>#</th><th>Sec</th><th>Question</th><th>Options</th><th>Correct</th><th></th></tr></thead>
        <tbody>
          {qs.map((q) => (
            <tr key={q.id}>
              <td>{q.id}</td><td>{q.section}</td><td>{q.text}</td>
              <td className="small">{q.options.map((o, i) => <div key={i}>{String.fromCharCode(65 + i)}. {o}</div>)}</td>
              <td><b>{String.fromCharCode(65 + q.correct)}</b></td>
              <td><button className="link" onClick={() => del(q.id)}>Delete</button></td>
            </tr>
          ))}
        </tbody>
      </table></div>
    </>
  );
}

function Settings() {
  const [s, setS] = useState(null);
  const [saved, setSaved] = useState('');
  const [err, setErr] = useState('');
  const load = () => { setErr(''); A('/admin/settings').then(setS).catch((e) => setErr(e.message)); };
  useEffect(load, []);
  if (!s) return err ? <LoadError what="settings" msg={err} retry={load} /> : <p>Loading...</p>;
  const set = (k, v) => setS({ ...s, [k]: v });
  async function save(e) {
    e.preventDefault();
    try {
      setS(await A('/admin/settings', { method: 'PUT', body: s }));
    } catch (e2) {
      setErr('Not saved: ' + e2.message);
      return;
    }
    setErr('');
    setSaved('Saved.');
    setTimeout(() => setSaved(''), 2000);
  }
  return (
    <form className="card flat settings" onSubmit={save}>
      <label>Exam duration (minutes)<input type="number" min="1" value={s.duration_minutes} onChange={(e) => set('duration_minutes', e.target.value)} /></label>
      <label>Violations allowed before auto-end<input type="number" min="1" value={s.max_violations} onChange={(e) => set('max_violations', e.target.value)} /></label>
      <label>Questions per section shown to each student (0 = all in bank)<input type="number" min="0" value={s.per_section} onChange={(e) => set('per_section', e.target.value)} /></label>
      {[0, 1, 2].map((i) => (
        <label key={i}>Section {i + 1} name<input value={s.section_names[i] || ''} onChange={(e) => { const n = [...s.section_names]; n[i] = e.target.value; set('section_names', n); }} /></label>
      ))}
      <label className="row"><input type="checkbox" checked={s.exam_open} onChange={(e) => set('exam_open', e.target.checked)} /> Exam open (students can register and start)</label>
      <label className="row"><input type="checkbox" checked={s.show_result} onChange={(e) => set('show_result', e.target.checked)} /> Show score to students after submission</label>
      {err && <p className="err">{err}</p>}
      <div className="row"><button className="primary">Save</button><span className="muted">{saved}</span></div>
    </form>
  );
}

