/**
 * Installed into the agent's page on every call; a no-op while the same version is already there, which is what keeps an
 * element's number the same across reads until the page navigates. Roles and names are computed here once, so a read
 * and an anchor in one of the agent's tools mean the same thing. The registry, roles, names and visibility rules are ported
 * from dsh-inner-browser-use's read.js (MIT, see NOTICE.md).
 */
export const PAGE_LIB = String.raw`(() => {
  const VERSION = 5;
  if (window.__evolutionCU && window.__evolutionCU.version === VERSION) return;
  const SELECTOR = 'a[href],button,input:not([type="hidden"]),select,textarea,summary,label[for],[contenteditable="true"],[tabindex]:not([tabindex="-1"]),[role="button"],[role="link"],[role="tab"],[role="checkbox"],[role="radio"],[role="switch"],[role="combobox"],[role="menuitem"],[role="option"],[role="textbox"],[role="searchbox"]';
  const refs = new Map(); const ids = new WeakMap(); let seq = Number(window.__evolutionCUBase) || 0;
  const clean = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const id = el => { const known = ids.get(el); if (known !== undefined && refs.get(known) === el) return known; seq += 1; ids.set(el, seq); refs.set(seq, el); return seq; };
  // Same-origin iframes are walked like shadow roots: their documents join the roots list so controls inside them are
  // reachable. Cross-origin frames throw on access and are skipped; their contents are a separate execution context.
  const roots = () => {
    const out = [document];
    for (let i = 0; i < out.length; i++) {
      for (const el of out[i].querySelectorAll('*')) if (el.shadowRoot) out.push(el.shadowRoot);
      for (const frame of out[i].querySelectorAll('iframe,frame')) { try { const doc = frame.contentDocument; if (doc) out.push(doc); } catch (e) { /* cross-origin */ } }
    }
    return out;
  };
  // Walking the shadow roots is the costly part, so each exported call does it once and passes the list down.
  const all = (selector, scope, rs) => scope ? Array.from(scope.querySelectorAll(selector)) : rs.flatMap(root => Array.from(root.querySelectorAll(selector)));
  const role = el => {
    const explicit = el.getAttribute('role'); if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link'; if (tag === 'summary') return 'button'; if (tag === 'li') return 'listitem';
    if (tag === 'textarea' || el.isContentEditable) return 'textbox';
    if (tag === 'input') { const type = String(el.type || 'text'); return type === 'submit' || type === 'button' ? 'button' : type === 'checkbox' || type === 'radio' ? type : 'textbox'; }
    return tag;
  };
  const name = el => {
    const labelled = clean(String(el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(x => { const o = el.ownerDocument.getElementById(x); return o ? (o.innerText || o.textContent) : ''; }).join(' '));
    const label = el.labels && el.labels[0] ? clean(el.labels[0].innerText) : '';
    const value = el.tagName === 'INPUT' && el.type !== 'password' ? el.value : '';
    return clean(labelled || el.getAttribute('aria-label') || label || el.getAttribute('title') || el.getAttribute('placeholder') || el.innerText || value || el.getAttribute('alt') || '').slice(0, 140);
  };
  const shown = el => { const b = el.getBoundingClientRect(); if (b.width < 2 || b.height < 2) return false; const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05; };
  // An element inside a same-origin iframe measures in that frame's viewport; add each hosting frame's offset to reach
  // the top viewport the agent's screenshot and the CDP mouse use. Cross-origin frames throw and stop the walk.
  const viewportOffset = el => {
    let x = 0, y = 0;
    try {
      for (let w = el.ownerDocument.defaultView; w && w.frameElement; w = w.frameElement.ownerDocument.defaultView) {
        const r = w.frameElement.getBoundingClientRect(); x += r.left; y += r.top;
      }
    } catch (e) { /* cross-origin above this point */ }
    return { x, y };
  };
  const inView = el => { const b = el.getBoundingClientRect(); const o = viewportOffset(el); const top = b.top + o.y, left = b.left + o.x; return b.bottom + o.y > 0 && b.right + o.x > 0 && top < innerHeight && left < innerWidth; };
  // Top-viewport point to the innermost element under it, descending into same-origin frames the way a real click would.
  const hitTest = (x, y) => {
    let doc = document, hx = x, hy = y;
    for (;;) {
      const hit = doc.elementFromPoint(hx, hy);
      if (!hit) return null;
      const tag = hit.tagName.toLowerCase();
      if (tag !== 'iframe' && tag !== 'frame') return hit;
      let inner = null; try { inner = hit.contentDocument; } catch (e) { return hit; }
      if (!inner) return hit;
      const r = hit.getBoundingClientRect(); hx -= r.left; hy -= r.top; doc = inner;
    }
  };
  const matches = (el, a) => (!a.role || role(el) === a.role) && (!a.name || name(el).includes(a.name)) && (!a.text || (clean(el.textContent).includes(a.text) && clean(el.innerText).includes(a.text))) && (!a.testId || el.getAttribute('data-testid') === a.testId);
  const visibleMatches = (a, scope, rs) => all(a.css || '*', scope, rs).filter(el => matches(el, a) && shown(el));
  // The innermost of nested matches: a page wraps the same words in several boxes.
  const innermost = hits => hits.filter(el => !hits.some(other => other !== el && el.contains(other)));
  const locate = (a, scope, rs) => innermost(visibleMatches(a, scope, rs))[a.nth || 0] || null;
  const find = ref => { const el = refs.get(ref); if (!el || !el.isConnected) { refs.delete(ref); return null; } return el; };
  const target = (t, rs) => t.ref !== undefined ? find(t.ref) : locate(t.anchor, null, rs);
  // True when the hit is the element, a descendant of it, or (for an element inside a same-origin frame) the hosting
  // iframe itself or anything above it. A cross-origin boundary ends the walk.
  const reaches = (el, hit) => {
    for (let n = el; n; n = n.getRootNode().host) if (n === hit || n.contains(hit)) return true;
    try {
      for (let w = el.ownerDocument.defaultView; w && w.frameElement; w = w.frameElement.ownerDocument.defaultView) {
        const frame = w.frameElement;
        if (frame === hit || frame.contains(hit)) return true;
      }
    } catch (e) { /* cross-origin */ }
    return false;
  };
  const controls = (scope, rs) => {
    const out = [];
    for (const el of all(SELECTOR, scope, rs)) {
      if (!shown(el)) continue;
      const label = name(el);
      if (!label && !['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) continue;
      out.push({ ref: id(el), role: role(el), name: label, view: inView(el), value: el.tagName === 'INPUT' && el.type !== 'password' ? clean(el.value).slice(0, 80) : '' });
    }
    return out.sort((a, b) => Number(b.view) - Number(a.view));
  };
  const visibleText = (scope, budget) => {
    const parts = []; let used = 0;
    // A scoped read stays inside one element; a page read walks the main document and every same-origin frame.
    const bases = scope ? [scope] : [document.querySelector('main, article, [role="main"]') || document.body,
      ...roots().filter(root => root !== document).map(root => root.body).filter(Boolean)];
    for (const base of bases) {
      if (!base || used >= budget) continue;
      const walker = document.createTreeWalker(base, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node && used < budget; node = walker.nextNode()) {
        const words = clean(node.nodeValue); const parent = node.parentElement;
        if (!words || !parent || !shown(parent) || !inView(parent)) continue;
        parts.push(words); used += words.length + 1;
      }
    }
    return parts.join('\n');
  };
  const SOM_ATTR = 'data-evocu-som';
  const GRID_ATTR = 'data-evocu-grid';
  // The screenshot overlay is temporary: elements carrying these attributes are removed right after capture, and the
  // fast-loop MutationObserver state is rolled back so the injected boxes neither dirty the cache nor bump its version.
  const clearOverlay = () => {
    for (const node of document.querySelectorAll('[' + SOM_ATTR + '],[' + GRID_ATTR + ']')) {
      if (node.parentNode && node.parentNode.removeChild) node.parentNode.removeChild(node);
      else if (node.remove) node.remove();
    }
    const fast = window.__evocuFast;
    if (fast && fast.__evocuOverlayBackup) {
      const backup = fast.__evocuOverlayBackup;
      try { if (fast.observer && fast.observer.takeRecords) fast.observer.takeRecords(); } catch (e) { /* observer is best-effort */ }
      fast.dirty = backup.dirty; fast.version = backup.version; fast.mutations = backup.mutations; fast.lastAt = backup.lastAt;
      delete fast.__evocuOverlayBackup;
    }
  };
  const stashObserver = () => {
    const fast = window.__evocuFast;
    if (fast && !fast.__evocuOverlayBackup) {
      fast.__evocuOverlayBackup = { dirty: fast.dirty, version: fast.version, mutations: fast.mutations, lastAt: fast.lastAt };
    }
  };
  const overlayHost = (attr) => {
    const host = document.createElement('div');
    host.setAttribute(attr, '');
    host.setAttribute('aria-hidden', 'true');
    const s = host.style;
    s.position = 'fixed'; s.left = '0'; s.top = '0'; s.width = '100vw'; s.height = '100vh';
    s.margin = '0'; s.padding = '0'; s.border = '0'; s.overflow = 'hidden';
    s.zIndex = '2147483647'; s.pointerEvents = 'none'; s.boxSizing = 'border-box';
    const parent = document.body || document.documentElement;
    if (parent && parent.appendChild) parent.appendChild(host);
    return host;
  };
  window.__evolutionCU = {
    version: VERSION,
    snapshot(ref, budget) {
      const scope = ref == null ? null : find(ref);
      if (ref != null && !scope) return { missing: true };
      return { url: location.href, title: document.title, controls: controls(scope, scope ? null : roots()), text: visibleText(scope, budget + 1) };
    },
    point(t) {
      const el = target(t, roots()); if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const b = el.getClientRects()[0] || el.getBoundingClientRect();
      const o = viewportOffset(el);
      const x = b.left + b.width / 2 + o.x, y = b.top + b.height / 2 + o.y;
      const hit = hitTest(x, y);
      if (!(hit && reaches(el, hit))) return { covered: true, by: hit ? hit.tagName.toLowerCase() + ' ' + name(hit).slice(0, 30) : '页面之外' };
      return { x, y };
    },
    focus(t) {
      const el = target(t, roots()); if (!el) return 'missing';
      const tag = el.tagName;
      if (tag === 'SELECT') return 'select';
      const inputType = tag === 'INPUT' ? String(el.getAttribute('type') || 'text').toLowerCase() : '';
      const TEXT_INPUTS = ['text', 'search', 'email', 'url', 'tel', 'password', 'number', 'date', 'datetime-local', 'month', 'week', 'time'];
      const canType = tag === 'TEXTAREA' || el.isContentEditable === true || (tag === 'INPUT' && TEXT_INPUTS.includes(inputType));
      if (!canType) return 'unfocusable';
      el.scrollIntoView({ block: 'center', behavior: 'instant' }); el.focus();
      // An element inside a frame is the active element of that frame's document, not the top one.
      const active = el.ownerDocument.activeElement;
      if (!(active === el || el.contains(active))) return 'unfocusable';
      // Typing replaces what is there, as a person would after selecting it.
      try {
        if (el.select) el.select();
        else if (el.isContentEditable) { const doc = el.ownerDocument; const range = doc.createRange(); range.selectNodeContents(el); const sel = doc.defaultView.getSelection(); sel.removeAllRanges(); sel.addRange(range); }
      } catch (e) { /* an input type that cannot select: typing then adds */ }
      return 'ok';
    },
    has(c) {
      return (!c.text || (!!document.body && clean(document.body.innerText).includes(c.text)) || roots().some(root => root !== document && root.body && clean(root.body.innerText).includes(c.text))) && (!c.url || location.href.includes(c.url)) && (!c.anchor || !!locate(c.anchor, null, roots()));
    },
    extract(spec) {
      const rs = roots();
      // Every visible item in document order; nested items keep their parents.
      return visibleMatches(spec.list, null, rs).slice(0, spec.limit || 8).map(item => {
        const row = {};
        for (const key of Object.keys(spec.fields)) {
          const field = spec.fields[key];
          const el = !field.role && !field.name && !field.text && !field.css ? item : locate(field, item, null);
          row[key] = !el ? '' : field.attr ? clean(el.getAttribute(field.attr)).slice(0, 200) : clean(el.innerText || el.textContent).slice(0, 200);
        }
        return row;
      });
    },
    somOverlay() {
      clearOverlay();
      stashObserver();
      const dpr = Number(window.devicePixelRatio) > 0 ? Number(window.devicePixelRatio) : 1;
      const vw = Number(window.innerWidth) || document.documentElement.clientWidth || 0;
      const vh = Number(window.innerHeight) || document.documentElement.clientHeight || 0;
      const host = overlayHost(SOM_ATTR);
      const marks = [];
      for (const c of controls(null, roots())) {
        if (!c.view) continue;
        const el = refs.get(c.ref);
        if (!el) continue;
        let b;
        try { b = el.getBoundingClientRect(); } catch (e) { continue; }
        const o = viewportOffset(el);
        const left = Math.max(0, b.left + o.x), top = Math.max(0, b.top + o.y);
        const right = Math.min(vw, b.right + o.x), bottom = Math.min(vh, b.bottom + o.y);
        const width = right - left, height = bottom - top;
        if (!(width > 1 && height > 1)) continue;
        const box = document.createElement('div');
        box.setAttribute('data-evocu-som-box', String(c.ref));
        const bs = box.style;
        bs.position = 'fixed'; bs.left = left + 'px'; bs.top = top + 'px'; bs.width = width + 'px'; bs.height = height + 'px';
        bs.border = '2px solid #e11d48'; bs.borderRadius = '2px'; bs.boxSizing = 'border-box'; bs.background = 'transparent'; bs.pointerEvents = 'none';
        const tag = document.createElement('div');
        tag.setAttribute('data-evocu-som-label', String(c.ref));
        tag.textContent = '[' + c.ref + ']';
        const ts = tag.style;
        ts.position = 'absolute'; ts.left = '0'; ts.top = '0'; ts.padding = '1px 4px'; ts.background = '#e11d48'; ts.color = '#ffffff';
        ts.font = 'bold 12px/14px sans-serif'; ts.whiteSpace = 'nowrap'; ts.pointerEvents = 'none';
        box.appendChild(tag); host.appendChild(box);
        marks.push({ ref: c.ref, role: c.role, name: c.name, x: left, y: top, w: width, h: height });
      }
      return { dpr, marks };
    },
    gridOverlay(cols, rows) {
      clearOverlay();
      stashObserver();
      const nCols = Math.max(1, Math.trunc(Number(cols) || 0));
      const nRows = Math.max(1, Math.trunc(Number(rows) || 0));
      const host = overlayHost(GRID_ATTR);
      const line = (left, top, width, height) => {
        const d = document.createElement('div');
        d.setAttribute('data-evocu-grid-line', '');
        const s = d.style;
        s.position = 'absolute'; s.left = left; s.top = top; s.width = width; s.height = height;
        s.background = 'rgba(225,29,72,0.75)'; s.pointerEvents = 'none';
        host.appendChild(d);
      };
      for (let i = 1; i < nCols; i++) line((i * 100 / nCols) + '%', '0', '2px', '100%');
      for (let j = 1; j < nRows; j++) line('0', (j * 100 / nRows) + '%', '100%', '2px');
      const label = (text, left, top, transform) => {
        const d = document.createElement('div');
        d.setAttribute('data-evocu-grid-label', text);
        d.textContent = text;
        const s = d.style;
        s.position = 'absolute'; s.left = left; s.top = top; s.transform = transform;
        s.padding = '1px 4px'; s.background = 'rgba(17,24,39,0.9)'; s.color = '#ffffff';
        s.font = 'bold 12px/14px sans-serif'; s.pointerEvents = 'none'; s.whiteSpace = 'nowrap';
        host.appendChild(d);
      };
      const columns = [];
      for (let i = 0; i < nCols; i++) {
        const ch = String.fromCharCode(65 + i);
        columns.push(ch);
        label(ch, ((i + 0.5) * 100 / nCols) + '%', '0', 'translateX(-50%)');
      }
      for (let j = 0; j < nRows; j++) label(String(j + 1), '0', ((j + 0.5) * 100 / nRows) + '%', 'translateY(-50%)');
      return { cols: nCols, rows: nRows, columns };
    },
    clearOverlay,
  };
})()`;
