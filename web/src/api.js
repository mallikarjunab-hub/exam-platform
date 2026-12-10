export async function api(path, { method = 'GET', body, tokenKey = 'token', form, timeout } = {}) {
  const headers = {};
  const t = localStorage.getItem(tokenKey);
  if (t) headers.Authorization = 'Bearer ' + t;
  if (body) headers['Content-Type'] = 'application/json';
  // a stalled connection must fail, not hang: a request that never settles would block the answer queue and Submit.
  // Errors without a status are treated as network errors and retried by the callers.
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout || (form ? 60000 : 15000));
  let res;
  let data = null;
  try {
    res = await fetch('/api' + path, {
      method,
      headers,
      body: form || (body ? JSON.stringify(body) : undefined),
      signal: ctl.signal,
    });
    try { data = await res.json(); } catch { /* empty body */ }
  } catch (e) {
    throw new Error(e && e.name === 'AbortError' ? 'Request timed out' : 'Network error');
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    const err = new Error((data && data.error) || 'Request failed');
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}
