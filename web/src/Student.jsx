import React, { useEffect, useState } from 'react';
import { api } from './api.js';
import Exam from './Exam.jsx';
import { AuthShell } from './Brand.jsx';
import { BRAND } from './brand.js';
import { scanExtensions, multipleScreens } from './proctor.js';

const canFullscreen = !!document.documentElement.requestFullscreen;
const DEPARTMENTS = ['CSE', 'ISE', 'AI & ML', 'AI & DS', 'ECE', 'EEE', 'Mechanical', 'Civil', 'Other'];

export default function Student() {
  const [stage, setStage] = useState(localStorage.getItem('token') ? 'loading' : 'register');
  const [state, setState] = useState(null);
  const [pub, setPub] = useState(null);
  const [startErr, setStartErr] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    api('/public').then(setPub).catch(() => {});
    if (localStorage.getItem('token')) load();
  }, []);

  function route(d) {
    setState(d);
    setStage(d.status === 'in_progress' ? 'ready' : d.status === 'registered' ? 'instructions' : 'done');
  }

  async function load() {
    try {
      route(await api('/exam'));
    } catch (e) {
      if (e.status === 401) {
        localStorage.removeItem('token');
        setStage('register');
      } else {
        setStage('error');
      }
    }
  }

  async function begin() {
    // must run directly inside the click handler so the browser allows fullscreen
    try { await document.documentElement.requestFullscreen(); } catch { /* handled below */ }
    if (!document.fullscreenElement) {
      setStartErr('Fullscreen was blocked. Allow fullscreen for this site and click Start again.');
      return;
    }
    setStartErr('');
    try {
      const d = await api('/start', { method: 'POST' });
      if (d.token) localStorage.setItem('token', d.token); // fresh token for the length of the exam
      route(d);
      setStage('exam');
    } catch (e) {
      setStartErr(e.message);
      if (document.fullscreenElement) document.exitFullscreen();
    }
  }

  // shared college desktops: forget this student's session so the next one starts at registration
  function reset() {
    localStorage.removeItem('token');
    setState(null);
    setStartErr('');
    setStage('register');
  }

  // the server rejected the session mid-exam: back to registration, which resumes the same attempt
  function expired() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    reset();
    setNotice('Your session expired. Register again with the same roll number, university email and phone to continue: your saved answers are kept and the timer keeps running. If it says the attempt is open elsewhere, wait a minute and try again.');
  }

  const minutes = pub ? pub.durationMinutes : 45;
  const maxV = pub ? pub.maxViolations : 5;
  const baseFacts = [`${pub && pub.questions ? pub.questions : 60} multiple-choice questions`, `${minutes} minutes, no negative marking`, BRAND.sections];

  if (stage === 'loading') return <AuthShell facts={baseFacts}><p className="muted">Loading…</p></AuthShell>;
  if (stage === 'error') return <AuthShell facts={baseFacts}><div className="card"><h2>Cannot reach the server</h2><p className="muted">Check your connection and try again.</p><button className="primary block" onClick={load}>Retry</button></div></AuthShell>;
  if (stage === 'register') return <Register notice={notice} facts={baseFacts} departments={(pub && pub.departments) || DEPARTMENTS} open={pub ? pub.open : true} onDone={(t) => { setNotice(''); localStorage.setItem('token', t); setStage('loading'); load(); }} />;
  if (stage === 'exam') return <Exam initial={state} onExpired={expired} onFinish={(d) => { if (document.fullscreenElement) document.exitFullscreen(); route(d); }} />;

  if (stage === 'done') {
    const label = {
      submitted: 'Your test has been submitted.',
      time_up: 'Time is up — your answers were submitted automatically.',
      auto_ended: 'Your test was ended automatically because the maximum number of violations was reached. Your answers so far were submitted.',
    }[state.status];
    return (
      <AuthShell facts={[{ text: 'Registered' }, { text: 'Test completed' }, { text: 'Answers recorded' }]}>
        <div className="card">
          <p className="eyebrow">Done</p>
          <h1>Thank you, {state.name.split(' ')[0]}</h1>
          <p>{label}</p>
          {state.result && <div className="score">{state.result.score} / {state.result.total}</div>}
          <p className="muted small">Your attempt is locked. Click below to clear this computer for the next student.</p>
          <button className="primary block" onClick={reset}>Done — next student</button>
        </div>
      </AuthShell>
    );
  }

  return (
    <Onboarding
      name={state.name}
      settings={state.settings}
      resume={stage === 'ready'}
      err={startErr}
      canFullscreen={canFullscreen}
      maxV={maxV}
      onStart={begin}
      onSwitch={stage === 'ready' ? null : reset}
    />
  );
}

function Register({ onDone, open, facts, departments, notice }) {
  const [f, setF] = useState({ name: '', email: '', rollNo: '', department: '', specialization: '', phone: '' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      const r = await api('/register', { method: 'POST', body: f });
      onDone(r.token);
    } catch (e2) {
      setErr(e2.message);
      setBusy(false);
    }
  }

  return (
    <AuthShell facts={facts}>
      <form onSubmit={submit} noValidate={false}>
        <p className="eyebrow">Register</p>
        <h1>Let's get you registered</h1>
        <p className="sub">Enter your details exactly as per college records. You can attempt this assessment only once, so double-check your roll number before continuing.</p>
        {!open && <p className="err">The exam is not open yet. New registrations are closed.</p>}
        {notice && <p className="err">{notice}</p>}
        <RegField k="name" label="Full name" auto="name" value={f.name} onChange={set('name')} />
        <div className="grid2">
          <RegField k="rollNo" label="Roll / registration number" value={f.rollNo} onChange={set('rollNo')} />
          <RegField k="phone" label="Phone" type="tel" mode="tel" auto="tel" value={f.phone} onChange={set('phone')} />
        </div>
        <div className="grid2">
          <RegField k="email" label="University email" type="email" mode="email" auto="email" value={f.email} onChange={set('email')} />
          <div className="field">
            <label htmlFor="department">Branch / Department</label>
            <select id="department" required value={f.department} onChange={set('department')}>
              <option value="">Select…</option>
              {departments.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </div>
        </div>
        {f.department === 'Other' && (
          <div className="field">
            <label htmlFor="specialization">Your specialization</label>
            <input id="specialization" required minLength={2} maxLength={60} placeholder="e.g. Biotechnology" value={f.specialization} onChange={set('specialization')} />
          </div>
        )}
        {err && <p className="err">{err}</p>}
        <button className="primary" disabled={busy}>{busy ? 'Please wait…' : 'Continue'}</button>
      </form>
    </AuthShell>
  );
}

// defined at module level so React keeps the same input element (and focus) across keystrokes
function RegField({ k, label, type, mode, auto, value, onChange }) {
  return (
    <div className="field">
      <label htmlFor={k}>{label}</label>
      <input id={k} required type={type || 'text'} inputMode={mode} autoComplete={auto} value={value} onChange={onChange} />
    </div>
  );
}

function Onboarding({ name, settings, resume, err, canFullscreen, onStart, onSwitch }) {
  const steps = ['Welcome', 'How the test works', 'Test security'];
  const [step, setStep] = useState(resume ? 2 : 0);
  const s = settings;
  const facts = steps.map((t, i) => ({ text: t, on: i <= step }));
  const last = step === steps.length - 1;
  // pre-start check: extensions must be off before a new test starts (re-checked every few seconds)
  const [ext, setExt] = useState([]);
  const [screens, setScreens] = useState(false);
  useEffect(() => {
    if (!last) return undefined;
    const check = () => { setExt(scanExtensions()); setScreens(!!multipleScreens()); };
    check();
    const t = setInterval(check, 3000);
    return () => clearInterval(t);
  }, [last]);
  const blocked = !resume && ext.length > 0;

  return (
    <AuthShell facts={facts}>
      <div className="onb-body">
        {step === 0 && (
          <>
            <p className="eyebrow">Welcome</p>
            <h2>Hello, {name.split(' ')[0]} — you're attempting the {BRAND.title}</h2>
            <p>Before the test starts, these screens explain how the test works and what is monitored. It takes a minute, and the {s.durationMinutes}-minute timer has <b>not</b> started yet.</p>
            {onSwitch && <p className="small muted">Not {name.split(' ')[0]}? <button className="link" onClick={onSwitch}>Switch student</button></p>}
            <div className="pillrow">
              <span className="pill">{s.durationMinutes} minutes</span>
              <span className="pill">3 sections</span>
              <span className="pill">One attempt</span>
              <span className="pill">No negative marking</span>
            </div>
          </>
        )}
        {step === 1 && (
          <>
            <p className="eyebrow">Before you begin</p>
            <h2>How the test works</h2>
            <div className="stage-card"><div className="stage-num">01</div><div><b>Three sections</b><span>{s.sectionNames.join(' · ')}. Questions inside each section appear in a random order that is unique to you.</span></div></div>
            <div className="stage-card"><div className="stage-num">02</div><div><b>Answers save instantly</b><span>Every option you click is saved on the server. You can change an answer any time before submitting.</span></div></div>
            <div className="stage-card"><div className="stage-num">03</div><div><b>Move freely</b><span>Switch sections from the top bar and jump to any question from the palette. Green cells are answered.</span></div></div>
            <div className="stage-card"><div className="stage-num">04</div><div><b>When time runs out</b><span>The test submits itself. Saved answers count as final; unanswered questions score zero.</span></div></div>
          </>
        )}
        {step === 2 && (
          <>
            <p className="eyebrow">Last step</p>
            <h2>Test security</h2>
            <div className="rule-box"><span className="swatch" /><div><b>Fullscreen for the full {s.durationMinutes} minutes</b>The test opens in fullscreen. Leaving fullscreen, switching tabs or apps, or minimizing the window is detected.</div></div>
            <div className="rule-box"><span className="swatch warn" /><div><b>{s.maxViolations} violations end the test</b>Each detection counts as one violation and shows a warning. At {s.maxViolations}, the test ends automatically and is graded from the answers so far.</div></div>
            <div className="rule-box"><span className="swatch danger" /><div><b>No copying</b>Copy, paste, cut, right-click, screenshots and developer tools are disabled and logged.</div></div>
            <div className="rule-box"><span className="swatch ok" /><div><b>If your browser crashes</b>Open the page again and register with the same roll number and university email — you continue where you left off; the timer keeps running.</div></div>
            <div className="rule-box"><span className="swatch danger" /><div><b>No extensions, AI tools or second screens</b>Browser extensions (AI assistants, sidebars, writing or translation tools), side panels, split screen and extra monitors are detected and reported. Using one counts as a violation.</div></div>
            {ext.length > 0 && (
              <div className="err">
                <b>Browser extensions detected:</b> {ext.join(', ')}.<br />
                {resume ? 'This is reported to the invigilator. Turn them off now.' : 'Turn them off and reload this page, or open the test in an Incognito / InPrivate window (extensions are off there). You cannot start until they are gone.'}
              </div>
            )}
            {screens && <p className="err">A second screen is connected. Disconnect it before starting: it is reported to the invigilator.</p>}
            {!canFullscreen && <p className="err">This browser does not support fullscreen. Please use Chrome, Edge or Firefox on a laptop or desktop.</p>}
            {err && <p className="err">{err}</p>}
            <p className="muted small">Click below only when you are ready — the timer starts immediately.</p>
          </>
        )}
      </div>
      <div className="onb-dots">{steps.map((_, i) => <span key={i} className={i === step ? 'active' : ''} />)}</div>
      <div className="onb-nav">
        <button className="ghost" onClick={() => setStep(Math.max(0, step - 1))} disabled={step === 0}>Back</button>
        {last
          ? <button className="primary" disabled={!canFullscreen || blocked} onClick={onStart}>{resume ? 'Resume test' : 'Start test'}</button>
          : <button className="primary" onClick={() => setStep(step + 1)}>Continue</button>}
      </div>
    </AuthShell>
  );
}
