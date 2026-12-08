/* Deck Presenter
 *
 * Presenter view for HTML decks built on <deck-stage> (the format Claude exports): current
 * slide, next slide, speaker notes, timer, slide strip, audience window. Runs inside the Mac
 * app (a WKWebView, see /macos) or in any browser.
 *
 * Every view of the deck (current, next, audience) loads the deck from its own URL, so a deck
 * exported as a folder keeps its relative images and videos. All views share the presenter's
 * origin, which lets the presenter drive them directly.
 *
 * The deck file is never changed: running order, hidden slides and text edits live here and
 * are replayed into every window. "Save deck copy" writes them into a new file.
 */
(() => {
'use strict';

const $ = id => document.getElementById(id);
const bridge = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.presenter;
const isNative = !!bridge;
const post = msg => { if (bridge) bridge.postMessage(msg); };

const THUMB_W = 208;
const MIRROR_NOTE = 'This deck does not use the deck stage, so the presenter runs it in mirror mode.\n\n' +
  'Arrow keys, Page Up / Page Down and Space are sent to both the audience window and the view on the left, ' +
  'so they move together. Slide numbers, notes, the next-slide preview and the slide strip need a <deck-stage> deck.';

/* ── Storage ──────────────────────────────────────────────────────────────────────────────
   The Mac app hands over a snapshot at start-up (Presenter.init) and keeps every write;
   in a browser this is plain localStorage. */
let mem = null;
const store = {
  get(k) {
    if (mem) return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null;
    try { return localStorage.getItem(k); } catch (e) { return null; }
  },
  set(k, v) {
    if (mem) { mem[k] = v; post({ cmd: 'store', key: k, value: v }); return; }
    try { localStorage.setItem(k, v); } catch (e) {}
  },
  remove(k) {
    if (mem) { delete mem[k]; post({ cmd: 'store', key: k, value: null }); return; }
    try { localStorage.removeItem(k); } catch (e) {}
  },
  json(k) { try { return JSON.parse(store.get(k) || 'null'); } catch (e) { return null; } }
};

/* ── Elements and state ─────────────────────────────────────────────────────────────────── */
const E = {};
['btnSwitch', 'remain', 'btnTarget', 'targetMenu', 'btnPointer', 'btnSaveCopy', 'picker', 'pickerFolder', 'pickerList',
  'btnPickerClose', 'jump',
  'app', 'deckName', 'btnOpen', 'blackPill', 'clock', 'timer', 'btnTimer', 'btnTimerReset', 'pos', 'btnAudience',
  'btnAudienceClose', 'main', 'curLabel', 'curBox', 'cur', 'btnPrev', 'btnNext', 'btnReplay', 'editHint', 'btnEdit',
  'colHandle', 'side', 'nextHead', 'btnNextToggle', 'nextBox', 'nxt', 'endCard', 'rowHandle', 'btnSmaller', 'btnBigger',
  'notes', 'pillOrder', 'pillEdits', 'notice', 'btnEarlier', 'btnLater', 'btnHide', 'btnResetOrder', 'btnResetText',
  'btnSave', 'strip', 'drop', 'dropCard', 'dropText', 'btnOpenFile', 'dropError', 'dropLoading', 'recent', 'shield',
  'file'].forEach(id => { E[id] = $(id); });

const S = {
  i: 0, slides: [], order: [], hidden: {}, elapsed: 0, running: false, now: new Date(),
  notesSize: 20, side: 0.37, nextScale: 1,
  loaded: false, loading: false, fileName: '', error: '', drag: false, dragFrom: -1, dragOver: -1, notice: '',
  canSave: false, editing: false, edited: 0, resizing: '', audience: false, black: false, mode: 'stage', recent: [],
  target: 0, targetMenu: false, pointer: false, picker: null, folder: null, jump: ''
};

let deck = null;        // { url, name, id }
let token = 0;          // bumps on every open; async work from an older deck checks it and stops
let html = null;        // deck source text, for saved copies
let secs = null, dw = 1920, dh = 1080, sig = '', keys = null;
let edits = {}, orig = {}, fileHidden = [];
let thumbNodes = {}, thumbVer = {}, thumbSheet = null, thumbCSS = '', thumbLinks = [];
let aw = null, awPoll = 0, lastNext = 1, dragFrom = -1, autoDx = 0, autoTimer = 0, noteTimer = 0, reTimer = 0;
let blobUrl = null, dragDepth = 0, forwarding = false, stripSig = '';

let queued = false;
function set(patch) {
  Object.assign(S, patch);
  if (!queued) { queued = true; Promise.resolve().then(() => { queued = false; render(); }); }
}

/* ── Small helpers ──────────────────────────────────────────────────────────────────────── */
const docOf = fr => { try { return fr.contentDocument; } catch (e) { return null; } };
const audienceOpen = () => !!(aw && !aw.closed);
const audDoc = () => { try { return audienceOpen() ? aw.document : null; } catch (e) { return null; } };
const stageOf = doc => { try { return doc && doc.querySelector('deck-stage'); } catch (e) { return null; } };
// Slides are the direct element children of <deck-stage> (usually <section>s).
const slidesOf = st => st ? [...st.children].filter(el => !/^(TEMPLATE|SCRIPT|STYLE|LINK|META|NOSCRIPT)$/.test(el.tagName)) : [];
const secsOf = doc => { try { return slidesOf(stageOf(doc)); } catch (e) { return []; } };
const stageReady = st => !!(st && typeof st.goTo === 'function' && slidesOf(st).length);
// Tells a Claude deck it is being presented: its own hint overlay and slide rail stay hidden.
const presenting = doc => { try { doc.defaultView.postMessage({ __omelette_presenting: true }, '*'); } catch (e) {} };
const noHash = u => String(u || '').split('#')[0];
const pad = n => String(n).padStart(2, '0');
const text = (node, v) => { if (node.textContent !== v) node.textContent = v; };
const navKey = e => ['ArrowRight', 'ArrowLeft', 'PageDown', 'PageUp', ' ', 'Home', 'End'].includes(e.key);
const blackKey = e => e.key === 'b' || e.key === 'B' || e.key === '.';
const play = m => { try { const p = m.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {} };

function getText(url) {
  return fetch(url).then(r => (r.ok || r.status === 0) ? r.text() : null).catch(() => new Promise(res => {
    try {
      const x = new XMLHttpRequest();
      x.open('GET', url); x.onload = () => res(x.responseText); x.onerror = () => res(null); x.send();
    } catch (e) { res(null); }
  }));
}

/* ── Opening a deck ─────────────────────────────────────────────────────────────────────── */
function browse() {
  if (isNative) { post({ cmd: 'open' }); return; }
  E.file.value = ''; E.file.click();
}

async function openFile(f) {
  if (!f) return;
  if (!/\.html?$/i.test(f.name) && f.type !== 'text/html') {
    set({ error: 'That is not an HTML file. In a browser this presenter opens single-file decks; folders and .zip exports open in the Mac app.' });
    return;
  }
  set({ loading: true, error: '', fileName: f.name });
  openText(f.name, await f.text(), f.name);
}

// A deck held as text (a file picked in a browser, or the deck carried inside a presenter
// bundle). `outer` is the file it came from when that is not the deck itself.
function openText(name, src, id, outer) {
  if (blobUrl) { const old = blobUrl; setTimeout(() => URL.revokeObjectURL(old), 60000); }
  blobUrl = URL.createObjectURL(new Blob([src], { type: 'text/html' }));
  openDeck({ url: blobUrl, name, id: id || name, text: outer ? null : src, outer, folder: deck && deck.folder, path: deck && deck.path,
    title: deck && deck.title });
}

function navigate(fr, url, t) {
  fr.__gen = 0;
  fr.onload = () => { if (t === token) { fr.__gen = t; fr.__at = Date.now(); } };
  fr.src = url;
}

function openDeck(d) {
  const t = ++token;
  if (S.editing) { try { commitAll(); } catch (e) {} }
  deck = { url: d.url, name: d.name || 'Deck.html', id: d.id || d.name || d.url, outer: d.outer || null,
    folder: d.folder || null, path: d.path || '', title: d.title || (deck && d.outer && deck.title) || '' };
  html = typeof d.text === 'string' ? d.text : null;
  secs = null; edits = {}; orig = {}; thumbNodes = {}; thumbVer = {}; thumbSheet = null; thumbCSS = ''; thumbLinks = [];
  E.strip.textContent = ''; stripSig = '';
  set({ loaded: false, loading: true, error: '', fileName: deck.name, editing: false, mode: 'stage', slides: [], order: [],
    hidden: {}, i: 0, edited: 0, canSave: false, notice: '', dragFrom: -1, dragOver: -1, black: false, picker: null,
    folder: deck.folder });
  navigate(E.cur, deck.url, t);
  navigate(E.nxt, deck.url, t);
  waitStage(E.cur, t, true).then(st => {
    if (t !== token) return;
    if (st && st.embedded) {
      // A presenter bundle: present the deck inside it; saving writes back into the bundle file.
      openText(deck.name, st.embedded.html, deck.id, { url: deck.url, name: deck.name });
      return;
    }
    if (st === 'mirror') { startMirror(t); return; }
    if (!st) { set({ loading: false, error: 'This deck did not finish loading within 40 seconds.' }); post({ cmd: 'loaded', error: true }); return; }
    startStage(t, st);
  });
}

// Waits for a frame to show the deck stage. With detect on, also recognises a presenter bundle
// that carries the real deck inside it, and decks without a stage (mirror mode).
function waitStage(fr, t, detect) {
  const t0 = Date.now();
  return new Promise(res => {
    const poll = () => {
      if (t !== token) { res(null); return; }
      if (fr.__gen === t) {
        const doc = docOf(fr), st = stageOf(doc);
        if (stageReady(st)) { st.setAttribute('no-rail', ''); presenting(doc); res(st); return; }
        if (detect && doc) {
          let emb = null; try { emb = doc.defaultView.__EMBEDDED_DECK__; } catch (e) {}
          if (emb && typeof emb.html === 'string' && emb.html) { res({ embedded: emb }); return; }
          if (!st && doc.readyState === 'complete' && Date.now() - fr.__at > 6000) { res('mirror'); return; }
        }
      }
      if (Date.now() - t0 > 40000) { res(null); return; }
      setTimeout(poll, 120);
    };
    poll();
  });
}

// Notes come from data-speaker-notes on each slide, else the deck's #speaker-notes JSON array,
// else an <aside class="notes"> inside the slide.
function notesFor(doc, ss) {
  let json = null;
  try {
    const tag = doc.getElementById('speaker-notes');
    if (tag) { const p = JSON.parse(tag.textContent || '[]'); if (Array.isArray(p)) json = p; }
  } catch (e) {}
  return ss.map((s, i) => {
    const a = s.getAttribute('data-speaker-notes');
    if (a !== null) return a;
    if (json && typeof json[i] === 'string') return json[i];
    const n = s.querySelector(':scope > aside.notes, :scope > .speaker-notes');
    return n ? n.textContent.trim() : '';
  });
}

function startStage(t, st) {
  const doc = docOf(E.cur), ss = secsOf(doc);
  if (!ss.length) { set({ loading: false, error: 'No slides found in this file.' }); return; }
  secs = ss;
  dw = +st.getAttribute('width') || 1920; dh = +st.getAttribute('height') || 1080;
  E.app.style.setProperty('--deck-ar', (dw / dh).toFixed(4));
  E.app.style.setProperty('--thumb-h', Math.round(THUMB_W * dh / dw) + 'px');
  const notes = notesFor(doc, ss);
  const slides = ss.map((s, k) => ({
    label: s.getAttribute('data-label') || (s.getAttribute('data-screen-label') || '').replace(/^\d+\s+/, '') || 'Slide ' + (k + 1),
    notes: notes[k], skip: s.hasAttribute('data-deck-skip')
  }));
  // Saved order, hidden slides and text edits are only reused for the same deck: same file, same slides in the same order.
  sig = slides.length + '|' + slides.map(s => s.label).join('␟');
  keys = { order: 'deck-presenter:order:' + deck.id, edits: 'deck-presenter:edits:' + deck.id, hidden: 'deck-presenter:hidden:' + deck.id };
  const order = restoreOrder(slides.length);
  fileHidden = slides.map((s, k) => s.skip ? k : -1).filter(k => k >= 0);
  const hidden = restoreHidden(slides.length);
  prepareThumbStyles(doc);
  hookPrimary(E.cur, st);
  syncSkip(doc, hidden);
  const edited = restoreEdits(doc, slides);
  const first = Math.max(0, nextVisible(order, hidden, -1));
  set({ loaded: true, loading: false, i: first, slides, order, hidden, notice: '', canSave: false, dragFrom: -1,
    dragOver: -1, editing: false, edited, mode: 'stage' });
  st.goTo(order[first]);
  mediaSync('current');
  waitStage(E.nxt, t, false).then(n => {
    if (!n || t !== token) return;
    const nd = docOf(E.nxt);
    syncSkip(nd, S.hidden); applyAll(nd); hookNext(nd, n);
    const k = nextVisible(S.order, S.hidden, S.i);
    n.goTo(S.order[k >= 0 ? k : S.i]);
    mediaSync('next');
  });
  if (audienceOpen()) reloadAudience(t);
  // The file a save writes to: the deck itself, or the presenter bundle it came in.
  (html ? Promise.resolve(html) : getText(deck.outer ? deck.outer.url : deck.url)).then(src => {
    if (t !== token) return;
    if (typeof src === 'string') html = src;
    const p = html && sourceParts(html), doc2 = p && parseInner(p.inner);
    set({ canSave: !!(doc2 && doc2.slides.length === slides.length) });
  });
  requestAnimationFrame(() => center(S.i));
  if (pendingNotice) { note(pendingNotice); pendingNotice = ''; }
  post({ cmd: 'loaded', slides: slides.length, mode: 'stage', name: deck.name });
}

/* ── Mirror mode: decks without <deck-stage> ────────────────────────────────────────────── */
function startMirror(t) {
  set({ loaded: true, loading: false, mode: 'mirror', slides: [], order: [], hidden: {}, i: 0, canSave: false, edited: 0 });
  try { E.cur.contentWindow.addEventListener('keydown', e => mirrorKey(e, 'current'), true); } catch (e) {}
  if (audienceOpen()) reloadAudience(t);
  post({ cmd: 'loaded', slides: 0, mode: 'mirror', name: deck.name });
}

function mirrorKey(e, from) {
  if (forwarding || e.metaKey || e.ctrlKey || e.altKey) return;
  if (!navKey(e) && !['Enter', 'Backspace', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
  forwarding = true;
  try {
    const targets = [];
    if (from !== 'current') targets.push(E.cur.contentWindow);
    if (from !== 'audience' && audienceOpen()) targets.push(aw);
    targets.forEach(w => dispatchKey(w, e));
  } finally { forwarding = false; }
}

function dispatchKey(w, e) {
  try {
    const doc = w.document, a = doc.activeElement;
    const target = a && a !== doc.body && a !== doc.documentElement ? a : (doc.body || doc.documentElement);
    const init = { key: e.key, code: e.code, keyCode: e.keyCode, which: e.which, shiftKey: e.shiftKey, bubbles: true, cancelable: true, composed: true };
    target.dispatchEvent(new w.KeyboardEvent('keydown', init));
    target.dispatchEvent(new w.KeyboardEvent('keyup', init));
  } catch (err) {}
}

/* ── Wiring the views ───────────────────────────────────────────────────────────────────── */
function hookPrimary(fr, st) {
  const win = fr.contentWindow, doc = fr.contentDocument;
  st.addEventListener('slidechange', e => { fromDeck(e); mediaSync('current'); });
  win.addEventListener('keydown', e => {
    if (S.editing) {
      // Typing belongs to the text being edited: the deck's own shortcuts must not see it.
      e.stopImmediatePropagation();
      if (e.key === 'Escape') { e.preventDefault(); setEditing(false); }
      else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); const a = doc.activeElement; if (a && a !== doc.body && a.blur) a.blur(); }
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (navKey(e) || blackKey(e) || e.key === 'l' || e.key === 'L') { e.stopImmediatePropagation(); e.preventDefault(); key(e); }
  }, true);
  hookPointer(doc);
  ['keyup', 'keypress', 'click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend'].forEach(t =>
    win.addEventListener(t, e => { if (S.editing) e.stopImmediatePropagation(); }, true));
  doc.addEventListener('focusout', e => {
    const el = e.target && e.target.closest && e.target.closest('[data-pe]');
    if (el && S.editing) commit(el);
  }, true);
  doc.addEventListener('paste', e => {
    const el = S.editing && e.target && e.target.closest && e.target.closest('[data-pe]');
    if (!el || el.contentEditable === 'plaintext-only') return;
    e.preventDefault();
    doc.execCommand('insertText', false, (e.clipboardData || win.clipboardData).getData('text/plain'));
  }, true);
  // Play, pause and seek on the presenter's copy of a video are repeated on the audience screen.
  ['play', 'pause', 'seeked', 'ratechange'].forEach(type => doc.addEventListener(type, e => mirrorMedia(e, doc), true));
}

function hookNext(doc, st) {
  // The preview never plays anything.
  doc.addEventListener('play', e => { try { e.target.pause(); } catch (err) {} }, true);
  st.addEventListener('slidechange', () => mediaSync('next'));
}

// A deck moved itself (a click or a key inside it). Decks only know their own file order, so a
// one-step move is read as next or previous in the presenter's order; anything else is a jump.
function fromDeck(e) {
  const d = e.detail || {};
  if (d.reason === 'api' || d.reason === 'init' || typeof d.index !== 'number') return;
  const o = S.order, h = S.hidden, i = S.i, here = o[i], n = o.length;
  if (d.index === here) return;
  let fwd = here + 1; while (fwd < n && h[fwd]) fwd++;
  let back = here - 1; while (back >= 0 && h[back]) back--;
  if (d.index === here + 1 || d.index === fwd) { const k = stepFrom(i, 1); go(k >= 0 ? k : i); }
  else if (d.index === here - 1 || d.index === back) { const k = stepFrom(i, -1); go(k >= 0 ? k : i); }
  else { const p = o.indexOf(d.index); go(p < 0 ? i : p); }
}

function key(e) {
  if (S.picker && e.key === 'Escape' && S.loaded) { set({ picker: null }); return; }
  if (S.targetMenu && e.key === 'Escape') { set({ targetMenu: false }); return; }
  if (!S.loaded || S.picker) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (S.editing && e.target === E.notes) { if (e.key === 'Escape') { e.preventDefault(); setEditing(false); } return; }
  if (e.key === 'Escape' && S.editing) { setEditing(false); return; }
  if (e.key === 'Escape' && S.jump) { set({ jump: '' }); return; }
  if (blackKey(e)) { if (audienceOpen()) { e.preventDefault(); toggleBlack(); } return; }
  if ((e.key === 'l' || e.key === 'L') && S.mode === 'stage') { e.preventDefault(); togglePointer(); return; }
  // Typing a slide number and Return jumps there.
  if (S.mode === 'stage' && /^[0-9]$/.test(e.key)) { e.preventDefault(); setJump(S.jump + e.key); return; }
  if (S.mode === 'stage' && e.key === 'Enter' && S.jump) { e.preventDefault(); jumpTo(+S.jump); return; }
  if (S.mode === 'stage' && e.key === 'Backspace' && S.jump) { e.preventDefault(); setJump(S.jump.slice(0, -1)); return; }
  if (S.mode === 'mirror') { if (navKey(e)) { e.preventDefault(); mirrorKey(e, 'presenter'); } return; }
  if (e.shiftKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) { e.preventDefault(); move(S.i, S.i + (e.key === 'ArrowRight' ? 1 : -1)); return; }
  if (['ArrowRight', 'PageDown', ' '].includes(e.key)) { e.preventDefault(); advance(1); }
  else if (['ArrowLeft', 'PageUp'].includes(e.key)) { e.preventDefault(); advance(-1); }
  else if (e.key === 'Home') edge(false);
  else if (e.key === 'End') edge(true);
}

/* ── Moving through the deck ────────────────────────────────────────────────────────────── */
// Hidden slides stay in the strip, are passed over when stepping, and can still be shown on
// purpose by clicking them. Decks mark them with data-deck-skip.
function nextVisible(o, h, i) { let k = i + 1; while (k < o.length && h[o[k]]) k++; return k < o.length ? k : -1; }
function stepFrom(i, dir) {
  const o = S.order, h = S.hidden;
  let k = i + dir; while (k >= 0 && k < o.length && h[o[k]]) k += dir;
  return k >= 0 && k < o.length ? k : -1;
}
// The presenter's own next/previous: with the audience screen blacked out, the first press brings it back.
function advance(dir) {
  if (S.mode === 'mirror') { mirrorKey({ key: dir > 0 ? 'ArrowRight' : 'ArrowLeft', code: dir > 0 ? 'ArrowRight' : 'ArrowLeft', keyCode: dir > 0 ? 39 : 37, which: dir > 0 ? 39 : 37 }, 'presenter'); return; }
  if (S.black) { setBlack(false); return; }
  const k = stepFrom(S.i, dir); if (k >= 0) go(k);
}
function edge(last) { const k = last ? stepFrom(S.order.length, -1) : stepFrom(-1, 1); if (k >= 0) go(k); }

function go(n) {
  const o = S.order, h = S.hidden, total = o.length; if (!total) return;
  n = Math.max(0, Math.min(total - 1, n));
  if (S.editing) commitAll();
  if (S.black) setBlack(false);
  set({ i: n });
  const c = stageOf(docOf(E.cur)), x = stageOf(docOf(E.nxt)), k = nextVisible(o, h, n);
  if (c && c.goTo) c.goTo(o[n]);
  if (x && x.goTo) x.goTo(o[k >= 0 ? k : n]);
  const a = stageOf(audDoc()); if (a && a.goTo) a.goTo(o[n]);
  if (S.editing) markSlide(o[n]);
  if (S.edited) reapplySoon();
  requestAnimationFrame(() => center(n));
}

let jumpTimer = 0;
function setJump(v) {
  set({ jump: v.slice(0, 4) });
  clearTimeout(jumpTimer); jumpTimer = setTimeout(() => set({ jump: '' }), 4000);
}
// Slide numbers count visible slides in the running order, as shown in the strip.
function jumpTo(n) {
  clearTimeout(jumpTimer);
  const vis = S.order.map((d, k) => S.hidden[d] ? -1 : k).filter(k => k >= 0);
  set({ jump: '' });
  if (n >= 1 && n <= vis.length) go(vis[n - 1]); else note('There is no slide ' + n + '.');
}

function center(n) {
  const strip = E.strip, el = strip.children[n];
  if (el) strip.scrollLeft = el.offsetLeft - strip.clientWidth / 2 + el.offsetWidth / 2;
}

function replay() {
  const c = stageOf(docOf(E.cur)), o = S.order;
  if (c && o.length > 1) { const d = o[S.i]; c.goTo(d === 0 ? 1 : d - 1); setTimeout(() => c.goTo(d), 60); }
}

/* ── Media ──────────────────────────────────────────────────────────────────────────────────
   Every slide stays in the page, so media on slides that are not showing is paused, and media
   marked autoplay starts over when its slide comes up. The presenter's copies are muted while
   the audience window is open, so sound comes from one place. */
function mediaSync(role) {
  const doc = role === 'current' ? docOf(E.cur) : role === 'next' ? docOf(E.nxt) : audDoc();
  if (!doc) return;
  let list; try { list = [...doc.querySelectorAll('video,audio')]; } catch (e) { return; }
  const st = stageOf(doc);
  const active = st ? [...st.querySelectorAll('section')].find(s => s.hasAttribute('data-deck-active')) : null;
  const changed = doc.__dpActive !== active; doc.__dpActive = active;
  for (const m of list) {
    if (role === 'next') { m.muted = true; if (!m.paused) m.pause(); continue; }
    if (role === 'current') m.muted = audienceOpen() ? true : m.defaultMuted;
    if (!active) continue;
    if (!active.contains(m)) { if (!m.paused) m.pause(); }
    else if (changed && m.autoplay) { try { m.currentTime = 0; } catch (e) {} play(m); }
  }
}

function twinOf(m, src, dst) {
  const a = secsOf(src), b = secsOf(dst);
  const d = a.findIndex(s => s.contains(m)); if (d < 0 || !b[d]) return null;
  const k = [...a[d].querySelectorAll('video,audio')].indexOf(m);
  return k < 0 ? null : (b[d].querySelectorAll('video,audio')[k] || null);
}

function mirrorMedia(e, doc) {
  const m = e.target;
  if (!audienceOpen() || !m || !/^(VIDEO|AUDIO)$/.test(m.tagName)) return;
  const ad = audDoc(); if (!ad) return;
  const twin = twinOf(m, doc, ad); if (!twin) return;
  try {
    if (e.type === 'play') { if (Math.abs(twin.currentTime - m.currentTime) > 0.3) twin.currentTime = m.currentTime; play(twin); }
    else if (e.type === 'pause') { if (!twin.paused) twin.pause(); }
    else if (e.type === 'seeked') { if (Math.abs(twin.currentTime - m.currentTime) > 0.3) twin.currentTime = m.currentTime; }
    else if (e.type === 'ratechange') twin.playbackRate = m.playbackRate;
  } catch (err) {}
}

/* ── Audience window ────────────────────────────────────────────────────────────────────── */
function openAudience() {
  if (!deck) { browse(); return; }
  if (audienceOpen()) { if (isNative) post({ cmd: 'focusAudience' }); else try { aw.focus(); } catch (e) {} return; }
  post({ cmd: 'audienceOpening' });
  const here = S.mode === 'stage' && S.order.length ? S.order[S.i] + 1 : 0;
  const url = noHash(deck.url) + (here ? '#' + here : '');
  aw = window.open(url, 'deck-audience', 'width=1280,height=720');
  if (!aw) { note('The audience window was blocked. Allow pop-ups for this page.'); return; }
  set({ audience: true, black: false });
  if (!S.running && !S.elapsed) set({ running: true }); // the timer starts with the show
  hookAudience(token);
  clearInterval(awPoll);
  awPoll = setInterval(() => { if (!audienceOpen()) audienceGone(); }, 1000);
  mediaSync('current');
}

function reloadAudience(t) {
  try { aw.location.replace(noHash(deck.url) + (S.order.length ? '#' + (S.order[S.i] + 1) : '')); } catch (e) { return; }
  hookAudience(t);
}

function hookAudience(t) {
  const w = aw, t0 = Date.now(), url = noHash(deck.url);
  const poll = () => {
    if (w !== aw || !audienceOpen() || t !== token) return;
    let doc = null; try { doc = w.document; } catch (e) {}
    const here = doc && noHash(doc.URL) === url && doc.readyState === 'complete';
    if (here && S.mode === 'mirror') { hookAudienceKeys(w); post({ cmd: 'audienceReady' }); return; }
    const st = here && stageOf(doc);
    if (stageReady(st)) {
      st.setAttribute('no-rail', ''); presenting(doc);
      syncSkip(doc, S.hidden); applyAll(doc);
      st.goTo(S.order[S.i]);
      st.addEventListener('slidechange', e => { fromDeck(e); mediaSync('audience'); });
      hookAudienceKeys(w);
      mediaSync('audience');
      applyBlack();
      post({ cmd: 'audienceReady' });
      return;
    }
    if (Date.now() - t0 < 40000) setTimeout(poll, 150);
  };
  setTimeout(poll, 150);
}

function hookAudienceKeys(w) {
  try {
    w.addEventListener('keydown', e => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'f' || e.key === 'F') { e.preventDefault(); e.stopImmediatePropagation(); toggleAudienceFullscreen(); return; }
      if (e.key === 'Escape') { if (isNative) { e.preventDefault(); post({ cmd: 'audienceExitFullscreen' }); } return; }
      if (blackKey(e)) { e.preventDefault(); e.stopImmediatePropagation(); toggleBlack(); return; }
      if (S.mode === 'mirror') { mirrorKey(e, 'audience'); return; }
      if (navKey(e)) { e.stopImmediatePropagation(); e.preventDefault(); key(e); }
    }, true);
  } catch (err) {}
}

function toggleAudienceFullscreen() {
  if (isNative) { post({ cmd: 'audienceFullscreen' }); return; }
  try {
    const d = aw.document;
    if (d.fullscreenElement) d.exitFullscreen(); else d.documentElement.requestFullscreen();
  } catch (e) {}
}

function closeAudience() {
  if (isNative) post({ cmd: 'closeAudience' });
  else try { if (aw) aw.close(); } catch (e) {}
  audienceGone();
}

function audienceGone() {
  if (!aw && !S.audience) return;
  aw = null; clearInterval(awPoll);
  set({ audience: false, black: false });
  mediaSync('current');
}

function setBlack(on) {
  if (on && !audienceOpen()) return;
  set({ black: on }); applyBlack();
}
function toggleBlack() { setBlack(!S.black); }
function applyBlack() {
  const doc = audDoc(); if (!doc) return;
  let b = doc.getElementById('deck-presenter-black');
  if (S.black && !b) {
    b = doc.createElement('div'); b.id = 'deck-presenter-black';
    b.style.cssText = 'position:fixed;inset:0;background:#000;z-index:2147483647;cursor:none';
    (doc.body || doc.documentElement).appendChild(b);
  } else if (!S.black && b) b.remove();
}

/* ── Pointer. With it on, the mouse over the current slide shows as a red dot at the same spot
   on the audience screen (and on the current slide). ───────────────────────────────────── */
function activeSlide(doc) { return secsOf(doc).find(s => s.hasAttribute('data-deck-active')) || null; }
function dotIn(doc) {
  if (!doc) return null;
  let d = doc.getElementById('deck-presenter-dot');
  if (!d) {
    d = doc.createElement('div'); d.id = 'deck-presenter-dot';
    d.style.cssText = 'position:fixed;left:0;top:0;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;' +
      'background:radial-gradient(circle,#ff3b30 0 42%,rgba(255,59,48,.35) 43% 70%,rgba(255,59,48,0) 71%);' +
      'pointer-events:none;z-index:2147483646;display:none;will-change:transform';
    (doc.body || doc.documentElement).appendChild(d);
  }
  return d;
}
function placeDot(doc, fx, fy) {
  const d = dotIn(doc); if (!d) return;
  const s = activeSlide(doc);
  if (fx === null || !s) { d.style.display = 'none'; return; }
  const r = s.getBoundingClientRect();
  d.style.transform = 'translate(' + (r.left + fx * r.width) + 'px,' + (r.top + fy * r.height) + 'px)';
  d.style.display = 'block';
}
function hookPointer(doc) {
  if (!doc || doc.__dpPointer) return;
  doc.__dpPointer = true;
  doc.addEventListener('mousemove', e => {
    if (!S.pointer) return;
    const s = activeSlide(doc); if (!s) return;
    const r = s.getBoundingClientRect();
    const fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
    const inside = fx >= 0 && fx <= 1 && fy >= 0 && fy <= 1;
    placeDot(doc, inside ? fx : null, fy);
    placeDot(audDoc(), inside ? fx : null, fy);
  });
  doc.addEventListener('mouseleave', () => { placeDot(doc, null); placeDot(audDoc(), null); });
}
function togglePointer() {
  const on = !S.pointer;
  set({ pointer: on });
  const cd = docOf(E.cur);
  if (cd && cd.documentElement) cd.documentElement.style.cursor = on ? 'none' : '';
  if (!on) { placeDot(cd, null); placeDot(audDoc(), null); }
}

/* ── Talk length. The timer counts up; with a length set it also shows the time left, amber
   for the last two minutes and red once over. ────────────────────────────────────────────── */
const LENGTHS = [0, 5, 10, 15, 20, 30, 45, 60];
function setTarget(min) { set({ target: min, targetMenu: false }); rememberLayout(); }
function renderTargetMenu() {
  if (E.targetMenu.__built) return;
  E.targetMenu.__built = true;
  const t = document.createElement('span'); t.className = 'menu-title'; t.textContent = 'Talk length'; E.targetMenu.appendChild(t);
  LENGTHS.forEach(m => {
    const b = document.createElement('button'); b.className = 'menu-item'; b.dataset.min = m;
    b.textContent = m ? m + ' min' : 'No countdown';
    b.addEventListener('click', () => setTarget(m));
    E.targetMenu.appendChild(b);
  });
}

/* ── Choosing a deck from a folder ─────────────────────────────────────────────────────── */
function fmtSize(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }
const KIND_LABEL = { deck: '', embedded: 'With presenter', html: 'Not a deck-stage deck' };
let pickerSig = '';
function renderPicker() {
  const p = S.picker;
  E.picker.hidden = !p;
  E.btnPickerClose.hidden = !S.loaded;
  if (!p) { pickerSig = ''; return; }
  const sigNow = JSON.stringify(p) + '|' + (deck ? deck.path : '');
  if (sigNow === pickerSig) return;
  pickerSig = sigNow;
  text(E.pickerFolder, p.display || p.folder || '');
  E.pickerList.textContent = '';
  const groups = [['Decks', p.items.filter(i => i.kind !== 'html')], ['Other HTML files', p.items.filter(i => i.kind === 'html')]];
  groups.forEach(([title, items]) => {
    if (!items.length) return;
    const h = document.createElement('span'); h.className = 'eyebrow picker-group'; h.textContent = title.toUpperCase();
    E.pickerList.appendChild(h);
    items.forEach(it => {
      const b = document.createElement('button');
      b.className = 'picker-item' + (deck && deck.path === it.path ? ' is-current' : '');
      const name = document.createElement('span'); name.className = 'picker-name'; name.textContent = it.name;
      const meta = document.createElement('span'); meta.className = 'picker-meta';
      meta.textContent = [it.rel, KIND_LABEL[it.kind], fmtSize(it.size || 0)].filter(Boolean).join(' · ');
      b.append(name, meta);
      b.addEventListener('click', () => { post({ cmd: 'openEntry', root: p.path, entry: it.path }); });
      E.pickerList.appendChild(b);
    });
  });
}

/* ── Hidden slides ──────────────────────────────────────────────────────────────────────── */
function syncSkip(doc, h) {
  if (!doc) return;
  secsOf(doc).forEach((s, d) => {
    if (h[d]) { if (!s.hasAttribute('data-deck-skip')) s.setAttribute('data-deck-skip', ''); }
    else if (s.hasAttribute('data-deck-skip')) s.removeAttribute('data-deck-skip');
  });
}
function hiddenChanged(h) {
  const a = Object.keys(h).filter(k => h[k]).map(Number).sort((x, y) => x - y);
  return a.length !== fileHidden.length || a.some((v, k) => v !== fileHidden[k]);
}
function restoreHidden(n) {
  const h = {}; fileHidden.forEach(k => { h[k] = true; });
  const sv = store.json(keys.hidden);
  if (sv && sv.sig === sig && Array.isArray(sv.hidden) && sv.hidden.every(k => Number.isInteger(k) && k >= 0 && k < n) && sv.hidden.length < n) {
    const r = {}; sv.hidden.forEach(k => { r[k] = true; }); return r;
  }
  return h;
}
function toggleHidden() {
  if (!S.loaded || S.mode !== 'stage') return;
  const o = S.order, d = o[S.i], h = Object.assign({}, S.hidden);
  if (h[d]) delete h[d]; else h[d] = true;
  if (o.every(x => h[x])) { note('At least one slide has to stay visible.'); return; }
  set({ hidden: h, notice: '' });
  if (!hiddenChanged(h)) store.remove(keys.hidden);
  else store.set(keys.hidden, JSON.stringify({ sig, hidden: Object.keys(h).map(Number) }));
  allDocs().forEach(doc => syncSkip(doc, h));
  const x = stageOf(docOf(E.nxt)), k = nextVisible(o, h, S.i);
  if (x && x.goTo) x.goTo(o[k >= 0 ? k : S.i]);
}

/* ── Reordering. The deck file is never changed: the presenter keeps its own running order
   (position → slide in the file) and drives every window through it. ─────────────────── */
function move(from, to) {
  const o = S.order.slice(), total = o.length;
  if (from < 0 || from >= total) return;
  to = Math.max(0, Math.min(total - 1, to)); if (to === from) return;
  const [m] = o.splice(from, 1); o.splice(to, 0, m);
  applyOrder(o);
}
function resetOrder() { applyOrder(S.order.map((_, k) => k)); }
function applyOrder(o) {
  const shown = S.order[S.i], i = Math.max(0, o.indexOf(shown)), k = nextVisible(o, S.hidden, i);
  set({ order: o, i, notice: '' });
  if (o.every((v, n) => v === n)) store.remove(keys.order);
  else store.set(keys.order, JSON.stringify({ sig, order: o }));
  const x = stageOf(docOf(E.nxt)); if (x && x.goTo) x.goTo(o[k >= 0 ? k : i]);
  setTimeout(() => center(i), 0);
}
function restoreOrder(n) {
  const sv = store.json(keys.order);
  if (sv && sv.sig === sig && Array.isArray(sv.order) && sv.order.length === n && sv.order.slice().sort((a, b) => a - b).every((v, k) => v === k)) return sv.order;
  return Array.from({ length: n }, (_, k) => k);
}
function endDrag() {
  dragFrom = -1; autoDx = 0;
  if (S.dragFrom !== -1 || S.dragOver !== -1) set({ dragFrom: -1, dragOver: -1 });
}
// While a slide is dragged near either end of the strip, the strip scrolls so any place can be reached.
function autoScroll(dx) {
  autoDx = dx;
  if (!dx || autoTimer) return;
  autoTimer = setInterval(() => {
    if (!autoDx || dragFrom < 0) { clearInterval(autoTimer); autoTimer = 0; return; }
    E.strip.scrollBy({ left: autoDx, behavior: 'instant' });
  }, 16);
}
function note(msg) { set({ notice: msg }); clearTimeout(noteTimer); noteTimer = setTimeout(() => set({ notice: '' }), 6000); }

/* ── Panel sizes. One handle between the current slide and the side column, one between the
   next-slide preview and the notes. Dragging the second all the way up hides the preview. ── */
function startResize(kind, e) {
  e.preventDefault();
  try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) {}
  const mv = ev => onResize(kind, ev);
  const up = () => {
    window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
    set({ resizing: '' }); rememberLayout();
  };
  window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
  set({ resizing: kind });
}
function onResize(kind, ev) {
  if (kind === 'col') {
    const r = E.main.getBoundingClientRect(), w = r.width - 40;
    if (w > 0) set({ side: Math.max(0.2, Math.min(0.65, (r.right - 30 - ev.clientX) / w)) });
  } else {
    const h = ev.clientY - E.nextHead.getBoundingClientRect().bottom - 13, s = (h * dw / dh) / E.side.clientWidth;
    set({ nextScale: s < 0.15 ? 0 : Math.min(1, s) });
  }
}
function toggleNext() {
  const s = S.nextScale, to = s > 0 ? 0 : (lastNext || 1);
  if (s > 0) lastNext = s;
  set({ nextScale: to }); rememberLayout();
}
function rememberLayout() { store.set('deck-presenter:layout', JSON.stringify({ side: S.side, nextScale: S.nextScale, notesSize: S.notesSize, target: S.target })); }
function restoreLayout() {
  const l = store.json('deck-presenter:layout');
  if (!l || typeof l !== 'object') return;
  const p = {};
  if (LENGTHS.includes(l.target)) p.target = l.target;
  if (l.side >= 0.2 && l.side <= 0.65) p.side = l.side;
  if (l.nextScale >= 0 && l.nextScale <= 1) p.nextScale = l.nextScale;
  if (l.notesSize >= 14 && l.notesSize <= 36) p.notesSize = l.notesSize;
  set(p);
}
function setNotesSize(n) { set({ notesSize: n }); rememberLayout(); }

/* ── Text editing. Each edit is one text block on one slide, addressed by the slide's place in
   the file and the block's position inside the slide, so the same edit can be replayed in
   every window, after a reload, and into a saved copy. ────────────────────────────────── */
function editable(root) {
  const out = [], skip = /^(svg|script|style|iframe|video|canvas|img|audio|object|math)$/i;
  const walk = el => {
    for (const c of el.children) {
      if (skip.test(c.tagName) || c.namespaceURI !== 'http://www.w3.org/1999/xhtml') continue;
      if ([...c.childNodes].some(n => n.nodeType === 3 && n.nodeValue.trim())) out.push(c); else walk(c);
    }
  };
  walk(root); return out;
}
function pathKey(sec, el) {
  const p = []; let n = el;
  while (n && n !== sec) { const par = n.parentElement; if (!par) return null; p.unshift(Array.prototype.indexOf.call(par.children, n)); n = par; }
  return n === sec && p.length ? p.join('.') : null;
}
function find(doc, d, k) {
  let el = secsOf(doc)[d];
  for (const x of String(k).split('.')) { if (!el) return null; el = el.children[+x]; }
  return el || null;
}
function setHtml(el, h) {
  if (el.innerHTML === h) return;
  if (el.childNodes.length === 1 && el.firstChild.nodeType === 3 && !/[<&]/.test(h)) el.firstChild.nodeValue = h; else el.innerHTML = h;
}
function safeHtml(h) {
  const t = document.createElement('template'); t.innerHTML = h;
  for (const n of t.content.querySelectorAll('*')) {
    if (/^(script|iframe|object|embed|link|style|meta|base|form)$/i.test(n.tagName)) return false;
    for (const a of n.attributes) if (/^on/i.test(a.name) || /^\s*javascript:/i.test(a.value)) return false;
  }
  return true;
}
function applyAll(doc) {
  if (!doc) return;
  for (const d of Object.keys(edits)) for (const k of Object.keys(edits[d])) {
    const e = edits[d][k];
    if (k === 'notes') { const sec = secsOf(doc)[+d]; if (sec) sec.setAttribute('data-speaker-notes', e.h); continue; }
    const el = find(doc, +d, k);
    if (el && el.tagName === e.t) setHtml(el, e.h);
  }
}
function otherDocs() {
  const out = [], n = docOf(E.nxt), a = audDoc();
  if (n) out.push(n); if (a) out.push(a);
  return out;
}
function allDocs() { const out = otherDocs(), c = docOf(E.cur); if (c) out.push(c); return out; }
function reapplySoon() {
  clearTimeout(reTimer);
  reTimer = setTimeout(() => {
    otherDocs().forEach(applyAll);
    if (!S.editing) applyAll(docOf(E.cur));
  }, 350);
}
function countEdits() { return Object.keys(edits).reduce((n, d) => n + Object.keys(edits[d]).length, 0); }
function restoreEdits(doc, slides) {
  let n = 0;
  const sv = store.json(keys.edits);
  if (sv && sv.sig === sig && sv.edits && typeof sv.edits === 'object') {
    for (const d of Object.keys(sv.edits)) for (const k of Object.keys(sv.edits[d] || {})) {
      const e = sv.edits[d][k];
      if (k === 'notes') {
        const sl = slides[+d];
        if (!sl || !e || typeof e.h !== 'string' || e.h === sl.notes) continue;
        (orig[d] || (orig[d] = {})).notes = sl.notes;
        (edits[d] || (edits[d] = {})).notes = { t: 'NOTES', h: e.h };
        sl.notes = e.h; n++;
        continue;
      }
      const el = find(doc, +d, k);
      if (!e || typeof e.h !== 'string' || !el || el.tagName !== e.t || el.innerHTML === e.h || !safeHtml(e.h)) continue;
      (orig[d] || (orig[d] = {}))[k] = el.innerHTML;
      (edits[d] || (edits[d] = {}))[k] = { t: e.t, h: e.h };
      setHtml(el, e.h); n++;
    }
  }
  return n;
}
function rememberEdits() {
  if (!Object.keys(edits).length) store.remove(keys.edits);
  else store.set(keys.edits, JSON.stringify({ sig, edits }));
}
function markSlide(d) {
  const doc = docOf(E.cur); if (!doc) return;
  unmark(doc);
  const sec = secsOf(doc)[d]; if (!sec) return;
  if (!doc.getElementById('presenter-edit-style')) {
    const st = doc.createElement('style'); st.id = 'presenter-edit-style';
    st.textContent = '[data-pe]{outline:2px dashed rgba(251,186,22,.75);outline-offset:4px;border-radius:2px;cursor:text}[data-pe]:hover{background:rgba(251,186,22,.14)}[data-pe]:focus{outline:3px solid #FBBA16;background:rgba(251,186,22,.10)}';
    (doc.head || doc.documentElement).appendChild(st);
  }
  for (const el of editable(sec)) {
    const k = pathKey(sec, el); if (k === null) continue;
    el.setAttribute('contenteditable', 'plaintext-only');
    if (el.contentEditable !== 'plaintext-only') el.setAttribute('contenteditable', 'true');
    el.setAttribute('data-pe', ''); el.setAttribute('spellcheck', 'false');
    el.__pe = { d, key: k, base: el.innerHTML };
  }
}
function unmark(doc) {
  doc.querySelectorAll('[data-pe]').forEach(el => {
    el.removeAttribute('data-pe'); el.removeAttribute('contenteditable'); el.removeAttribute('spellcheck'); delete el.__pe;
  });
}
function commit(el) {
  const m = el.__pe; if (!m) return;
  const h = el.innerHTML; if (h === m.base) return;
  const before = m.base; m.base = h;
  const o = orig[m.d] || (orig[m.d] = {}); if (!(m.key in o)) o[m.key] = before;
  const ed = edits[m.d] || (edits[m.d] = {});
  if (h === o[m.key]) { delete ed[m.key]; delete o[m.key]; } else ed[m.key] = { t: el.tagName, h };
  if (!Object.keys(ed).length) delete edits[m.d];
  rememberEdits();
  for (const doc of otherDocs()) { const x = find(doc, m.d, m.key); if (x && x.tagName === el.tagName) setHtml(x, h); }
  invalidateThumb(m.d);
  set({ edited: countEdits(), notice: '' });
}
// Speaker notes are edited in the notes panel while Edit is on, and saved as data-speaker-notes.
function commitNotes() {
  if (!S.editing || !E.notes.isContentEditable) return;
  const d = S.order[S.i], sl = S.slides[d]; if (!sl) return;
  const v = E.notes.innerText.replace(/ /g, ' ').replace(/\n+$/, '');
  if (v === sl.notes) return;
  const o = orig[d] || (orig[d] = {}); if (!('notes' in o)) o.notes = sl.notes;
  const ed = edits[d] || (edits[d] = {});
  if (v === o.notes) { delete ed.notes; delete o.notes; } else ed.notes = { t: 'NOTES', h: v };
  if (!Object.keys(ed).length) delete edits[d];
  const slides = S.slides.slice(); slides[d] = Object.assign({}, sl, { notes: v });
  allDocs().forEach(doc => { const sec = secsOf(doc)[d]; if (sec) sec.setAttribute('data-speaker-notes', v); });
  rememberEdits();
  set({ slides, edited: countEdits(), notice: '' });
}
function commitAll() {
  const doc = docOf(E.cur); if (doc) doc.querySelectorAll('[data-pe]').forEach(commit);
  commitNotes();
}
function setEditing(on) {
  const doc = docOf(E.cur); if (!doc || !S.loaded || S.mode !== 'stage') return;
  if (on) markSlide(S.order[S.i]);
  else {
    commitAll(); unmark(doc);
    try { if (doc.activeElement && doc.activeElement !== doc.body) doc.activeElement.blur(); } catch (e) {}
    if (document.activeElement === E.notes) E.notes.blur();
  }
  E.notes.contentEditable = on ? 'plaintext-only' : 'false';
  if (on && E.notes.contentEditable !== 'plaintext-only') E.notes.contentEditable = 'true';
  E.notes.spellcheck = on;
  set({ editing: on });
}
function resetText() {
  const docs = allDocs(), slides = S.slides.slice();
  for (const d of Object.keys(edits)) {
    for (const k of Object.keys(edits[d])) {
      const t = edits[d][k].t, h = (orig[d] || {})[k]; if (typeof h !== 'string') continue;
      if (k === 'notes') {
        slides[+d] = Object.assign({}, slides[+d], { notes: h });
        docs.forEach(doc => { const sec = secsOf(doc)[+d]; if (sec) sec.setAttribute('data-speaker-notes', h); });
        continue;
      }
      for (const doc of docs) { const el = find(doc, +d, k); if (el && el.tagName === t) { setHtml(el, h); if (el.__pe) el.__pe.base = h; } }
    }
    invalidateThumb(+d);
  }
  edits = {}; orig = {}; rememberEdits();
  set({ edited: 0, notice: '', slides });
}

/* ── Saving. Changes are written into the deck's own markup: a plain deck file, the slide
   template inside a Claude Design bundle, or the deck carried inside a presenter bundle.
   The rest of the file is left as it was. ─────────────────────────────────────────────── */
const TEMPLATE_RE = /(<script type="__bundler\/template">\s*)([\s\S]*?)(\s*<\/script>)/;
const EMBED_KEY = 'window.__EMBEDDED_DECK__ = ';
// JSON placed inside a <script>: only "</" and "<!--" need escaping there. This is the same
// escaping the Claude bundler writes, so an unchanged deck saves back byte for byte.
const jsonInScript = v => JSON.stringify(v).replace(/<\//g, '<\\u002F').replace(/<!--/g, '<\\u0021--');
// Splits a file into the deck markup to edit and a function that puts edited markup back.
function sourceParts(src) {
  if (typeof src !== 'string') return null;
  const m = TEMPLATE_RE.exec(src);
  if (!m) return { kind: 'plain', inner: src, wrap: x => x };
  let tpl; try { tpl = JSON.parse(m[2]); } catch (e) { return null; }
  const rewrap = t => src.slice(0, m.index) + m[1] + jsonInScript(t) + m[3] + src.slice(m.index + m[0].length);
  const i = tpl.indexOf(EMBED_KEY), j = i >= 0 ? tpl.indexOf(';</script>', i) : -1;
  if (i >= 0 && j > i) {
    let emb; try { emb = JSON.parse(tpl.slice(i + EMBED_KEY.length, j)); } catch (e) { return null; }
    if (!emb || typeof emb.html !== 'string') return null;
    return { kind: 'embedded', inner: emb.html, wrap: x => rewrap(tpl.slice(0, i + EMBED_KEY.length) + jsonInScript(Object.assign({}, emb, { html: x })) + tpl.slice(j)) };
  }
  return { kind: 'bundle', inner: tpl, wrap: rewrap };
}
function parseInner(text) {
  try {
    const doc = new DOMParser().parseFromString(text, 'text/html');
    const st = doc.querySelector('deck-stage') || doc.querySelector('x-import[component-from-global-scope="deck-stage"]');
    return st ? { doc, slides: slidesOf(st) } : null;
  } catch (e) { return null; }
}
const plainText = h => { const t = document.createElement('template'); t.innerHTML = h || ''; return t.content.textContent.replace(/\s+/g, ' ').trim(); };
// Finds the element an edit belongs to: by its position in the slide, confirmed by its original
// text; failing that, the one element of that kind on the slide whose text matches.
function locateEdit(sec, k, e, was) {
  let el = sec;
  for (const x of k.split('.')) { if (!el) break; el = el.children[+x]; }
  if (el && el.tagName === e.t && (was === undefined || plainText(el.innerHTML) === plainText(was))) return el;
  if (was === undefined) return null;
  const want = plainText(was), hits = [...sec.querySelectorAll(e.t)].filter(x => plainText(x.innerHTML) === want);
  return hits.length === 1 ? hits[0] : null;
}
function buildSaved() {
  const p = sourceParts(html), doc = p && parseInner(p.inner);
  if (!doc || doc.slides.length !== S.order.length) return null;
  let applied = 0, missed = 0;
  for (const d of Object.keys(edits)) for (const k of Object.keys(edits[d])) {
    const e = edits[d][k], sec = doc.slides[+d];
    if (!sec) { missed++; continue; }
    if (k === 'notes') { sec.setAttribute('data-speaker-notes', e.h); applied++; continue; }
    const el = locateEdit(sec, k, e, (orig[d] || {})[k]);
    if (el) { el.innerHTML = e.h; applied++; } else missed++;
  }
  doc.slides.forEach((s, d) => { if (S.hidden[d]) s.setAttribute('data-deck-skip', ''); else s.removeAttribute('data-deck-skip'); });
  const slots = doc.slides.map(s => { const c = doc.doc.createComment(''); s.replaceWith(c); return c; });
  slots.forEach((c, k) => c.replaceWith(doc.slides[S.order[k]]));
  const doctype = /^\s*<!doctype/i.test(p.inner) ? '<!DOCTYPE html>\n' : '';
  return { out: p.wrap(doctype + doc.doc.documentElement.outerHTML), applied, missed, kind: p.kind };
}
function hasChanges() {
  return S.loaded && S.mode === 'stage' && (S.order.some((v, k) => v !== k) || S.edited > 0 || hiddenChanged(S.hidden));
}
// mode 'save' writes into the deck's own file (the Mac app keeps a backup of the old one);
// 'copy' writes a new file next to it.
function saveDeck(mode) {
  if (!S.loaded || S.mode !== 'stage') return;
  if (S.editing) commitAll();
  const r = S.canSave && buildSaved();
  if (!r) { note('This deck’s slides could not be matched in its file, so it cannot be saved from here. Your changes are kept on this computer.'); return; }
  const base = (deck.outer ? deck.outer.name : S.fileName).replace(/\.html?$/i, '');
  if (isNative) { post({ cmd: mode === 'copy' ? 'saveCopy' : 'save', name: base + ' (edited).html', html: r.out, missed: r.missed }); return; }
  const name = base + ' (edited).html';
  const url = URL.createObjectURL(new Blob([r.out], { type: 'text/html' }));
  const a = document.createElement('a'); a.href = url; a.download = name; a.style.display = 'none';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 20000);
  note('Downloaded "' + name + '"' + (r.missed ? ' · ' + r.missed + ' edit' + (r.missed > 1 ? 's' : '') + ' could not be placed' : '') + '.');
}
let pendingNotice = '';
// Called by the Mac app after a save. Saved in place: the file now holds the changes, so the
// remembered ones are dropped and the app reloads the deck from disk.
function saved(o) {
  if (!o) return;
  const missed = o.missed ? ' ' + o.missed + ' edit' + (o.missed > 1 ? 's' : '') + ' could not be placed and are still kept here.' : '';
  if (o.inPlace) {
    if (!o.missed && keys) { store.remove(keys.order); store.remove(keys.hidden); store.remove(keys.edits); }
    pendingNotice = 'Saved to “' + o.name + '”. The previous version is in Backups.' + missed;
  } else note('Saved a copy as “' + o.name + '”.' + missed);
}

/* ── Thumbnails ─────────────────────────────────────────────────────────────────────────────
   Each thumbnail is a copy of the slide inside a shadow root that carries the deck's own
   stylesheets, with html/body/:root rules pointed at stand-in wrappers and every relative URL
   made absolute, so class-based styling and media from an exported folder still show. */
function absUrl(u, base) {
  const v = String(u || '').trim();
  if (!v || /^(data:|blob:|#|[a-z][a-z0-9+.-]*:)/i.test(v)) return u;
  try { return new URL(v, base).href; } catch (e) { return u; }
}
function cssUrls(css, base) {
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, u) => 'url("' + absUrl(u, base) + '")');
}
function mapSelector(sel) {
  return sel.replace(/:root\b/g, ':host')
    .replace(/(^|[\s,>+~(])html(?![\w-])/gi, '$1.dp-html')
    .replace(/(^|[\s,>+~(])body(?![\w-])/gi, '$1.dp-body');
}
function prepareThumbStyles(doc) {
  const out = [], fonts = [], imports = [], links = [];
  const walk = (rules, base, sink) => {
    for (const r of rules) {
      try {
        if (r.type === 1) { // style rule
          const sel = r.selectorText, txt = r.cssText;
          sink.push(cssUrls(mapSelector(sel) + (txt.startsWith(sel) ? txt.slice(sel.length) : '{' + r.style.cssText + '}'), base));
        } else if (r.type === 3) { // @import
          if (r.styleSheet) { try { walk(r.styleSheet.cssRules, r.styleSheet.href || base, sink); } catch (e) { if (r.href) { imports.push('@import url("' + absUrl(r.href, base) + '");'); links.push(absUrl(r.href, base)); } } }
        } else if (r.type === 4 || r.type === 12) { // @media, @supports
          const inner = []; walk(r.cssRules, base, inner);
          sink.push((r.type === 4 ? '@media ' + r.media.mediaText : '@supports ' + r.conditionText) + '{' + inner.join('\n') + '}');
        } else if (r.type === 5) { // @font-face lives in the document so shadow trees can use it
          fonts.push(cssUrls(r.cssText, base));
        } else sink.push(cssUrls(r.cssText, base));
      } catch (e) {}
    }
  };
  for (const sh of doc.styleSheets) {
    if (sh.disabled) continue;
    let rules = null;
    try { rules = sh.cssRules; } catch (e) {
      if (sh.href) { imports.push('@import url("' + sh.href + '");'); links.push(sh.href); }
      continue;
    }
    const sink = [];
    walk(rules, sh.href || doc.baseURI, sink);
    const media = sh.media && sh.media.mediaText;
    out.push(media && media !== 'all' ? '@media ' + media + '{' + sink.join('\n') + '}' : sink.join('\n'));
  }
  const css = '.dp-html{all:initial;display:block;position:absolute;left:0;top:0;overflow:hidden;transform-origin:0 0;pointer-events:none}' +
    '.dp-body{display:block;position:absolute;inset:0;margin:0;overflow:hidden}\n' + out.join('\n') +
    '\n*,*::before,*::after{animation-duration:.001s!important;animation-delay:0s!important;animation-iteration-count:1!important;transition:none!important}';
  thumbCSS = css; thumbLinks = links; thumbSheet = null;
  if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in Document.prototype) {
    try { thumbSheet = new CSSStyleSheet(); thumbSheet.replaceSync(css); } catch (e) { thumbSheet = null; }
  }
  let fs = $('deck-fonts');
  if (!fs) { fs = document.createElement('style'); fs.id = 'deck-fonts'; document.head.appendChild(fs); }
  fs.textContent = imports.join('\n') + '\n' + fonts.join('\n');
}
function invalidateThumb(d) { delete thumbNodes[d]; thumbVer[d] = (thumbVer[d] || 0) + 1; stripSig = ''; }
function copyAttrs(from, to, names) { names.forEach(n => { if (from.hasAttribute(n)) to.setAttribute(n, from.getAttribute(n)); }); }
function important(node, props) { for (const k of Object.keys(props)) node.style.setProperty(k, props[k], 'important'); }
function standIn(n, bg, live) {
  const ph = document.createElement('div');
  copyAttrs(n, ph, ['class', 'style', 'id']);
  // Keep the shape of the element it replaces: a <div> has no size of its own, a video does.
  const w = live && (live.offsetWidth || live.videoWidth), h = live && (live.offsetHeight || live.videoHeight);
  ph.style.aspectRatio = w && h ? w + ' / ' + h : '16 / 9';
  if (n.getAttribute('width') && !ph.style.width) ph.style.width = /^\d+$/.test(n.getAttribute('width')) ? n.getAttribute('width') + 'px' : n.getAttribute('width');
  if (n.getAttribute('height') && !ph.style.height) ph.style.height = /^\d+$/.test(n.getAttribute('height')) ? n.getAttribute('height') + 'px' : n.getAttribute('height');
  ph.style.background = bg;
  return ph;
}
function absolutize(root, base) {
  for (const n of [root, ...root.querySelectorAll('*')]) {
    for (const a of ['src', 'poster', 'href', 'data']) if (n.hasAttribute(a)) n.setAttribute(a, absUrl(n.getAttribute(a), base));
    if (n.hasAttribute('xlink:href')) n.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', absUrl(n.getAttribute('xlink:href'), base));
    if (n.hasAttribute('srcset')) {
      n.setAttribute('srcset', n.getAttribute('srcset').split(',').map(p => {
        const parts = p.trim().split(/\s+/); parts[0] = absUrl(parts[0], base); return parts.join(' ');
      }).join(', '));
    }
    const st = n.getAttribute('style'); if (st && /url\(/i.test(st)) n.setAttribute('style', cssUrls(st, base));
  }
}
function thumbNode(d) {
  if (thumbNodes[d]) return thumbNodes[d];
  const cd = docOf(E.cur), live = secsOf(cd), src = live[d] || (secs && secs[d]);
  if (!src) return null;
  const srcDoc = src.ownerDocument, base = srcDoc.baseURI;
  // Copied into an inert document first, so nothing loads until its URLs are made absolute.
  const inert = thumbNode.inert || (thumbNode.inert = document.implementation.createHTMLDocument(''));
  const s = inert.importNode(src, true);
  // Charts drawn on a canvas keep their pixels; videos show their poster, or a dark frame.
  const liveCanvas = src.querySelectorAll('canvas');
  s.querySelectorAll('canvas').forEach((c, k) => {
    const img = document.createElement('img'); copyAttrs(c, img, ['class', 'style', 'id', 'width', 'height']);
    try { img.src = liveCanvas[k].toDataURL(); } catch (e) {}
    c.replaceWith(img);
  });
  const liveVideo = src.querySelectorAll('video'), liveFrame = src.querySelectorAll('iframe,object,embed');
  s.querySelectorAll('video').forEach((v, k) => {
    const poster = v.getAttribute('poster'), fit = v.style.objectFit === 'contain' ? 'contain' : 'cover';
    v.replaceWith(standIn(v, poster ? '#000 url("' + absUrl(poster, base) + '") center / ' + fit + ' no-repeat' : '#1C1C21', liveVideo[k]));
  });
  s.querySelectorAll('iframe,object,embed').forEach((n, k) => n.replaceWith(standIn(n, '#1C1C21', liveFrame[k])));
  s.querySelectorAll('script,audio,noscript').forEach(n => n.remove());
  s.querySelectorAll('[data-pe],[contenteditable]').forEach(n => {
    n.removeAttribute('data-pe'); n.removeAttribute('contenteditable'); n.removeAttribute('spellcheck');
  });
  absolutize(s, base);
  return finishThumb(d, document.importNode(s, true), srcDoc);
}
function finishThumb(d, s, srcDoc) {
  s.setAttribute('data-deck-active', '');
  s.removeAttribute('data-deck-skip');
  important(s, { position: 'absolute', left: '0', top: '0', width: dw + 'px', height: dh + 'px', margin: '0',
    transform: 'none', visibility: 'visible', opacity: '1' });
  const stage = document.createElement('deck-stage');
  stage.setAttribute('width', dw); stage.setAttribute('height', dh); stage.setAttribute('no-rail', '');
  important(stage, { position: 'absolute', left: '0', top: '0', width: dw + 'px', height: dh + 'px', display: 'block',
    overflow: 'hidden', transform: 'none' });
  stage.appendChild(s);
  const body = document.createElement('div'), root = document.createElement('div');
  body.className = ('dp-body ' + ((srcDoc.body && srcDoc.body.className) || '')).trim();
  root.className = ('dp-html ' + (srcDoc.documentElement.className || '')).trim();
  for (const [from, to] of [[srcDoc.documentElement, root], [srcDoc.body, body]]) {
    if (!from) continue;
    for (const a of from.attributes) if (/^data-/.test(a.name) || a.name === 'lang' || a.name === 'dir') to.setAttribute(a.name, a.value);
  }
  root.style.width = dw + 'px'; root.style.height = dh + 'px';
  body.appendChild(stage); root.appendChild(body);
  thumbNodes[d] = root;
  return root;
}
function fillThumb(box, d) {
  const sr = box.shadowRoot || box.attachShadow({ mode: 'open' });
  sr.textContent = '';
  if (thumbSheet) sr.adoptedStyleSheets = [thumbSheet];
  else { const st = document.createElement('style'); st.textContent = thumbCSS; sr.appendChild(st); }
  thumbLinks.forEach(h => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = h; sr.appendChild(l); });
  const node = thumbNode(d); if (!node) return;
  node.style.transform = 'scale(' + (THUMB_W / dw) + ')';
  sr.appendChild(node);
  const sec = node.querySelector('section');
  if (sec && getComputedStyle(sec).display === 'none') sec.style.setProperty('display', 'block', 'important');
}

function makeThumb(k) {
  const n = document.createElement('div');
  n.className = 'thumb'; n.draggable = true;
  n.innerHTML = '<div class="t-mark"></div><span class="t-tag">HIDDEN</span><div class="t-box"></div><span class="t-cap"><span class="t-num"></span>&nbsp; <span class="t-label"></span></span>';
  n.addEventListener('click', () => go(k));
  n.addEventListener('dragstart', e => {
    dragFrom = k;
    try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(k)); } catch (err) {}
    setTimeout(() => { if (dragFrom === k) set({ dragFrom: k }); }, 0);
  });
  n.addEventListener('dragover', e => {
    if (dragFrom < 0) return;
    e.preventDefault();
    try { e.dataTransfer.dropEffect = 'move'; } catch (err) {}
    if (S.dragOver !== k) set({ dragOver: k });
  });
  n.addEventListener('drop', e => {
    if (dragFrom < 0) return;
    e.preventDefault(); e.stopPropagation();
    const f = dragFrom; endDrag(); move(f, k);
  });
  n.addEventListener('dragend', endDrag);
  return n;
}

function renderStrip() {
  const o = S.order, h = S.hidden;
  const sigNow = [S.mode, o.join(','), Object.keys(h).filter(k => h[k]).join(','), S.i, S.dragFrom, S.dragOver, S.slides.length].join('|');
  if (sigNow === stripSig) return;
  stripSig = sigNow;
  const strip = E.strip;
  if (S.mode !== 'stage') { strip.textContent = ''; return; }
  while (strip.children.length > o.length) strip.lastChild.remove();
  while (strip.children.length < o.length) strip.appendChild(makeThumb(strip.children.length));
  let vn = 0;
  o.forEach((d, k) => {
    const n = strip.children[k], sl = S.slides[d] || {}, hid = !!h[d];
    const target = S.dragFrom >= 0 && S.dragOver === k && S.dragFrom !== k;
    n.classList.toggle('is-current', k === S.i);
    n.classList.toggle('is-hidden', hid);
    n.classList.toggle('is-dragging', S.dragFrom === k);
    text(n.querySelector('.t-num'), hid ? '–' : String(++vn));
    text(n.querySelector('.t-label'), sl.label || '');
    n.querySelector('.t-mark').className = 't-mark' + (target ? ' on' : '') + (S.dragFrom > k ? ' left' : ' right');
    const box = n.querySelector('.t-box'), want = d + ':' + (thumbVer[d] || 0);
    if (box.__want !== want) { box.__want = want; fillThumb(box, d); }
  });
}

/* ── Rendering ──────────────────────────────────────────────────────────────────────────── */
function render() {
  const s = S, o = s.order, h = s.hidden, total = o.length, here = o[s.i], cur = s.slides[here] || {};
  const mirror = s.mode === 'mirror';
  const reordered = o.some((v, k) => v !== k), edited = s.edited > 0;
  const vis = o.filter(d => !h[d]), at = vis.indexOf(here), hereHidden = total > 0 && !!h[here];
  const hidChanged = s.loaded && !mirror && hiddenChanged(h);
  const name = (deck && deck.title) || (s.fileName ? s.fileName.replace(/\.html?$/i, '') : '');

  E.app.classList.toggle('is-loaded', s.loaded);
  E.app.classList.toggle('is-mirror', mirror);
  E.app.classList.toggle('is-editing', s.editing);
  text(E.deckName, name || 'No deck loaded');
  text(E.clock, s.now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
  text(E.timer, pad(Math.floor(s.elapsed / 60)) + ':' + pad(s.elapsed % 60));
  text(E.btnTimer, s.running ? 'Pause' : (s.elapsed ? 'Resume' : 'Start'));
  const left = s.target * 60 - s.elapsed;
  E.remain.hidden = !s.target;
  text(E.remain, left >= 0 ? pad(Math.floor(left / 60)) + ':' + pad(left % 60) + ' left' : '+' + pad(Math.floor(-left / 60)) + ':' + pad(-left % 60) + ' over');
  E.remain.classList.toggle('is-warn', !!s.target && left >= 0 && left <= 120);
  E.remain.classList.toggle('is-over', !!s.target && left < 0);
  text(E.btnTarget, s.target ? s.target + ' min' : 'Length');
  renderTargetMenu();
  E.targetMenu.hidden = !s.targetMenu;
  [...E.targetMenu.querySelectorAll('.menu-item')].forEach(b => b.classList.toggle('is-on', +b.dataset.min === s.target));
  E.btnPointer.classList.toggle('is-on', s.pointer);
  E.btnSwitch.hidden = !(s.loaded && s.folder && s.folder.items && s.folder.items.length > 1);
  E.jump.hidden = !s.jump;
  text(E.jump, 'Go to slide ' + s.jump + ' · Return');
  text(E.pos, !s.loaded ? '–' : mirror ? 'Mirror mode' : total ? (hereHidden ? 'Hidden slide' : (at + 1) + ' / ' + vis.length) : '–');
  text(E.btnAudience, s.audience ? 'Audience window open' : 'Open audience window');
  E.btnAudienceClose.hidden = !s.audience;
  E.blackPill.hidden = !s.black;

  text(E.curLabel, mirror ? '' : (hereHidden ? 'Hidden · ' : '') + (cur.label || ''));
  // While notes are being typed, the panel is left alone.
  if (!(s.editing && document.activeElement === E.notes)) {
    text(E.notes, mirror ? MIRROR_NOTE : (cur.notes || (s.loaded && !s.editing ? 'No notes for this slide.' : '')));
  }
  E.notes.classList.toggle('is-editable', s.editing);
  E.notes.dataset.placeholder = s.editing ? 'Type notes for this slide' : '';
  E.notes.style.fontSize = s.notesSize + 'px';
  E.main.style.gridTemplateColumns = 'minmax(0,1fr) 20px minmax(280px,' + (s.side * 100).toFixed(2) + '%)';
  E.nextBox.style.width = s.nextScale >= 0.995 ? '100%' : (s.nextScale * 100).toFixed(2) + '%';
  E.nextBox.style.display = s.nextScale > 0 ? '' : 'none';
  text(E.btnNextToggle, s.nextScale > 0 ? 'Hide' : 'Show');
  E.endCard.hidden = !(total > 0 && nextVisible(o, h, s.i) < 0);
  E.editHint.hidden = !s.editing;
  text(E.btnEdit, s.editing ? 'Done editing' : 'Edit text');

  E.pillOrder.hidden = !reordered;
  E.pillEdits.hidden = !edited;
  text(E.pillEdits, s.edited === 1 ? '1 text edit' : s.edited + ' text edits');
  E.notice.hidden = !s.notice; text(E.notice, s.notice);
  E.btnEarlier.style.opacity = s.i > 0 ? '1' : '.4';
  E.btnLater.style.opacity = s.i < total - 1 ? '1' : '.4';
  text(E.btnHide, hereHidden ? 'Unhide slide' : 'Hide slide');
  E.btnResetOrder.hidden = !reordered;
  E.btnResetText.hidden = !edited;
  const dirty = (reordered || edited || hidChanged) && s.canSave;
  E.btnSave.hidden = !dirty;
  text(E.btnSave, isNative ? 'Save' : 'Download copy');
  E.btnSaveCopy.hidden = !(dirty && isNative);
  E.shield.hidden = !s.resizing;
  E.shield.style.cursor = s.resizing === 'col' ? 'col-resize' : 'row-resize';

  E.drop.hidden = s.loaded && !s.drag;
  E.dropCard.classList.toggle('is-drag', s.drag);
  E.dropError.hidden = !s.error; text(E.dropError, s.error);
  E.dropLoading.hidden = !s.loading; text(E.dropLoading, 'Opening ' + name + '…');
  renderRecent();
  renderPicker();
  renderStrip();
  document.title = name ? name + ' — Presenter' : 'Deck Presenter';
}

let recentSig = '';
function renderRecent() {
  const list = S.loaded ? [] : S.recent;
  const sigNow = JSON.stringify(list);
  if (sigNow === recentSig) return;
  recentSig = sigNow;
  E.recent.hidden = !list.length;
  E.recent.textContent = '';
  if (!list.length) return;
  const t = document.createElement('span'); t.className = 'eyebrow'; t.textContent = 'RECENT'; E.recent.appendChild(t);
  list.forEach(r => {
    const b = document.createElement('button'); b.className = 'recent-item'; b.title = r.path;
    const n = document.createElement('span'); n.className = 'recent-name'; n.textContent = r.name;
    const p = document.createElement('span'); p.className = 'recent-path'; p.textContent = r.display || r.path;
    b.append(n, p);
    b.addEventListener('click', () => post({ cmd: 'openPath', path: r.path }));
    E.recent.appendChild(b);
  });
}

/* ── Events ─────────────────────────────────────────────────────────────────────────────── */
const on = (node, type, fn) => node.addEventListener(type, fn);
on(E.btnOpen, 'click', browse);
on(E.btnOpenFile, 'click', browse);
on(E.file, 'change', e => openFile(e.target.files && e.target.files[0]));
on(E.btnTimer, 'click', () => set({ running: !S.running }));
on(E.btnTimerReset, 'click', () => set({ elapsed: 0, running: false }));
on(E.btnAudience, 'click', openAudience);
on(E.btnAudienceClose, 'click', closeAudience);
on(E.btnPrev, 'click', () => advance(-1));
on(E.btnNext, 'click', () => advance(1));
on(E.btnReplay, 'click', replay);
on(E.btnEdit, 'click', () => setEditing(!S.editing));
on(E.colHandle, 'pointerdown', e => startResize('col', e));
on(E.rowHandle, 'pointerdown', e => startResize('next', e));
on(E.btnNextToggle, 'click', toggleNext);
on(E.btnSmaller, 'click', () => setNotesSize(Math.max(14, S.notesSize - 2)));
on(E.btnBigger, 'click', () => setNotesSize(Math.min(36, S.notesSize + 2)));
on(E.btnEarlier, 'click', () => move(S.i, S.i - 1));
on(E.btnLater, 'click', () => move(S.i, S.i + 1));
on(E.btnHide, 'click', toggleHidden);
on(E.btnResetOrder, 'click', resetOrder);
on(E.btnResetText, 'click', resetText);
on(E.btnSave, 'click', () => saveDeck('save'));
on(E.btnSaveCopy, 'click', () => saveDeck('copy'));
on(E.btnPointer, 'click', togglePointer);
on(E.btnTarget, 'click', e => { e.stopPropagation(); set({ targetMenu: !S.targetMenu }); });
on(document, 'click', e => { if (S.targetMenu && !E.targetMenu.contains(e.target)) set({ targetMenu: false }); });
on(E.btnSwitch, 'click', () => { if (S.folder) set({ picker: S.folder }); });
on(E.btnPickerClose, 'click', () => set({ picker: null }));
on(E.notes, 'blur', commitNotes);
on(E.strip, 'dragover', e => {
  if (dragFrom < 0) return;
  e.preventDefault(); e.stopPropagation();
  const r = E.strip.getBoundingClientRect(), zone = 96;
  autoScroll(e.clientX < r.left + zone ? -12 : (e.clientX > r.right - zone ? 12 : 0));
});
// Buttons never keep focus, so Space and the arrow keys always drive the slides.
on(document, 'mousedown', e => { if (e.target.closest && e.target.closest('button')) e.preventDefault(); });
on(window, 'keydown', key);

// Dropping a deck file. In the Mac app the window itself handles drops (files, folders, zips).
const isFileDrag = e => !!(e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files'));
on(E.app, 'dragenter', e => { if (dragFrom >= 0 || !isFileDrag(e)) return; dragDepth++; if (!S.drag) set({ drag: true }); });
on(E.app, 'dragleave', e => { if (dragFrom >= 0 || !isFileDrag(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) set({ drag: false }); });
on(E.app, 'dragover', e => { if (dragFrom >= 0) { autoDx = 0; return; } if (isFileDrag(e)) e.preventDefault(); });
on(E.app, 'drop', e => {
  if (dragFrom >= 0) { e.preventDefault(); endDrag(); return; }
  if (!isFileDrag(e)) return;
  e.preventDefault(); dragDepth = 0; set({ drag: false });
  const item = e.dataTransfer.items && e.dataTransfer.items[0];
  const entry = item && item.webkitGetAsEntry && item.webkitGetAsEntry();
  if (entry && entry.isDirectory) { set({ error: 'Folders open in the Mac app. In a browser, choose a single-file deck.' }); return; }
  openFile(e.dataTransfer.files && e.dataTransfer.files[0]);
});

setInterval(() => set({ now: new Date(), elapsed: S.running ? S.elapsed + 1 : S.elapsed }), 1000);

E.dropText.textContent = isNative
  ? 'Drag a deck here: an HTML file, a folder exported with its images and videos, or a .zip export. Everything stays on this Mac.'
  : 'Drag a standalone deck HTML file here, or choose one. Everything stays on this computer. Folders with images and videos open in the Mac app.';

/* ── API for the Mac app ────────────────────────────────────────────────────────────────── */
window.Presenter = {
  init(o) { mem = Object.assign({}, (o && o.store) || {}); restoreLayout(); if (o && o.recent) set({ recent: o.recent }); },
  loadDeck(d) { openDeck(d); },
  error(msg) { set({ loading: false, loaded: false, error: String(msg || '') }); },
  setRecent(list) { set({ recent: Array.isArray(list) ? list : [] }); },
  dragHint(v) { set({ drag: !!v }); },
  saved,
  // A folder with several decks: { folder, display, path, items: [{ path, name, rel, size, kind }] }.
  showPicker(p) { set({ picker: p, folder: p, error: '', loading: false }); },
  audienceClosed() { audienceGone(); },
  command(c, arg) {
    switch (c) {
      case 'open': browse(); break;
      case 'audience': openAudience(); break;
      case 'closeAudience': closeAudience(); break;
      case 'black': toggleBlack(); break;
      case 'next': advance(1); break;
      case 'prev': advance(-1); break;
      case 'first': edge(false); break;
      case 'last': edge(true); break;
      case 'go': { const p = S.order.indexOf(+arg); if (p >= 0) go(p); break; }
      case 'edit': setEditing(!S.editing); break;
      case 'hide': toggleHidden(); break;
      case 'save': saveDeck('save'); break;
      case 'saveCopy': saveDeck('copy'); break;
      case 'pointer': togglePointer(); break;
      case 'switch': if (S.folder) set({ picker: S.folder }); break;
      case 'length': setTarget(+arg || 0); break;
      case 'timer': set({ running: !S.running }); break;
      case 'resetTimer': set({ elapsed: 0, running: false }); break;
      case 'replay': replay(); break;
      case 'notesBigger': setNotesSize(Math.min(36, S.notesSize + 2)); break;
      case 'notesSmaller': setNotesSize(Math.max(14, S.notesSize - 2)); break;
      case 'toggleNext': toggleNext(); break;
      case 'resetLayout': set({ side: 0.37, nextScale: 1, notesSize: 20 }); rememberLayout(); break;
    }
  },
  // For the self-test: edits the first block of text on the current slide, and its notes,
  // the way a person would in Edit mode.
  debugEdit(text, notesText) {
    setEditing(true);
    const doc = docOf(E.cur), el = doc && doc.querySelector('[data-pe]');
    if (!el) { setEditing(false); return null; }
    const before = el.textContent;
    el.textContent = text; commit(el);
    if (typeof notesText === 'string') { E.notes.textContent = notesText; commitNotes(); }
    setEditing(false);
    return { before, edited: countEdits() };
  },
  // For the self-test: moves the slide at one place in the running order to another, as a drag does.
  debugMove(from, to) { move(+from, +to); return S.order.slice(); },
  // A snapshot of what every view shows, for the app's self-test.
  debugState() {
    const cd = docOf(E.cur), nd = docOf(E.nxt), ad = audDoc();
    const media = d => d ? [...d.querySelectorAll('video,audio')].map(m => ({
      ready: m.readyState, paused: m.paused, muted: m.muted, t: +m.currentTime.toFixed(2), err: m.error ? m.error.code : 0,
      src: (m.currentSrc || m.getAttribute('src') || '').split('/').slice(-2).join('/')
    })) : null;
    const imgs = list => list.filter(i => !/^data:/.test(i.src)).map(i => ({ ok: i.complete && i.naturalWidth > 0, src: i.src.split('/').slice(-2).join('/') }));
    const idx = d => { const x = stageOf(d); return x && typeof x.index === 'number' ? x.index : null; };
    const boxes = [...E.strip.querySelectorAll('.t-box')];
    return {
      loaded: S.loaded, loading: S.loading, error: S.error, mode: S.mode, name: S.fileName, slides: S.slides.length,
      position: S.i, deckIndex: S.order[S.i], curIndex: idx(cd), nextIndex: idx(nd), audience: audienceOpen(),
      audienceIndex: idx(ad), black: S.black, timerRunning: S.running, canSave: S.canSave,
      order: S.order.map(d => (S.slides[d] || {}).label),
      label: (S.slides[S.order[S.i]] || {}).label || '', notes: (S.slides[S.order[S.i]] || {}).notes || '',
      thumbs: boxes.length, thumbsFilled: boxes.filter(b => b.shadowRoot && b.shadowRoot.querySelector('section')).length,
      curMedia: media(cd), audMedia: media(ad), nextMedia: media(nd),
      curImages: cd ? imgs([...cd.images]) : null, audImages: ad ? imgs([...ad.images]) : null,
      thumbImages: imgs(boxes.flatMap(b => b.shadowRoot ? [...b.shadowRoot.querySelectorAll('img')] : []))
    };
  }
};

/* ── Start ──────────────────────────────────────────────────────────────────────────────── */
if (isNative) {
  post({ cmd: 'ready' });
} else {
  restoreLayout();
  // Development: /app/index.html?deck=<url>&name=<file name> opens a deck served next to the presenter.
  const q = new URLSearchParams(location.search), u = q.get('deck');
  if (u) {
    const url = new URL(u, location.href).href;
    openDeck({ url, name: q.get('name') || decodeURIComponent(url.split('#')[0].split('/').pop()), id: q.get('id') || url });
  }
}
render();
})();
