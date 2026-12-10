import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { LogoRow } from './Brand.jsx';
import { BRAND } from './brand.js';
import { startProctor, frameSrc } from './proctor.js';

const COUNTED = ['fullscreen_exit', 'tab_switch', 'window_blur', 'extension_used', 'side_panel'];
const MESSAGES = {
  extension_used: 'Using a browser extension during the test is not allowed.',
  side_panel: 'Close the side panel or split screen and keep the test full width.',
};

function fmt(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}

export default function Exam({ initial, onFinish, onExpired }) {
  const { sections, settings } = initial;
  const offset = useRef(initial.serverNow - Date.now());
  const [secIdx, setSecIdx] = useState(0);
  const [qIdx, setQIdx] = useState(0);
  const [answers, setAnswers] = useState(initial.answers || {});
  const answersRef = useRef(initial.answers || {}); // latest answers for the submit body (state is stale inside async callbacks)
  const [violations, setViolations] = useState(initial.violations || 0);
  const [remaining, setRemaining] = useState(initial.endsAt - (Date.now() + offset.current));
  const [isFull, setIsFull] = useState(!!document.fullscreenElement);
  const [toast, setToast] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [confirmWait, setConfirmWait] = useState(0); // seconds before "Submit now" can be clicked
  const [pendingKeys, setPendingKeys] = useState(''); // ids whose answer the server has not confirmed yet, comma-joined
  const [stuck, setStuck] = useState(false); // answers unconfirmed for more than 20 s: warn the student
  const pending = useRef({});
  const pendingSince = useRef(0);
  const expired = useRef(false);
  const lastViolation = useRef(0);
  const finished = useRef(false);
  const everFull = useRef(!!document.fullscreenElement);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // the server no longer accepts this session (token expired, attempt gone): stop and send the student back to register
  function expire() {
    if (expired.current) return;
    expired.current = true;
    finished.current = true;
    onExpired();
  }

  function syncPending() {
    const keys = Object.keys(pending.current);
    if (!keys.length) pendingSince.current = 0;
    else if (!pendingSince.current) pendingSince.current = Date.now();
    setPendingKeys(keys.join(','));
  }

  // the server ended the attempt (violations, admin, time): fetch the final state, retrying until it arrives
  const conclude = useCallback(async () => {
    if (finished.current) return;
    finished.current = true;
    for (let i = 0; ; i++) {
      try { return onFinish(await api('/exam')); } catch (e) { if (e.status === 401) return expire(); }
      setToast('Finishing… check your connection.');
      await sleep(Math.min(10000, 1000 * 2 ** i));
    }
    // eslint-disable-next-line
  }, []);

  const finish = useCallback(async () => {
    if (finished.current) return;
    finished.current = true;
    // the submit carries every answer, so never wait long on the save queue: a hung save must not block Submit
    await Promise.race([flush(), sleep(3000)]);
    // keep trying with backoff; never hand control back while the server still says in_progress
    for (let attempt = 0; ; attempt++) {
      try {
        const d = await api('/submit', { method: 'POST', body: { answers: answersRef.current } });
        if (d.status !== 'in_progress') return onFinish(d);
      } catch (e) { if (e.status === 401) return expire(); }
      try {
        const d = await api('/exam');
        if (d.status !== 'in_progress') return onFinish(d);
      } catch (e) { if (e.status === 401) return expire(); }
      setToast('Submitting… check your connection.');
      await sleep(Math.min(15000, 1000 * 2 ** attempt));
    }
    // eslint-disable-next-line
  }, []);

  // one save at a time, in order: two quick clicks on the same question can never land out of order on the server
  const flushing = useRef(null);
  function flush() {
    if (flushing.current) return flushing.current;
    if (!Object.keys(pending.current).length) return Promise.resolve();
    // The lock is released in finally, and the body always yields first (await null): an async function that
    // finishes synchronously would otherwise clear the lock *before* the assignment below stores it, leaving a
    // resolved promise in the lock forever and every later answer stuck in the queue (the 2026-11-13 exam-day bug).
    flushing.current = (async () => {
      await null;
      try {
        while (Object.keys(pending.current).length) {
          const [qid, sel] = Object.entries(pending.current)[0];
          try {
            await api('/answer', { method: 'POST', body: { questionId: Number(qid), selected: sel } });
            if (pending.current[qid] === sel) delete pending.current[qid];
          } catch (e) {
            if (e.status === 401) { expire(); break; } // session gone: stop; the student is sent back to register
            if (e.status === 400 || e.status === 409) delete pending.current[qid]; // server will never accept it; stop retrying
            else break; // network: retry on next heartbeat (which also carries the pending answers itself)
          }
          syncPending();
        }
      } finally {
        syncPending();
        flushing.current = null;
      }
    })();
    return flushing.current;
  }

  // Sends a request that also carries the unsent answers. It holds the save queue's lock while in flight, so only one
  // answer-carrying request is ever on the wire (an older choice can never land after a newer one); a save already in
  // flight gets up to 3 s to finish first.
  async function sendWithAnswers(path, extra) {
    if (flushing.current) await Promise.race([flushing.current, sleep(3000)]);
    let snap = {};
    let release = null;
    if (!flushing.current && Object.keys(pending.current).length) {
      snap = { ...pending.current };
      let done;
      flushing.current = new Promise((resolve) => { done = resolve; });
      release = () => { flushing.current = null; done(); };
    }
    try {
      const r = await api(path, { method: 'POST', body: { ...extra, answers: snap } });
      for (const [k, v] of Object.entries(snap)) {
        if (pending.current[k] === v && Array.isArray(r.saved) && r.saved.includes(Number(k))) delete pending.current[k];
      }
      syncPending();
      return r;
    } finally {
      if (release) release();
    }
  }

  // the confirm box opens with "Submit now" locked for 2 s: a double click or a misplaced click cannot end the test
  function openConfirm() {
    setConfirming(true);
    setConfirmWait(2);
    let n = 2;
    const t = setInterval(() => { n -= 1; setConfirmWait(n); if (n <= 0) clearInterval(t); }, 1000);
  }

  const report = useCallback(async (type, detail) => {
    if (finished.current) return;
    const counted = COUNTED.includes(type);
    if (counted) {
      // tab switch fires visibilitychange + blur (+ fullscreen exit) together: treat as one event
      const now = Date.now();
      if (now - lastViolation.current < 2500) return;
      lastViolation.current = now;
    }
    try {
      // a counted violation can be the one that ends the test, so it carries the unsent answers to be graded with it
      const r = counted ? await sendWithAnswers('/violation', { type, detail }) : await api('/violation', { method: 'POST', body: { type, detail } });
      setViolations(r.violations);
      if (counted) {
        const left = settings.maxViolations - r.violations;
        setToast(left > 0 ? `${MESSAGES[type] ? MESSAGES[type] + ' ' : ''}Warning: violation ${r.violations} of ${settings.maxViolations}. ${left} left before the test ends.` : '');
      } else if (type === 'extension_detected') {
        setToast(`Browser extension detected (${detail}). This is reported to the invigilator. Using it counts as a violation.`);
      }
      if (r.status !== 'in_progress') await conclude();
    } catch (e) { if (e.status === 401) expire(); /* otherwise offline: the server also tracks via heartbeat */ }
    // eslint-disable-next-line
  }, []);

  // anti-cheat listeners
  useEffect(() => {
    const prevent = (type) => (e) => { e.preventDefault(); report(type); };
    const onFs = () => {
      const full = !!document.fullscreenElement;
      setIsFull(full);
      if (full) everFull.current = true;
      else if (everFull.current) report('fullscreen_exit');
    };
    const onVis = () => { if (document.hidden) report('tab_switch'); };
    // focus moving into an iframe means the student clicked into an extension's panel (this app has no iframes)
    const onBlur = () => setTimeout(() => {
      const el = document.activeElement;
      if (el && el.tagName === 'IFRAME') report('extension_used', frameSrc(el) || 'extension panel');
      else report('window_blur');
    }, 0);
    const onKey = (e) => {
      const k = e.key.toLowerCase();
      const mod = e.ctrlKey || e.metaKey;
      if (mod && ['c', 'v', 'x', 'a', 'p', 's', 'u', 'f'].includes(k)) {
        e.preventDefault();
        report(k === 'v' ? 'paste_attempt' : k === 'c' || k === 'x' ? 'copy_attempt' : 'blocked_shortcut');
      } else if (e.key === 'F12' || (mod && e.shiftKey && ['i', 'j', 'c'].includes(k))) {
        e.preventDefault();
        report('devtools_attempt');
      } else if (e.key === 'PrintScreen') {
        navigator.clipboard && navigator.clipboard.writeText('').catch(() => {});
        report('screenshot_attempt');
      }
    };
    const beforeUnload = (e) => { if (!finished.current) { e.preventDefault(); e.returnValue = ''; } };
    const onDrag = (e) => e.preventDefault();
    const docListeners = [
      ['fullscreenchange', onFs], ['visibilitychange', onVis], ['keydown', onKey],
      ['copy', prevent('copy_attempt')], ['cut', prevent('copy_attempt')], ['paste', prevent('paste_attempt')],
      ['contextmenu', prevent('contextmenu')], ['dragstart', onDrag],
    ];
    for (const [ev, fn] of docListeners) document.addEventListener(ev, fn);
    window.addEventListener('blur', onBlur);
    window.addEventListener('beforeunload', beforeUnload);
    // closing, reloading or navigating away: send unsent answers with a keepalive request, which the browser
    // completes even after the page is gone (the resumed attempt then has them)
    const onHide = () => {
      const snap = { ...pending.current };
      if (finished.current || !Object.keys(snap).length) return;
      try {
        fetch('/api/heartbeat', {
          method: 'POST',
          keepalive: true,
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('token') },
          body: JSON.stringify({ answers: snap }),
        }).catch(() => {});
      } catch { /* best effort */ }
    };
    window.addEventListener('pagehide', onHide);
    const stopProctor = startProctor(report);
    return () => {
      stopProctor();
      for (const [ev, fn] of docListeners) document.removeEventListener(ev, fn);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('pagehide', onHide);
      onHide(); // the exam screen is closing without a page unload (in-app navigation): send unsent answers too
    };
  }, [report]);

  // timer + heartbeat + retry unsaved answers
  useEffect(() => {
    const tick = setInterval(() => {
      const r = initial.endsAt - (Date.now() + offset.current);
      setRemaining(r);
      setStuck(!!pendingSince.current && Date.now() - pendingSince.current > 20000);
      if (r <= 0) finish();
    }, 500);
    const hb = setInterval(async () => {
      // the heartbeat carries unsent answers too, so a save never depends on the answer queue alone
      let ended = false;
      try {
        const r = await sendWithAnswers('/heartbeat', {});
        offset.current = r.serverNow - Date.now();
        setViolations(r.violations);
        ended = r.status !== 'in_progress';
      } catch (e) {
        if (e.status === 401) expire();
      }
      if (ended) await conclude();
      else flush();
    }, 15000);
    return () => { clearInterval(tick); clearInterval(hb); };
    // eslint-disable-next-line
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  async function choose(qid, sel) {
    setAnswers((a) => ({ ...a, [qid]: sel }));
    answersRef.current = { ...answersRef.current, [qid]: sel };
    pending.current[qid] = sel;
    syncPending();
    await flush();
  }

  const sec = sections[secIdx];
  const q = sec.questions[qIdx];
  const totalQ = sections.reduce((n, s) => n + s.questions.length, 0);
  const isAnswered = (id) => answers[id] !== undefined && answers[id] !== null;
  const done = Object.values(answers).filter((v) => v !== null && v !== undefined).length;
  const secDone = sec.questions.filter((x) => isAnswered(x.id)).length;
  const pendingSet = new Set(pendingKeys ? pendingKeys.split(',') : []);

  function go(d) {
    let s = secIdx, i = qIdx + d;
    if (i < 0) { if (s === 0) return; s--; i = sections[s].questions.length - 1; }
    else if (i >= sections[s].questions.length) { if (s === sections.length - 1) return; s++; i = 0; }
    setSecIdx(s); setQIdx(i);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  const goFull = () => document.documentElement.requestFullscreen().catch(() => {});
  const atStart = secIdx === 0 && qIdx === 0;
  const atEnd = secIdx === sections.length - 1 && qIdx === sec.questions.length - 1;

  return (
    <div className="exam">
      <header className="quiz-top">
        <div className="brandrow">
          <LogoRow size="sm" />
          <div className="brand-word">{BRAND.title}<b>{initial.name}</b></div>
        </div>
        <nav className="tabs" aria-label="Sections">
          {sections.map((s, i) => (
            <button key={s.index} className={i === secIdx ? 'tab on' : 'tab'} onClick={() => { setSecIdx(i); setQIdx(0); }}>{s.name}</button>
          ))}
        </nav>
        <div className="meta">
          <span className={'viol' + (violations >= settings.maxViolations - 1 ? ' hot' : '')}>⚑ {violations}/{settings.maxViolations}</span>
          <span className="muted">{done}/{totalQ}{pendingKeys ? ' · saving…' : ''}</span>
          <span className={'timer' + (remaining < 300000 ? ' hot' : '')} aria-live="off">{fmt(remaining)}</span>
        </div>
      </header>
      {stuck && <div className="warnbar" role="alert">Some answers have not reached the server yet. Check your internet connection and keep this page open; they are sent automatically when the connection returns.</div>}

      <main className="quiz-grid">
        <section className="qpane">
          <div className="watermark" aria-hidden="true">{Array.from({ length: 12 }).map((_, i) => <span key={i}>{initial.rollNo} • {initial.name}</span>)}</div>
          {q ? (
            <>
              <div className="qmeta">
                <span className="sectag">{sec.name}</span>
                <span className="qnum">Question {qIdx + 1} <span className="muted">of {sec.questions.length}</span></span>
                {isAnswered(q.id) && (pendingSet.has(String(q.id))
                  ? <span className={'pill ' + (stuck ? 'unsaved' : 'saving')}>{stuck ? 'Not saved yet' : 'Saving…'}</span>
                  : <span className="pill submitted">Saved</span>)}
              </div>
              <p className="qtext">{q.text.split('\n\n')[0]}</p>
              {q.text.includes('\n\n') && <pre className="qcode">{q.text.split('\n\n').slice(1).join('\n\n')}</pre>}
              <div className="opts" role="radiogroup">
                {q.options.map((o, i) => (
                  <button key={i} role="radio" aria-checked={answers[q.id] === i} className={'opt' + (answers[q.id] === i ? ' on' : '')} onClick={() => choose(q.id, i)}>
                    <span className="letter">{String.fromCharCode(65 + i)}</span><span>{o}</span>
                  </button>
                ))}
              </div>
              <p className="muted small">Your answer is saved automatically when you pick an option. Click Next for the next question.</p>
              <div className="nav">
                <button className="ghost" onClick={() => go(-1)} disabled={atStart}>← Previous</button>
                {isAnswered(q.id) && <button className="link" onClick={() => choose(q.id, null)}>Clear answer</button>}
                <button className="primary" onClick={() => go(1)} disabled={atEnd}>Next →</button>
              </div>
            </>
          ) : <p>No questions in this section.</p>}
        </section>

        <aside className="palette-pane">
          <div className="pal-head"><span>{sec.name}</span><span>{secDone}/{sec.questions.length} answered</span></div>
          <div className="palette">
            {sec.questions.map((x, i) => (
              <button key={x.id} className={'pal' + (i === qIdx ? ' cur' : '') + (isAnswered(x.id) ? ' ans' : '')} onClick={() => { setQIdx(i); window.scrollTo({ top: 0, behavior: 'smooth' }); }} aria-label={`Question ${i + 1}${isAnswered(x.id) ? ', answered' : ''}`}>{i + 1}</button>
            ))}
          </div>
          <div className="legend"><span><i className="ans" />Answered</span><span><i />Not yet</span></div>
          <button className="ghost full" onClick={openConfirm}>Finish entire test</button>
        </aside>
      </main>

      <div className="mobile-bar">
        <button className="ghost" onClick={() => go(-1)} disabled={atStart}>Prev</button>
        <button className="primary" onClick={() => go(1)} disabled={atEnd}>Next</button>
        <button className="ghost" onClick={openConfirm}>Finish test</button>
      </div>

      {toast && <div className="toast" role="alert">{toast}</div>}

      {confirming && (
        <div className="overlay">
          <div className="card">
            <h2>Finish and submit the entire test?</h2>
            <p>This cannot be undone. {done} of {totalQ} questions are answered{totalQ - done > 0 ? `; ${totalQ - done} will score zero` : ''}.</p>
            {done === 0 && <p className="err">You have not answered any question yet. Go back unless you really want to end the test now.</p>}
            <div className="row">
              <button className="primary" onClick={() => setConfirming(false)}>Go back to the test</button>
              <button className="ghost" onClick={finish} disabled={confirmWait > 0}>{confirmWait > 0 ? `Submit now (${confirmWait})` : 'Submit now'}</button>
            </div>
          </div>
        </div>
      )}

      {!isFull && !finished.current && (
        <div className="overlay solid">
          <div className="card">
            <p className="eyebrow">Paused from view</p>
            <h2>Return to fullscreen</h2>
            <p>The test stays hidden until you re-enter fullscreen. The timer keeps running.</p>
            <p className="err">Violations: {violations}/{settings.maxViolations}</p>
            <button className="primary block" onClick={goFull}>Enter fullscreen</button>
          </div>
        </div>
      )}
    </div>
  );
}
