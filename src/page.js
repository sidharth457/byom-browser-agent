// Runs inside the web page (injected with chrome.scripting.executeScript).
// It must be fully self-contained: the function is serialized, so it cannot
// reference anything outside its own body.

export function pageAgent(command, args) {
  args = args || {};
  const result = pageCommand(command, args);
  const S = globalThis.__byomAgent;
  const stamp = (r) => (r && typeof r === 'object' ? { ...r, next: S ? S.next : 0 } : r);
  return result && typeof result.then === 'function' ? result.then(stamp) : stamp(result);

function pageCommand(command, args) {
  const S =
    globalThis.__byomAgent ||
    (globalThis.__byomAgent = {
      next: 1,
      byRef: new Map(),
      byEl: new WeakMap(),
      docId: Math.random().toString(36).slice(2), // a new document gets a new id, which is how navigation is detected
      dom: 0, // DOM mutations seen so far
      events: 0, // input/change events seen so far
      lastChange: 0, // performance.now() of the last mutation
      added: [], // elements added since the last probe
      seen: null, // elements shown in the last read_page, for the "*" new-element marker
      styleTimes: new WeakMap(),
      meta: new Map(), // ref -> { k, name }, to find an element again after the page replaces it
      note: '',
    });
  // Refs are unique across the whole tab, including embedded frames, so a ref names exactly one element.
  if (args.ref_base > S.next) S.next = args.ref_base;

  const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  const quote = (s) => JSON.stringify(s);
  const fail = (error) => ({ ok: false, error });

  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'SVG', 'CANVAS', 'VIDEO', 'AUDIO', 'OBJECT', 'EMBED', 'MAP']);
  const BLOCK = new Set([
    'DIV', 'P', 'LI', 'UL', 'OL', 'TR', 'TD', 'TH', 'TABLE', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'NAV', 'ASIDE',
    'FORM', 'BLOCKQUOTE', 'PRE', 'DL', 'DT', 'DD', 'FIELDSET', 'FIGURE', 'FIGCAPTION', 'BR', 'HR', 'DETAILS', 'DIALOG', 'BODY',
  ]);
  const ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'switch',
    'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'treeitem',
  ]);
  const NESTED = 'a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[contenteditable=""],[contenteditable=true]';

  // ---------------------------------------------------------------- refs

  function refFor(el) {
    let ref = S.byEl.get(el);
    if (!ref) {
      ref = S.next++;
      S.byEl.set(el, ref);
      S.byRef.set(ref, new WeakRef(el));
    }
    return ref;
  }

  function elFor(ref) {
    const weak = S.byRef.get(Number(ref));
    const el = weak && weak.deref();
    if (el && el.isConnected) return el;
    return refind(Number(ref));
  }

  /**
   * Pages often re-render and swap an element for an identical new one. Find it again by its
   * kind and name; if that is ambiguous, say which refs match instead of guessing.
   */
  function refind(ref) {
    const meta = S.meta.get(ref);
    if (!meta || !meta.name) return null;
    const matches = [];
    for (const candidate of document.querySelectorAll('*')) {
      if (kind(candidate, meta.k === 'clickable' ? getComputedStyle(candidate) : null) !== meta.k) continue;
      if (accName(candidate, meta.k) !== meta.name) continue;
      const box = candidate.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) continue;
      matches.push(candidate);
      if (matches.length > 5) break;
    }
    if (matches.length === 1) {
      const el = matches[0];
      const old = S.byEl.get(el);
      if (old) S.byRef.delete(old);
      S.byEl.set(el, ref);
      S.byRef.set(ref, new WeakRef(el));
      S.note = ` (The page had replaced [${ref}]; found it again by its name.)`;
      return el;
    }
    if (matches.length > 1) S.ambiguous = { ref, list: matches.map((m) => `[${refFor(m)}]`).join(', '), what: `${meta.k} ${quote(clip(meta.name, 60))}` };
    return null;
  }

  const missing = (ref) => {
    const amb = S.ambiguous && S.ambiguous.ref === Number(ref) ? S.ambiguous : null;
    S.ambiguous = null;
    if (amb) return fail(`Element [${ref}] was replaced by the page, and several elements now match ${amb.what}: ${amb.list}. Read the page and pick the right one.`);
    return fail(`No element [${ref}] on this page. The page may have changed: call read_page again and use a ref from the new result.`);
  };

  /** Password, one-time-code and card fields: their values are never shown and typing into them needs the user's OK. */
  function isSecret(el) {
    if (!el || el.tagName !== 'INPUT') return false;
    const type = (el.getAttribute('type') || '').toLowerCase();
    const auto = (el.getAttribute('autocomplete') || '').toLowerCase();
    const hint = `${el.name || ''} ${el.id || ''} ${el.getAttribute('aria-label') || ''}`.toLowerCase();
    return type === 'password' || /one-time-code|cc-number|cc-csc|cc-exp/.test(auto) || /\b(otp|cvv|cvc|card.?number|security.?code|passcode|pin)\b/.test(hint);
  }

  function deepActive() {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  // ---------------------------------------------------------------- change tracking
  // Counts real DOM changes so every action can report "navigated / page changed / no change",
  // and waits for the page to go quiet instead of sleeping a fixed time.

  function track() {
    if (S.observer) return;
    S.lastChange = performance.now();
    S.observer = new MutationObserver((records) => {
      let real = 0;
      for (const r of records) {
        if (r.type === 'attributes') {
          const now = r.target.getAttribute && r.target.getAttribute(r.attributeName);
          if (now === r.oldValue) continue; // a write that changed nothing
          if (r.attributeName === 'style') {
            // Animations rewrite style constantly; count each element at most every 200 ms or the page never looks settled.
            const last = S.styleTimes.get(r.target) || 0;
            if (performance.now() - last < 200) continue;
            S.styleTimes.set(r.target, performance.now());
          }
        }
        if (r.type === 'childList') for (const n of r.addedNodes) if (n.nodeType === 1 && S.added.length < 400) S.added.push(new WeakRef(n));
        real++;
      }
      if (real) {
        S.dom += real;
        S.lastChange = performance.now();
      }
    });
    S.observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeOldValue: true });
    const bump = () => {
      S.events++;
      S.lastChange = performance.now();
    };
    document.addEventListener('input', bump, true);
    document.addEventListener('change', bump, true);
  }

  function probe() {
    track();
    return { ok: true, docId: S.docId, url: location.href, dom: S.dom, events: S.events, loading: document.readyState !== 'complete' };
  }

  /** Resolves once the DOM has been quiet for `quiet` ms, or after `cap` ms. */
  function settle() {
    track();
    const quiet = args.quiet || 80;
    const cap = args.cap || 800;
    const start = performance.now();
    return new Promise((resolve) => {
      const check = () => {
        const now = performance.now();
        if ((now - S.lastChange >= quiet && document.readyState !== 'loading') || now - start >= cap) resolve(probe());
        else setTimeout(check, 20);
      };
      setTimeout(check, 20);
    });
  }

  function startWatch() {
    const p = probe();
    S.added = [];
    return p;
  }

  // ---------------------------------------------------------------- describing elements

  function kind(el, style) {
    const tag = el.tagName.toUpperCase();
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (tag === 'A' && el.hasAttribute('href')) return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'hidden') return null;
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
      if (type === 'checkbox' || type === 'radio') return type;
      if (type === 'file') return 'file input';
      return 'textbox';
    }
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'SELECT') return 'select';
    if (ROLES.has(role)) return role;
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return 'textbox';
    if (tag === 'LABEL') return null;
    if (el.hasAttribute('onclick') || (el.hasAttribute('tabindex') && el.tabIndex >= 0)) return 'clickable';
    if (style && style.cursor === 'pointer') {
      const parent = el.parentElement;
      if (!parent || getComputedStyle(parent).cursor !== 'pointer') return 'clickable';
    }
    return null;
  }

  function accName(el, k) {
    const label = el.getAttribute('aria-label');
    if (label && clean(label)) return clean(label);
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const text = clean(by.split(/\s+/).map((id) => (el.ownerDocument.getElementById(id) || {}).innerText || '').join(' '));
      if (text) return text;
    }
    if (el.labels && el.labels.length) {
      const text = clean(el.labels[0].innerText);
      if (text) return text;
    }
    const tag = el.tagName.toUpperCase();
    if (tag === 'INPUT' && k === 'button') return clean(el.value) || clean(el.getAttribute('alt')) || el.type;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return clean(el.getAttribute('placeholder') || el.getAttribute('name') || el.getAttribute('title') || '');
    if (el.isContentEditable) return clean(el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || el.getAttribute('title') || '');
    const text = clean(el.innerText);
    if (text) return text;
    const pic = el.querySelector('img[alt], [aria-label], svg title');
    if (pic) return clean(pic.getAttribute('alt') || pic.getAttribute('aria-label') || pic.textContent);
    return clean(el.getAttribute('title') || '');
  }

  function shortHref(el) {
    try {
      const url = new URL(el.href, location.href);
      if (url.protocol === 'javascript:') return '';
      const path = url.pathname + url.search + url.hash;
      return clip(url.origin === location.origin ? path : url.host + path, 70);
    } catch (_) {
      return '';
    }
  }

  function describe(el, k, brief) {
    k = k || kind(el, getComputedStyle(el)) || el.tagName.toLowerCase();
    const full = accName(el, k);
    const name = clip(full, brief ? 40 : 90);
    const ref = refFor(el);
    if (!S.meta.has(ref)) S.meta.set(ref, { k, name: full });
    let line = `[${ref}] ${k}` + (name ? ' ' + quote(name) : '');
    const tag = el.tagName.toUpperCase();
    if (k === 'link') {
      const href = shortHref(el);
      if (href) line += ' → ' + href;
    } else if (k === 'textbox') {
      const type = tag === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
      if (type && type !== 'text') line += ' type=' + type;
      const value = tag === 'INPUT' || tag === 'TEXTAREA' ? el.value : clean(el.innerText);
      if (value) line += ' value=' + (isSecret(el) ? '"•••"' : quote(clip(clean(value), 60)));
    } else if (k === 'checkbox' || k === 'radio' || k === 'switch') {
      const on = tag === 'INPUT' ? el.checked : el.getAttribute('aria-checked') === 'true';
      line += on ? ' (checked)' : ' (not checked)';
    } else if (k === 'select') {
      const chosen = el.selectedOptions && el.selectedOptions[0];
      line += ' value=' + quote(chosen ? clean(chosen.text) : '');
      const options = Array.from(el.options || []).map((o) => clean(o.text)).filter(Boolean);
      line += ' options: ' + options.slice(0, 12).map((o) => clip(o, 30)).join(' | ') + (options.length > 12 ? ` | … (${options.length} total)` : '');
    }
    const expanded = el.getAttribute('aria-expanded');
    if (expanded === 'true') line += ' (expanded)';
    if (expanded === 'false') line += ' (collapsed)';
    if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current')) line += ' (selected)';
    if (el.getAttribute('aria-pressed') === 'true') line += ' (pressed)';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') line += ' (disabled)';
    if (deepActive() === el) line += ' (focused)';
    return line;
  }

  // ---------------------------------------------------------------- read_page

  function snapshot(opts, roots) {
    const interactiveOnly = opts.filter === 'interactive';
    const viewportOnly = !!opts.viewport_only;
    const limit = opts.max_chars || 14000;
    const hardCap = limit * 4; // collect up to this much, then cut the middle so the end of the page (often a dialog's buttons) survives
    const marks = opts.mark !== false && S.seen; // mark elements that were not in the previous read
    const seen = new WeakSet();
    const vw = innerWidth;
    const vh = innerHeight;
    const lines = [];
    let size = 0;
    let truncated = false;
    let pending = '';
    let count = 0;
    let fresh = 0;
    let visited = 0;
    let skipEl = null;
    let frames = 0;

    const push = (line) => {
      if (truncated) return;
      if (size + line.length > hardCap) {
        truncated = true;
        return;
      }
      lines.push(line);
      size += line.length + 1;
    };
    const control = (el, k, brief) => {
      // A label printed just before its own field says the same thing twice.
      if (clean(pending) && clean(pending) === accName(el, k)) pending = '';
      flush();
      let line = describe(el, k, brief);
      if (marks && !S.seen.has(el)) {
        line = '*' + line;
        fresh++;
      }
      seen.add(el);
      push(line);
      count++;
    };
    const flush = (prefix) => {
      const text = clean(pending);
      pending = '';
      if (text && !interactiveOnly) push((prefix || '') + clip(text, 500));
    };
    const onScreen = (r) => r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;

    function walk(node) {
      if (truncated) return;
      if (node.nodeType === 3) {
        if (node.nodeValue.trim()) pending += ' ' + node.nodeValue;
        return;
      }
      if (node.nodeType !== 1 || ++visited > 20000 || node === skipEl) return;
      const el = node;
      const tag = el.tagName.toUpperCase();
      if (SKIP.has(tag)) return;

      // A checkbox or radio hidden behind a styled label is still usable through that label.
      if (tag === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
        const box = el.getBoundingClientRect();
        const label = el.labels && el.labels[0];
        const shown = box.width >= 1 && box.height >= 1 ? box : label ? label.getBoundingClientRect() : box;
        if (shown.width >= 1 && shown.height >= 1 && (!viewportOnly || onScreen(shown))) control(el, el.type);
        return;
      }

      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return;
      // Fully transparent content is invisible to the user. Pages pre-render success and error messages this
      // way, and an agent that reads them reports success that never happened.
      if (Number(style.opacity) === 0) return;

      const block = BLOCK.has(tag) || /^H[1-6]$/.test(tag);
      if (block) flush();
      const rect = el.getBoundingClientRect();
      if (viewportOnly && block && rect.width && rect.height && !onScreen(rect)) return;

      const k = kind(el, style);
      if (k && rect.width >= 1 && rect.height >= 1 && (!viewportOnly || onScreen(rect))) {
        // Read inside it if it holds other controls (a role="button" menu with links in it, a clickable card),
        // or a lot of text; otherwise its name already says everything.
        const nested = el.querySelector(NESTED);
        const container = !!nested || ((k === 'clickable' || !['link', 'button', 'textbox', 'select', 'file input'].includes(k)) && clean(el.innerText).length > 160);
        control(el, k, !!container);
        if (!container) return; // its text is already on the line
      }

      if (tag === 'IMG') {
        const alt = clean(el.getAttribute('alt'));
        if (alt) pending += ` [image: ${clip(alt, 80)}]`;
        return;
      }
      if (tag === 'IFRAME' || tag === 'FRAME') {
        flush();
        let doc = null;
        try {
          doc = el.contentDocument;
        } catch (_) {
          doc = null;
        }
        if (doc && doc.body) {
          walk(doc.body);
          flush();
        } else if (rect.width >= 120 && rect.height >= 60) {
          frames++;
          if (!interactiveOnly) push(`(embedded frame from another site: ${clip(el.getAttribute('src') || '', 80)}; its content is listed at the end)`);
        }
        return;
      }

      const shadow = (globalThis.chrome && chrome.dom && chrome.dom.openOrClosedShadowRoot && chrome.dom.openOrClosedShadowRoot(el)) || el.shadowRoot;
      if (shadow) for (const child of shadow.childNodes) walk(child);
      for (const child of el.childNodes) walk(child);

      if (/^H[1-6]$/.test(tag)) flush('#'.repeat(Number(tag[1])) + ' ');
      else if (block) flush();
    }

    let order = roots;
    if (!order) {
      // An open dialog is what the user is looking at: read it first so a long page can't push it out.
      const body = document.body || document.documentElement;
      const modal = Array.from(document.querySelectorAll('dialog[open], [role=dialog][aria-modal=true], [role=alertdialog]')).find((d) => {
        const r = d.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(d).visibility !== 'hidden';
      });
      if (modal) {
        push('[Open dialog, shown first]');
        walk(modal);
        flush();
        push('[Rest of the page]');
        skipEl = modal;
      }
      order = [body];
    }
    for (const root of order) {
      walk(root);
      flush();
    }
    if (!roots && !opts.keepSeen) S.seen = seen;

    let cut = 0;
    if (size > limit) {
      // Keep the top 80% and the last 20%.
      const head = [];
      const tail = [];
      let h = 0;
      let t = 0;
      for (const line of lines) {
        if (h + line.length > limit * 0.8) break;
        head.push(line);
        h += line.length + 1;
      }
      for (let i = lines.length - 1; i >= head.length; i--) {
        if (t + lines[i].length > limit * 0.2) break;
        tail.unshift(lines[i]);
        t += lines[i].length + 1;
      }
      cut = lines.length - head.length - tail.length;
      lines.splice(0, lines.length, ...head, `… ${cut} lines cut here. Use viewport_only (after scrolling) or filter "interactive" to see them …`, ...tail);
    }
    return { lines, truncated: truncated || cut > 0, count, fresh, frames };
  }

  /** What the last action added to the page: new controls and text, for the action's result. */
  function changes() {
    const roots = [];
    for (const weak of S.added) {
      const el = weak.deref();
      if (!el || !el.isConnected || roots.some((r) => r.contains(el))) continue;
      for (let i = roots.length - 1; i >= 0; i--) if (el.contains(roots[i])) roots.splice(i, 1);
      roots.push(el);
    }
    S.added = [];
    if (!roots.length) return { ok: true, text: '', count: 0 };
    const snap = snapshot({ max_chars: 1800, mark: false }, roots);
    for (const line of snap.lines) {
      const m = /^\[(\d+)\]/.exec(line);
      const el = m && elFor(m[1]);
      if (el && S.seen) S.seen.add(el); // already shown to the model, so not "new" next time
    }
    return { ok: true, text: snap.lines.join('\n'), count: snap.count };
  }

  function scrollState() {
    const se = document.scrollingElement || document.documentElement;
    return { y: Math.round(se.scrollTop), max: Math.max(0, Math.round(se.scrollHeight - innerHeight)), viewport: innerHeight };
  }

  /** For embedded frames: is this a frame the main page could not read itself, and is it big enough to matter? */
  function frameInfo() {
    if (window === window.top) return { ok: true, skip: true };
    let parentReadable = false;
    try {
      parentReadable = !!window.parent.document; // same-origin frames are already part of the parent's read
    } catch (_) {
      parentReadable = false;
    }
    const big = innerWidth >= 120 && innerHeight >= 60;
    const hasContent = !!(document.body && (document.body.innerText || '').trim());
    return { ok: true, skip: parentReadable || !big || !hasContent, url: location.href, width: innerWidth, height: innerHeight };
  }

  function readPage() {
    const snap = snapshot(args);
    return {
      ok: true,
      title: document.title,
      url: location.href,
      scroll: scrollState(),
      text: snap.lines.join('\n'),
      truncated: snap.truncated,
      count: snap.count,
      fresh: snap.fresh,
      frames: snap.frames,
    };
  }

  // ---------------------------------------------------------------- find

  /** Search the whole page (not just what fits in read_page) and return matching lines with their refs. */
  function find() {
    const query = clean(args.query).toLowerCase();
    if (!query) return fail('find needs a "query": the text to look for.');
    const snap = snapshot({ max_chars: 400000, mark: false, keepSeen: true });
    const words = query.split(' ');
    const hits = [];
    for (const line of snap.lines) {
      const low = line.toLowerCase();
      if (!low.includes(query) && !words.every((w) => low.includes(w))) continue;
      let shown = line;
      if (line.length > 220) {
        const at = Math.max(0, low.indexOf(words[0]) - 80);
        shown = (at ? '…' : '') + line.slice(at, at + 200) + '…';
      }
      hits.push(shown);
      if (hits.length >= (args.limit || 15)) break;
    }
    return { ok: true, query: args.query, hits, total: hits.length };
  }

  // ---------------------------------------------------------------- get_page_text

  function pageText() {
    const start = Math.max(0, Number(args.start) || 0);
    const max = args.max_chars || 12000;
    let root = document.body;
    for (const candidate of document.querySelectorAll('article, main, [role=main]')) {
      if (clean(candidate.innerText).length > 600) {
        root = candidate;
        break;
      }
    }
    const all = String((root && root.innerText) || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    const end = Math.min(all.length, start + max);
    return { ok: true, title: document.title, url: location.href, text: all.slice(start, end), start, end, total: all.length };
  }

  // ---------------------------------------------------------------- actions

  function takeNote() {
    const note = S.note;
    S.note = '';
    return note;
  }

  function flash(el) {
    try {
      el.animate([{ outline: '3px solid #4f46e5', outlineOffset: '2px' }, { outline: '3px solid rgba(79,70,229,0)', outlineOffset: '2px' }], { duration: 800 });
    } catch (_) {
      /* cosmetic only */
    }
  }

  function clickTarget(el) {
    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
      const box = el.getBoundingClientRect();
      if ((box.width < 1 || box.height < 1) && el.labels && el.labels[0]) return el.labels[0];
    }
    return el;
  }

  /** The control an element belongs to: itself, or its nearest ancestor that the agent would list. */
  function controlOf(node) {
    for (let el = node; el && el.nodeType === 1; el = el.parentElement || (el.getRootNode() && el.getRootNode().host)) {
      if (kind(el, getComputedStyle(el))) return el;
    }
    return null;
  }

  /** The container worth naming when something blocks a click: a dialog, or a fixed/sticky overlay. */
  function blocker(node) {
    let fallback = null;
    for (let el = node; el && el.nodeType === 1 && el !== document.body; el = el.parentElement || (el.getRootNode() && el.getRootNode().host)) {
      const role = (el.getAttribute('role') || '').toLowerCase();
      if (el.tagName === 'DIALOG' || role === 'dialog' || role === 'alertdialog' || el.getAttribute('aria-modal') === 'true') return el;
      const pos = getComputedStyle(el).position;
      if (!fallback && (pos === 'fixed' || pos === 'sticky')) fallback = el;
    }
    return fallback || controlOf(node) || node;
  }

  function coverName(el) {
    const label = clean(el.getAttribute('aria-label') || '') || clip(clean(el.innerText), 80);
    const role = el.tagName === 'DIALOG' || /dialog/.test(el.getAttribute('role') || '') ? 'dialog' : kind(el, getComputedStyle(el)) || 'element';
    return `[${refFor(el)}] ${role}${label ? ' ' + quote(label) : ''}`;
  }

  function topAt(target, x, y) {
    const view = target.ownerDocument.defaultView;
    return x >= 0 && y >= 0 && x < view.innerWidth && y < view.innerHeight ? target.getRootNode().elementFromPoint(x, y) : null;
  }

  /** Something else drawn on top: a real click would hit it, not the target. Returns its description, or ''. */
  function coveredBy(el, target, top) {
    if (!top || target.contains(top) || top.contains(target)) return '';
    const own = controlOf(top);
    const sameControl = own && (own === target || own === el || target.contains(own) || own.contains(target));
    const label = top.closest('label');
    const ownLabel = label && (label.control === el || label.contains(el));
    return sameControl || ownLabel ? '' : coverName(blocker(top));
  }

  function doClick() {
    const el = elFor(args.ref);
    if (!el) return missing(args.ref);
    if (el.disabled || el.closest('[inert]')) return fail(`${describe(el)} is disabled and can't be clicked.`);
    const label = describe(el);
    const target0 = clickTarget(el);
    target0.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = target0.getBoundingClientRect();
    const view0 = target0.ownerDocument.defaultView;
    if (!r.width || !r.height) return fail(`${label} has no size on screen (it is hidden), so it was not clicked. Read the page again: it may need a menu or section opened first.`);
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    let target = target0;
    const top = topAt(target0, x, y);
    if (top && target0.contains(top)) target = top;
    else if (!args.force) {
      const covered = coveredBy(el, target0, top);
      if (covered) return fail(`Not clicked: ${label} is covered by ${covered}. Deal with that first (close or answer it), or call click with force: true if you are sure the click should go through.`);
    }
    const before = el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio') ? el.checked : null;

    const view = target.ownerDocument.defaultView;
    const init = { bubbles: true, cancelable: true, composed: true, view, clientX: x, clientY: y, button: 0, buttons: 1 };
    target.dispatchEvent(new view.PointerEvent('pointerdown', { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    target.dispatchEvent(new view.MouseEvent('mousedown', init));
    if (typeof el.focus === 'function') el.focus({ preventScroll: true });
    target.dispatchEvent(new view.PointerEvent('pointerup', { ...init, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    target.dispatchEvent(new view.MouseEvent('mouseup', { ...init, buttons: 0 }));
    if (typeof target.click === 'function') target.click();
    else target.dispatchEvent(new view.MouseEvent('click', { ...init, buttons: 0 }));
    flash(target0);
    const state = before === null ? '' : el.checked ? ' It is now checked.' : before ? ' It is now unchecked.' : ' It is still not checked.';
    return { ok: true, message: `Clicked ${label}.${state}${takeNote()}` };
  }

  function pressEnter(el) {
    const view = el.ownerDocument.defaultView;
    const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
    const proceed = el.dispatchEvent(new view.KeyboardEvent('keydown', init));
    el.dispatchEvent(new view.KeyboardEvent('keypress', init));
    el.dispatchEvent(new view.KeyboardEvent('keyup', init));
    // Simulated keys do not trigger the browser's own "Enter submits the form", so do what a
    // browser would: press the form's submit button, or submit a form that has a single text field.
    if (proceed && el.tagName === 'INPUT' && el.form) {
      const fields = Array.from(el.form.elements);
      const submitter = fields.find((f) => !f.disabled && ((f.tagName === 'BUTTON' && (f.getAttribute('type') || 'submit').toLowerCase() === 'submit') || (f.tagName === 'INPUT' && (f.type === 'submit' || f.type === 'image'))));
      const textFields = fields.filter((f) => f.tagName === 'INPUT' && !['hidden', 'checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'range', 'color'].includes(f.type));
      if (submitter) submitter.click();
      else if (textFields.length === 1) el.form.requestSubmit();
    }
  }

  function doType() {
    const el = elFor(args.ref);
    if (!el) return missing(args.ref);
    const text = String(args.text == null ? '' : args.text);
    const clear = args.clear !== false;
    const tag = el.tagName.toUpperCase();
    const view = el.ownerDocument.defaultView;
    if (el.disabled || el.readOnly) return fail(`${describe(el)} is disabled or read-only.`);
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });

    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (['checkbox', 'radio', 'file', 'button', 'submit', 'reset'].includes(type)) return fail(`[${args.ref}] is a ${type} input. Use click instead of type.`);
      el.focus({ preventScroll: true });
      // Use the native setter so frameworks that wrap .value (React) see the change.
      const proto = tag === 'INPUT' ? view.HTMLInputElement.prototype : view.HTMLTextAreaElement.prototype;
      const setValue = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setValue.call(el, clear ? text : el.value + text);
      const last = text.slice(-1);
      const keyInit = last ? { key: last, code: /[a-z]/i.test(last) ? 'Key' + last.toUpperCase() : '', bubbles: true, cancelable: true, composed: true } : null;
      if (keyInit) el.dispatchEvent(new view.KeyboardEvent('keydown', keyInit));
      el.dispatchEvent(new view.InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }));
      // Autocompletes and date pickers often listen for key events, not just input.
      if (keyInit) el.dispatchEvent(new view.KeyboardEvent('keyup', keyInit));
      el.dispatchEvent(new view.Event('change', { bubbles: true }));
    } else if (el.isContentEditable) {
      el.focus({ preventScroll: true });
      const doc = el.ownerDocument;
      const range = doc.createRange();
      range.selectNodeContents(el);
      if (!clear) range.collapse(false);
      const sel = view.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      if (!doc.execCommand('insertText', false, text)) {
        el.textContent = clear ? text : el.textContent + text;
        el.dispatchEvent(new view.InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }));
      }
    } else if (tag === 'SELECT') {
      return fail(`[${args.ref}] is a dropdown. Use select_option instead of type.`);
    } else {
      return fail(`${describe(el)} is not a text field.`);
    }

    if (args.press_enter) pressEnter(el);
    flash(el);
    const secret = isSecret(el);
    const held = tag === 'INPUT' || tag === 'TEXTAREA' ? el.value : null;
    const changed = clear && held !== null && held !== text && !secret ? ` The page reformatted it: the field now holds ${quote(clip(held, 80))}.` : '';
    return { ok: true, message: `Typed ${secret ? 'the text' : quote(clip(text, 80))} into ${describe(el)}${args.press_enter ? ' and pressed Enter' : ''}.${changed}${takeNote()}` };
  }

  function doSelect() {
    const el = elFor(args.ref);
    if (!el) return missing(args.ref);
    if (el.tagName !== 'SELECT') return fail(`${describe(el)} is not a native dropdown. Click it to open it, read the page, then click the option you want.`);
    const want = clean(args.value).toLowerCase();
    const options = Array.from(el.options);
    const match = options.find((o) => clean(o.text).toLowerCase() === want || String(o.value).toLowerCase() === want) || options.find((o) => clean(o.text).toLowerCase().includes(want));
    if (!match) return fail(`No option matching ${quote(args.value)}. Options: ${options.map((o) => clean(o.text)).slice(0, 30).join(' | ')}`);
    el.focus({ preventScroll: true });
    el.value = match.value;
    const view = el.ownerDocument.defaultView;
    el.dispatchEvent(new view.Event('input', { bubbles: true }));
    el.dispatchEvent(new view.Event('change', { bubbles: true }));
    flash(el);
    return { ok: true, message: `Selected ${quote(clean(match.text))} in ${describe(el)}.` };
  }

  function findScroller() {
    const se = document.scrollingElement || document.documentElement;
    if (se.scrollHeight > innerHeight + 10) return se;
    let best = null;
    let bestArea = 0;
    for (const el of document.querySelectorAll('*')) {
      if (el.scrollHeight <= el.clientHeight + 10 || el.clientHeight < 80) continue;
      const overflow = getComputedStyle(el).overflowY;
      if (overflow !== 'auto' && overflow !== 'scroll') continue;
      const r = el.getBoundingClientRect();
      const area = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
      if (area > bestArea) {
        best = el;
        bestArea = area;
      }
    }
    return best || se;
  }

  function doScroll() {
    if (args.ref != null) {
      const el = elFor(args.ref);
      if (!el) return missing(args.ref);
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      return { ok: true, message: `Scrolled ${describe(el)} into view.` };
    }
    const scroller = findScroller();
    const page = scroller === (document.scrollingElement || document.documentElement);
    const height = page ? innerHeight : scroller.clientHeight;
    const before = scroller.scrollTop;
    const direction = args.direction || 'down';
    if (direction === 'top') scroller.scrollTo({ top: 0, behavior: 'instant' });
    else if (direction === 'bottom') scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'instant' });
    else scroller.scrollBy({ top: (direction === 'up' ? -1 : 1) * Math.round(height * 0.85), behavior: 'instant' });
    const now = Math.round(scroller.scrollTop);
    const max = Math.max(0, Math.round(scroller.scrollHeight - height));
    if (Math.round(before) === now) return { ok: true, message: `Did not move: already at the ${direction === 'up' || direction === 'top' ? 'top' : 'bottom'} (${now}/${max}px).` };
    return { ok: true, message: `Scrolled ${direction}. Now at ${now}/${max}px. Call read_page with viewport_only to see what is on screen.` };
  }

  function doKey() {
    const key = String(args.key || '');
    const el = deepActive() || document.body;
    if (key === 'Enter') {
      pressEnter(el);
      return { ok: true, message: 'Pressed Enter.' };
    }
    const codes = { Escape: 27, Tab: 9, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, ' ': 32, Home: 36, End: 35, PageUp: 33, PageDown: 34 };
    const view = el.ownerDocument.defaultView;
    const init = { key, code: key === ' ' ? 'Space' : key.length === 1 ? 'Key' + key.toUpperCase() : key, keyCode: codes[key] || key.toUpperCase().charCodeAt(0), which: codes[key] || key.toUpperCase().charCodeAt(0), bubbles: true, cancelable: true, composed: true };
    el.dispatchEvent(new view.KeyboardEvent('keydown', init));
    el.dispatchEvent(new view.KeyboardEvent('keyup', init));
    return { ok: true, message: `Pressed ${key === ' ' ? 'Space' : key}. (Simulated key presses reach the page's own shortcuts and handlers, but not built-in browser behaviour such as Tab moving focus.)` };
  }

  /** Centre of an element in top-level viewport coordinates (adds same-origin iframe offsets), for real mouse input. */
  function box() {
    const el = elFor(args.ref);
    if (!el) return missing(args.ref);
    const label = describe(el); // before focusing, so it reads like the element the model chose
    const target = clickTarget(el);
    target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = target.getBoundingClientRect();
    if (!r.width || !r.height) return fail(`${label} has no size on screen (it is hidden).`);
    let x = r.left + r.width / 2;
    let y = r.top + r.height / 2;
    if (args.click && !args.force) {
      const covered = coveredBy(el, target, topAt(target, x, y));
      if (covered) return fail(`Not clicked: ${label} is covered by ${covered}. Deal with that first (close or answer it), or call click with force: true if you are sure the click should go through.`);
    }
    const before = el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio') ? el.checked : null;
    for (let win = target.ownerDocument.defaultView; win && win !== win.parent; win = win.parent) {
      const frame = win.frameElement;
      if (!frame) return fail('That element is inside a frame from another site, which real input cannot target yet.');
      const fr = frame.getBoundingClientRect();
      x += fr.left + frame.clientLeft;
      y += fr.top + frame.clientTop;
    }
    if (args.focus) {
      if (typeof el.focus === 'function') el.focus({ preventScroll: true });
      if (args.select && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && typeof el.select === 'function') el.select();
      else if (args.select && el.isContentEditable) {
        const range = el.ownerDocument.createRange();
        range.selectNodeContents(el);
        const sel = el.ownerDocument.defaultView.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
    flash(target);
    return { ok: true, x, y, label, secret: isSecret(el), checked: before, note: takeNote() };
  }

  function doDescribe() {
    const el = elFor(args.ref);
    if (!el) return missing(args.ref);
    const k = kind(el, getComputedStyle(el)) || el.tagName.toLowerCase();
    const name = clip(accName(el, k), 60);
    const what = k === 'clickable' ? 'element' : k;
    const form = el.form || el.closest('form');
    const submits = !!form && ((el.tagName === 'BUTTON' && (el.getAttribute('type') || 'submit').toLowerCase() === 'submit') || (el.tagName === 'INPUT' && (el.type === 'submit' || el.type === 'image')));
    return {
      ok: true,
      description: name ? `${what} ${quote(name)}` : `${what} [${args.ref}]`,
      kind: k,
      checked: el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio') ? el.checked : el.hasAttribute('aria-checked') ? el.getAttribute('aria-checked') === 'true' : null,
      sensitive: isSecret(el),
      submits,
      form: submits ? clip(clean(form.getAttribute('aria-label') || form.getAttribute('name') || form.id || ''), 60) : '',
    };
  }

  try {
    switch (command) {
      case 'frameinfo':
        return frameInfo();
      case 'read':
        return readPage();
      case 'text':
        return pageText();
      case 'click':
        return doClick();
      case 'type':
        return doType();
      case 'select':
        return doSelect();
      case 'scroll':
        return doScroll();
      case 'key':
        return doKey();
      case 'describe':
        return doDescribe();
      case 'probe':
        return startWatch();
      case 'ready':
        return { ok: true, state: document.readyState };
      case 'submitter': {
        // The button that submits the form a field belongs to, so fill_form can say what to click next.
        const el = elFor(args.ref);
        const form = el && (el.form || el.closest('form'));
        const button = form && Array.from(form.elements).find((f) => !f.disabled && ((f.tagName === 'BUTTON' && (f.getAttribute('type') || 'submit').toLowerCase() === 'submit') || (f.tagName === 'INPUT' && (f.type === 'submit' || f.type === 'image'))));
        return button ? { ok: true, line: describe(button, null, true) } : { ok: false };
      }
      case 'settle':
        return settle();
      case 'changes':
        return changes();
      case 'find':
        return find();
      case 'box':
        return box();
      case 'checked': {
        const el = elFor(args.ref);
        return el ? { ok: true, checked: el.tagName === 'INPUT' ? el.checked : null } : missing(args.ref);
      }
      default:
        return fail('Unknown page command: ' + command);
    }
  } catch (error) {
    return fail(String((error && error.message) || error));
  }
}
}
