// Detection of browser extensions and of the exam window losing the screen.
// A web page cannot list installed extensions or see other windows, so this looks for what they leave behind:
// extensions that help with answers (AI sidebars, writing assistants, translators) insert their own elements,
// iframes, styles or attributes into the page; a side panel or split screen shrinks the page; a second screen
// is reported by the browser.

// Known extensions, matched by what they insert into the page. The generic checks further down catch others.
const KNOWN = [
  ['Grammarly', 'grammarly-desktop-integration, grammarly-extension, [data-grammarly-shadow-root], [data-gr-ext-installed], [data-new-gr-c-s-check-loaded]'],
  ['QuillBot', 'quillbot-extension-portal, #quillbot-extension, [data-quillbot-element]'],
  ['Monica AI', '#monica-content-root, [id^="monica-"], monica-root'],
  ['Sider AI', '#sider-root, [id^="sider-"], sider-quick-search-box'],
  ['MaxAI', '#USE_CHAT_GPT_AI_ROOT, #MAXAI_ROOT, [id^="maxai"]'],
  ['Merlin AI', '#merlin-root, [id^="merlin"], merlin-component'],
  ['HARPA AI', 'harpa-root, #harpa-root, [id^="harpa"]'],
  ['ChatGPT extension', '[id^="chatgpt"], [class^="chatgpt-"], chatgpt-sidebar'],
  ['Gemini / Copilot extension', '[id^="gemini-ext"], [id^="copilot-ext"]'],
  ['Compose AI', '[id^="compose-ai"], compose-ai-root'],
  ['Wordtune', '[id^="wordtune"], wordtune-root'],
  ['Glasp', '[id^="glasp"]'],
  ['Google Translate extension', '#gtx-trans, .gtx-bubble'],
  ['Brainly / Quizlet / Chegg helper', '[id^="brainly"], [id^="quizlet"], [id^="chegg"]'],
];

const EXT_URL = /^(chrome|moz|safari-web|ms-browser)-extension:\/\//i;
const OK_BODY_CHILDREN = new Set(['root']);
const OK_TAGS = new Set(['SCRIPT', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'STYLE']);

function describe(el) {
  const id = el.id ? '#' + el.id : '';
  const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/)[0] : '';
  return (el.tagName.toLowerCase() + id + cls).slice(0, 60);
}

// Returns a list of short names for whatever extension traces are on the page right now.
export function scanExtensions() {
  const found = new Set();
  const known = new Set(); // elements already named by the list above, so the generic checks skip them
  for (const [name, sel] of KNOWN) {
    try {
      const els = document.querySelectorAll(sel);
      if (els.length || (document.documentElement.matches(sel))) found.add(name);
      els.forEach((el) => { if (el !== document.documentElement && el !== document.body) known.add(el); });
    } catch { /* selector unsupported */ }
  }
  const root = document.getElementById('root');
  // elements added directly to <html> or <body> by something other than this app
  for (const el of [...document.documentElement.children, ...(document.body ? document.body.children : [])]) {
    if (el === document.head || el === document.body || el.tagName === 'IFRAME' || known.has(el) || OK_TAGS.has(el.tagName) || OK_BODY_CHILDREN.has(el.id)) continue;
    if (found.size < 8) found.add('Unknown extension (' + describe(el) + ')');
  }
  // custom elements and iframes anywhere: this app uses neither
  for (const el of document.querySelectorAll('body *')) {
    if (known.has(el) || [...known].some((k) => k.contains(el))) continue;
    if (root && root.contains(el) && el.tagName !== 'IFRAME' && !el.tagName.includes('-')) continue;
    if (el.tagName === 'IFRAME') found.add('Extension frame (' + (frameSrc(el) || 'blank') + ')');
    else if (el.tagName.includes('-') && ![...found].some((f) => f.includes(el.tagName.toLowerCase()))) found.add('Unknown extension (' + describe(el) + ')');
    if (found.size >= 8) break;
  }
  // styles and scripts loaded from an extension
  for (const el of document.querySelectorAll('link[href], script[src], style')) {
    const url = el.href || el.src || '';
    if (EXT_URL.test(url)) found.add('Extension script/style (' + url.split('/')[2] + ')');
  }
  return [...found].slice(0, 8);
}

export function frameSrc(el) {
  const src = el.getAttribute('src') || '';
  return EXT_URL.test(src) ? src.split('/').slice(0, 3).join('/') : src.slice(0, 50);
}

// true when the browser says the window spans more than one screen (Chrome/Edge); undefined when unknown
export const multipleScreens = () => (typeof window.screen.isExtended === 'boolean' ? window.screen.isExtended : undefined);

// Watches the page for the length of the exam. report(type, detail) is called for each new finding.
// side_panel and window_blur are counted violations; extension_detected, multiple_screens and mouse_left_page are
// logged and flagged for the admin. (extension_used is reported by the exam page's blur handler.)
export function startProctor(report) {
  const seen = new Set();
  const flag = (type, detail) => {
    const key = type + '|' + detail;
    if (seen.has(key)) return;
    seen.add(key);
    report(type, detail);
  };

  // 1. extensions: check now, whenever something is added outside the app, and every few seconds
  const scan = () => { for (const name of scanExtensions()) flag('extension_detected', name); };
  scan();
  const mo = new MutationObserver(scan);
  mo.observe(document.documentElement, { childList: true, attributes: true, attributeFilter: ['data-gr-ext-installed', 'data-new-gr-c-s-check-loaded'] });
  if (document.body) mo.observe(document.body, { childList: true, attributes: true });
  const scanTimer = setInterval(scan, 5000);

  // 2. focus moved elsewhere without a blur event (some overlays and pop-ups): poll the focus state
  let unfocusedSince = 0;
  const focusTimer = setInterval(() => {
    if (document.hidden || document.hasFocus() || !document.fullscreenElement) { unfocusedSince = 0; return; }
    if (!unfocusedSince) unfocusedSince = Date.now();
    else if (Date.now() - unfocusedSince > 1500) { report('window_blur', 'focus on another window'); unfocusedSince = Date.now() + 10000; }
  }, 1000);

  // 3. a side panel (AI sidebar) or split screen makes the page narrower while it stays fullscreen.
  // The baseline is taken in fullscreen and reset on zoom or rotation, which also change the size.
  let base = null;
  let shrunk = false;
  const measure = () => {
    if (!document.fullscreenElement) { base = null; shrunk = false; return; }
    const now = { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio, o: screen.orientation ? screen.orientation.type : '' };
    if (!base || base.dpr !== now.dpr || base.o !== now.o) { base = now; shrunk = false; return; }
    if (now.w > base.w) base = now;
    const narrower = now.w < base.w * 0.85;
    if (narrower && !shrunk) report('side_panel', `page width ${now.w}px of ${base.w}px`);
    shrunk = narrower;
  };
  const sizeTimer = setInterval(measure, 1000);
  window.addEventListener('resize', measure);
  document.addEventListener('fullscreenchange', measure);

  // 4. second screen: report once at start, and the pointer leaving the page (to another screen or window)
  if (multipleScreens()) flag('multiple_screens', 'browser reports an extended display');
  let lastLeave = 0;
  const onLeave = (e) => {
    if (e.relatedTarget || !document.fullscreenElement || Date.now() - lastLeave < 10000) return;
    lastLeave = Date.now();
    report('mouse_left_page', '');
  };
  document.documentElement.addEventListener('mouseleave', onLeave);

  return () => {
    mo.disconnect();
    clearInterval(scanTimer);
    clearInterval(focusTimer);
    clearInterval(sizeTimer);
    window.removeEventListener('resize', measure);
    document.removeEventListener('fullscreenchange', measure);
    document.documentElement.removeEventListener('mouseleave', onLeave);
  };
}
