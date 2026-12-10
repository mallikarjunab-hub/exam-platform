// Simulates N students registering, starting, answering every question and submitting.
// Usage: node loadtest.js http://localhost 300
const base = process.argv[2] || 'http://localhost:3000';
const N = Number(process.argv[3] || 300);
const PREFIX = 'LT' + Date.now().toString(36).toUpperCase();

const lat = [];
async function call(path, opts = {}, token) {
  const t0 = performance.now();
  const r = await fetch(base + '/api' + path, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  lat.push(performance.now() - t0);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(path + ' ' + r.status + ' ' + (d.error || ''));
  return d;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function student(i) {
  const { token } = await call('/register', { method: 'POST', body: {
    name: 'Load Student ' + i, email: `lt${i}-${PREFIX.toLowerCase()}@example.com`, rollNo: `${PREFIX}-${i}`, department: 'CSE', phone: '9' + String(i).padStart(9, '0'),
  } });
  const st = await call('/start', { method: 'POST' }, token);
  const qs = st.sections.flatMap((s) => s.questions);
  for (const q of qs) {
    await call('/answer', { method: 'PUT', body: { questionId: q.id, selected: Math.floor(Math.random() * q.options.length) } }, token);
    if (Math.random() < 0.1) await call('/heartbeat', { method: 'POST' }, token);
    await sleep(Math.random() * 100);
  }
  if (i % 7 === 0) await call('/violation', { method: 'POST', body: { type: 'tab_switch' } }, token);
  return call('/submit', { method: 'POST' }, token);
}

(async () => {
  console.log(`Running ${N} simulated students against ${base} ...`);
  const t0 = Date.now();
  const results = await Promise.allSettled(Array.from({ length: N }, (_, i) => student(i + 1)));
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  const fails = results.filter((r) => r.status === 'rejected');
  lat.sort((a, b) => a - b);
  const p = (q) => lat[Math.floor(lat.length * q)].toFixed(0);
  console.log(`Done in ${((Date.now() - t0) / 1000).toFixed(1)}s: ${ok}/${N} students finished, ${lat.length} requests`);
  console.log(`Latency ms  p50=${p(0.5)}  p95=${p(0.95)}  p99=${p(0.99)}  max=${lat[lat.length - 1].toFixed(0)}`);
  if (fails.length) console.log('First failures:', fails.slice(0, 5).map((f) => f.reason.message));
  const scores = results.filter((r) => r.status === 'fulfilled' && r.value.result).map((r) => r.value.result.score);
  if (scores.length) console.log('Scores returned (show_result on): avg', (scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1));
})();
