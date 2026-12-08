/* Deck Presenter
 *
 * Presenter view for HTML decks: current slide, next slide, speaker notes, timer, slide strip,
 * audience window. Decks built on <deck-stage> (the format Claude exports) drive it directly;
 * other decks (reveal.js, Marp, exports from other tools) through the deck adapter. Runs inside
 * the Mac app (a WKWebView, see /macos) or in any browser.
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

// The app may hand the page a per-launch nonce. It is read and removed before any deck frame
// exists, so deck scripts cannot use the bridge even though they share this origin.
const NONCE = window.__dpNonce;
try { delete window.__dpNonce; } catch (e) {}

const $ = id => document.getElementById(id);
const bridge = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.presenter;
const isNative = !!bridge;
const post = msg => { if (bridge) bridge.postMessage(NONCE ? Object.assign({ nonce: NONCE }, msg) : msg); };

const THUMB_W = 208, THUMB_MIN = 112, THUMB_MAX = 320, THUMB_GAP = 12;
const NOTE_SIZES = [12, 14, 16, 18, 20, 22, 24, 26, 28, 32, 36, 40, 44, 48, 56, 64, 72];
// Shown in the notes panel in the basic view (internally 'mirror' mode): a page whose slides
// could not be told apart.
const MIRROR_NOTE = 'The presenter couldn’t find separate slides in this file, so the slide strip, next slide, notes and ' +
  'editing aren’t available.\n\nThe arrow keys, Page Up / Page Down and Space move your screen and the audience screen together.';

document.documentElement.classList.toggle('is-native', isNative);

/* ── Motion ─────────────────────────────────────────────────────────────────────────────────
   Everything that moves checks this. The audience window and the current slide never animate. */
const reduceMQ = window.matchMedia ? matchMedia('(prefers-reduced-motion: reduce)') : null;
const reduced = () => !!(reduceMQ && reduceMQ.matches);
const EASE_OUT = 'cubic-bezier(.32,.72,0,1)', EASE_SPRING = 'cubic-bezier(.34,1.26,.64,1)', EASE_STD = 'cubic-bezier(.2,0,0,1)';
const animate = (el, frames, opts) => { if (!el || reduced() || !el.animate) return null; try { return el.animate(frames, opts); } catch (e) { return null; } };

// Shows or hides an overlay. Hiding plays its exit animation (.is-leaving) before display:none;
// showing again part-way through cancels the exit.
function setShown(el, on) {
  if (!el) return;
  if (on) {
    if (el.__leave) { clearTimeout(el.__leave); el.__leave = 0; el.classList.remove('is-leaving'); }
    if (el.hidden) el.hidden = false;
    return;
  }
  if (el.hidden || el.__leave) return;
  if (reduced()) { el.hidden = true; return; }
  el.classList.add('is-leaving');
  el.__leave = setTimeout(() => { el.__leave = 0; el.classList.remove('is-leaving'); el.hidden = true; }, 200);
}

/* ── Appearance. Dark by default; light follows the system unless a choice is pinned. ──── */
const THEME_KEY = 'deck-presenter:theme';
const sysDark = window.matchMedia ? matchMedia('(prefers-color-scheme: dark)') : null;
let themeChoice = 'system';
const normTheme = v => (v === 'light' || v === 'dark') ? v : 'system';
const sysTheme = () => (sysDark && !sysDark.matches) ? 'light' : 'dark';
function applyTheme(choice, resolved) {
  choice = normTheme(choice);
  resolved = (resolved === 'light' || resolved === 'dark') ? resolved : (choice === 'system' ? sysTheme() : choice);
  themeChoice = choice;
  const root = document.documentElement, shown = root.dataset.theme || sysTheme();
  const settle = () => { if (choice === 'system') delete root.dataset.theme; else root.dataset.theme = choice; };
  if (shown !== resolved && document.startViewTransition && !reduced()) {
    root.dataset.theme = shown; // pin what is on screen, then crossfade to the new scheme
    try {
      const vt = document.startViewTransition(() => { root.dataset.theme = resolved; });
      vt.finished.then(settle, settle);
    } catch (e) { settle(); }
  } else settle();
  renderThemeButton();
}
function renderThemeButton() {
  const label = 'Appearance: ' + ({ system: 'System', light: 'Light', dark: 'Dark' })[themeChoice];
  const use = $('themeIco'); if (use) use.setAttribute('href', themeChoice === 'light' ? '#i-sun' : themeChoice === 'dark' ? '#i-moon' : '#i-half');
  const b = $('btnTheme'); if (b) { b.title = label; b.setAttribute('aria-label', label); }
}
function cycleTheme() {
  const next = themeChoice === 'system' ? 'light' : themeChoice === 'light' ? 'dark' : 'system';
  applyTheme(next);
  if (isNative) post({ cmd: 'appearance', value: next });
  else { try { if (next === 'system') localStorage.removeItem(THEME_KEY); else localStorage.setItem(THEME_KEY, next); } catch (e) {} }
}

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
['btnSwitch', 'remain', 'btnTarget', 'targetMenu', 'targetLabel', 'btnPointer', 'btnSaveCopy', 'picker', 'pickerFolder', 'pickerList',
  'pickerFilter', 'btnPickerClose', 'jump', 'timerBox', 'timerSub', 'timerBar', 'audLabel', 'btnTheme', 'posMain', 'posOf',
  'app', 'deckName', 'btnOpen', 'blackVeil', 'clock', 'timer', 'btnTimer', 'btnTimerReset', 'pos', 'btnAudience',
  'btnAudienceClose', 'main', 'curLabel', 'curBox', 'cur', 'btnPrev', 'btnNext', 'btnReplay', 'editHint', 'btnEdit', 'editLabel',
  'colHandle', 'side', 'nextHead', 'btnNextToggle', 'nextBox', 'nxt', 'endCard', 'rowHandle', 'btnSmaller', 'btnBigger',
  'notesSize', 'notes', 'notesWrap', 'notesMore', 'notesTip', 'foot', 'stripHandle', 'slideCount', 'btnHelpHint', 'btnStripShow',
  'btnEarlier', 'btnLater', 'btnHide', 'hideIco', 'changes', 'changesText', 'btnRevert', 'revertMenu',
  'btnResetOrder', 'btnResetHidden', 'btnResetText',
  'btnSave', 'strip', 'drop', 'dropCard', 'dropTitle', 'dropText', 'dropActions', 'dropHint', 'btnOpenFile', 'dropError',
  'dropErrorText', 'dropRetry', 'btnRetry', 'btnChooseOther', 'dropLoading', 'dropLoadingText', 'btnCancelOpen', 'recent',
  'help', 'btnHelpClose', 'confirm', 'confirmTitle', 'confirmBody', 'confirmOk', 'confirmCancel', 'thumbMenu',
  'toasts', 'sizeTip', 'shield', 'sr', 'file'].forEach(id => { E[id] = $(id); });

const S = {
  i: 0, slides: [], order: [], hidden: {}, elapsed: 0, running: false, now: new Date(),
  notesSize: 20, side: 0.37, nextScale: 1, thumbW: THUMB_W, stripOpen: true,
  loaded: false, loading: false, reloading: false, slow: 0, fileName: '', error: '', errorRetry: false, drag: false,
  canSave: false, editing: false, edited: 0, resizing: '', audience: false, black: false, mode: 'stage', recent: [],
  target: 0, targetMenu: false, revertMenu: false, pointer: false, picker: null, folder: null, jump: '', help: false
};

let deck = null;        // { url, name, id }
let token = 0;          // bumps on every open; async work from an older deck checks it and stops
let html = null;        // deck source text, for saved copies
let markupOpen = null;  // an adapted deck's slide its markup marks as on show (-1: none), once its file is read
let secs = null, dw = 1920, dh = 1080, sig = '', keys = null;
let edits = {}, orig = {}, fileHidden = [];
let thumbNodes = {}, thumbVer = {}, thumbSheet = null, thumbCSS = '', thumbLinks = [];
let aw = null, awPoll = 0, lastNext = 1, reTimer = 0;
let blobUrl = null, dragDepth = 0, forwarding = false, stripSig = '';
let lastOpen = null;    // the last deck asked for, for Try again
let resumeNext = null;  // after an in-place save, the reload of the same deck keeps its place

let queued = false;
function set(patch) {
  Object.assign(S, patch);
  if (!queued) { queued = true; Promise.resolve().then(() => { queued = false; render(); }); }
}

/* ── Small helpers ──────────────────────────────────────────────────────────────────────── */
const docOf = fr => { try { return fr.contentDocument; } catch (e) { return null; } };
const audienceOpen = () => !!(aw && !aw.closed);
const audDoc = () => { try { return audienceOpen() ? aw.document : null; } catch (e) { return null; } };
const deckStageIn = doc => { try { return doc && doc.querySelector('deck-stage'); } catch (e) { return null; } };
// The deck's stage: its <deck-stage>, or for any other deck the slide container the adapter
// found (see "Deck adapter" below), which offers the same API.
const stageOf = doc => deckStageIn(doc) || adaptDeck(doc);
// Slides are the direct element children of <deck-stage> (usually <section>s); an adapted
// deck lists its own, so overlays inside the container are not counted.
const slidesOf = st => !st ? [] : (st.__dpAdapter && typeof st.slides === 'function') ? st.slides()
  : [...st.children].filter(el => !/^(TEMPLATE|SCRIPT|STYLE|LINK|META|NOSCRIPT)$/.test(el.tagName));
const secsOf = doc => { try { return slidesOf(stageOf(doc)); } catch (e) { return []; } };
const stageReady = st => !!(st && typeof st.goTo === 'function' && slidesOf(st).length);
// Tells a Claude deck it is being presented: its own hint overlay and slide rail stay hidden.
// An adapted deck's floating chrome (hints, counters, progress bars) is hidden where that is safe;
// on the audience screen its counter and progress bar stay (see hideChrome).
const presenting = (doc, audience) => {
  try { doc.defaultView.postMessage({ __omelette_presenting: true }, '*'); } catch (e) {}
  const st = doc && doc.__dpAdapt && doc.__dpAdapt.st;
  if (st) { hideChrome(doc, st, audience); setTimeout(() => hideChrome(doc, st, audience), 1500); }
  if (audience) syncDeckChrome(doc);
};
const noHash = u => String(u || '').split('#')[0];
const pad = n => String(n).padStart(2, '0');
const text = (node, v) => { if (node.textContent !== v) node.textContent = v; };
const navKey = e => ['ArrowRight', 'ArrowLeft', 'PageDown', 'PageUp', ' ', 'Home', 'End'].includes(e.key);
const blackKey = e => e.key === 'b' || e.key === 'B' || e.key === '.';
const undoKey = e => (e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'z' || e.key === 'Z');
// Keys the presenter owns wherever focus is: in the current slide, the audience window or here.
const presenterKey = e => undoKey(e) || (!e.metaKey && !e.ctrlKey && !e.altKey && (
  navKey(e) || blackKey(e) || e.key === 'l' || e.key === 'L' || /^[0-9]$/.test(e.key) || e.key === '?' ||
  ((e.key === 'Enter' || e.key === 'Backspace') && !!S.jump) || e.key === 'Escape' ||
  e.key === 'ArrowUp' || e.key === 'ArrowDown'));
// Presentation clickers send Page Up / Page Down: they move the slides wherever focus is.
const clickerKey = e => !e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'PageDown' || e.key === 'PageUp');
// True while text is being typed: in the presenter page, or in a form field inside a slide.
const typingHere = t => !!(t && t.nodeType === 1 && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)));
// A key's real target: a field inside a web component's shadow root, not the component itself.
const typingKey = e => typingHere((e.composedPath && e.composedPath()[0]) || e.target);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : (many || one + 's'));
const play = m => { try { const p = m.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {} };
const say = msg => { E.sr.textContent = ''; setTimeout(() => { E.sr.textContent = msg; }, 30); };

function getText(url) {
  return fetch(url).then(r => (r.ok || r.status === 0) ? r.text() : null).catch(() => new Promise(res => {
    try {
      const x = new XMLHttpRequest();
      x.open('GET', url); x.onload = () => res(x.responseText); x.onerror = () => res(null); x.send();
    } catch (e) { res(null); }
  }));
}

/* ── Deck adapter ─────────────────────────────────────────────────────────────────────────────
   The full presenter needs three things from a deck: where its slides are, which one is on
   show, and a way to show another. <deck-stage> decks say so themselves. For any other deck
   (reveal.js, Marp, remark, impress.js, shower, or an export from another tool) the adapter
   finds the slide container and gives it the same small API: goTo(i), next(), prev(), index,
   length, slides() and a 'slidechange' event when the deck moves by itself. Every view
   (current, next, audience) installs its own, in its own document. A page without
   recognisable slides keeps the basic view.

   Moving a deck goes through the deck's own code where possible (its API, its URL hash, its
   keys), so its per-slide scripts still run. The way that works is learned on the first move
   and checked on every move; only when none works are the slide classes moved directly. */
const NOT_SLIDE = /^(TEMPLATE|SCRIPT|STYLE|LINK|META|NOSCRIPT|BR|HR|WBR|BASE|TITLE)$/;
// Classes and attributes that mark the slide on show, and classes that mark the others.
const ACTIVE_WORDS = new Set(['on', 'active', 'current', 'present', 'is-active', 'is-current', 'is-present', 'selected', 'visible',
  'is-visible', 'show', 'shown', 'is-shown', 'bespoke-marp-active', 'remark-visible', 'slide-active', 'active-slide', 'current-slide']);
const ACTIVE_ATTRS = ['aria-current', 'data-active', 'data-current', 'active'];
const INACTIVE_WORDS = new Set(['past', 'future', 'prev', 'next', 'previous', 'inactive', 'is-past', 'is-future', 'is-prev', 'is-next',
  'is-inactive', 'hidden', 'is-hidden', 'bespoke-marp-inactive', 'remark-fading']);
const SLIDEY = /(^|[-_])(slides?|page|step|scene)([-_]|$)/i;
const DECKY = /(^|[-_\s])(slides?|deck|stage|presentation|reveal|impress|shower|marp|remark|bespoke)([-_\s]|$)/i;
// Floating chrome a deck draws over its slides: hints, counters, progress bars, its own notes and lists.
const CHROME = /(^|[-_\s])(hints?|help|bar|progress(bar)?|count(er)?|nav(igation)?|controls?|toolbar|notes?|list|overview|menu|pager|pagination|(page|slide)-?(no|nr|num|number)s?|toc|hud|osc|osd|keys|shortcuts?)($|[-_\s])/i;
// The part of it meant for whoever presents (key hints, its own notes, slide list or menu): hidden on
// the audience screen too. The rest (counter, progress bar, controls) is what an audience sees.
const PRESENTER_CHROME = /(^|[-_\s])(hints?|help|notes?|list|overview|menu|toc|keys|shortcuts?)($|[-_\s])/i;
// Sizes decks are designed at. A slide scaled to fit its window keeps its layout size.
const SLIDE_SIZES = [[1920, 1080], [1280, 720], [1024, 768], [960, 700], [960, 540], [1600, 900], [1366, 768], [800, 600], [1024, 576],
  [1440, 810], [1280, 960], [2560, 1440], [3840, 2160], [1200, 675], [1280, 800], [1440, 900], [1680, 1050], [1920, 1200]];
const WAIT = {};          // a framework still starting up: look again shortly
let adaptHint = null;     // the current view's adapter: the other views find the same container
let adaptLearned = null;  // how the deck moved last ({ strategy, hashForm }), shared by the views
let synthKeys = 0;        // > 0 while the adapter sends a deck its own keys; the presenter's key handlers let them pass
const synthetic = e => synthKeys > 0 || !!(e && e.__dpSynth);
const tagOf = el => String((el && el.tagName) || '').toUpperCase();
const clsList = el => (el && el.classList) ? [...el.classList] : [];
const attrOn = (el, a) => el.hasAttribute(a) && el.getAttribute(a) !== 'false';
const hasTok = (el, t) => t[0] === '@' ? attrOn(el, t.slice(1)) : el.classList.contains(t);
function setTok(el, t, on) {
  if (t[0] !== '@') { el.classList.toggle(t, on); return; }
  const a = t.slice(1);
  if (on) el.setAttribute(a, a === 'aria-current' ? 'true' : ''); else el.removeAttribute(a);
}
function matchSlide(el, f) {
  if (!el || el.nodeType !== 1 || NOT_SLIDE.test(tagOf(el))) return false;
  if (f.tag && tagOf(el) !== f.tag) return false;
  if (f.cls && !el.classList.contains(f.cls)) return false;
  if (f.attr && !el.hasAttribute(f.attr)) return false;
  return true;
}
const filterSlides = (c, f) => c ? [...c.children].filter(el => matchSlide(el, f || {})) : [];
// The slides of a container. With `nested` (reveal.js), a child holding slides of its own (a
// vertical stack) stands for those slides.
function listSlides(c, f) {
  const top = filterSlides(c, f);
  if (!f || !f.nested) return top;
  const out = [];
  for (const s of top) { const inner = filterSlides(s, { tag: f.tag }); if (inner.length) out.push(...inner); else out.push(s); }
  return out;
}
// A slide's layout size, transforms ignored. SVG slides (Marp) have no layout box: their viewBox is the slide.
function sizeOf(el) {
  if (!el) return { w: 0, h: 0 };
  if (typeof el.offsetWidth === 'number') return { w: el.offsetWidth, h: el.offsetHeight };
  try { const vb = el.viewBox && el.viewBox.baseVal; if (vb && vb.width && vb.height) return { w: vb.width, h: vb.height }; } catch (e) {}
  const r = el.getBoundingClientRect(); return { w: r.width, h: r.height };
}
// `loose`: opacity does not count (a slide fading in starts at opacity 0).
function shownEl(el, w, loose) {
  if (!el || el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false;
  let cs; try { cs = w.getComputedStyle(el); } catch (e) { return false; }
  return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.visibility !== 'collapse' && (!!loose || !(parseFloat(cs.opacity) < 0.05));
}
// The slides on show (their places): the one fully shown, else the one shown at all, else every one shown.
function onShow(ss, w) {
  const pick = loose => { const out = []; ss.forEach((s, k) => { if (shownEl(s, w, loose)) out.push(k); }); return out; };
  const strict = pick(false);
  if (strict.length === 1) return strict;
  const loose = pick(true);
  return loose.length === 1 ? loose : strict;
}
function hiddenBy(el, how) {
  const st = el.style || {};
  return how === 'hidden' ? el.hasAttribute('hidden') : how === 'aria' ? el.getAttribute('aria-hidden') === 'true'
    : how === 'display' ? st.display === 'none' : how === 'visibility' ? st.visibility === 'hidden' : how === 'opacity' ? st.opacity === '0' : false;
}
function isSlideSize(s, r) {
  if (SLIDE_SIZES.some(([a, b]) => Math.abs(s.w - a) <= 2 && Math.abs(s.h - b) <= 2)) return true;
  const ar = s.w / s.h, scaled = !!(r && r.width > 0 && Math.abs(r.width / s.w - 1) > 0.03);
  return scaled && s.w >= 640 && ar >= 1.25 && ar <= 2.0;
}

// Slide frameworks with a known layout. Each finds its container, or WAIT while it starts up.
const FRAMEWORKS = [
  { kind: 'reveal',
    find(doc, w) {
      const c = doc.querySelector('.reveal .slides'), R = w.Reveal;
      if (!c || !R || typeof R.slide !== 'function') return null;
      if (typeof R.isReady === 'function' && !R.isReady()) return WAIT;
      return { el: c, filter: { tag: 'SECTION', nested: true } };
    },
    active: ['present'],
    // Each slide by its place: horizontal, and vertical inside a stack.
    go(w, i, ss) { const p = revealPlace(ss[i]); if (!p) return false; w.Reveal.slide(p.h, p.v); },
    index(w, ss) {
      const R = w.Reveal, cur = typeof R.getCurrentSlide === 'function' ? R.getCurrentSlide() : null, k = cur ? ss.indexOf(cur) : -1;
      if (k >= 0) return k;
      const x = R.getIndices && R.getIndices();
      return x && typeof x.h === 'number' ? ss.findIndex(s => { const p = revealPlace(s); return p && p.h === x.h && p.v === (x.v || 0); }) : -1;
    },
    listen(w, soon) { if (typeof w.Reveal.on === 'function') w.Reveal.on('slidechanged', soon); },
    size(w) { const c = w.Reveal.getConfig && w.Reveal.getConfig(); return c && +c.width > 0 && +c.height > 0 ? { w: +c.width, h: +c.height } : null; },
    // Slides centred vertically (reveal's default): each gets its own top, from its height.
    center(w) { const c = w.Reveal.getConfig && w.Reveal.getConfig(); return !c || c.center !== false; },
    notes(w, s) { return typeof w.Reveal.getSlideNotes === 'function' ? plainText(w.Reveal.getSlideNotes(s) || '') : ''; } },
  { kind: 'impress',
    find(doc, w) {
      const root = doc.getElementById('impress'), step = root && root.querySelector('.step');
      if (!step || doc.body.classList.contains('impress-not-supported')) return null;
      // impress.js moves the steps into a canvas of its own when it starts.
      if (typeof w.impress === 'function' && !doc.body.classList.contains('impress-enabled')) return WAIT;
      return { el: step.parentElement, filter: { cls: 'step' }, source: '#impress' };
    },
    active: ['active'],
    go(w, i, ss) { w.impress().goto(ss[i]); },
    listen(w, soon) { w.document.addEventListener('impress:stepenter', soon, true); } },
  { kind: 'marp',
    find(doc) {
      const s = doc.querySelector('svg[data-marpit-svg]'), c = s && s.parentElement;
      // The bespoke template shows one slide at a time; a plain export stacks them all.
      return c ? { el: c, filter: { tag: 'SVG', attr: 'data-marpit-svg' }, scroll: !c.querySelector(':scope > .bespoke-marp-active') } : null;
    },
    active: ['bespoke-marp-active'],
    notes(w, s, i, doc) { const n = doc.querySelector('.bespoke-marp-note[data-index="' + i + '"]'); return n ? n.textContent.trim() : ''; } },
  { kind: 'remark',
    find(doc) {
      const c = doc.querySelector('.remark-slides-area');
      return c && c.querySelector(':scope > .remark-slide-container') ? { el: c, filter: { cls: 'remark-slide-container' } } : null;
    },
    active: ['remark-visible'],
    // remark.create() hands back the slideshow; decks usually keep it as `slideshow`. Otherwise the hash works.
    go(w, i) { if (!w.slideshow || typeof w.slideshow.gotoSlide !== 'function') return false; w.slideshow.gotoSlide(i + 1); } },
  { kind: 'shower',
    find(doc) {
      const c = doc.querySelector('.shower');
      return c && c.querySelector(':scope > .slide') ? { el: c, filter: { cls: 'slide' } } : null;
    },
    active: ['active'] }
];

function revealPlace(s) {
  if (!s || !s.parentElement) return null;
  const secs = el => [...el.children].filter(x => tagOf(x) === 'SECTION');
  const p = s.parentElement, stack = tagOf(p) === 'SECTION';
  const top = stack ? p : s;
  return { h: secs(top.parentElement).indexOf(top), v: stack ? secs(p).indexOf(s) : 0 };
}

// Finds the deck's slide container and installs the adapter on it. The result is kept on the
// document; a failed look is repeated at most every 400 ms.
function adaptDeck(doc) {
  try {
    if (!doc || !doc.body || !doc.defaultView) return null;
    const c = doc.__dpAdapt;
    if (c && c.st && c.st.isConnected) return c.st;
    if (doc.readyState !== 'complete') return null; // the deck's own scripts run first
    if (c && !c.st && Date.now() - c.at < 400) return null;
    let st = null;
    // A Claude deck, or a bundle still unpacking one, is left to its <deck-stage>.
    const ce = doc.defaultView.customElements;
    const claude = !!(doc.querySelector('deck-stage, x-import, script[type="__bundler/template"]') || (ce && ce.get('deck-stage')));
    if (!claude) st = (adaptHint && fromHint(doc, adaptHint)) || detectDeck(doc);
    doc.__dpAdapt = { st, at: Date.now() };
    return st;
  } catch (e) { return null; }
}
// Another view of the same deck: the same container, found the way the first view found it.
function fromHint(doc, h) {
  const w = doc.defaultView, f = FRAMEWORKS.find(x => x.kind === h.kind);
  let r = null;
  if (f) { r = f.find(doc, w); if (r === WAIT) return null; }
  else { let el = null; try { el = doc.querySelector(h.containerSelector); } catch (e) {} r = el && { el, filter: h.slideFilter, scroll: h.scroll }; }
  if (!r || listSlides(r.el, r.filter).length < 2) return null;
  return installShim(doc, r.el, Object.assign({ kind: h.kind }, r), f || null);
}
function detectDeck(doc) {
  const w = doc.defaultView;
  for (const f of FRAMEWORKS) {
    let r = null; try { r = f.find(doc, w); } catch (e) {}
    if (r === WAIT) return null;
    if (r && listSlides(r.el, r.filter).length) return installShim(doc, r.el, Object.assign({ kind: f.kind }, r), f);
  }
  const g = findSlides(doc, w);
  return g ? installShim(doc, g.el, g, null) : null;
}

// Generic decks: a container whose children are slides of one kind (the same tag, or a shared
// class such as "slide"), slide-sized, and either shown one at a time or stacked for scrolling.
function findSlides(doc, w) {
  const vw = w.innerWidth || 0, vh = w.innerHeight || 0;
  let scrolls = false;
  try {
    const se = doc.scrollingElement || doc.documentElement, clip = /hidden|clip/;
    scrolls = !!vh && se.scrollHeight > vh * 1.6 && !clip.test(w.getComputedStyle(doc.documentElement).overflowY) && !clip.test(w.getComputedStyle(doc.body).overflowY);
  } catch (e) {}
  const ctx = { doc, w, vw, vh, area: vw * vh, scrolls };
  const skip = /^(UL|OL|NAV|MENU|TABLE|TBODY|THEAD|TFOOT|TR|SELECT|DL|FORM|FIELDSET|DETAILS|SVG|PICTURE|VIDEO|AUDIO|CANVAS|IFRAME|P|SPAN|A|BUTTON|LABEL|PRE|CODE)$/;
  let best = null, seen = 0;
  const queue = [[doc.body, 0]];
  while (queue.length && seen < 3000) {
    const [el, depth] = queue.shift(); seen++;
    const kids = [...el.children].filter(k => !NOT_SLIDE.test(tagOf(k)));
    if (kids.length >= 2 && !skip.test(tagOf(el)) && el.getAttribute('role') !== 'tablist') {
      for (const g of slideGroups(kids)) {
        const c = rateGroup(el, g, ctx);
        if (c && (!best || c.score >= best.score)) best = c; // a tie goes to the deeper container
      }
    }
    if (depth < 6) for (const k of kids) if (k.firstElementChild && !skip.test(tagOf(k))) queue.push([k, depth + 1]);
  }
  return best;
}
// Children that could be the slides: those sharing a slide-like class, those of one tag, and the
// biggest set sharing any class (for containers that hold other elements of the same tag).
function slideGroups(kids) {
  const out = [], byTag = new Map(), byCls = new Map();
  const add = (m, k, v) => { let l = m.get(k); if (!l) m.set(k, l = []); l.push(v); };
  for (const k of kids) {
    add(byTag, tagOf(k), k);
    for (const c of clsList(k)) if (!ACTIVE_WORDS.has(c) && !INACTIVE_WORDS.has(c)) add(byCls, c, k);
  }
  for (const [c, list] of byCls) if (list.length >= 2 && SLIDEY.test(c)) out.push({ list, filter: { cls: c }, named: true });
  for (const [t, list] of byTag) {
    if (list.length < 2) continue;
    const named = SLIDEY.test(t) || list.every(k => clsList(k).some(c => SLIDEY.test(c)));
    out.push({ list, filter: { tag: t }, named });
  }
  let big = null;
  for (const [c, list] of byCls) if (list.length >= 2 && !SLIDEY.test(c) && (!big || list.length > big[1].length)) big = [c, list];
  if (big) out.push({ list: big[1], filter: { cls: big[0] }, named: false });
  return out;
}
function rateGroup(el, g, ctx) {
  const { list, filter } = g, w = ctx.w, n = list.length;
  if (list.some(k => /^(tab|tabpanel|listitem|option|menuitem)$/.test(k.getAttribute('role') || '') || tagOf(k) === 'LI')) return null;
  const sizes = list.map(sizeOf), big = s => s.w >= 300 && s.h >= 160;
  if (!sizes.some(big)) return null;
  const on = onShow(list, w), vis = on.length;
  const named = g.named || DECKY.test((el.id || '') + ' ' + (el.getAttribute('class') || ''));
  // Elements that each have an id of their own, share no class and differ in size are parts of a
  // page (a stage, a counter, a progress bar), not slides.
  const shared = clsList(list[0]).some(c => list.every(k => k.classList.contains(c)));
  const laid = sizes.filter(z => z.w > 0 && z.h > 0);
  const uniform = laid.every(z => Math.abs(z.w - laid[0].w) <= 2 && Math.abs(z.h - laid[0].h) <= 2);
  const parts = !filter.cls && !shared && !uniform && list.every(k => k.id);
  let score = (named ? 2 : 0) + (n >= 3 ? 1 : 0) - (parts ? 3 : 0);
  if (vis === 1) {
    // One slide on show, the others hidden.
    const k = on[0], v = list[k], s = sizes[k];
    if (!big(s) || s.w / s.h < 0.5 || s.w / s.h > 3.5) return null;
    const r = v.getBoundingClientRect(), cover = ctx.area ? (r.width * r.height) / ctx.area : 0;
    const fixed = isSlideSize(s, r);
    const marked = clsList(v).some(c => ACTIVE_WORDS.has(c)) || ACTIVE_ATTRS.some(a => attrOn(v, a));
    // Something has to say "slides": a slide's design size, slide-like names, or a class that marks the one on show.
    if (!fixed && !named && !marked) return null;
    if (!fixed && cover < 0.45) return null;
    score += (fixed ? 3 : 0) + (cover >= 0.7 ? 2 : 0) + (marked ? 1 : 0) - (ctx.scrolls ? 3 : 0);
    return score >= 4 ? { el, filter, scroll: false, kind: 'generic', score, n } : null;
  }
  if (list.every(k => shownEl(k, w, true))) {
    // Every slide shown, stacked one below the other, about a screen each: a scrolling deck.
    const rects = list.map(k => k.getBoundingClientRect());
    for (let j = 1; j < n; j++) if (rects[j].top < rects[j - 1].bottom - 4) return null;
    if (!sizes.every(big)) return null;
    const tall = !!ctx.vh && sizes.every(s => s.h >= ctx.vh * 0.8 && (!ctx.vw || s.w >= ctx.vw * 0.6));
    const same = sizes.every(s => Math.abs(s.w - sizes[0].w) < 2 && Math.abs(s.h - sizes[0].h) < 2);
    const fixed = same && sizes.every((s, j) => isSlideSize(s, rects[j]));
    let snap = false;
    try { snap = [el, ctx.doc.documentElement, ctx.doc.body].some(x => { const v = w.getComputedStyle(x).scrollSnapType; return !!v && v !== 'none'; }); } catch (e) {}
    if (!snap && !named && !fixed) return null;
    if (!tall && !fixed) return null;
    score += (snap ? 3 : 0) + (fixed ? 3 : 0) + (tall ? 1 : 0);
    return score >= 4 ? { el, filter, scroll: true, kind: 'scroll', score, n } : null;
  }
  return null;
}

// What sets the slide on show apart: classes or attributes it alone has (on, active, present…),
// classes all the others have (past, future, hidden…), or how the others are hidden.
function learnMarks(ss, w) {
  const m = { on: [], off: [], hideBy: [] };
  const vis = onShow(ss, w);
  if (vis.length !== 1 || ss.length < 2) return m;
  const v = ss[vis[0]], others = ss.filter(s => s !== v);
  m.on = clsList(v).filter(c => ACTIVE_WORDS.has(c) && others.every(o => !o.classList.contains(c)));
  for (const a of ACTIVE_ATTRS) if (attrOn(v, a) && others.every(o => !attrOn(o, a))) m.on.push('@' + a);
  m.off = clsList(others[0]).filter(c => INACTIVE_WORDS.has(c) && !v.classList.contains(c) && others.every(o => o.classList.contains(c)));
  for (const h of ['hidden', 'aria', 'display', 'visibility', 'opacity']) if (!hiddenBy(v, h) && others.every(o => hiddenBy(o, h))) m.hideBy.push(h);
  return m;
}
const hasMarks = m => !!(m.on.length || m.off.length || m.hideBy.length);
function markedIndex(ss, m) {
  if (m.on.length) { const k = ss.findIndex(s => m.on.every(t => hasTok(s, t))); if (k >= 0) return k; }
  const only = test => { const ks = []; ss.forEach((s, k) => { if (test(s)) ks.push(k); }); return ks.length === 1 ? ks[0] : -1; };
  if (m.off.length) { const k = only(s => !m.off.some(t => s.classList.contains(t))); if (k >= 0) return k; }
  for (const h of m.hideBy) { const k = only(s => !hiddenBy(s, h)); if (k >= 0) return k; }
  return -1;
}

function installShim(doc, el, info, prof) {
  const w = doc.defaultView, filter = info.filter || {};
  const sh = { doc, w, el, prof, scroll: !!info.scroll, last: -1, busy: 0, strategy: '', fails: 0, hashForm: '', bad: {} };
  sh.slides = () => listSlides(el, filter);
  const ss = sh.slides();
  if (!ss.length) return null;
  if (sh.scroll && !doc.getElementById('deck-presenter-scrollbars')) {
    // The presenter moves a scrolling deck itself: its scroll bars (always shown with a mouse
    // attached, or with overflow: scroll) would sit over the slides in every view, the audience's too.
    const st = doc.createElement('style'); st.id = 'deck-presenter-scrollbars';
    st.textContent = 'html,body{scrollbar-width:none!important}html::-webkit-scrollbar,body::-webkit-scrollbar{display:none!important;width:0!important;height:0!important}';
    (doc.head || doc.documentElement).appendChild(st);
    // WebKit keeps a scroll bar it already drew until the page stops and starts scrolling again.
    for (const x of [doc.documentElement, doc.body]) {
      if (!x) continue;
      const was = x.style.getPropertyValue('overflow'), pr = x.style.getPropertyPriority('overflow');
      x.style.setProperty('overflow', 'hidden', 'important'); void x.offsetWidth;
      if (was) x.style.setProperty('overflow', was, pr); else x.style.removeProperty('overflow');
      if (!x.getAttribute('style')) x.removeAttribute('style');
      void x.offsetWidth;
    }
  }
  sh.marks = prof && prof.active ? { on: prof.active.slice(), off: [], hideBy: [] } : learnMarks(ss, w);
  sh.desc = { kind: info.kind || (sh.scroll ? 'scroll' : 'generic'), containerSelector: selectorFor(el), sourceSelector: info.source || '',
    slideFilter: filter, activeTokens: sh.marks.on.slice(), inactiveTokens: sh.marks.off.slice(), hideBy: sh.marks.hideBy.slice(), size: null, strategy: '',
    scroll: sh.scroll, chain: chainOf(el), shownDisplay: '', center: false };
  // How the deck shows its slide on show when it hides the others with display: none ('flex', say),
  // so a slide shown by the presenter (a thumbnail, a moved mark) keeps its layout.
  { const on = onShow(ss, w), v = on.length === 1 ? ss[on[0]] : null; if (v && v.style.display !== 'none') sh.desc.shownDisplay = v.style.display; }
  if (prof && prof.center) { try { sh.desc.center = !!prof.center(w); } catch (e) {} }
  const def = (k, v) => { try { Object.defineProperty(el, k, Object.assign({ configurable: true }, v)); } catch (e) {} };
  def('__dpAdapter', { value: sh.desc });
  def('__dpShim', { value: sh });
  def('goTo', { value: i => shimGo(sh, i), writable: true });
  def('next', { value: () => shimStep(sh, 1), writable: true });
  def('prev', { value: () => shimStep(sh, -1), writable: true });
  def('index', { get: () => shimIndex(sh) });
  def('length', { get: () => sh.slides().length });
  def('slides', { value: () => sh.slides(), writable: true });
  sh.last = shimIndex(sh);
  sh.desc.size = shimSize(sh);
  watchShim(sh);
  return el;
}
function shimIndex(sh) {
  const ss = sh.slides(), n = ss.length;
  if (!n) return -1;
  const p = sh.prof;
  if (p && p.index) { try { const k = p.index(sh.w, ss); if (k >= 0 && k < n) return k; } catch (e) {} }
  if (sh.scroll) {
    let best = 0, bd = Infinity;
    ss.forEach((s, k) => { const d = Math.abs(s.getBoundingClientRect().top); if (d < bd) { bd = d; best = k; } });
    return best;
  }
  const k = markedIndex(ss, sh.marks);
  if (k >= 0) return k;
  const vis = onShow(ss, sh.w);
  if (vis.length === 1) {
    // Nothing marked it yet (the first slide may have no class of its own): learn from this one.
    if (!hasMarks(sh.marks) && !p) {
      const m = learnMarks(ss, sh.w);
      if (hasMarks(m)) { sh.marks = m; sh.desc.activeTokens = m.on.slice(); sh.desc.inactiveTokens = m.off.slice(); sh.desc.hideBy = m.hideBy.slice(); }
    }
    return vis[0];
  }
  if (vis.includes(sh.last)) return sh.last; // part-way through a transition
  if (vis.length) return vis[0];
  return sh.last >= 0 && sh.last < n ? sh.last : 0;
}
function shimSize(sh) {
  try { const s = sh.prof && sh.prof.size && sh.prof.size(sh.w); if (s) return s; } catch (e) {}
  const ss = sh.slides(), s = sizeOf(ss[Math.max(0, sh.last)] || ss[0]);
  return s.w >= 100 && s.h >= 60 ? { w: Math.round(s.w), h: Math.round(s.h) } : { w: 1920, h: 1080 };
}
// Ways to show slide i, each checked by reading the index back.
const MOVES = {
  api(sh, i) {
    const p = sh.prof; if (!p || !p.go) return false;
    if (p.go(sh.w, i, sh.slides()) === false) return false;
    return shimIndex(sh) === i;
  },
  // The deck's own address: #3 (counting from 1), #2 (from 0) or #/2. The address is changed in
  // place and the deck told, so no history entries pile up and the check is immediate.
  hash(sh, i) {
    const w = sh.w, was = String(w.location.href), base = was.split('#')[0];
    const pref = sh.hashForm || (adaptLearned && adaptLearned.hashForm) || '';
    for (const f of pref ? [pref] : ['n1', 'n0', 'slash']) {
      fireHash(w, base + (f === 'n1' ? '#' + (i + 1) : f === 'n0' ? '#' + i : '#/' + i));
      if (shimIndex(sh) === i) { sh.hashForm = f; return true; }
    }
    try { if (String(w.location.href) !== was) w.history.replaceState(w.history.state, '', was); } catch (e) {}
    return false;
  },
  // The deck's own keys: Home, End, or the arrows one step at a time. A press that does not move
  // the slide (a build step) is allowed a few times.
  keys(sh, i) {
    const n = sh.slides().length;
    let cur = shimIndex(sh);
    if (cur === i) return true;
    if (i === 0 || i === n - 1) { press(sh, i === 0 ? 'Home' : 'End'); cur = shimIndex(sh); if (cur === i) return true; }
    const dir = i > cur ? 1 : -1;
    let left = Math.abs(i - cur) * 3 + 6, stall = 0;
    while (cur !== i && left-- > 0) {
      press(sh, dir > 0 ? 'ArrowRight' : 'ArrowLeft');
      const k = shimIndex(sh);
      if (k === cur) { if (++stall >= 4) break; continue; }
      stall = 0;
      if (dir > 0 ? k > i : k < i) break;
      cur = k;
    }
    return shimIndex(sh) === i;
  },
  // Last resort: move the marks (class, hidden attribute or inline style) by hand.
  class(sh, i) {
    const m = sh.marks; if (!hasMarks(m)) return false;
    const ss = sh.slides();
    ss.forEach((s, k) => {
      const on = k === i;
      m.on.forEach(t => setTok(s, t, on));
      m.off.forEach(t => s.classList.toggle(t, !on));
      m.hideBy.forEach(h => {
        if (h === 'hidden') s.toggleAttribute('hidden', !on);
        else if (h === 'aria') s.setAttribute('aria-hidden', on ? 'false' : 'true');
        else if (h === 'display') { if (!on) s.style.display = 'none'; else if (sh.desc.shownDisplay) s.style.display = sh.desc.shownDisplay; else s.style.removeProperty('display'); }
        else if (h === 'visibility') s.style.visibility = on ? '' : 'hidden';
        else if (h === 'opacity') s.style.opacity = on ? '' : '0';
      });
    });
    return shimIndex(sh) === i && shownEl(ss[i], sh.w, true);
  },
  scroll(sh, i) {
    const s = sh.slides()[i]; if (!s) return false;
    // Straight there, whatever the deck's scroll-behavior, so the check below sees where it landed.
    const els = [sh.doc.documentElement, sh.doc.body, sh.el].filter(x => x && x.style), was = els.map(x => x.style.scrollBehavior);
    els.forEach(x => { x.style.scrollBehavior = 'auto'; });
    try { s.scrollIntoView({ block: 'start', inline: 'nearest' }); } finally { els.forEach((x, k) => { x.style.scrollBehavior = was[k]; }); }
    return shimIndex(sh) === i;
  }
};
function fireHash(w, url) {
  const old = String(w.location.href);
  try { w.history.replaceState(w.history.state, '', url); } catch (e) { return; }
  let ev; try { ev = new w.HashChangeEvent('hashchange', { oldURL: old, newURL: url }); } catch (e) { ev = new w.Event('hashchange'); }
  w.dispatchEvent(ev);
}
function press(sh, key) {
  const w = sh.w, doc = sh.doc, a = doc.activeElement;
  const target = a && a !== doc.body && a !== doc.documentElement && !typingHere(a) ? a : (doc.body || doc.documentElement);
  const code = { ArrowRight: 39, ArrowLeft: 37, Home: 36, End: 35 }[key] || 0;
  synthKeys++;
  try {
    for (const type of ['keydown', 'keyup']) {
      let ev; try { ev = new w.KeyboardEvent(type, { key, code: key, bubbles: true, cancelable: true, composed: true }); } catch (e) { return; }
      try { Object.defineProperty(ev, 'keyCode', { get: () => code }); Object.defineProperty(ev, 'which', { get: () => code }); } catch (e) {}
      ev.__dpSynth = true;
      target.dispatchEvent(ev);
    }
  } finally { synthKeys--; }
}
function shimGo(sh, i) {
  const n = sh.slides().length; if (!n) return;
  i = clamp(Math.round(+i) || 0, 0, n - 1);
  if (shimIndex(sh) === i && !sh.scroll) { report(sh, 'api'); return; }
  // The way learned first (by this view, else by another view of the deck), then the others.
  // Moving the classes by hand is always the last resort: it skips the deck's own code.
  const learned = sh.strategy || (adaptLearned && adaptLearned.strategy) || '';
  const all = sh.scroll ? ['scroll'] : ['api', 'hash', 'keys', 'class'];
  const order = learned && learned !== 'class' && all.includes(learned) ? [learned, ...all.filter(s => s !== learned)] : all;
  let used = '';
  sh.busy++;
  try {
    for (const s of order) {
      // A way that failed twice in a row on this view is not tried again before the last resort.
      if (s !== 'class' && (sh.bad[s] || 0) >= 2 && s !== learned) continue;
      let ok = false; try { ok = !!MOVES[s](sh, i); } catch (e) { ok = false; }
      if (ok) { used = s; sh.bad[s] = 0; break; }
      sh.bad[s] = (sh.bad[s] || 0) + 1;
    }
  } finally { sh.busy--; }
  // Learned once; another way takes over only when the learned one keeps failing.
  if (used && used !== sh.strategy) { if (!sh.strategy || ++sh.fails >= 2) { sh.strategy = used; sh.fails = 0; } }
  else if (used) sh.fails = 0;
  if (sh.strategy) {
    sh.desc.strategy = sh.strategy;
    if (sh.strategy !== 'class') adaptLearned = { strategy: sh.strategy, hashForm: sh.hashForm || (adaptLearned && adaptLearned.hashForm) || '' };
  }
  report(sh, 'api');
}
function shimStep(sh, dir) {
  const ss = sh.slides(); let k = shimIndex(sh) + dir;
  while (k >= 0 && k < ss.length && ss[k].hasAttribute('data-deck-skip')) k += dir;
  if (k >= 0 && k < ss.length) shimGo(sh, k);
}
// The same event <deck-stage> sends. reason 'api' when the presenter moved it, 'deck' when the
// deck moved itself (a click, its own keys), which the presenter follows.
function report(sh, reason) {
  const k = shimIndex(sh);
  if (k < 0 || k === sh.last) return;
  const prev = sh.last, ss = sh.slides();
  sh.last = k;
  const v = ss[k].style && ss[k].style.display;
  if (v && v !== 'none') sh.desc.shownDisplay = v;
  let ev; try { ev = new sh.w.CustomEvent('slidechange', { detail: { index: k, previousIndex: prev, total: ss.length, slide: ss[k], reason } }); } catch (e) { return; }
  sh.el.dispatchEvent(ev);
}
// The deck moving by itself: the slides' classes and visibility, the address, scrolling. Checked
// once per frame at most.
function watchShim(sh) {
  const w = sh.w;
  let queued = false;
  const check = () => { queued = false; if (!sh.busy && sh.el.isConnected) report(sh, 'deck'); };
  const soon = () => {
    if (queued) return;
    queued = true;
    let done = false; const run = () => { if (!done) { done = true; check(); } };
    try { w.requestAnimationFrame(run); } catch (e) {}
    setTimeout(run, 100); // a window in the background gets no frames
  };
  const attrs = { attributes: true, attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'aria-current'] };
  const mo = new MutationObserver(recs => { if (recs.some(r => r.type === 'childList')) observe(); soon(); });
  const observe = () => { mo.disconnect(); mo.observe(sh.el, { childList: true }); for (const s of sh.slides()) mo.observe(s, attrs); };
  observe();
  w.addEventListener('hashchange', soon);
  if (sh.scroll) {
    // A scrolling deck reports a move only once the scroll (and its snap) has come to rest: pulling
    // the page to a slide mid-gesture makes the rest of the gesture carry on to the slide after.
    let rest = 0;
    const settled = () => { clearTimeout(rest); rest = setTimeout(soon, 160); };
    w.addEventListener('scroll', settled, true);
    w.addEventListener('scrollend', soon, true);
    // A new size for the view (window, full screen, the presenter's layout) keeps the slide it
    // showed: the browser clamps or re-snaps the scroll position to another slide otherwise.
    w.addEventListener('resize', () => {
      if (sh.busy || sh.last < 0) return;
      sh.busy++; try { MOVES.scroll(sh, sh.last); } finally { sh.busy--; }
    });
  }
  if (sh.prof && sh.prof.listen) { try { sh.prof.listen(w, soon); } catch (e) {} }
}
// A selector that finds the same container in the deck's file: its id, else a path of tags and
// first classes (classes a framework adds later come after the deck's own).
function selectorFor(el) {
  const doc = el.ownerDocument, esc = s => (window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/([^\w-])/g, '\\$1'));
  if (el === doc.body) return 'body';
  const parts = [];
  for (let n = el; n && n !== doc.body && n !== doc.documentElement; n = n.parentElement) {
    if (n.id) {
      const sel = '#' + esc(n.id);
      let one = false; try { one = doc.querySelectorAll(sel).length === 1; } catch (e) {}
      if (one) { parts.unshift(sel); return parts.join(' > '); }
    }
    const c = clsList(n).find(x => !ACTIVE_WORDS.has(x) && !INACTIVE_WORDS.has(x));
    let part = n.tagName.toLowerCase() + (c ? '.' + esc(c) : '');
    const par = n.parentElement;
    if (par && [...par.children].filter(x => { try { return x.matches(part); } catch (e) { return false; } }).length > 1) {
      part += ':nth-of-type(' + ([...par.children].filter(x => x.tagName === n.tagName).indexOf(n) + 1) + ')';
    }
    parts.unshift(part);
  }
  return 'body > ' + parts.join(' > ');
}
// The container's ancestors below <body> (and the container), so thumbnails can rebuild them and
// the deck's own selectors (#stage > section, .reveal .slides > section) still match.
function chainOf(el) {
  const out = [], doc = el.ownerDocument;
  for (let n = el; n && n !== doc.body && n !== doc.documentElement; n = n.parentElement) {
    const attrs = [];
    for (const a of n.attributes) if (/^(data-|aria-|role$|lang$|dir$)/.test(a.name) && !/^data-dp-/.test(a.name)) attrs.push([a.name, a.value]);
    const tag = n.tagName.toLowerCase();
    out.unshift({ tag: /^[a-z][a-z0-9-]*$/.test(tag) && !/^(script|style|iframe|object|embed|link|meta|template|slot|svg|math)$/.test(tag) ? tag : 'div',
      id: n.id || '', cls: n.getAttribute('class') || '', attrs });
  }
  return out;
}
// The deck's own floating chrome (hint bubbles, slide counters, progress bars, its own notes or
// slide list) is hidden in the presenter's views when that is safe: a fixed or absolutely placed
// element beside the slides (in their container or around it), named like chrome, holding no slide.
// The audience screen keeps the deck's counter, progress bar and controls as the deck draws them
// (marked data-dp-chrome="deck"), except while slides are moved or hidden: they count in the
// file's order, so they would disagree with the talk (see syncDeckChrome).
function hideChrome(doc, st, audience) {
  try {
    if (!doc || !doc.body || !st || !st.isConnected) return;
    const w = doc.defaultView, slides = slidesOf(st), chain = [st];
    for (let n = st.parentElement; n && n !== doc.documentElement; n = n.parentElement) chain.push(n);
    const onChain = new Set(chain), isSlide = new Set(slides);
    let marked = 0;
    for (const a of chain) for (const el of a.children) {
      if (onChain.has(el) || isSlide.has(el) || el.hasAttribute('data-dp-chrome') || NOT_SLIDE.test(tagOf(el)) || /^deck-presenter-/.test(el.id)) continue;
      if (slides.some(s => el.contains(s))) continue;
      const name = (el.id || '') + ' ' + (el.getAttribute('class') || '');
      if (!CHROME.test(name) && tagOf(el) !== 'NAV') continue;
      const pos = w.getComputedStyle(el).position;
      if (pos !== 'fixed' && pos !== 'absolute' && pos !== 'sticky') continue;
      el.setAttribute('data-dp-chrome', audience && !PRESENTER_CHROME.test(name) ? 'deck' : ''); marked++;
    }
    if (marked && !doc.getElementById('deck-presenter-chrome')) {
      const s = doc.createElement('style'); s.id = 'deck-presenter-chrome';
      s.textContent = '[data-dp-chrome]:not([data-dp-chrome="deck"]),html[data-dp-reordered] [data-dp-chrome="deck"]{display:none!important}';
      (doc.head || doc.documentElement).appendChild(s);
    }
  } catch (e) {}
}
// The deck's own counter and progress bar on the audience screen count in the file's order: shown
// only while the running order is the file's, with no slide hidden.
function syncDeckChrome(doc) {
  try {
    const r = adaptHint && doc && doc.documentElement; if (!r) return;
    const off = S.order.some((v, k) => v !== k) || S.order.some(d => S.hidden[d]);
    if (r.hasAttribute('data-dp-reordered') !== off) r.toggleAttribute('data-dp-reordered', off);
  } catch (e) {}
}
// A slide's name for the strip: its own label, else its first heading.
function slideLabel(s, adapted) {
  const named = s.getAttribute('data-label') || (s.getAttribute('data-screen-label') || '').replace(/^\d+\s+/, '');
  if (named || !adapted) return named;
  const aria = (s.getAttribute('aria-label') || '').trim();
  if (aria) return aria;
  const h = [...s.querySelectorAll('h1, h2, h3')].find(x => !x.closest('aside, .notes, .speaker-notes') && x.textContent.trim());
  const t = h ? h.textContent.replace(/\s+/g, ' ').trim() : '';
  return t.length > 60 ? t.slice(0, 59).trimEnd() + '…' : t;
}

/* ── Opening a deck ─────────────────────────────────────────────────────────────────────── */
function browse() {
  // Opening another deck reloads the audience screen, so ask first while it is showing.
  if (audienceOpen() && S.loaded) {
    confirmSheet({ title: 'Replace the deck on the audience screen?', body: 'The audience window will show the new deck from its first slide.',
      ok: 'Choose deck…', cancel: 'Keep presenting', onOk: browseNow });
    return;
  }
  browseNow();
}
function browseNow() {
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
function openText(name, src, id, outer, resume) {
  if (blobUrl) { const old = blobUrl; setTimeout(() => URL.revokeObjectURL(old), 60000); }
  let page = src;
  // A deck carried inside a presenter bundle is served from a blob: URL, which has no folder.
  // Point its relative images and videos at the folder the bundle sits in. Saving is unaffected:
  // it rewrites the bundle file itself.
  if (outer && outer.url && !/<base[\s>]/i.test(src)) {
    let base = ''; try { base = new URL('.', outer.url).href; } catch (e) {}
    if (base) {
      // With a <base>, history.replaceState('#3') would resolve to another URL and throw, so
      // fragment-only URLs keep resolving against the page itself.
      const tag = '<base href="' + base.replace(/"/g, '&quot;') + '"><script>(function(){var u=location.href.split("#")[0];' +
        '["replaceState","pushState"].forEach(function(k){var f=history[k];history[k]=function(s,t,x){' +
        'if(typeof x==="string"&&x.charAt(0)==="#")x=u+x;return f.call(history,s,t,x);};});})();<\/script>';
      const m = /<head\b[^>]*>/i.exec(src);
      page = m ? src.slice(0, m.index + m[0].length) + tag + src.slice(m.index + m[0].length) : tag + src;
    }
  }
  blobUrl = URL.createObjectURL(new Blob([page], { type: 'text/html' }));
  openDeck({ url: blobUrl, name, id: id || name, text: outer ? null : src, outer, folder: deck && deck.folder, path: deck && deck.path,
    title: deck && deck.title, resume });
}

function navigate(fr, url, t) {
  fr.__gen = 0;
  fr.onload = () => { if (t === token) { fr.__gen = t; fr.__at = Date.now(); } };
  fr.src = url;
}

let slowTimer = 0;
function openDeck(d) {
  const t = ++token;
  if (S.editing) {
    // Saving in place reloads the deck, as does opening another: leave Edit mode properly first.
    try { commitAll(); } catch (e) {}
    E.notes.contentEditable = 'false'; E.notes.spellcheck = false;
    if (document.activeElement === E.notes) E.notes.blur();
    S.editing = false;
  }
  // The same deck coming back right after an in-place save (or a crash) keeps its place.
  let resume = d.resume || null;
  if (!resume && resumeNext && resumeNext.id === (d.id || d.name || d.url) && Date.now() - resumeNext.at < 20000) resume = resumeNext;
  if (!d.outer) resumeNext = null;
  if (!d.outer) lastOpen = d;
  deck = { url: d.url, name: d.name || 'Deck.html', id: d.id || d.name || d.url, outer: d.outer || null,
    folder: d.folder || null, path: d.path || '', title: d.title || (deck && d.outer && deck.title) || '', resume };
  html = typeof d.text === 'string' ? d.text : null;
  secs = null; edits = {}; orig = {}; thumbNodes = {}; thumbVer = {}; thumbSheet = null; thumbCSS = ''; thumbLinks = [];
  adaptHint = null; adaptLearned = null;
  if (liveNotes) clearTimeout(liveNotes.timer);
  noteSrc = []; noteHome = []; scriptNotes = null; liveNotes = null;
  hist = []; fut = []; postUndo();
  if (drag) cancelDrag();
  E.strip.textContent = ''; stripSig = ''; thumbEls.clear(); lastOrderSig = '';
  lastNotesFor = -1; imgRetries = 0;
  closeThumbMenu();
  const patch = { loaded: false, loading: true, reloading: !!resume, slow: 0, error: '', errorRetry: false, fileName: deck.name,
    editing: false, mode: 'stage', slides: [], order: [], hidden: {}, i: 0, edited: 0, canSave: false, picker: null,
    folder: deck.folder, revertMenu: false };
  if (!resume) patch.black = false;
  set(patch);
  postDirty(false);
  clearInterval(slowTimer);
  const t0 = Date.now();
  slowTimer = setInterval(() => {
    if (t !== token || !S.loading) { clearInterval(slowTimer); return; }
    const s = Math.round((Date.now() - t0) / 1000);
    if (s >= 5) set({ slow: s });
  }, 1000);
  navigate(E.cur, deck.url, t);
  navigate(E.nxt, deck.url, t);
  waitStage(E.cur, t, true).then(st => {
    if (t !== token) return;
    if (st && st.embedded) {
      // A presenter bundle: present the deck inside it; saving writes back into the bundle file.
      openText(deck.name, st.embedded.html, deck.id, { url: deck.url, name: deck.name }, resume);
      return;
    }
    if (st === 'mirror') { startMirror(t); return; }
    if (!st) {
      set({ loading: false, reloading: false, error: 'This deck did not finish loading within 40 seconds.', errorRetry: true });
      post({ cmd: 'loaded', error: true }); return;
    }
    startStage(t, st);
  });
}
// Cancel a slow open: back to the welcome card.
function cancelOpen() {
  token++; clearInterval(slowTimer);
  try { E.cur.src = 'about:blank'; E.nxt.src = 'about:blank'; } catch (e) {}
  deck = null; html = null;
  set({ loading: false, reloading: false, loaded: false, error: '', slow: 0, fileName: '' });
}

// Waits for a frame to show the deck stage. With detect on, also recognises a presenter bundle
// that carries the real deck inside it, and pages without recognisable slides (the basic view).
// Any other deck whose slides can be found is adapted (see "Deck adapter").
function waitStage(fr, t, detect) {
  const t0 = Date.now();
  return new Promise(res => {
    const poll = () => {
      if (t !== token) { res(null); return; }
      if (fr.__gen === t) {
        const doc = docOf(fr), ds = deckStageIn(doc);
        if (stageReady(ds)) { ds.setAttribute('no-rail', ''); presenting(doc); res(ds); return; }
        if (detect && doc) {
          let emb = null; try { emb = doc.defaultView.__EMBEDDED_DECK__; } catch (e) {}
          if (emb && typeof emb.html === 'string' && emb.html) { res({ embedded: emb }); return; }
        }
        if (doc && !ds) {
          const ad = adaptDeck(doc);
          if (stageReady(ad)) { presenting(doc); res(ad); return; }
        }
        if (detect && doc && !ds && doc.readyState === 'complete') {
          // No slides found yet. Known slide frameworks get 4 s to start; a page with no sign of
          // a deck stage (and no Claude bundle still unpacking) 1.5 s, which also covers decks
          // that build their slides from a script; anything else 6 s.
          let known = false, maybe = true;
          try {
            const w = doc.defaultView;
            known = !!(w.Reveal || w.remark || w.impress || doc.querySelector('.marpit, svg[data-marpit-svg], .reveal .slides, .remark-slides-area, #impress, .shower'));
            maybe = !!(doc.querySelector('deck-stage, x-import, script[type="__bundler/template"]') || (w.customElements && w.customElements.get('deck-stage')));
          } catch (e) {}
          if (Date.now() - fr.__at > (known ? 4000 : maybe ? 6000 : 1500)) { res('mirror'); return; }
        }
      }
      if (Date.now() - t0 > 40000) { res(null); return; }
      setTimeout(poll, 120);
    };
    poll();
  });
}

// Notes come from data-speaker-notes on each slide, else the deck's #speaker-notes JSON array,
// else an <aside class="notes"> inside the slide. An adapted deck also has data-notes, .notes
// inside the slide, Marp's notes and reveal.js's own notes. Then, for a slide still without
// notes: other notes attributes and elements on the slide (a hidden <aside>, say), and notes the
// deck keeps in its script (see "Notes kept elsewhere" below). noteSrc records where each came from.
let noteSrc = [];        // per slide in file order: where its notes came from ('' for none)
let noteHome = [];       // per slide: where the deck itself keeps its notes, for saving edits there too
let scriptNotes = null;  // the list, records or map in the deck's script that notes came from
let liveNotes = null;    // a deck that only shows notes in its own panel: what has been read from it
function notesFor(doc, ss, st) {
  let json = null;
  try {
    const tag = doc.getElementById('speaker-notes');
    if (tag) { const p = JSON.parse(tag.textContent || '[]'); if (Array.isArray(p)) json = p; }
  } catch (e) {}
  const sh = st && st.__dpAdapter ? st.__dpShim : null;
  const src = ss.map(() => ''), home = ss.map(() => '');
  // The deck's own notes for a slide, wherever it keeps them on the slide.
  const own = (s, i) => {
    const n = s.querySelector(':scope > aside.notes, :scope > .speaker-notes');
    if (n) return { t: n.textContent.trim(), src: 'aside.notes' };
    if (sh) {
      const dn = s.getAttribute('data-notes');
      if (dn !== null) return { t: dn.trim(), src: 'data-notes' };
      const m = s.querySelector(':scope > .notes:not(template), aside.notes');
      if (m) return { t: m.textContent.trim(), src: 'notes-el' };
      try { if (sh.prof && sh.prof.notes) { const t = String(sh.prof.notes(sh.w, s, i, doc) || '').trim(); if (t) return { t, src: 'deck' }; } } catch (e) {}
    }
    const o = slideOwnNotes(s);
    return o && o.t ? o : null;
  };
  const out = ss.map((s, i) => {
    const h = own(s, i);
    if (h) home[i] = h.src;
    const a = s.getAttribute('data-speaker-notes');
    if (a !== null) { src[i] = 'attr'; return a; }
    if (json && typeof json[i] === 'string') { src[i] = 'json'; return json[i]; }
    if (h) { src[i] = h.src; return h.t; }
    return '';
  });
  // Notes in the deck's script fill the slides that have no notes of any kind. An adapted deck's
  // script is read even when every slide has notes, so an edited note is saved into it too.
  scriptNotes = null;
  if (out.some((t, i) => !t && !src[i]) || (sh && src.some(x => x === 'attr'))) {
    const found = notesInScripts(doc, ss);
    if (found) {
      scriptNotes = found;
      fillFromScript(found, ss, out, src, home);
    }
  }
  noteSrc = src; noteHome = home;
  // An adapted deck with no notes to read anywhere (beyond notes saved on its slides by Deck
  // Presenter), but a notes panel of its own that its script fills as each slide comes up: the
  // notes are read from that panel as the views reach each slide.
  liveNotes = null;
  if (sh && !scriptNotes && out.some(t => !t) && out.every((t, i) => !t || src[i] === 'attr') && findNotesPanel(doc, st))
    liveNotes = { seen: new Map(), from: new Set(), tried: new Set(), last: new Map(), timer: 0, retry: 0 };
  return out;
}

// Slides without notes of any kind take theirs from the script. Slide records whose "note" is text
// already on the slide (a caption, say) aren't speaker notes.
function fillFromScript(found, ss, out, src, home) {
  const onSlide = i => { const x = found.texts[i].replace(/\s+/g, ' ').trim(); return x.length > 3 && (ss[i].textContent || '').replace(/\s+/g, ' ').includes(x); };
  let n = 0;
  out.forEach((t, i) => {
    if (found.kind === 'list' && !home[i]) home[i] = 'script';
    if (t || src[i] || !found.texts[i] || (found.kind === 'records' && onSlide(i))) return;
    out[i] = found.texts[i]; src[i] = 'script'; if (!home[i]) home[i] = 'script'; n++;
  });
  return n;
}
// Notes a script sets a little after the page loads: looked for again, twice.
function laterScriptNotes(t) {
  [1500, 4000].forEach(ms => setTimeout(() => {
    if (t !== token || scriptNotes || !S.loaded || S.mode !== 'stage') return;
    const doc = docOf(E.cur), ss = secsOf(doc);
    if (!ss.length || ss.length !== S.slides.length) return;
    const found = notesInScripts(doc, ss);
    if (!found) return;
    scriptNotes = found;
    const out = S.slides.map((sl, d) => (edits[d] && edits[d].notes) ? edits[d].notes.h : sl.notes || '');
    if (!fillFromScript(found, ss, out, noteSrc, noteHome)) return;
    set({ slides: S.slides.map((sl, d) => out[d] === (sl.notes || '') ? sl : Object.assign({}, sl, { notes: out[d] })) });
  }, ms));
}

/* ── Notes kept elsewhere ───────────────────────────────────────────────────────────────────
   Decks that don't put notes on their slides keep them:
   - on the slide in another form: data-note, data-presenter-notes, a <template class="notes">,
     a <script type="text/notes">, an element such as .presenter-notes, or an <aside> the deck
     hides (it shows it in its own notes panel);
   - in their script, matched to slides by position (NOTES = ['…', …]), as slide records with a
     notes field (SLIDES = [{ title, notes }, …]), or as a map keyed by slide id or number. The
     list may be a page variable, inside a closure, or in a JSON block; it is read from the page
     when it can be, else from the script's text, without running any of it;
   - only in their own notes panel, filled by their script as each slide comes up (see liveNotes). */
const NOTES_NAME = /^(?:speaker|presenter|slide|slides|talk|deck|page|script|my|all|the)?[_$]?notes?(?:[_$]?(?:html|text|list|data|array|by[_]?slide))?$/i;
const NOTES_FIELD = /^(?:speaker|presenter)?[_]?notes?(?:[_]?(?:html|text|md|markdown))?$/i;
const RECORDS_NAME = /^(?:slides?|deck|pages?|scenes?|steps?|data|content|outline|talk)(?:[_]?(?:data|list|info|meta|spec))?$/i;
const NOTE_ATTRS = ['data-note', 'data-speaker-note', 'data-presenter-notes', 'data-notes'];
const NOTE_ELS = ':scope > .presenter-notes, :scope > .slide-notes, :scope > .speaker-note, :scope > .speakernotes, ' +
  ':scope > template.notes, :scope > template[data-notes], :scope > script[type="text/notes"], :scope > script[type="text/speaker-notes"], ' +
  ':scope > script[type="text/x-notes"], :scope > script[type="text/x-speaker-notes"]';
const HTMLISH = /<\/?(?:p|br|div|span|ul|ol|li|em|strong|b|i|a|h[1-6]|blockquote|code|small|mark|q|cite|sup|sub)\b[^>]*>/i;
const NO_NOTES = /^[\s(\[{*_~\u2013\u2014-]*(?:this slide has )?no (?:speaker |presenter )?notes?\b|^no notes for this slide\b|^there are no (?:speaker )?notes\b/i;

// Notes as the panel shows them: plain text, a blank line between paragraphs, list items on lines.
function noteText(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(noteText).filter(Boolean).join('\n\n');
  if (typeof v === 'number') return String(v);
  if (typeof v !== 'string') return '';
  if (HTMLISH.test(v)) return htmlToNotes(v);
  // Plain text with entities (&amp;, say): decoded, line breaks kept.
  if (/&(?:[a-z]+|#\d+|#x[0-9a-f]+);/i.test(v)) { const ta = document.createElement('textarea'); ta.innerHTML = v; return ta.value.trim(); }
  return v.trim();
}
function htmlToNotes(h) {
  let body;
  try { body = new DOMParser().parseFromString('<!DOCTYPE html><body>' + h, 'text/html').body; } catch (e) { return String(h).trim(); }
  let out = '';
  const BLOCK = /^(?:P|DIV|UL|OL|H[1-6]|BLOCKQUOTE|SECTION|ARTICLE|PRE|DL|FIGURE|HEADER|FOOTER|TABLE)$/;
  const LINE = /^(?:LI|DT|DD|TR|FIGCAPTION)$/;
  const walk = n => {
    for (const c of n.childNodes) {
      if (c.nodeType === 3) { out += c.nodeValue.replace(/\s+/g, ' '); continue; }
      if (c.nodeType !== 1) continue;
      const t = c.tagName;
      if (t === 'BR') { out += '\n'; continue; }
      if (/^(?:SCRIPT|STYLE|TEMPLATE|NOSCRIPT)$/.test(t)) continue;
      const block = BLOCK.test(t), line = LINE.test(t);
      if (block) out += '\n\n'; else if (line) out += '\n';
      if (t === 'LI') out += '• ';
      walk(c);
      if (block) out += '\n\n';
    }
  };
  walk(body);
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
// A slide's notes in a form the first sources don't cover.
function slideOwnNotes(s) {
  for (const a of NOTE_ATTRS) { const v = s.getAttribute(a); if (v !== null && v.trim()) return { t: noteText(v), src: 'attr:' + a }; }
  let el = null; try { el = s.querySelector(NOTE_ELS); } catch (e) {}
  if (el) return { t: noteText(el.tagName === 'SCRIPT' ? el.textContent : el.innerHTML), src: 'el' };
  // An <aside> straight inside the slide that the deck keeps hidden is its notes.
  const w = s.ownerDocument && s.ownerDocument.defaultView;
  const as = [...s.children].filter(c => c.tagName === 'ASIDE' && (c.hidden || (w && w.getComputedStyle(c).display === 'none' && !narrowOnly(c))));
  if (as.length === 1) return { t: noteText(as[0].innerHTML), src: 'aside' };
  return null;
}
// Hidden only by a rule inside a width media query (a sidebar a narrow view folds away): not notes.
function narrowOnly(el) {
  let any = false, plain = false;
  const walk = (list, media) => {
    for (const r of list) {
      if (r.cssRules && r.media) walk(r.cssRules, media || /width/.test(r.media.mediaText));
      else if (r.selectorText && /none/.test(r.style.display)) {
        let ok = false; try { ok = el.matches(r.selectorText); } catch (e) {}
        if (ok) { any = true; if (!media) plain = true; }
      }
    }
  };
  for (const sh of el.ownerDocument.styleSheets) { let rules; try { rules = sh.cssRules; } catch (e) { continue; } walk(rules, false); }
  return any && !plain && el.style.display !== 'none';
}

// Reads a JavaScript literal (array, object, string, number, true, false, null, strings joined
// with +, comments) from src at i0 without running anything; anything else (a call, a variable,
// a template with ${…}, a method) is refused. Returns { v, end, items }, items being the
// [start, end) of each element of the outer array, or null.
function readLiteral(src, i0) {
  const n = src.length;
  let i = i0;
  const items = [];
  const fail = () => { throw new Error('not a literal'); };
  const ws = () => {
    for (;;) {
      const c = src.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 0xA0 || c === 0xFEFF || c === 0x2028 || c === 0x2029 || c === 11 || c === 12) { i++; continue; }
      if (c === 47 && src.charCodeAt(i + 1) === 47) { const j = src.indexOf('\n', i); i = j < 0 ? n : j; continue; }
      if (c === 47 && src.charCodeAt(i + 1) === 42) { const j = src.indexOf('*/', i + 2); if (j < 0) fail(); i = j + 2; continue; }
      return;
    }
  };
  const str = () => {
    const q = src.charCodeAt(i++);
    let out = '', from = i;
    for (;;) {
      if (i >= n) fail();
      const c = src.charCodeAt(i);
      if (c === q) { out += src.slice(from, i); i++; return out; }
      if (c === 92) {
        out += src.slice(from, i);
        const e = src[i + 1]; i += 2;
        if (e === 'n') out += '\n'; else if (e === 't') out += '\t'; else if (e === 'r') out += '\r';
        else if (e === 'b') out += '\b'; else if (e === 'f') out += '\f'; else if (e === 'v') out += '\v';
        else if (e === '0' && !/[0-9]/.test(src[i] || '')) out += '\0';
        else if (e === 'x') { const h = src.substr(i, 2); if (!/^[0-9a-f]{2}$/i.test(h)) fail(); out += String.fromCharCode(parseInt(h, 16)); i += 2; }
        else if (e === 'u') {
          if (src[i] === '{') { const j = src.indexOf('}', i); const h = src.slice(i + 1, j); if (j < 0 || !/^[0-9a-f]{1,6}$/i.test(h)) fail(); out += String.fromCodePoint(parseInt(h, 16)); i = j + 1; }
          else { const h = src.substr(i, 4); if (!/^[0-9a-f]{4}$/i.test(h)) fail(); out += String.fromCharCode(parseInt(h, 16)); i += 4; }
        }
        else if (e === '\r') { if (src[i] === '\n') i++; }
        else if (e === '\n' || e === '\u2028' || e === '\u2029') { /* a line continuation */ }
        else if (e === undefined) fail();
        else out += e;
        from = i; continue;
      }
      if (q === 96 && c === 36 && src.charCodeAt(i + 1) === 123) fail();
      if (q !== 96 && (c === 10 || c === 13)) fail();
      i++;
    }
  };
  const num = () => {
    const m = /^[-+]?(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][-+]?\d+)?)/.exec(src.slice(i, i + 64));
    if (!m) fail(); i += m[0].length; return Number(m[0].replace(/_/g, ''));
  };
  const ident = () => { const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(i, i + 256)); if (!m) fail(); i += m[0].length; return m[0]; };
  const put = (o, k, v) => Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  const value = depth => {
    if (depth > 24) fail();
    ws();
    const c = src[i];
    let v;
    if (c === '[') {
      i++; v = [];
      for (;;) {
        ws();
        if (src[i] === ']') { i++; break; }
        if (src[i] === ',') { i++; v.push(undefined); if (depth === 0) items.push(null); continue; }
        const s0 = i; v.push(value(depth + 1)); if (depth === 0) items.push([s0, i]);
        ws();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === ']') { i++; break; }
        fail();
      }
    } else if (c === '{') {
      i++; v = {};
      for (;;) {
        ws();
        if (src[i] === '}') { i++; break; }
        const ch = src[i];
        const k = ch === '"' || ch === "'" ? str() : /[0-9]/.test(ch) ? String(num()) : ident();
        ws(); if (src[i] !== ':') fail(); i++;
        put(v, k, value(depth + 1));
        ws();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === '}') { i++; break; }
        fail();
      }
    } else if (c === '"' || c === "'" || c === '`') v = str();
    else if (c !== undefined && /[-+.0-9]/.test(c)) v = num();
    else { const w = ident(); if (w === 'null') v = null; else if (w === 'true') v = true; else if (w === 'false') v = false; else if (w === 'undefined') v = undefined; else fail(); }
    // Strings joined with +.
    for (;;) {
      const save = i; ws();
      if (src[i] === '+' && src[i + 1] !== '+' && src[i + 1] !== '=') {
        i++; const w = value(depth);
        if (typeof v !== 'string' && typeof w !== 'string') fail();
        v = String(v) + String(w); continue;
      }
      i = save; break;
    }
    return v;
  };
  try {
    const v = value(0);
    const end = i;
    ws();
    // Used in an expression (NOTES = [...].map(...), say): not the list as written.
    if (i < n && /[.(\[?*\/%&|^<>=!+\-`]/.test(src[i])) return null;
    return { v, end, items };
  } catch (e) { return null; }
}
// The lists, records and maps a script assigns to a name that may hold notes.
function notesCandidates(text) {
  const out = [];
  if (!text || text.length > 12e6) return out;
  // A name starts after a character that can't be part of it, so a long run of letters is passed
  // over once, not tried from every position.
  const re = /(?:(?:^|[^\w$])([A-Za-z_$][\w$]*)|"([\w$-]+)"|'([\w$-]+)')\s*[:=]\s*(?:Object\.freeze\(\s*)?(?=[\[{])/g;
  let m, named = 0, others = 0;
  while ((m = re.exec(text)) && named < 60 && others < 400) {
    const name = m[1] || m[2] || m[3];
    const isNotes = NOTES_NAME.test(name);
    if (!isNotes && !RECORDS_NAME.test(name)) continue;
    const lit = readLiteral(text, re.lastIndex);
    if (!lit) continue;
    // Chart data and other lists of numbers: passed over, not counted.
    if (Array.isArray(lit.v) && lit.v.length && lit.v.every(x => typeof x === 'number')) { re.lastIndex = lit.end; continue; }
    if (isNotes) named++; else others++;
    out.push({ name, at: m.index + (m[1] ? m[0].indexOf(m[1]) : 0), start: re.lastIndex, end: lit.end, v: lit.v, items: lit.items });
    re.lastIndex = lit.end;
  }
  if (out.length < 2) return out;
  // A list in a comment or inside a string (an old copy, say) gives way to a real one of that name.
  const gaps = codeGaps(text);
  const inGap = k => { let lo = 0, hi = gaps.length - 1; while (lo <= hi) { const md = (lo + hi) >> 1; if (gaps[md][1] <= k) lo = md + 1; else if (gaps[md][0] > k) hi = md - 1; else return true; } return false; };
  const code = out.filter(c => !inGap(c.at));
  return out.filter(c => !inGap(c.at) || !code.some(x => x.name === c.name));
}
// The comments, strings and regular expressions in a script, as [start, end) ranges.
function codeGaps(t) {
  const r = [], n = t.length;
  let i = 0, prev = '';
  while (i < n) {
    const c = t[i];
    if (c === '/' && t[i + 1] === '/') { const j = t.indexOf('\n', i), e = j < 0 ? n : j; r.push([i, e]); i = e; continue; }
    if (c === '/' && t[i + 1] === '*') { const j = t.indexOf('*/', i + 2), e = j < 0 ? n : j + 2; r.push([i, e]); i = e; continue; }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && t[j] !== c) { if (t[j] === '\\') j++; else if (c !== '`' && t[j] === '\n') break; j++; }
      r.push([i, j]); i = j + 1; prev = c; continue;
    }
    if (c === '/' && (!prev || /[(,=:\[!&|?{};]/.test(prev))) {
      let j = i + 1, k = false;
      while (j < n && t[j] !== '\n') { const d = t[j]; if (d === '\\') j++; else if (d === '[') k = true; else if (d === ']') k = false; else if (d === '/' && !k) break; j++; }
      r.push([i, j]); i = j + 1; prev = '/'; continue;
    }
    if (c > ' ') prev = c;
    i++;
  }
  return r;
}
// Notes for each slide from a value found in a script, or null.
function notesFromValue(name, v, ss, depth) {
  const N = ss.length;
  if (Array.isArray(v)) {
    if (v.length !== N) return null;
    if (NOTES_NAME.test(name) && v.every(x => x == null || typeof x === 'string' || typeof x === 'number' || (Array.isArray(x) && x.every(y => typeof y === 'string'))))
      return { kind: 'list', texts: v.map(noteText) };
    const objs = v.filter(x => x && typeof x === 'object' && !Array.isArray(x));
    if (objs.length * 2 >= N) {
      const count = {};
      objs.forEach(o => Object.keys(o).forEach(k => { if (NOTES_FIELD.test(k) && (typeof o[k] === 'string' || Array.isArray(o[k]))) count[k] = (count[k] || 0) + 1; }));
      const field = Object.keys(count).sort((a, b) => count[b] - count[a])[0];
      if (field) return { kind: 'records', field, texts: v.map(x => x && typeof x === 'object' ? noteText(x[field]) : '') };
    }
    return null;
  }
  if (!v || typeof v !== 'object') return null;
  if (NOTES_NAME.test(name)) { const r = notesByKey(v, ss, name); if (r) return r; }
  if (depth < 3) {
    for (const k of Object.keys(v)) {
      if (!NOTES_NAME.test(k) && !RECORDS_NAME.test(k) && !(v[k] && typeof v[k] === 'object' && !Array.isArray(v[k]))) continue;
      let r = null; try { r = notesFromValue(k, v[k], ss, depth + 1); } catch (e) {}
      if (r) { r.path = [k].concat(r.path || []); return r; }
    }
  }
  return null;
}
// A map of notes keyed by slide id (or data-id, data-slide, data-name), or by slide number.
let keyText = '';  // the script being read, for notesByKey
function notesByKey(o, ss, name) {
  const keys = Object.keys(o).filter(k => o[k] == null || typeof o[k] === 'string' || Array.isArray(o[k]));
  if (!keys.length) return null;
  const at = new Map();
  ss.forEach((s, i) => ['id', 'data-id', 'data-slide', 'data-name', 'data-key'].forEach(a => { const x = s.getAttribute(a); if (x && !at.has(x)) at.set(x, i); }));
  const hit = keys.filter(k => at.has(k));
  if (hit.length && hit.length * 2 >= keys.length) {
    const texts = ss.map(() => '');
    hit.forEach(k => { texts[at.get(k)] = noteText(o[k]); });
    return { kind: 'map', texts };
  }
  // By number: 0, 1, 2… or 1, 2, 3…, or slide-1, slide2, s3 (counted from 1).
  const numOf = k => /^\d+$/.test(k) ? { n: +k, word: false } : (/^(?:slide|s|page|p)[-_]?(\d+)$/i.exec(k) || [])[1] !== undefined ? { n: +/(\d+)$/.exec(k)[1], word: true } : null;
  const nums = keys.map(numOf);
  if (nums.every(Boolean)) {
    const words = nums.some(x => x.word), vals = nums.map(x => x.n);
    // Counted from 0 when there's a 0, from 1 when the numbers reach the slide count; otherwise
    // as the script reads the map (notes[i + 1] means from 1).
    let base = 1;
    if (!words && vals.includes(0)) base = 0;
    else if (!words && Math.max(...vals) < ss.length) base = keyText && name && new RegExp('\\b' + name.replace(/[$]/g, '\\$') + '\\s*\\[\\s*[\\w$.]+\\s*\\+\\s*1\\s*\\]').test(keyText) ? 1 : 0;
    if (Math.min(...vals) < base || Math.max(...vals) - base >= ss.length) return null;
    const texts = ss.map(() => '');
    keys.forEach((k, j) => { texts[vals[j] - base] = noteText(o[k]); });
    return { kind: 'numbered', texts };
  }
  return null;
}
// The best notes a deck's scripts hold for its slides: from the running page where the name is
// reachable (a computed list is right there), else from the script's text; JSON blocks too.
function notesInScripts(doc, ss) {
  const win = doc.defaultView;
  let best = null;
  const consider = (r, meta) => {
    if (!r) return;
    const filled = r.texts.filter(Boolean).length;
    if (!filled) return;
    const score = filled + (r.kind === 'list' || r.kind === 'map' ? 0.5 : 0);
    if (!best || score >= best.score) best = Object.assign(r, meta, { score });
  };
  const live = name => {
    if (!win || !/^[A-Za-z_$][\w$]*$/.test(name)) return undefined;
    try { if (Object.prototype.hasOwnProperty.call(win, name)) return win[name]; } catch (e) {}
    try { return win.Function('try{return typeof ' + name + '!=="undefined"?' + name + ':void 0}catch(e){}')(); } catch (e) { return undefined; }
  };
  const tried = new Set();
  let scripts = [];
  try { scripts = [...doc.querySelectorAll('script:not([src])')]; } catch (e) {}
  for (const sc of scripts) {
    const type = (sc.getAttribute('type') || '').toLowerCase().trim();
    const text = sc.textContent || '';
    if (/json/.test(type) && !/ld\+json/.test(type)) {
      if (sc.id === 'speaker-notes') continue;
      let v; try { v = JSON.parse(text); } catch (e) { continue; }
      const name = (sc.id || '').replace(/-/g, '_');
      consider(notesFromValue(name, v, ss, 0) || (v && typeof v === 'object' && !Array.isArray(v) ? notesFromValue('', v, ss, 0) : null), { from: 'json', name, id: sc.id || '' });
      continue;
    }
    if (type && !/^(?:text\/javascript|application\/javascript|module|text\/babel|text\/jsx)$/.test(type)) continue;
    keyText = text;
    for (const c of notesCandidates(text)) {
      let r = null;
      if (!tried.has(c.name)) {
        tried.add(c.name);
        const lv = live(c.name);
        if (lv !== undefined) { try { r = notesFromValue(c.name, lv, ss, 0); } catch (e) {} if (r) r.from = 'page'; }
      }
      if (!r) { r = notesFromValue(c.name, c.v, ss, 0); if (r) r.from = 'script'; }
      consider(r, { name: c.name, from: r && r.from });
    }
  }
  // A notes list the page sets on window some other way.
  try {
    for (const k of Object.keys(win || {})) {
      if (tried.has(k) || !NOTES_NAME.test(k)) continue;
      let r = null; try { r = notesFromValue(k, win[k], ss, 0); } catch (e) {}
      consider(r, { name: k, from: 'page' });
    }
  } catch (e) {}
  return best;
}

// The deck's own notes panel: an element outside the slides named for notes (#notes, #pv-notes,
// .speaker-notes, .notes-panel…), which its script fills as each slide comes up.
const PANEL_TOKEN = /^(?!(?:foot|end|side|sticky|post|margin)[-_]?notes?$)(?:[a-z]{1,4}[-_])?(?:speaker[-_]?|presenter[-_]?)?notes?(?:[-_](?:panel|box|pane|area|view|text|body|content|overlay|drawer))?$/i;
function findNotesPanel(doc, st) {
  if (!doc) return null;
  if (doc.__dpNotesPanel !== undefined) return doc.__dpNotesPanel;
  let found = null;
  try {
    const ss = slidesOf(st);
    for (const el of doc.querySelectorAll('[id], [class]')) {
      if (/^(?:BUTTON|A|SCRIPT|STYLE|TEMPLATE|INPUT|TEXTAREA|LABEL|SVG|svg|LINK|META)$/.test(el.tagName)) continue;
      const toks = [el.id].concat(typeof el.className === 'string' ? el.className.split(/\s+/) : []).filter(Boolean);
      if (!toks.some(t => PANEL_TOKEN.test(t))) continue;
      if (el.closest('button,a,nav,[role=button],[role=link],[onclick]')) continue;
      if (el === st || (st && el.contains(st))) continue;
      if (ss.some(s => s.contains(el) || el.contains(s))) continue;
      found = el; break;
    }
  } catch (e) {}
  doc.__dpNotesPanel = found;
  return found;
}
// Reads the deck's notes panel in the current and next views, for the slide each shows. A text
// that comes up on two different slides is the deck's "no notes" line, not notes; so is a text with
// no letters or digits. Text a view's panel still shows from the slide it was on before is passed
// over until the deck changes it (looked at again for a few seconds).
function scheduleHarvest(ms) {
  if (!liveNotes) return;
  clearTimeout(liveNotes.timer);
  liveNotes.timer = setTimeout(harvestNotes, ms || 160);
}
function panelReading(fr) {
  const doc = docOf(fr), st = doc && stageOf(doc), p = st && findNotesPanel(doc, st);
  if (!p || typeof st.index !== 'number') return null;
  // The panel's own heading, label or close button aren't notes.
  const pc = p.cloneNode(true);
  pc.querySelectorAll('h1,h2,h3,h4,h5,h6,header,button,[role=button],label,legend').forEach(x => x.remove());
  return { d: st.index, t: noteText(pc.innerHTML).replace(/^(?:speaker |presenter )?notes?\s*:\s*/i, '') };
}
// One reading of slide d's notes, t. Returns the slides with any change made, or null.
function takeReading(d, t, slides) {
  const L = liveNotes;
  if (!L || d < 0 || d >= S.slides.length) return slides;
  L.tried.add(d);
  if (!t) return slides;
  const setNote = (x, v) => { slides = slides || S.slides.slice(); slides[x] = Object.assign({}, slides[x], { notes: v }); };
  const seen = L.seen.get(t) || new Set();
  seen.add(d); L.seen.set(t, seen);
  if (seen.size > 1 || NO_NOTES.test(t) || !/[\p{L}\p{N}]/u.test(t)) {
    for (const x of seen) if (L.from.has(x) && (slides || S.slides)[x].notes === t) { setNote(x, ''); L.from.delete(x); noteSrc[x] = ''; }
    return slides;
  }
  const sl = (slides || S.slides)[d];
  const typed = (edits[d] && edits[d].notes) || (orig[d] && 'notes' in orig[d]);
  // Notes saved on the slide (data-speaker-notes, even empty) are the slide's, whatever the panel says.
  if (!sl || typed || noteSrc[d] === 'attr' || (sl.notes && !L.from.has(d)) || sl.notes === t) return slides;
  setNote(d, t); L.from.add(d); noteSrc[d] = 'live';
  return slides;
}
function harvestNotes() {
  const L = liveNotes;
  if (!L || !S.loaded || S.mode !== 'stage' || L.reading) return;
  let slides = null, waiting = false;
  for (const [key, fr] of [['cur', E.cur], ['nxt', E.nxt]]) {
    const r = panelReading(fr);
    if (!r) continue;
    const last = L.last.get(key), stale = !!r.t && !!last && r.t === last.t && (last.d !== r.d || last.stale);
    L.last.set(key, { d: r.d, t: r.t, stale });
    if (stale) { waiting = true; continue; }
    slides = takeReading(r.d, r.t, slides);
  }
  if (slides) set({ slides });
  if (waiting && L.retry < 12) { L.retry++; scheduleHarvest(300); } else if (!waiting) L.retry = 0;
}
// Before a deck that shows notes only in its own panel is saved in a new order, every slide's notes
// are read: the next view steps through the slides not read yet, then goes back.
function liveUnread() {
  const L = liveNotes;
  return L ? S.slides.map((sl, d) => d).filter(d => !L.tried.has(d) && !(S.slides[d] || {}).notes) : [];
}
async function readAllLive() {
  const L = liveNotes, fr = E.nxt, x = stageOf(docOf(fr));
  if (!L || !x || !x.goTo) return;
  const wait = ms => new Promise(r => setTimeout(r, ms));
  L.reading = true;
  let slides = null, prev = (panelReading(fr) || {}).t;
  try {
    for (const d of liveUnread()) {
      x.goTo(d);
      let r = null;
      for (let k = 0; k < 4; k++) { await wait(k ? 250 : 200); r = panelReading(fr); if (r && r.d === d && r.t !== prev) break; }
      // Text unchanged from the slide before: the deck has nothing for this slide.
      const t = r && r.d === d && r.t !== prev ? r.t : '';
      slides = takeReading(d, t, slides);
      if (r) prev = r.t;
    }
  } finally {
    L.reading = false;
    const k = nextVisible(S.order, S.hidden, S.i);
    x.goTo(S.order[k >= 0 ? k : S.i]);
    L.last.delete('nxt');
  }
  if (slides) { S.slides = slides; set({ slides }); }
}

function startStage(t, st) {
  const doc = docOf(E.cur), ss = secsOf(doc);
  if (!ss.length) { set({ loading: false, error: 'No slides found in this file.' }); return; }
  secs = ss;
  // An adapted deck: the next view and the audience window find the same container, and saving
  // finds it in the file.
  const ad = st.__dpAdapter || null;
  adaptHint = ad; markupOpen = null;
  if (ad) { const z = ad.size || { w: 1920, h: 1080 }; dw = z.w; dh = z.h; }
  else { dw = +st.getAttribute('width') || 1920; dh = +st.getAttribute('height') || 1080; }
  E.app.style.setProperty('--deck-ar', (dw / dh).toFixed(4));
  setThumbVars();
  const notes = notesFor(doc, ss, st);
  if (!scriptNotes && notes.some((x, k) => !x && !noteSrc[k])) laterScriptNotes(t);
  const slides = ss.map((s, k) => {
    const named = slideLabel(s, !!ad);
    return { label: named || 'Slide ' + (k + 1), auto: !named, notes: notes[k], skip: s.hasAttribute('data-deck-skip') };
  });
  // Saved order, hidden slides and text edits are only reused for the same deck: same file, same slides in the same order.
  sig = slides.length + '|' + slides.map(s => s.label).join('␟');
  keys = { order: 'deck-presenter:order:' + deck.id, edits: 'deck-presenter:edits:' + deck.id, hidden: 'deck-presenter:hidden:' + deck.id };
  const order = restoreOrder(slides.length);
  fileHidden = slides.map((s, k) => s.skip ? k : -1).filter(k => k >= 0);
  const hidden = restoreHidden(slides.length);
  prepareThumbStyles(doc);
  healImages(doc);
  hookPrimary(E.cur, st);
  syncSkip(doc, hidden);
  const edited = restoreEdits(doc, slides);
  let first = Math.max(0, nextVisible(order, hidden, -1));
  // Back after an in-place save or a crash: the same place in the running order, the same timer.
  const rs = deck.resume;
  if (rs) {
    let p = typeof rs.deckIndex === 'number' && !rs.sameFile ? order.indexOf(rs.deckIndex) : -1;
    if (p < 0 && typeof rs.pos === 'number') p = rs.pos;
    if (p >= 0) first = Math.min(p, order.length - 1);
    const patch = {};
    if (typeof rs.elapsed === 'number') { patch.elapsed = rs.elapsed; timerBase(rs.elapsed); }
    if (typeof rs.running === 'boolean') patch.running = rs.running;
    set(patch);
  }
  set({ loaded: true, loading: false, reloading: false, slow: 0, i: first, slides, order, hidden, canSave: false,
    editing: false, edited, mode: 'stage' });
  lastNotesFor = order[first];
  st.goTo(order[first]);
  mediaSync('current');
  waitStage(E.nxt, t, false).then(n => {
    if (!n || t !== token) return;
    const nd = docOf(E.nxt);
    healImages(nd);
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
    const p = html && sourceParts(html), doc2 = p && parseInner(p.inner, slides.length);
    if (ad) { const m = doc2 && doc2.adapter ? openingMarked(doc2.slides, ad) : []; markupOpen = m.length === 1 ? doc2.slides.indexOf(m[0]) : -1; }
    set({ canSave: !!(doc2 && doc2.slides.length === slides.length) });
  });
  const scroll = rs && typeof rs.scroll === 'number' ? rs.scroll : null;
  requestAnimationFrame(() => { if (scroll !== null) { E.strip.scrollLeft = scroll; updateStripFades(); } else reveal(S.i, true); });
  if (rs && rs.audience && !audienceOpen()) setTimeout(() => { if (t === token && S.loaded) openAudience(); }, 300);
  warnOnline(doc);
  post({ cmd: 'loaded', slides: slides.length, mode: 'stage', name: deck.name, adapter: ad ? ad.kind : '' });
  postLive(true);
}

// Online video and remote scripts need the internet, and YouTube may refuse to play inside the
// app. Say so once, while there is time to fix it.
function warnOnline(doc) {
  try {
    const sel = 'iframe[src*="youtube.com/embed"], iframe[src*="youtube-nocookie.com"], iframe[src*="player.vimeo.com"], ' +
      'script[src^="http:"], script[src^="https:"], link[rel="stylesheet"][href^="http"]';
    const hits = doc.querySelectorAll(sel);
    if (!hits.length) return;
    const video = [...hits].some(n => n.tagName === 'IFRAME');
    toast(video ? 'This deck plays online video' : 'This deck loads files from the internet', {
      kind: 'warn', ms: 9000,
      sub: video ? 'It needs internet, and YouTube may not play inside Deck Presenter. A video file in the deck’s folder plays offline.'
        : 'Without a connection some slides may not look right.'
    });
  } catch (e) {}
}

/* ── Basic view ('mirror' mode): pages whose slides could not be found ───────────────────────
   Only the live page and key forwarding remain. reveal.js, Marp and other slide decks get the
   full presenter through the deck adapter. */
function startMirror(t) {
  set({ loaded: true, loading: false, reloading: false, slow: 0, mode: 'mirror', slides: [], order: [], hidden: {}, i: 0, canSave: false, edited: 0 });
  try {
    const cw = E.cur.contentWindow, cd = cw.document;
    cw.addEventListener('keydown', e => mirrorKey(e, 'current'), true);
    watchFieldFocus(cd);
    // Pages that keep their place in the URL stay in step even when the audience window was
    // opened or reopened part-way through.
    cw.addEventListener('hashchange', () => {
      try { if (audienceOpen() && aw.location.hash !== cw.location.hash) aw.location.hash = cw.location.hash; } catch (e) {}
    });
    // Media a deck creates later still plays its sound from one place only.
    cd.addEventListener('play', e => { if (audienceOpen() && e.target && 'muted' in e.target) e.target.muted = true; }, true);
    warnOnline(cd);
  } catch (e) {}
  if (audienceOpen()) reloadAudience(t);
  post({ cmd: 'loaded', slides: 0, mode: 'mirror', name: deck.name });
}

function mirrorKey(e, from) {
  if (forwarding || synthetic(e) || e.metaKey || e.ctrlKey || e.altKey) return;
  // Keys typed into a form field in the deck stay there; only a clicker is passed on.
  if (from !== 'presenter' && typingKey(e) && !clickerKey(e)) return;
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
    // Keys the deck adapter sends the deck to move it are the deck's own.
    if (synthetic(e)) return;
    // Esc mid-drag cancels the drag, even with a field or a text block focused in the slide.
    if (drag && e.key === 'Escape') { e.stopImmediatePropagation(); e.preventDefault(); cancelDrag(); return; }
    if (S.editing) {
      // The deck's own shortcuts never see keys while editing.
      e.stopImmediatePropagation();
      const a = doc.activeElement, block = a && a.closest && a.closest('[data-pe]');
      // Presentation clickers send Page Up / Page Down: they always move, even mid-edit.
      if (e.key === 'PageDown' || e.key === 'PageUp') { e.preventDefault(); commitAll(); advance(e.key === 'PageDown' ? 1 : -1); return; }
      if (block) {
        // Typing belongs to the text being edited. Return keeps it, Esc puts the text back.
        if (e.key === 'Escape') { e.preventDefault(); if (block.__pe) setHtml(block, block.__pe.base); block.blur(); }
        else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); block.blur(); }
        return;
      }
      if (e.key === 'Escape') { e.preventDefault(); setEditing(false); return; }
      if (presenterKey(e)) { e.preventDefault(); key(e); }
      return;
    }
    // A form field inside the slide (a calculator, a search box) keeps its typing; a clicker still moves.
    if (typingKey(e)) {
      if (clickerKey(e)) { e.stopImmediatePropagation(); e.preventDefault(); advance(e.key === 'PageDown' ? 1 : -1); }
      return;
    }
    if (viewKey(e, st)) return;
    if (presenterKey(e)) { e.stopImmediatePropagation(); e.preventDefault(); key(e); }
  }, true);
  watchFieldFocus(doc);
  hookPointer(doc);
  ['keyup', 'keypress', 'click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend'].forEach(t =>
    win.addEventListener(t, e => { if (S.editing && !synthetic(e)) e.stopImmediatePropagation(); }, true));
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
  if (e.__dp) return; // already handled once (a key forwarded from a deck view bubbles no further, but be safe)
  e.__dp = true;
  const k = e.key, typing = typingHere(e.target) && e.target !== E.notes ? true : (S.editing && e.target === E.notes);
  // Undo and redo for the running order (text being typed keeps its own undo).
  if (undoKey(e)) {
    if (typing || !S.loaded || S.mode !== 'stage') return;
    e.preventDefault(); if (e.shiftKey) redo(); else undo(); return;
  }
  // The browser build has no menu bar: a few of the app's shortcuts live here.
  if (!isNative && (e.metaKey || e.ctrlKey) && !e.altKey) {
    if (k === '/') { e.preventDefault(); set({ help: !S.help }); return; }
    if ((k === 's' || k === 'S') && S.loaded) { e.preventDefault(); saveDeck('save'); return; }
    if ((k === 'e' || k === 'E') && S.loaded) { e.preventDefault(); setEditing(!S.editing); return; }
  }
  if (S.confirm) { if (k === 'Escape') { e.preventDefault(); closeConfirm(false); } return; }
  if (thumbMenuOpen() && k === 'Escape') { e.preventDefault(); closeThumbMenu(); return; }
  if (S.revertMenu && k === 'Escape') { set({ revertMenu: false }); return; }
  if (S.targetMenu && k === 'Escape') { set({ targetMenu: false }); return; }
  if (S.picker) { pickerKey(e); return; }
  if (S.help && (k === 'Escape' || k === '?')) { e.preventDefault(); set({ help: false }); return; }
  if (drag && k === 'Escape') { e.preventDefault(); cancelDrag(); return; }
  if (!S.loaded) { recentKey(e); return; }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (S.editing && e.target === E.notes) {
    // Notes being typed: a clicker still moves; Esc puts the notes back as they were.
    if (k === 'PageDown' || k === 'PageUp') { e.preventDefault(); commitAll(); advance(k === 'PageDown' ? 1 : -1); return; }
    if (k === 'Escape') { e.preventDefault(); revertNotesField(); E.notes.blur(); }
    return;
  }
  if (typing) return;
  if (k === '?') { e.preventDefault(); set({ help: !S.help }); return; }
  if (k === 'Escape' && S.editing) { setEditing(false); return; }
  if (k === 'Escape' && S.jump) { set({ jump: '' }); return; }
  if (blackKey(e)) { if (audienceOpen()) { e.preventDefault(); toggleBlack(); } return; }
  if ((k === 'l' || k === 'L') && S.mode === 'stage') { e.preventDefault(); togglePointer(); return; }
  // Typing a slide number and Return jumps there.
  if (S.mode === 'stage' && /^[0-9]$/.test(k)) { e.preventDefault(); setJump(S.jump + k); return; }
  if (S.mode === 'stage' && k === 'Enter' && S.jump) { e.preventDefault(); jumpTo(+S.jump); return; }
  if (S.mode === 'stage' && k === 'Backspace' && S.jump) { e.preventDefault(); setJump(S.jump.slice(0, -1)); return; }
  if (S.mode === 'mirror') { if (navKey(e)) { e.preventDefault(); mirrorKey(e, 'presenter'); } return; }
  // ↑ / ↓ scroll the notes, three lines at a time.
  if (k === 'ArrowDown' || k === 'ArrowUp') { e.preventDefault(); scrollNotes(k === 'ArrowDown' ? 1 : -1); return; }
  if (e.shiftKey && (k === 'ArrowRight' || k === 'ArrowLeft')) { e.preventDefault(); moveAt(S.i, S.i + (k === 'ArrowRight' ? 1 : -1)); return; }
  if (['ArrowRight', 'PageDown', ' '].includes(k)) { e.preventDefault(); advance(1); }
  else if (['ArrowLeft', 'PageUp'].includes(k)) { e.preventDefault(); advance(-1); }
  else if (k === 'Home') { e.preventDefault(); edge(false); }
  else if (k === 'End') { e.preventDefault(); edge(true); }
}
// Three lines at a time, or a panel less one line for More; either way it lands on a whole line.
function scrollNotes(dir, page) {
  const n = E.notes, lh = notesLine();
  const rows = Math.max(1, Math.floor((n.clientHeight - NOTES_PAD) / lh));
  const by = (page ? Math.max(1, rows - 1) : 3) * lh;
  const to = clamp(Math.round((n.scrollTop + dir * by) / lh) * lh, 0, Math.max(0, n.scrollHeight - n.clientHeight));
  try { n.scrollTo({ top: to, behavior: reduced() ? 'auto' : 'smooth' }); } catch (e) { n.scrollTop = to; }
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
  // Notes being typed were just committed to the slide they belong to; the panel now follows.
  if (document.activeElement === E.notes) E.notes.__d = undefined;
  if (S.black) setBlack(false);
  const moved = n !== S.i;
  set({ i: n });
  const c = stageOf(docOf(E.cur)), x = stageOf(docOf(E.nxt)), k = nextVisible(o, h, n);
  // The current slide and the audience change instantly; only the preview dips and recovers.
  if (c && c.goTo) c.goTo(o[n]);
  if (x && x.goTo) { if (moved && S.nextScale > 0) animate(E.nxt, [{ opacity: .25 }, { opacity: 1 }], { duration: 200, easing: EASE_STD }); x.goTo(o[k >= 0 ? k : n]); }
  const a = stageOf(audDoc()); if (a && a.goTo) a.goTo(o[n]);
  if (S.editing) markSlide(o[n]);
  if (S.edited) reapplySoon();
  requestAnimationFrame(() => reveal(n));
  if (moved) {
    const vis = o.filter(d => !h[d]), at = vis.indexOf(o[n]), sl = S.slides[o[n]] || {};
    say(at >= 0 ? 'Slide ' + (at + 1) + ' of ' + vis.length + (sl.label ? ', ' + sl.label : '') : 'Hidden slide' + (sl.label ? ', ' + sl.label : ''));
  }
  postLive();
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
  if (n >= 1 && n <= vis.length) go(vis[n - 1]); else note('There is no slide ' + n + '.', 'warn');
}

// Keeps a thumbnail in view without sliding the strip on every step: nothing moves while the
// slide sits in the middle 70% of the strip.
function reveal(n, instant) {
  const strip = E.strip, el = strip.children[n];
  if (!el || !strip.clientWidth) return;
  const left = el.offsetLeft - strip.scrollLeft, w = strip.clientWidth, margin = w * 0.15;
  if (!instant && left >= margin && left + el.offsetWidth <= w - margin) return;
  const to = Math.max(0, el.offsetLeft - w / 2 + el.offsetWidth / 2);
  if (instant || reduced()) strip.scrollLeft = to;
  else { try { strip.scrollTo({ left: to, behavior: 'smooth' }); } catch (e) { strip.scrollLeft = to; } }
}
function updateStripFades() {
  const s = E.strip, max = s.scrollWidth - s.clientWidth;
  s.classList.toggle('fade-l', s.scrollLeft > 2);
  s.classList.toggle('fade-r', s.scrollLeft < max - 2);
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
  const active = !st ? null : st.__dpAdapter ? (slidesOf(st)[st.index] || null)
    : [...st.querySelectorAll('section')].find(s => s.hasAttribute('data-deck-active'));
  const changed = doc.__dpActive !== active; doc.__dpActive = active;
  const all = secsOf(doc);
  for (const m of list) {
    // The deck's own muted state, as first seen, is what the presenter's copy goes back to.
    if (!('__dpMuted' in m)) m.__dpMuted = m.muted;
    if (role === 'next') { m.muted = true; if (!m.paused) m.pause(); continue; }
    if (role === 'current') m.muted = audienceOpen() ? true : m.__dpMuted;
    if (!active) continue;
    // Media outside every slide (background music, say) is left to the deck.
    const owner = all.find(s => s.contains(m));
    if (!owner) continue;
    if (owner !== active) { if (!m.paused) m.pause(); }
    else if (changed && m.autoplay) { try { m.currentTime = 0; } catch (e) {} play(m); }
  }
}

/* Images that come up broken get two more tries. Now and then WebKit shows the broken-image
   glyph for a deck's data: URI image in one view while the other views show it fine (seen with
   the deck inside a presenter bundle, which loads from a blob: URL). Loading it again fixes it. */
let imgRetries = 0;
function retryImage(img) {
  const src = img.getAttribute('src'), n = img.__dpTries || 0;
  if (!src || n >= 2) { if (src) img.__dpBroken = true; return; }
  img.__dpTries = n + 1;
  setTimeout(() => {
    if (img.complete && img.naturalWidth) return;
    imgRetries++;
    img.removeAttribute('src'); img.setAttribute('src', src);
  }, 150 * (n + 1));
}
// An image counts as broken only when it cannot be decoded: an SVG with no size of its own also
// reports a natural width of 0.
function checkImage(img) {
  if (!img.complete || img.naturalWidth || !img.getAttribute('src')) return;
  try { img.decode().then(() => { img.__dpBroken = false; }, () => retryImage(img)); } catch (e) { retryImage(img); }
}
function healImages(doc) {
  if (!doc || doc.__dpHeal) return;
  doc.__dpHeal = true;
  try {
    doc.addEventListener('error', e => { const t = e.target; if (t && t.tagName === 'IMG') retryImage(t); }, true);
    doc.addEventListener('load', e => { const t = e.target; if (t && t.tagName === 'IMG') t.__dpBroken = false; }, true);
    const sweep = () => { try { for (const img of doc.images) checkImage(img); } catch (e) {} };
    sweep(); setTimeout(sweep, 1200);
  } catch (e) {}
}
const brokenIn = doc => { try { return doc ? [...doc.images].filter(i => i.__dpBroken).length : null; } catch (e) { return null; } };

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
  const url = noHash(deck.url) + audienceHash();
  aw = window.open(url, 'deck-audience', 'width=1280,height=720');
  if (!aw) { note('The audience window was blocked. Allow pop-ups for this page.', 'error'); return; }
  set({ audience: true, black: false });
  if (!S.running && !S.elapsed) setRunning(true); // the timer starts with the show
  hookAudience(token);
  clearInterval(awPoll);
  awPoll = setInterval(() => { if (!audienceOpen()) audienceGone(); }, 1000);
  mediaSync('current');
  postLive(true);
}

function reloadAudience(t) {
  try { aw.location.replace(noHash(deck.url) + audienceHash()); } catch (e) { return; }
  hookAudience(t);
}
// Where the audience window opens: at the slide on show, in the deck's own address form, so it
// does not show the first slide and then move. <deck-stage> counts from 1 (#3), reveal.js keeps
// #/h/v, another deck the form its adapter learned (none known: no address). The basic view opens
// where the presenter's view is, when the page keeps its place in the URL.
function audienceHash() {
  if (S.mode === 'mirror') { try { return E.cur.contentWindow.location.hash || ''; } catch (e) { return ''; } }
  if (S.mode !== 'stage' || !S.order.length) return '';
  const d = S.order[S.i];
  if (!adaptHint) return '#' + (d + 1);
  if (adaptHint.kind === 'reveal') { const p = revealPlace(secsOf(docOf(E.cur))[d]); return p && p.h >= 0 ? '#/' + p.h + (p.v ? '/' + p.v : '') : ''; }
  // A deck whose markup marks the slide it opens on (class="on") may, opened at another slide's
  // address, show both: its script clears only the marks it set itself. It opens at its start then.
  const f = adaptLearned && adaptLearned.hashForm;
  if (markupOpen === null || (markupOpen >= 0 && markupOpen !== d)) return '';
  return f === 'n1' ? '#' + (d + 1) : f === 'n0' ? '#' + d : f === 'slash' ? '#/' + d : '';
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
      if (!st.__dpAdapter) st.setAttribute('no-rail', '');
      presenting(doc, true);
      healImages(doc);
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
      if (synthetic(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      // A form field on the audience screen keeps its typing; a clicker still moves.
      if (typingKey(e)) {
        if (clickerKey(e)) {
          // The basic view: the audience page moves itself and the presenter's copy is sent the key.
          if (S.mode === 'mirror') { mirrorKey(e, 'audience'); return; }
          e.stopImmediatePropagation(); e.preventDefault(); advance(e.key === 'PageDown' ? 1 : -1);
        }
        return;
      }
      if (e.key === 'f' || e.key === 'F') { e.preventDefault(); e.stopImmediatePropagation(); toggleAudienceFullscreen(); return; }
      if (e.key === 'Escape') { if (isNative) { e.preventDefault(); post({ cmd: 'audienceExitFullscreen' }); } return; }
      if (blackKey(e)) { e.preventDefault(); e.stopImmediatePropagation(); toggleBlack(); return; }
      if (S.mode === 'mirror') { mirrorKey(e, 'audience'); return; }
      if (viewKey(e, stageOf(w.document))) return;
      if (presenterKey(e)) { e.stopImmediatePropagation(); e.preventDefault(); key(e); }
    }, true);
  } catch (err) {}
}
// Keys typed in a view of the deck (the current slide, the audience window) that the deck there
// must not act on. F would take that view full screen over the presenter (the audience window
// handles F itself). An adapted deck's own Return and Backspace would move it in file order first,
// the wrong slide for a frame after a reorder or a hide, so they step in the running order. Its
// other letter shortcuts open what the presenter keeps hidden (its own slide list, its notes),
// which then holds on to keys unseen.
function viewKey(e, st) {
  if (synthetic(e) || e.metaKey || e.ctrlKey || e.altKey) return false;
  const k = e.key, stop = () => { e.stopImmediatePropagation(); e.preventDefault(); return true; };
  if (k === 'f' || k === 'F') return stop();
  if (!st || !st.__dpAdapter || S.mode !== 'stage') return false;
  const doc = st.ownerDocument, t = e.target;
  if ((k === 'Enter' || k === 'Backspace') && !S.jump && (!t || t === doc.body || t === doc.documentElement)) {
    stop(); advance(k === 'Enter' ? 1 : -1); return true;
  }
  if (/^[a-z]$/i.test(k) && !presenterKey(e) && doc.querySelector('[data-dp-chrome]')) return stop();
  return false;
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
// The close button in the page asks first: one stray click would show the room your desktop.
// (The app's menu item is a deliberate choice and closes at once.)
function askCloseAudience() {
  if (!audienceOpen()) { closeAudience(); return; }
  confirmSheet({ title: 'Close the audience window?', body: 'The audience will see your desktop instead of the deck.',
    ok: 'Close audience window', cancel: 'Keep presenting', danger: true, onOk: closeAudience });
}

function audienceGone() {
  if (!aw && !S.audience) return;
  aw = null; clearInterval(awPoll);
  set({ audience: false, black: false });
  mediaSync('current');
  postLive(true);
}

function setBlack(on) {
  if (on && !audienceOpen()) return;
  set({ black: on }); applyBlack();
  postLive(true);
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
function activeSlide(doc) {
  const st = stageOf(doc);
  if (st && st.__dpAdapter) return slidesOf(st)[st.index] || null;
  return secsOf(doc).find(s => s.hasAttribute('data-deck-active')) || null;
}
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
// The slide's box on screen. An SVG slide (Marp) fills its view and letterboxes the slide in it by
// its viewBox (preserveAspectRatio's default, xMidYMid meet): the box is the slide's part of it.
function slideRect(s) {
  const r = s.getBoundingClientRect();
  try {
    const vb = s.viewBox && s.viewBox.baseVal, par = (s.getAttribute('preserveAspectRatio') || '').trim();
    if (vb && vb.width > 0 && vb.height > 0 && (!par || /^xMidYMid(\s+meet)?$/.test(par))) {
      const k = Math.min(r.width / vb.width, r.height / vb.height), w = k * vb.width, h = k * vb.height;
      return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - h) / 2, width: w, height: h };
    }
  } catch (e) {}
  return r;
}
function placeDot(doc, fx, fy) {
  const d = dotIn(doc); if (!d) return;
  const s = activeSlide(doc);
  if (fx === null || !s) { d.style.display = 'none'; return; }
  const r = slideRect(s);
  d.style.transform = 'translate(' + (r.left + fx * r.width) + 'px,' + (r.top + fy * r.height) + 'px)';
  d.style.display = 'block';
}
function hookPointer(doc) {
  if (!doc || doc.__dpPointer) return;
  doc.__dpPointer = true;
  doc.addEventListener('mousemove', e => {
    if (!S.pointer) return;
    const s = activeSlide(doc); if (!s) return;
    const r = slideRect(s);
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
const checkIco = () => '<svg class="ico" aria-hidden="true"><use href="#i-check"/></svg>';
function renderTargetMenu() {
  if (E.targetMenu.__built) return;
  E.targetMenu.__built = true;
  const t = document.createElement('span'); t.className = 'menu-title'; t.textContent = 'Talk length'; E.targetMenu.appendChild(t);
  LENGTHS.forEach(m => {
    const b = document.createElement('button'); b.className = 'menu-item'; b.dataset.min = m;
    b.setAttribute('role', 'menuitemradio');
    b.innerHTML = checkIco() + '<span></span>';
    b.lastChild.textContent = m ? m + ' min' : 'No countdown';
    b.addEventListener('click', () => setTarget(m));
    E.targetMenu.appendChild(b);
  });
}

/* The timer counts wall-clock time, so it stays right when timers are throttled or the Mac sleeps. */
let runStart = 0, runAcc = 0, timerUndo = null;
function timerBase(sec) { runAcc = sec; runStart = Date.now(); }
function timerNow() { return Math.floor(runAcc + (S.running ? (Date.now() - runStart) / 1000 : 0)); }
function setRunning(on) {
  if (on === S.running) return;
  if (on) runStart = Date.now(); else runAcc += (Date.now() - runStart) / 1000;
  set({ running: on });
  set({ elapsed: timerNow() });
  postLive(true);
}
// Reset at once, with a way back for eight seconds.
function resetTimer(withUndo) {
  const was = { elapsed: timerNow(), running: S.running };
  runAcc = 0; runStart = Date.now();
  set({ elapsed: 0, running: false });
  postLive(true);
  if (withUndo && was.elapsed > 0) {
    toast('Timer reset', { kind: 'info', ms: 8000, action: { label: 'Undo', fn: () => { runAcc = was.elapsed; runStart = Date.now(); set({ elapsed: was.elapsed, running: was.running }); } } });
  }
}
const mmss = s => pad(Math.floor(s / 60)) + ':' + pad(s % 60);

/* ── Choosing a deck from a folder ─────────────────────────────────────────────────────── */
function fmtSize(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }
const KIND_BADGE = { embedded: 'With presenter', html: '' };
let pickerSig = '', pickerWasOpen = false, pickerReturn = null, pickerOpening = '';
const svgUse = (id, cls) => '<svg class="ico' + (cls ? ' ' + cls : '') + '" aria-hidden="true"><use href="#' + id + '"/></svg>';
function pickerRows() { return [...E.pickerList.querySelectorAll('.picker-item')]; }
function focusPickerRow(el) {
  pickerRows().forEach(r => { const on = r === el; r.classList.toggle('is-focus', on); r.tabIndex = on ? 0 : -1; r.setAttribute('aria-selected', on ? 'true' : 'false'); });
  if (el) { if (document.activeElement !== E.pickerFilter) el.focus({ preventScroll: true }); el.scrollIntoView({ block: 'nearest' }); }
}
function chooseEntry(root, it, row) {
  const go = () => {
    pickerOpening = it.path;
    if (row) { const r = row.querySelector('.picker-size'); if (r) r.innerHTML = '<span class="spinner" style="width:14px;height:14px"></span>'; }
    post({ cmd: 'openEntry', root, entry: it.path });
  };
  if (deck && deck.path === it.path && S.loaded) { set({ picker: null }); return; }
  if (audienceOpen() && S.loaded) {
    confirmSheet({ title: 'Replace the deck on the audience screen?', body: '“' + it.name + '” will show in the audience window from its first slide.',
      ok: 'Open deck', cancel: 'Keep presenting', onOk: go });
    return;
  }
  go();
}
function renderPicker() {
  const p = S.picker;
  setShown(E.picker, !!p);
  E.btnPickerClose.hidden = !S.loaded;
  if (!p) {
    const chosen = !!pickerOpening;
    pickerSig = ''; pickerOpening = '';
    if (pickerWasOpen) {
      pickerWasOpen = false;
      // Closed without choosing: the app lets go of the folder it opened for the picker.
      if (!chosen) post({ cmd: 'pickerClosed' });
      if (pickerReturn && pickerReturn.focus) try { pickerReturn.focus({ preventScroll: true }); } catch (e) {}
    }
    return;
  }
  const filter = (E.pickerFilter.value || '').trim().toLowerCase();
  const sigNow = JSON.stringify(p) + '|' + (deck ? deck.path : '') + '|' + filter;
  if (sigNow === pickerSig) return;
  const first = !pickerWasOpen;
  if (first) { pickerWasOpen = true; pickerReturn = document.activeElement; E.pickerFilter.value = ''; }
  pickerSig = sigNow;
  text(E.pickerFolder, p.display || p.folder || '');
  E.pickerFolder.parentNode.title = p.folder || p.display || '';
  const many = p.items.length > 8;
  E.pickerFilter.hidden = !many;
  E.pickerList.textContent = '';
  const match = it => !filter || (it.name + ' ' + (it.rel || '')).toLowerCase().includes(filter);
  const groups = [['Decks', p.items.filter(i => i.kind !== 'html' && match(i))], ['Other HTML files', p.items.filter(i => i.kind === 'html' && match(i))]];
  let current = null, count = 0;
  groups.forEach(([title, items]) => {
    if (!items.length) return;
    const h = document.createElement('div'); h.className = 'picker-group'; h.textContent = title; h.setAttribute('role', 'presentation');
    E.pickerList.appendChild(h);
    items.forEach(it => {
      count++;
      const b = document.createElement('button'), cur = !!(deck && deck.path === it.path);
      b.className = 'picker-item' + (cur ? ' is-current' : '');
      b.setAttribute('role', 'option'); b.tabIndex = -1;
      b.title = it.path + (it.size ? ' · ' + fmtSize(it.size) : '');
      b.innerHTML = svgUse(it.kind === 'html' ? 'i-doc' : 'i-play-rect') + '<span class="picker-text"><span class="picker-name"></span><span class="picker-meta"></span></span>' +
        (cur ? svgUse('i-check', 'ico-check') : '<span class="picker-size"></span>');
      b.querySelector('.picker-name').textContent = it.name;
      const meta = b.querySelector('.picker-meta');
      if (it.rel) { const r = document.createElement('span'); r.className = 'ellipsis'; r.textContent = it.rel; meta.appendChild(r); }
      if (KIND_BADGE[it.kind]) { const g = document.createElement('span'); g.className = 'badge'; g.textContent = KIND_BADGE[it.kind]; meta.appendChild(g); }
      if (!cur) b.querySelector('.picker-size').textContent = fmtSize(it.size || 0);
      if (pickerOpening === it.path) { const r = b.querySelector('.picker-size'); if (r) r.innerHTML = '<span class="spinner" style="width:14px;height:14px"></span>'; }
      b.addEventListener('click', () => chooseEntry(p.path, it, b));
      b.addEventListener('mousemove', () => { if (!b.classList.contains('is-focus')) focusPickerRow(b); });
      if (cur) current = b;
      E.pickerList.appendChild(b);
    });
  });
  if (!count) { const n = document.createElement('div'); n.className = 'picker-empty'; n.textContent = 'No decks match “' + E.pickerFilter.value.trim() + '”.'; E.pickerList.appendChild(n); }
  const rows = pickerRows();
  if (first) {
    requestAnimationFrame(() => {
      if (many) E.pickerFilter.focus({ preventScroll: true });
      focusPickerRow(current || rows[0] || null);
    });
  } else focusPickerRow(rows[0] || null);
}
function pickerKey(e) {
  const k = e.key, rows = pickerRows(), at = rows.findIndex(r => r.classList.contains('is-focus'));
  if (k === 'Escape') {
    e.preventDefault();
    if (E.pickerFilter.value) { E.pickerFilter.value = ''; renderPicker(); return; }
    if (S.loaded) set({ picker: null });
    return;
  }
  if (!rows.length) return;
  if (k === 'ArrowDown' || k === 'ArrowUp') { e.preventDefault(); focusPickerRow(rows[clamp(at + (k === 'ArrowDown' ? 1 : -1), 0, rows.length - 1)]); return; }
  if ((k === 'Home' || k === 'End') && e.target !== E.pickerFilter) { e.preventDefault(); focusPickerRow(rows[k === 'Home' ? 0 : rows.length - 1]); return; }
  if (k === 'Enter') { e.preventDefault(); (rows[at] || rows[0]).click(); return; }
  // Type-ahead when there is no filter field: jump to the first name that starts with the letters typed.
  if (e.target !== E.pickerFilter && k.length === 1 && !e.metaKey && !e.ctrlKey && /\S/.test(k)) {
    clearTimeout(pickerKey.t); pickerKey.buf = (pickerKey.buf || '') + k.toLowerCase();
    pickerKey.t = setTimeout(() => { pickerKey.buf = ''; }, 500);
    const hit = rows.find(r => r.querySelector('.picker-name').textContent.toLowerCase().startsWith(pickerKey.buf));
    if (hit) focusPickerRow(hit);
  }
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
// Hides or shows the slide at a place in the running order (the current one by default). This
// never changes what the audience sees.
function toggleHidden(pos) {
  if (!S.loaded || S.mode !== 'stage') return;
  const p = typeof pos === 'number' ? pos : S.i, o = S.order, d = o[p], h = Object.assign({}, S.hidden);
  if (d === undefined) return;
  const hide = !h[d];
  if (hide) h[d] = true; else delete h[d];
  if (o.every(x => h[x])) { note('At least one slide has to stay visible.', 'warn'); return; }
  record(hide ? 'Hide Slide' : 'Show Slide');
  applyHidden(h);
  const label = (S.slides[d] || {}).label || 'slide';
  toast((hide ? 'Hid “' : 'Showing “') + label + '”', { kind: 'info', sub: hide ? 'Skipped when you step through' : '', undo: true });
  say(hide ? 'Hid ' + label : 'Showing ' + label);
}
function applyHidden(h) {
  const o = S.order;
  set({ hidden: h });
  if (!hiddenChanged(h)) store.remove(keys.hidden);
  else store.set(keys.hidden, JSON.stringify({ sig, hidden: Object.keys(h).filter(k => h[k]).map(Number) }));
  allDocs().forEach(doc => syncSkip(doc, h));
  syncDeckChrome(audDoc());
  const x = stageOf(docOf(E.nxt)), k = nextVisible(o, h, S.i);
  if (x && x.goTo) x.goTo(o[k >= 0 ? k : S.i]);
}
function restoreHiddenFromFile() {
  record('Restore Hidden Slides');
  const h = {}; fileHidden.forEach(k => { h[k] = true; });
  applyHidden(h);
  toast('Hidden slides restored from the file', { kind: 'info', undo: true });
}

/* ── Reordering. The deck file is never changed: the presenter keeps its own running order
   (position → slide in the file) and drives every window through it. Every way of reordering
   (drag, ⇧← / ⇧→, the buttons, the context menu, undo) ends in move() or applyOrder(). ─── */
function move(from, to) {
  const o = S.order.slice(), total = o.length;
  if (from < 0 || from >= total) return;
  to = Math.max(0, Math.min(total - 1, to)); if (to === from) return;
  const [m] = o.splice(from, 1); o.splice(to, 0, m);
  applyOrder(o);
}
// A move the person made: recorded for undo, confirmed with a toast.
function moveAt(from, to, how) {
  const total = S.order.length;
  if (!S.loaded || S.mode !== 'stage' || from < 0 || from >= total) return;
  to = clamp(to, 0, total - 1); if (to === from) return;
  const d = S.order[from];
  record('Move Slide');
  justMoved = d;
  move(from, to);
  const vis = S.order.filter(x => !S.hidden[x]), at = vis.indexOf(d) + 1, label = (S.slides[d] || {}).label || 'Slide';
  if (how !== 'quiet') toast('Moved “' + label + '” to ' + (at > 0 ? at : 'position ' + (to + 1)), { kind: 'info', undo: true });
  say('Moved ' + label + ' to position ' + (to + 1));
}
function resetOrder() {
  if (S.order.every((v, k) => v === k)) return;
  record('Reset Order');
  applyOrder(S.order.map((_, k) => k));
  toast('Order reset to the file', { kind: 'info', undo: true });
}
function applyOrder(o) {
  const shown = S.order[S.i], i = Math.max(0, o.indexOf(shown)), k = nextVisible(o, S.hidden, i);
  set({ order: o, i });
  if (o.every((v, n) => v === n)) store.remove(keys.order);
  else store.set(keys.order, JSON.stringify({ sig, order: o }));
  syncDeckChrome(audDoc());
  const x = stageOf(docOf(E.nxt)); if (x && x.goTo) x.goTo(o[k >= 0 ? k : i]);
  postLive();
}
function restoreOrder(n) {
  const sv = store.json(keys.order);
  if (sv && sv.sig === sig && Array.isArray(sv.order) && sv.order.length === n && sv.order.slice().sort((a, b) => a - b).every((v, k) => v === k)) return sv.order;
  return Array.from({ length: n }, (_, k) => k);
}

/* ── Undo and redo for the running order, hidden slides and Reset text. Typing in a text
   block keeps WebKit's own undo. ──────────────────────────────────────────────────────── */
let hist = [], fut = [];
const clone = v => JSON.parse(JSON.stringify(v));
// `edits`/`orig` on an entry with text: on the undo stack, the edits a Reset text removed (undo
// puts them back); on the redo stack, the edits that undo put back (redo removes them again).
function snapshot(label, withText) {
  return { label, withText: !!withText, order: S.order.slice(), hidden: Object.assign({}, S.hidden),
    edits: withText ? clone(edits) : null, orig: withText ? clone(orig) : null };
}
function record(label, withText) {
  hist.push(snapshot(label, withText)); if (hist.length > 50) hist.shift();
  fut = []; postUndo();
}
function restoreSnap(sn) {
  if (sn.order.join(',') !== S.order.join(',')) applyOrder(sn.order.slice());
  const a = Object.keys(S.hidden).filter(k => S.hidden[k]).sort().join(','), b = Object.keys(sn.hidden).filter(k => sn.hidden[k]).sort().join(',');
  if (a !== b) applyHidden(Object.assign({}, sn.hidden));
}
function undo() {
  // Text still being typed (the toast's Undo leaves focus where it was) counts as an edit since.
  if (S.editing) commitAll();
  const sn = hist.pop(); if (!sn) { note('Nothing to undo.', 'info'); return; }
  const back = snapshot(sn.label, false);
  restoreSnap(sn);
  if (sn.withText) Object.assign(back, { withText: true }, putBackText(sn.edits, sn.orig));
  fut.push(back); postUndo();
  toast('Undid ' + sn.label.toLowerCase(), { kind: 'info', ms: 2500 });
}
function redo() {
  if (S.editing) commitAll();
  const sn = fut.pop(); if (!sn) return;
  const back = snapshot(sn.label, false);
  restoreSnap(sn);
  if (sn.withText) Object.assign(back, { withText: true }, takeOutText(sn.edits, sn.orig));
  hist.push(back); postUndo();
  toast('Redid ' + sn.label.toLowerCase(), { kind: 'info', ms: 2500 });
}
// `field`: a form field has focus (in a slide or here), so the app's Undo and Redo go to its typing.
let lastField = false;
function postUndo() {
  const h = hist[hist.length - 1], f = fut[fut.length - 1];
  lastField = fieldFocused();
  post({ cmd: 'undoState', canUndo: !!h, canRedo: !!f, undo: h ? h.label : '', redo: f ? f.label : '', typing: !!S.editing, field: lastField });
}
function fieldFocused() {
  if (S.editing) return false;
  let a = document.activeElement;
  try {
    if (a === E.cur) a = E.cur.contentDocument.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  } catch (e) {}
  return typingHere(a);
}
function watchFieldFocus(doc) {
  const check = () => setTimeout(() => { if (fieldFocused() !== lastField) postUndo(); }, 0);
  doc.addEventListener('focusin', check, true);
  doc.addEventListener('focusout', check, true);
}

// Old entry point for messages; everything shows as a toast now.
function note(msg, kind) { toast(msg, { kind: kind || 'info' }); }

/* ── Panel sizes. One handle between the current slide and the side column, one between the
   next-slide preview and the notes. Dragging the second all the way up hides the preview. ── */
// Three handles: between the slide and the side column ('col'), between the next-slide preview
// and the notes ('next'), and above the slide strip ('strip'). Each can be dragged, nudged with
// the arrow keys when focused, and reset with a double-click or Return. While one is dragged
// nothing animates; discrete changes (toggle, reset, snap) glide.
let pendingHide = false, tipTimer = 0;
function startResize(kind, e) {
  if (e.button !== undefined && e.button !== 0) return;
  e.preventDefault();
  const handle = e.currentTarget;
  try { handle.setPointerCapture(e.pointerId); } catch (err) {}
  const y0 = e.clientY, w0 = thumbWidth(), open0 = S.stripOpen;
  const mv = ev => onResize(kind, ev, { y0, w0, open0 });
  const up = () => {
    window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
    handle.classList.remove('is-active');
    document.documentElement.classList.remove('is-resizing');
    if (kind === 'next' && pendingHide) { pendingHide = false; lastNext = 1; E.nextBox.classList.remove('is-fading'); set({ nextScale: 0 }); }
    set({ resizing: '' }); rememberLayout(); hideTip(0);
  };
  window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
  handle.classList.add('is-active');
  document.documentElement.classList.add('is-resizing');
  set({ resizing: kind });
  showTip(kind, handle);
}
function onResize(kind, ev, g) {
  if (kind === 'col') {
    const r = E.main.getBoundingClientRect(), w = r.width - 40;
    if (w > 0) set({ side: clamp((r.right - 30 - ev.clientX) / w, 0.2, 0.65) });
  } else if (kind === 'next') {
    const h = ev.clientY - E.nextHead.getBoundingClientRect().bottom - 13, s = (h * dw / dh) / E.side.clientWidth;
    // Below 15% the preview will hide on release: it fades to say so, and comes back if dragged out again.
    pendingHide = s < 0.15;
    E.nextBox.classList.toggle('is-fading', pendingHide);
    set({ nextScale: pendingHide ? 0.15 : Math.min(1, s) });
  } else {
    const w = (g.open0 ? g.w0 : 90) + (g.y0 - ev.clientY) * (dw / dh);
    if (w < 90) set({ stripOpen: false });
    else set({ stripOpen: true, thumbW: Math.round(clamp(w, THUMB_MIN, THUMB_MAX)) });
    setThumbVars();
  }
  showTip(kind, ev);
}
function sizeText(kind) {
  if (kind === 'col') return 'Notes ' + Math.round(S.side * 100) + '%';
  // What is on screen: a short window can hold the preview and the strip below the size chosen.
  if (kind === 'next') return pendingHide ? 'Release to hide' : S.nextScale > 0 ? 'Next ' + Math.round(Math.min(S.nextScale, E.nextBox.offsetWidth / (E.side.clientWidth || 1)) * 100) + '%' : 'Next hidden';
  return S.stripOpen ? 'Slides ' + thumbWidth() + ' px' : 'Release to hide slides';
}
function showTip(kind, at) {
  const t = E.sizeTip;
  t.textContent = sizeText(kind);
  t.classList.toggle('is-warn', (kind === 'next' && pendingHide) || (kind === 'strip' && !S.stripOpen));
  t.hidden = false;
  let x, y;
  if (at && typeof at.clientX === 'number') { x = at.clientX + 14; y = at.clientY + 14; }
  else { const r = (at || E.colHandle).getBoundingClientRect(); x = r.left + r.width / 2 + 12; y = r.top + r.height / 2 - 12; }
  const w = t.offsetWidth || 90;
  t.style.left = Math.min(x, innerWidth - w - 8) + 'px'; t.style.top = Math.min(y, innerHeight - 36) + 'px';
}
function hideTip(ms) { clearTimeout(tipTimer); tipTimer = setTimeout(() => { E.sizeTip.hidden = true; }, ms || 0); }
// Discrete layout changes glide; drags never do.
function glide() {
  if (reduced()) return;
  E.main.classList.add('is-animating');
  clearTimeout(glide.t); glide.t = setTimeout(() => E.main.classList.remove('is-animating'), 360);
}
function setNextScale(s, animateIt) {
  const was = S.nextScale;
  set({ nextScale: s }); rememberLayout();
  if (animateIt && !reduced()) {
    if (was === 0 && s > 0) requestAnimationFrame(() => animate(E.nextBox, [{ opacity: 0, transform: 'scale(.98)' }, { opacity: 1, transform: 'none' }], { duration: 240, easing: EASE_OUT }));
  }
}
function toggleNext() {
  const s = S.nextScale, to = s > 0 ? 0 : (lastNext || 1);
  if (s > 0) {
    lastNext = s;
    // Fade out, then take it out of the layout.
    const a = animate(E.nextBox, [{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: EASE_STD });
    if (a) { a.onfinish = () => setNextScale(0); return; }
  }
  setNextScale(to, true);
}
function resetHandle(kind) {
  if (kind === 'col') { glide(); set({ side: 0.37 }); }
  else if (kind === 'next') setNextScale(1, true);
  else { set({ thumbW: THUMB_W, stripOpen: true }); setThumbVars(); }
  rememberLayout();
}
function handleKey(kind, e) {
  const k = e.key, big = e.shiftKey;
  let used = true;
  if (kind === 'col') {
    if (k === 'ArrowLeft' || k === 'ArrowRight') set({ side: clamp(S.side + (k === 'ArrowLeft' ? 1 : -1) * (big ? 0.1 : 0.02), 0.2, 0.65) });
    else if (k === 'Home') set({ side: 0.2 }); else if (k === 'End') set({ side: 0.65 });
    else if (k === 'Enter') resetHandle('col'); else used = false;
  } else if (kind === 'next') {
    if (k === 'ArrowUp' || k === 'ArrowDown') {
      const s = clamp((S.nextScale || 0) + (k === 'ArrowDown' ? 1 : -1) * (big ? 0.2 : 0.05), 0, 1);
      setNextScale(s < 0.15 ? 0 : s);
    } else if (k === 'Home') setNextScale(0); else if (k === 'End') setNextScale(1, true);
    else if (k === 'Enter') resetHandle('next'); else used = false;
  } else {
    if (k === 'ArrowUp' || k === 'ArrowDown') {
      const w = S.thumbW + (k === 'ArrowUp' ? 1 : -1) * (big ? 48 : 16);
      if (!S.stripOpen && k === 'ArrowUp') set({ stripOpen: true });
      else if (w < THUMB_MIN) set({ stripOpen: false });
      else set({ thumbW: clamp(w, THUMB_MIN, THUMB_MAX), stripOpen: true });
      setThumbVars();
    } else if (k === 'Enter') resetHandle('strip'); else used = false;
  }
  if (!used) return;
  e.preventDefault(); e.stopPropagation();
  rememberLayout();
  showTip(kind, e.currentTarget); hideTip(900);
}
function toggleStrip() { set({ stripOpen: !S.stripOpen }); setThumbVars(); rememberLayout(); }
// The thumbnail width on screen: the chosen width, but no taller than 15% of the window, so on a
// short window the slide, the next-slide preview and the notes keep their room (and a 4:3 deck's
// strip is no taller than a 16:9 one's).
function thumbWidth() {
  const maxH = (window.innerHeight || 900) * 0.15;
  return Math.round(clamp(maxH * dw / dh, THUMB_MIN, S.thumbW));
}
let shownThumbW = 0;
function setThumbVars() {
  const w = thumbWidth(), h = Math.round(w * dh / dw);
  shownThumbW = w;
  E.app.style.setProperty('--thumb-w', w + 'px');
  E.app.style.setProperty('--thumb-h', h + 'px');
  // Resize the existing thumbnails in place: no shadow roots are rebuilt.
  for (const d of Object.keys(thumbNodes)) { const n = thumbNodes[d]; if (n) n.style.transform = 'scale(' + (w / dw) + ')'; }
}
function rememberLayout() {
  store.set('deck-presenter:layout', JSON.stringify({ side: S.side, nextScale: S.nextScale, notesSize: S.notesSize, target: S.target,
    thumbW: S.thumbW, stripOpen: S.stripOpen }));
}
function restoreLayout() {
  const l = store.json('deck-presenter:layout');
  if (!l || typeof l !== 'object') return;
  const p = {};
  if (LENGTHS.includes(l.target)) p.target = l.target;
  if (l.side >= 0.2 && l.side <= 0.65) p.side = l.side;
  if (l.nextScale >= 0 && l.nextScale <= 1) p.nextScale = l.nextScale;
  if (l.notesSize >= 12 && l.notesSize <= 72) p.notesSize = l.notesSize;
  if (l.thumbW >= THUMB_MIN && l.thumbW <= THUMB_MAX) p.thumbW = Math.round(l.thumbW);
  if (typeof l.stripOpen === 'boolean') p.stripOpen = l.stripOpen;
  set(p);
  setThumbVars();
}
// Notes text: 12 to 72 px in comfortable steps, from the buttons, ⌘+ / ⌘−, ⌘-scroll or a pinch.
let layoutTimer = 0;
function setNotesSize(n, quiet) {
  n = Math.round(clamp(n, 12, 72));
  if (n === S.notesSize) return;
  set({ notesSize: n });
  clearTimeout(layoutTimer); layoutTimer = setTimeout(rememberLayout, quiet ? 300 : 0);
}
function stepNotes(dir) {
  const s = S.notesSize;
  let k = NOTE_SIZES.findIndex(v => v >= s);
  if (k < 0) k = NOTE_SIZES.length - 1;
  const next = dir > 0 ? (NOTE_SIZES[k] > s ? NOTE_SIZES[k] : NOTE_SIZES[Math.min(k + 1, NOTE_SIZES.length - 1)])
    : NOTE_SIZES[Math.max(0, k - 1)];
  setNotesSize(next);
  flashNotesTip();
}
function flashNotesTip() {
  E.notesTip.textContent = S.notesSize + ' px'; E.notesTip.hidden = false;
  clearTimeout(flashNotesTip.t); flashNotesTip.t = setTimeout(() => { E.notesTip.hidden = true; }, 800);
}

/* ── Text editing. Each edit is one text block on one slide, addressed by the slide's place in
   the file and the block's position inside the slide, so the same edit can be replayed in
   every window, after a reload, and into a saved copy. ────────────────────────────────── */
function editable(root) {
  const out = [], skip = /^(svg|script|style|iframe|video|canvas|img|audio|object|math)$/i;
  const walk = el => {
    for (const c of el.children) {
      // A slide drawn as SVG (Marp) holds its text in HTML inside a <foreignObject>.
      if (c.tagName === 'foreignObject') { walk(c); continue; }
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
  set({ edited: countEdits() });
}
// Speaker notes are edited in the notes panel while Edit is on, and saved as data-speaker-notes.
function commitNotes() {
  if (!S.editing || !E.notes.isContentEditable) return;
  // The slide whose notes the panel is showing, which is not always the current one: a click on
  // Next keeps focus in the panel until render() catches up.
  const d = E.notes.__d, sl = S.slides[d]; if (d === undefined || !sl) return;
  // Still showing the "No notes" placeholder: Edit was turned off before the panel was redrawn.
  if (E.notes.classList.contains('is-empty')) return;
  const v = E.notes.innerText.replace(/ /g, ' ').replace(/\n+$/, '');
  if (v === sl.notes) return;
  const o = orig[d] || (orig[d] = {}); if (!('notes' in o)) o.notes = sl.notes;
  const ed = edits[d] || (edits[d] = {});
  if (v === o.notes) { delete ed.notes; delete o.notes; } else ed.notes = { t: 'NOTES', h: v };
  if (!Object.keys(ed).length) delete edits[d];
  const slides = S.slides.slice(); slides[d] = Object.assign({}, sl, { notes: v });
  allDocs().forEach(doc => { const sec = secsOf(doc)[d]; if (sec) sec.setAttribute('data-speaker-notes', v); });
  rememberEdits();
  set({ slides, edited: countEdits() });
}
function commitAll() {
  const doc = docOf(E.cur); if (doc) doc.querySelectorAll('[data-pe]').forEach(commit);
  commitNotes();
}
// Esc in the notes panel: back to the notes as they were before this round of typing.
function revertNotesField() {
  const sl = S.slides[E.notes.__d];
  if (sl) E.notes.textContent = sl.notes || '';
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
  postUndo();
}
function resetText() {
  // Text still being typed is an edit too (clicking Revert leaves focus where it was).
  if (S.editing) commitAll();
  if (!countEdits()) return;
  record('Reset Text', true);
  resetTextNow();
  toast('Text reset to the file', { kind: 'info', undo: true });
}
// Writes one block's (or one slide's notes) text into every view.
function putText(d, k, h, t, docs, slides) {
  if (k === 'notes') {
    slides[+d] = Object.assign({}, slides[+d], { notes: h });
    docs.forEach(doc => { const sec = secsOf(doc)[+d]; if (sec) sec.setAttribute('data-speaker-notes', h); });
    return;
  }
  for (const doc of docs) { const el = find(doc, +d, k); if (el && (!t || el.tagName === t)) { setHtml(el, h); if (el.__pe) el.__pe.base = h; } }
}
// render() leaves a notes panel being typed in alone: after undo, redo or Reset text (which commit
// the typing first) the panel is given the notes they left, or blur would write the old text back.
function refreshTypedNotes(slides) {
  const d = E.notes.__d;
  if (S.editing && document.activeElement === E.notes && slides[d] && slides[d] !== S.slides[d]) E.notes.textContent = slides[d].notes || '';
}
function textChanged(slides, touched) {
  refreshTypedNotes(slides);
  Object.keys(touched).forEach(d => invalidateThumb(+d));
  rememberEdits();
  lastNotesFor = -1;
  set({ edited: countEdits(), slides });
}
// Undo of Reset text: puts back the edits the reset removed. A block or note edited since the
// reset keeps its newer text. Returns what it put back, for redo.
function putBackText(snapEdits, snapOrig) {
  const docs = allDocs(), slides = S.slides.slice(), back = { edits: {}, orig: {} }, touched = {};
  for (const d of Object.keys(snapEdits || {})) for (const k of Object.keys(snapEdits[d])) {
    if (edits[d] && edits[d][k]) continue;
    const e = snapEdits[d][k], file = ((snapOrig || {})[d] || {})[k];
    if (!e || typeof e.h !== 'string' || typeof file !== 'string') continue;
    putText(d, k, e.h, e.t === 'NOTES' ? null : e.t, docs, slides);
    (edits[d] || (edits[d] = {}))[k] = { t: e.t, h: e.h };
    (orig[d] || (orig[d] = {}))[k] = file;
    (back.edits[d] || (back.edits[d] = {}))[k] = { t: e.t, h: e.h };
    (back.orig[d] || (back.orig[d] = {}))[k] = file;
    touched[d] = true;
  }
  textChanged(slides, touched);
  return back;
}
// Redo of Reset text: takes those edits out again, back to the file's text, unless a block was
// edited after the undo. Returns what it took out, for the next undo.
function takeOutText(setEdits, setOrig) {
  const docs = allDocs(), slides = S.slides.slice(), out = { edits: {}, orig: {} }, touched = {};
  for (const d of Object.keys(setEdits || {})) for (const k of Object.keys(setEdits[d])) {
    const cur = edits[d] && edits[d][k], e = setEdits[d][k], file = ((orig[d] || {})[k] !== undefined ? orig[d][k] : ((setOrig || {})[d] || {})[k]);
    if (!cur || cur.h !== e.h || typeof file !== 'string') continue;
    putText(d, k, file, e.t === 'NOTES' ? null : e.t, docs, slides);
    delete edits[d][k]; if (!Object.keys(edits[d]).length) delete edits[d];
    if (orig[d]) { delete orig[d][k]; if (!Object.keys(orig[d]).length) delete orig[d]; }
    (out.edits[d] || (out.edits[d] = {}))[k] = { t: e.t, h: e.h };
    (out.orig[d] || (out.orig[d] = {}))[k] = file;
    touched[d] = true;
  }
  textChanged(slides, touched);
  return out;
}
function resetTextNow() {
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
  refreshTypedNotes(slides);
  edits = {}; orig = {}; rememberEdits();
  lastNotesFor = -1;
  set({ edited: 0, slides });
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
  if (!m) {
    // A presenter bundle that sets the deck straight in a page script, not inside a template.
    // Only when the page has no stage of its own, which is how loading treats it too.
    const i = src.indexOf(EMBED_KEY), j = i >= 0 ? src.indexOf(';</script>', i) : -1;
    if (i >= 0 && j > i && !/<deck-stage[\s>]/i.test(src.slice(0, i))) {
      let emb = null; try { emb = JSON.parse(src.slice(i + EMBED_KEY.length, j)); } catch (e) {}
      if (emb && typeof emb.html === 'string') {
        return { kind: 'embedded', inner: emb.html, wrap: x => src.slice(0, i + EMBED_KEY.length) + jsonInScript(Object.assign({}, emb, { html: x })) + src.slice(j) };
      }
    }
    return { kind: 'plain', inner: src, wrap: x => x };
  }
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
// The deck markup's slides: those of its <deck-stage>, or for an adapted deck those of the same
// container the adapter found, located by its selector or, failing that, as the one element of
// its kind holding `want` slides. Slides a deck builds while it runs are not in its markup.
function parseInner(text, want) {
  try {
    const doc = new DOMParser().parseFromString(text, 'text/html');
    const st = doc.querySelector('deck-stage') || doc.querySelector('x-import[component-from-global-scope="deck-stage"]');
    if (st) return { doc, slides: slidesOf(st) };
    const h = adaptHint;
    if (!h) return null;
    const at = sel => { try { const c = sel && doc.querySelector(sel); return c && listSlides(c, h.slideFilter).length ? c : null; } catch (e) { return null; } };
    let c = at(h.sourceSelector) || at(h.containerSelector);
    if (!c && want > 0) {
      const last = h.chain && h.chain[h.chain.length - 1], kind = last ? last.tag : 'body';
      const hits = [...doc.querySelectorAll(kind)].filter(x => listSlides(x, h.slideFilter).length === want);
      if (hits.length === 1) c = hits[0];
    }
    return c ? { doc, slides: listSlides(c, h.slideFilter), adapter: h, container: c } : null;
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
  const p = sourceParts(html), doc = p && parseInner(p.inner, S.order.length);
  if (!doc || doc.slides.length !== S.order.length) return null;
  let applied = 0, missed = 0;
  const missedKeys = [];
  for (const d of Object.keys(edits)) for (const k of Object.keys(edits[d])) {
    const e = edits[d][k], sec = doc.slides[+d];
    if (!sec) { missed++; missedKeys.push([+d, k]); continue; }
    if (k === 'notes') {
      sec.setAttribute('data-speaker-notes', e.h);
      // Where another deck keeps its own notes on the slide (reveal.js: data-notes or
      // <aside class="notes">), they get the new text too, so its own speaker view agrees.
      // Only when the text really changed, so the deck's own markup in them (links, lists) stays
      // when the panel merely normalised spaces.
      const same = x => String(x || '').replace(/\s+/g, ' ').trim();
      if (doc.adapter) {
        if (sec.hasAttribute('data-notes') && same(sec.getAttribute('data-notes')) !== same(e.h)) sec.setAttribute('data-notes', e.h);
        const own = sec.querySelectorAll(':scope > aside.notes, :scope > .notes:not(template)');
        if (own.length === 1 && same(own[0].textContent) !== same(e.h)) setNotesText(own[0], e.h);
      }
      // Notes the deck keeps on the slide in another form get the new text too.
      const from = noteHome[+d] || '';
      if (from.startsWith('attr:') && from !== 'attr:data-notes') {
        const an = from.slice(5); if (sec.hasAttribute(an) && same(sec.getAttribute(an)) !== same(e.h)) sec.setAttribute(an, e.h);
      } else if (from === 'aside') {
        const as = [...sec.children].filter(c => c.tagName === 'ASIDE' && !c.matches('aside.notes'));
        // Kept as plain text when it was plain text: the deck shows it as text.
        if (as.length === 1 && same(noteText(as[0].innerHTML)) !== same(e.h)) { if (as[0].children.length) setNotesText(as[0], e.h); else as[0].textContent = e.h; }
      } else if (from === 'el') {
        let el = null; try { el = sec.querySelector(NOTE_ELS); } catch (err) {}
        if (el && el.tagName === 'SCRIPT') { if (same(el.textContent) !== same(e.h)) el.textContent = e.h.replace(/<\/(script)/gi, '<\\/$1'); }
        else if (el && el.tagName === 'TEMPLATE') { if (same(noteText(el.innerHTML)) !== same(e.h)) el.innerHTML = notesHtml(e.h); }
        else if (el && same(noteText(el.innerHTML)) !== same(e.h)) setNotesText(el, e.h);
      }
      applied++; continue;
    }
    const el = locateEdit(sec, k, e, (orig[d] || {})[k]);
    if (el) { el.innerHTML = e.h; applied++; } else { missed++; missedKeys.push([+d, k]); }
  }
  doc.slides.forEach((s, d) => { if (S.hidden[d]) s.setAttribute('data-deck-skip', ''); else s.removeAttribute('data-deck-skip'); });
  // Notes kept as a #speaker-notes JSON list are matched to slides by position, so the list is
  // put in the new running order too (with any edited notes in place).
  const tag = doc.doc.getElementById('speaker-notes');
  if (tag) {
    let arr = null; try { arr = JSON.parse(tag.textContent || 'null'); } catch (e) {}
    if (Array.isArray(arr) && arr.length === doc.slides.length) {
      const arr2 = S.order.map(d => arr[d]);
      for (const d of Object.keys(edits)) if (edits[d].notes) { const p2 = S.order.indexOf(+d); if (p2 >= 0) arr2[p2] = edits[d].notes.h; }
      tag.textContent = JSON.stringify(arr2).replace(/<\//g, '<\\/');
    }
  }
  scriptNotesSaved(doc);
  if (doc.adapter && doc.adapter.kind === 'marp') marpSaved(doc.doc, doc.slides);
  if (doc.adapter) moveOpeningMark(doc.slides, doc.adapter);
  if (doc.adapter && doc.adapter.kind === 'reveal' && doc.container) revealSaved(doc.container, doc.slides);
  else {
    const slots = doc.slides.map(s => { const c = doc.doc.createComment(''); s.replaceWith(c); return c; });
    slots.forEach((c, k) => c.replaceWith(doc.slides[S.order[k]]));
  }
  const doctype = /^\s*<!doctype/i.test(p.inner) ? '<!DOCTYPE html>\n' : '';
  return { out: p.wrap(doctype + doc.doc.documentElement.outerHTML), applied, missed, missedKeys, kind: p.kind };
}
// Notes the deck keeps in its script by position follow their slides. A list written out in the
// script is put in the new running order, edited notes in place, each entry kept as written. Where
// that can't be done (records, a list the script computes, a panel it fills) and the order changed,
// each slide gets its notes as data-speaker-notes, which Deck Presenter reads first.
function scriptNotesSaved(doc) {
  const moved = S.order.some((v, k) => v !== k);
  const typed = Object.keys(edits).filter(d => edits[d].notes).map(Number);
  const meta = scriptNotes;
  const positional = meta && (meta.kind === 'list' || meta.kind === 'records' || meta.kind === 'numbered');
  let rewritten = false;
  if (meta && meta.kind === 'list' && meta.from !== 'json' && (moved || typed.length)) {
    for (const sc of doc.doc.querySelectorAll('script:not([src])')) {
      const text = sc.textContent || '';
      if (text.indexOf(meta.name) < 0) continue;
      const c = notesCandidates(text).find(x => x.name === meta.name && Array.isArray(x.v) && x.v.length === doc.slides.length &&
        x.items.length === x.v.length && x.items.every(Boolean));
      if (!c) continue;
      const asHtml = c.v.some(x => typeof x === 'string' && HTMLISH.test(x));
      const enc = t => JSON.stringify(asHtml ? notesHtml(t) : t).replace(/<\//g, '<\\/').replace(/<!--/g, '<\\u0021--').replace(/[\u2028\u2029]/g, c => c === '\u2028' ? '\\u2028' : '\\u2029');
      const parts = c.items.map(([a, b]) => text.slice(a, b));
      const next = S.order.map(d => edits[d] && edits[d].notes ? enc(edits[d].notes.h) : parts[d]);
      let out = text.slice(0, c.items[0][0]);
      next.forEach((x, k) => { out += x; if (k < next.length - 1) out += text.slice(c.items[k][1], c.items[k + 1][0]); });
      out += text.slice(c.items[c.items.length - 1][1]);
      sc.textContent = out;
      rewritten = true;
      break;
    }
  }
  if (rewritten || !moved) return;
  // The order changed and the deck's own notes can't follow: they go on the slides. With notes
  // kept by position, a slide without notes is marked as having none, or it would take the notes
  // now at its old place.
  doc.slides.forEach((s, d) => {
    const from = noteSrc[d], t = (S.slides[d] || {}).notes || '';
    if (s.hasAttribute('data-speaker-notes')) return;
    if ((positional && (from === 'script' || !from)) || (from === 'live' && t) || (liveNotes && liveNotes.from.size && !from)) s.setAttribute('data-speaker-notes', t);
  });
}
// Notes text as HTML for a deck that keeps notes as HTML: paragraphs and line breaks.
function notesHtml(t) {
  const esc = x => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return String(t || '').split(/\n{2,}/).filter(x => x.trim()).map(x => '<p>' + esc(x).replace(/\n/g, '<br>') + '</p>').join('');
}
// Notes text (typed in the notes panel) as a deck's own notes element: paragraphs and line breaks.
function setNotesText(el, t) {
  const esc = x => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const paras = String(t || '').split(/\n{2,}/).filter(x => x.trim());
  if (paras.length > 1 || /\n/.test(t)) el.innerHTML = paras.map(x => '<p>' + esc(x).replace(/\n/g, '<br>') + '</p>').join('');
  else el.textContent = t;
}
// reveal.js: a slide's place says what it is (a top-level slide, or a vertical one inside a stack
// section), so the container's children are rebuilt in the running order with each slide kept in
// its kind of place. Slides of one stack that follow each other stay together in it; a later run
// from the same stack gets a copy of the stack section, and a stack left empty is dropped.
function revealSaved(c, ss) {
  const stackOf = ss.map(s => s.parentElement !== c && tagOf(s.parentElement) === 'SECTION' && s.parentElement.parentElement === c ? s.parentElement : null);
  const tops = [...c.children].filter(x => ss.includes(x) || stackOf.includes(x));
  if (!tops.length) return;
  const mark = c.ownerDocument.createComment('');
  c.insertBefore(mark, tops[0]);
  ss.forEach(s => s.remove());
  tops.forEach(x => { if (x.parentNode === c) x.remove(); });
  const used = new Set();
  let run = null, runOf = null;
  for (const d of S.order) {
    const s = ss[d], st = stackOf[d];
    if (!st) { c.insertBefore(s, mark); runOf = null; continue; }
    if (st !== runOf) {
      run = used.has(st) ? st.cloneNode(false) : st;
      used.add(st); runOf = st;
      c.insertBefore(run, mark);
    }
    run.appendChild(s);
  }
  mark.remove();
}
// Marp keeps its speaker notes beside the slides, matched by position (data-index), and numbers its
// pages (data-marpit-pagination, the section's id) by position too: after a reorder they follow
// their slide to its new place. Edited notes are written into Marp's own note as well.
function marpSaved(d0, ss) {
  const notes = [...d0.querySelectorAll('.bespoke-marp-note[data-index]')], byD = new Map();
  notes.forEach(n => { const d = +n.getAttribute('data-index'); if (Number.isInteger(d) && d >= 0 && d < ss.length && !byD.has(d)) byD.set(d, n); });
  for (const [d, n] of byD) n.setAttribute('data-index', String(S.order.indexOf(d)));
  for (const d of Object.keys(edits)) {
    const e = edits[d].notes; if (!e) continue;
    let n = byD.get(+d);
    if (!n && e.h.trim()) {
      n = d0.createElement('div'); n.className = 'bespoke-marp-note';
      n.setAttribute('data-index', String(S.order.indexOf(+d))); n.setAttribute('tabindex', '0');
      const last = notes[notes.length - 1];
      if (last) last.after(n); else (d0.body || d0.documentElement).appendChild(n);
      notes.push(n);
    }
    if (n) setNotesText(n, e.h);
  }
  ss.forEach((svg, d) => {
    const sec = svg.querySelector('section'), p = S.order.indexOf(d);
    if (!sec || p < 0) return;
    if (sec.getAttribute('data-marpit-pagination') === String(d + 1)) sec.setAttribute('data-marpit-pagination', String(p + 1));
    if (sec.id === String(d + 1)) sec.id = String(p + 1);
  });
}
// An adapted deck's markup may mark the slide it opens on (class="on", or hidden="" on all the
// others). When that is the file's first slide, the mark moves to the slide that comes first in
// the saved file: the deck's own script opens there and does not know the hidden mark, so any
// other place would leave two slides on show.
// The slides an adapted deck's markup shows by its marks (none when it has no marks to go by).
function openingMarked(ss, a) {
  const on = a.activeTokens || [], off = a.inactiveTokens || [], hb = a.hideBy || [];
  if (!on.length && !off.length && !hb.length) return [];
  return ss.filter(s => on.every(t => hasTok(s, t)) && !off.some(t => s.classList.contains(t)) && !hb.some(h => hiddenBy(s, h)));
}
function moveOpeningMark(ss, a) {
  const on = a.activeTokens || [], off = a.inactiveTokens || [], hb = a.hideBy || [];
  const marked = openingMarked(ss, a), to = ss[S.order[0]];
  if (marked.length !== 1 || marked[0] !== ss[0] || !to || to === ss[0]) return;
  const from = ss[0];
  on.forEach(t => { setTok(from, t, false); setTok(to, t, true); });
  off.forEach(t => { from.classList.add(t); to.classList.remove(t); });
  hb.forEach(h => {
    if (h === 'hidden') { from.setAttribute('hidden', ''); to.removeAttribute('hidden'); }
    else if (h === 'aria') { from.setAttribute('aria-hidden', 'true'); to.setAttribute('aria-hidden', 'false'); }
    else {
      const prop = h === 'display' ? 'display' : h === 'visibility' ? 'visibility' : 'opacity';
      // The two values swap: the old first slide's own value (display: flex, say) is how the deck
      // shows a slide, so the new first slide gets it.
      const vt = to.style.getPropertyValue(prop), vf = from.style.getPropertyValue(prop);
      from.style.setProperty(prop, vt);
      if (vf && vf !== vt) to.style.setProperty(prop, vf); else to.style.removeProperty(prop);
      if (!from.getAttribute('style')) from.removeAttribute('style');
      if (!to.getAttribute('style')) to.removeAttribute('style');
    }
  });
}
function hasChanges() {
  return S.loaded && S.mode === 'stage' && (S.order.some((v, k) => v !== k) || S.edited > 0 || hiddenChanged(S.hidden));
}
// mode 'save' writes into the deck's own file (the Mac app keeps a backup of the old one);
// 'copy' writes a new file next to it.
let lastSave = null;
function saveDeck(mode, liveRead) {
  if (!S.loaded || S.mode !== 'stage') return;
  if (S.editing) commitAll();
  if (!liveRead && liveNotes && !liveNotes.reading && S.order.some((v, k) => v !== k) && liveUnread().length) {
    toast('Reading the deck’s speaker notes before saving…', { kind: 'info', ms: 2500 });
    readAllLive().then(() => saveDeck(mode, true), () => saveDeck(mode, true));
    return;
  }
  // A habitual ⌘S with nothing changed does nothing: no rewrite, no backup, no reload mid-talk.
  if (mode === 'save' && !hasChanges()) { toast('No changes to save', { kind: 'ok', ms: 2000 }); return; }
  const r = S.canSave && buildSaved();
  if (!r) {
    toast('This deck can’t be saved from here', { kind: 'warn', sub: 'Its slides couldn’t be matched in its file. Your changes are kept in Presenter for this deck.' });
    return;
  }
  lastSave = { r, order: S.order.slice(), mode, note: adaptedSaveNote() };
  const base = (deck.outer ? deck.outer.name : S.fileName).replace(/\.html?$/i, '');
  if (isNative) { post({ cmd: mode === 'copy' ? 'saveCopy' : 'save', name: base + ' (edited).html', html: r.out, missed: r.missed }); return; }
  const name = base + ' (edited).html';
  const url = URL.createObjectURL(new Blob([r.out], { type: 'text/html' }));
  const a = document.createElement('a'); a.href = url; a.download = name; a.style.display = 'none';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 20000);
  const note = lastSave.note;
  if (note) saveNoted = deck.id;
  toast('Downloaded “' + name + '”', { kind: r.missed ? 'warn' : 'ok', ms: note ? 10000 : 0,
    sub: [r.missed ? plural(r.missed, 'edit') + ' could not be placed' : '', note].filter(Boolean).join(' · ') });
}
// A deck from another tool runs its own controls when it is opened in a browser on its own, and
// they don't know the hidden mark (or, for some decks, the new order of their own slide list).
// Said once per deck, with the first save that has hidden slides or a new order.
let saveNoted = '';
function adaptedSaveNote() {
  if (!adaptHint || !deck || saveNoted === deck.id) return '';
  const hidden = S.order.some(d => S.hidden[d]), moved = S.order.some((v, k) => v !== k) && !/^(reveal|marp)$/.test(adaptHint.kind);
  if (!hidden && !moved) return '';
  return hidden ? 'Hidden slides are skipped in Deck Presenter only: opened in a browser, this deck still shows them'
    : 'Opened in a browser, this deck’s own slide list or notes may still follow the old order';
}
// Called by the Mac app after a save. Saved in place: the file now holds the changes, so the
// remembered ones are dropped and the deck is reloaded from disk, at the same slide, with the
// same timer and black screen.
function saved(o) {
  if (!o) return;
  const missed = o.missed ? plural(o.missed, 'edit') + ' could not be placed and ' + (o.missed > 1 ? 'are' : 'is') + ' still kept here' : '';
  const note = (lastSave && lastSave.note) || '';
  if (note && deck) saveNoted = deck.id;
  if (o.inPlace) {
    if (keys) {
      store.remove(keys.order); store.remove(keys.hidden); store.remove(keys.edits);
      // Edits that could not be placed are kept, re-keyed to their slide's place in the saved file.
      if (o.missed && lastSave && lastSave.r.missedKeys && lastSave.r.missedKeys.length) {
        const ord = lastSave.order, ne = {};
        for (const [d, k] of lastSave.r.missedKeys) {
          const p = ord.indexOf(d); if (p < 0 || !edits[d] || !edits[d][k]) continue;
          (ne[p] || (ne[p] = {}))[k] = edits[d][k];
        }
        const nsig = ord.length + '|' + ord.map((d, p) => (S.slides[d] || {}).auto ? 'Slide ' + (p + 1) : (S.slides[d] || {}).label).join('␟');
        if (Object.keys(ne).length) store.set(keys.edits, JSON.stringify({ sig: nsig, edits: ne }));
      }
    }
    if (deck) resumeNext = { id: deck.id, at: Date.now(), pos: S.i, sameFile: true, scroll: E.strip.scrollLeft, audience: false };
    toast('Saved to “' + o.name + '”', { kind: o.missed ? 'warn' : 'ok', ms: note ? 10000 : 0, sub: [missed || 'Previous version is in Backups', note].filter(Boolean).join(' · ') });
    postDirty(false);
  } else toast('Saved a copy as “' + o.name + '”', { kind: o.missed ? 'warn' : 'ok', ms: note ? 10000 : 0, sub: [missed, note].filter(Boolean).join(' · ') });
  lastSave = null;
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
// Viewport units (vw, vh, vmin, vmax…) in a deck's CSS, as pixels of the view the slides were
// measured in. A thumbnail lives in the presenter page, where they would be the presenter's window.
// url(…) and strings are left alone (a data: URI can hold "3vh").
let thumbVP = null;
function vpPx(css) {
  if (!thumbVP || !css || !/v(w|h|min|max|i|b)/i.test(css)) return css;
  const { w, h } = thumbVP;
  const per = { w, h, i: w, b: h, min: Math.min(w, h), max: Math.max(w, h) };
  return css.replace(/url\([^)]*\)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(^|[^\w.#-])(-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)[dsl]?v(w|h|min|max|i|b)\b/gi,
    (m, pre, n, u) => n === undefined ? m : pre + +(parseFloat(n) * per[u.toLowerCase()] / 100).toFixed(3) + 'px');
}
function prepareThumbStyles(doc) {
  const out = [], fonts = [], imports = [], links = [];
  // Only adapted decks: a <deck-stage> deck lays its slides out at a fixed size and keeps what it had.
  try { const w = doc.defaultView; thumbVP = adaptHint && w.innerWidth ? { w: w.innerWidth, h: w.innerHeight } : null; } catch (e) { thumbVP = null; }
  const walk = (rules, base, sink) => {
    for (const r of rules) {
      try {
        if (r.type === 1) { // style rule
          const sel = r.selectorText, txt = r.cssText;
          sink.push(cssUrls(mapSelector(sel) + vpPx(txt.startsWith(sel) ? txt.slice(sel.length) : '{' + r.style.cssText + '}'), base));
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
    '\n.dp-html,.dp-body{overflow:hidden!important}' +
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
    const st2 = n.getAttribute('style'); if (st2 && thumbVP) { const v = vpPx(st2); if (v !== st2) n.setAttribute('style', v); }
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
  // Marp's WebKit polyfill scales each slide's section to fit the view it is in, with an inline
  // transform. A thumbnail lays the slide out at its design size and scales it as a whole.
  if (adaptHint && adaptHint.kind === 'marp') {
    s.querySelectorAll('foreignObject > section').forEach(x => {
      ['transform', 'transform-origin', 'zoom'].forEach(p => x.style.removeProperty(p));
      if (!x.getAttribute('style')) x.removeAttribute('style');
    });
  }
  // Charts drawn on a canvas keep their pixels; videos show their poster, or a dark frame.
  const liveCanvas = src.querySelectorAll('canvas');
  s.querySelectorAll('canvas').forEach((c, k) => {
    const img = document.createElement('img'); copyAttrs(c, img, ['class', 'style', 'id', 'width', 'height']);
    try { img.src = liveCanvas[k].toDataURL(); } catch (e) {}
    c.replaceWith(img);
  });
  const liveVideo = src.querySelectorAll('video'), liveFrame = src.querySelectorAll('iframe,object,embed');
  s.querySelectorAll('video').forEach((v, k) => {
    // Kept a <video>, with nothing to load, so the deck's own rules for it (".pair video {…}") still
    // size it; it shows its poster. A video with no poster shows a play glyph, so its thumbnail
    // does not look broken.
    v.removeAttribute('src'); v.removeAttribute('autoplay'); v.setAttribute('preload', 'none'); v.muted = true;
    v.querySelectorAll('source,track').forEach(x => x.remove());
    const lv = liveVideo[k], lw = lv && (lv.offsetWidth || lv.videoWidth), lh = lv && (lv.offsetHeight || lv.videoHeight);
    if (lw && lh && !v.style.aspectRatio) v.style.aspectRatio = lw + ' / ' + lh;
    if (!v.getAttribute('poster')) v.style.background = PLAY_GLYPH + ' center / auto 22% no-repeat, #1C1C21';
  });
  s.querySelectorAll('iframe,object,embed').forEach((n, k) => n.replaceWith(standIn(n, '#1C1C21', liveFrame[k])));
  s.querySelectorAll('script,audio,noscript').forEach(n => n.remove());
  s.querySelectorAll('[data-pe],[contenteditable]').forEach(n => {
    n.removeAttribute('data-pe'); n.removeAttribute('contenteditable'); n.removeAttribute('spellcheck');
  });
  absolutize(s, base);
  return finishThumb(d, document.importNode(s, true), srcDoc, src);
}
function finishThumb(d, s, srcDoc, src) {
  const ad = adaptHint;
  s.setAttribute('data-deck-active', '');
  s.removeAttribute('data-deck-skip');
  if (ad) {
    // Shown as the deck shows its slide on show: with its active class (on, present…) and
    // without the ones that hide it.
    for (const t of ad.inactiveTokens || []) s.classList.remove(t);
    for (const c of clsList(s)) if (INACTIVE_WORDS.has(c)) s.classList.remove(c);
    for (const t of ad.activeTokens || []) setTok(s, t, true);
    ['hidden', 'aria-hidden', 'inert'].forEach(a => s.removeAttribute(a));
    if (s.style && s.style.display === 'none') { if (ad.shownDisplay) s.style.display = ad.shownDisplay; else s.style.removeProperty('display'); }
  }
  // reveal.js centres each slide vertically by its height (see fillThumb).
  const center = !!(ad && ad.center);
  important(s, Object.assign({ position: 'absolute', left: '0', width: dw + 'px', margin: '0', transform: 'none', visibility: 'visible', opacity: '1' },
    center ? { height: 'auto' } : { top: '0', height: dh + 'px' }));
  const box = { position: 'absolute', left: '0', top: '0', right: 'auto', bottom: 'auto', width: dw + 'px', height: dh + 'px',
    'min-width': '0', 'min-height': '0', 'max-width': 'none', 'max-height': 'none', margin: '0', padding: '0', display: 'block',
    overflow: 'hidden', transform: 'none', visibility: 'visible', opacity: '1' };
  let stage = null, inner = null;
  if (ad) {
    // The container and its ancestors, rebuilt (tag, id, classes), so the deck's own selectors
    // such as "#stage > section:not(.on)" or ".reveal .slides > section" still match.
    for (const a of ad.chain || []) {
      const n = document.createElement(a.tag);
      if (a.id) n.id = a.id;
      if (a.cls) n.setAttribute('class', a.cls);
      for (const [k, v] of a.attrs || []) { try { n.setAttribute(k, v); } catch (e) {} }
      important(n, box);
      if (inner) inner.appendChild(n); else stage = n;
      inner = n;
    }
    if (inner) {
      // Empty, hidden stand-ins for the slide's siblings in the container, so "section:nth-child(even)"
      // and the like still match as they do in the deck.
      const par = src && src.parentElement, sib = par && par.__dpAdapter ? [...par.children] : [], at = sib.indexOf(src);
      const ghost = x => {
        const t = tagOf(x).toLowerCase();
        const g = document.createElement(/^[a-z][a-z0-9-]*$/.test(t) && !/^(script|style|link|meta|base|iframe|frame|object|embed|img|video|audio|source|track|template|slot|math)$/.test(t) ? t : 'template');
        g.setAttribute('aria-hidden', 'true'); g.style.setProperty('display', 'none', 'important'); return g;
      };
      if (at < 0) inner.appendChild(s);
      else sib.forEach((x, k) => inner.appendChild(k === at ? s : ghost(x)));
    }
  } else {
    stage = document.createElement('deck-stage');
    stage.setAttribute('width', dw); stage.setAttribute('height', dh); stage.setAttribute('no-rail', '');
    important(stage, { position: 'absolute', left: '0', top: '0', width: dw + 'px', height: dh + 'px', display: 'block',
      overflow: 'hidden', transform: 'none' });
    stage.appendChild(s);
  }
  const body = document.createElement('div'), root = document.createElement('div');
  body.className = ('dp-body ' + ((srcDoc.body && srcDoc.body.className) || '')).trim();
  root.className = ('dp-html ' + (srcDoc.documentElement.className || '')).trim();
  for (const [from, to] of [[srcDoc.documentElement, root], [srcDoc.body, body]]) {
    if (!from) continue;
    for (const a of from.attributes) if (/^data-/.test(a.name) || a.name === 'lang' || a.name === 'dir') to.setAttribute(a.name, a.value);
  }
  root.style.width = dw + 'px'; root.style.height = dh + 'px';
  body.appendChild(stage || s); root.appendChild(body);
  root.__slide = s;
  root.__center = center;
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
  node.style.transform = 'scale(' + ((shownThumbW || thumbWidth()) / dw) + ')';
  sr.appendChild(node);
  const sec = node.__slide || node.querySelector('section');
  if (sec && getComputedStyle(sec).display === 'none') sec.style.setProperty('display', 'block', 'important');
  if (sec && node.__center) {
    // As reveal.js places a slide: centred by its height, measured now it is laid out (again once
    // the deck's fonts are in).
    const place = () => { if (sec.isConnected) sec.style.setProperty('top', Math.max((dh - sec.scrollHeight) / 2, 0) + 'px', 'important'); };
    place();
    try { document.fonts.ready.then(place); } catch (e) {}
  }
}

/* ── Thumbnail strip ────────────────────────────────────────────────────────────────────────
   Thumbnails are keyed by the slide's place in the file, so a reorder moves the existing nodes
   (and their shadow roots) instead of refilling them. Any change of order glides into place
   (FLIP), whichever way it was made. */
const thumbEls = new Map();
let lastOrderSig = '', drag = null, swallowClick = false, justMoved = -1, settleD = -1, refocusD = -1;
const PLAY_GLYPH = 'url("data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="11" fill="rgba(255,255,255,.14)"/>' +
  '<path d="M9.5 7.3v9.4l7.3-4.7z" fill="rgba(255,255,255,.6)"/></svg>') + '")';

function makeThumb(d) {
  const n = document.createElement('div');
  n.className = 'thumb'; n.dataset.d = d; n.tabIndex = -1;
  n.setAttribute('role', 'option');
  n.title = 'Click to show · drag to reorder · right-click for more';
  n.innerHTML = '<span class="t-caret"></span><span class="t-tag">' + svgUse('i-eye-slash') + '</span><span class="t-grip">' + svgUse('i-grip') +
    '</span><div class="t-box"></div><span class="t-cap"><span class="t-num"></span><span class="t-label"></span></span>';
  n.addEventListener('click', () => {
    if (swallowClick) return;
    // Clicking shows the slide; a thumbnail focused earlier from the keyboard lets go, so the
    // arrow keys, slide numbers and Shift + arrows act on the slide being shown.
    const a = document.activeElement;
    if (a && a !== n && E.strip.contains(a)) a.blur();
    go(+n.dataset.pos);
  });
  // Focus comes only from the keyboard (Tab); a mouse press (left or right) must not leave a
  // thumbnail focused. It still takes focus off a field or text block in the slide, so Esc
  // reaches a drag and text being edited is kept.
  n.addEventListener('mousedown', e => {
    if (e.button !== 0 && e.button !== 2) return;
    e.preventDefault();
    try { const d = docOf(E.cur), a = d && d.activeElement; if (a && a !== d.body) a.blur(); } catch (err) {}
  });
  n.addEventListener('pointerdown', e => thumbDown(e, n));
  n.addEventListener('contextmenu', e => { e.preventDefault(); if (!drag) openThumbMenu(+n.dataset.pos, e.clientX, e.clientY); });
  n.addEventListener('keydown', e => thumbKey(e, n));
  n.addEventListener('focus', () => { [...E.strip.children].forEach(m => { m.tabIndex = m === n ? 0 : -1; }); });
  return n;
}

function renderStrip() {
  const o = S.order, h = S.hidden;
  const sigNow = [S.mode, o.join(','), Object.keys(h).filter(k => h[k]).join(','), S.i, S.slides.length, S.slides.map(x => x.label).join('␟').length].join('|');
  if (sigNow === stripSig) return;
  stripSig = sigNow;
  const strip = E.strip;
  if (S.mode !== 'stage') { strip.textContent = ''; thumbEls.clear(); lastOrderSig = ''; return; }
  const orderSig = o.join(','), reflow = !!lastOrderSig && orderSig !== lastOrderSig;
  // FIRST: where each thumbnail is on screen now, drag offsets included.
  let before = null;
  if (reflow && !reduced()) {
    before = new Map();
    for (const [d, n] of thumbEls) { const r = n.getBoundingClientRect(); before.set(d, r.left + r.width / 2); }
  }
  if (reflow) for (const n of thumbEls.values()) { n.style.transition = 'none'; n.style.transform = ''; n.classList.remove('caret-l', 'caret-r'); }
  if (settleD >= 0) { const n = thumbEls.get(settleD); if (n) n.classList.remove('is-lifted'); }
  const keep = new Set(o);
  for (const [d, n] of thumbEls) if (!keep.has(d)) { n.remove(); thumbEls.delete(d); }
  const vis = o.filter(d => !h[d]).length;
  let vn = 0;
  o.forEach((d, k) => {
    let n = thumbEls.get(d);
    if (!n) { n = makeThumb(d); thumbEls.set(d, n); }
    if (strip.children[k] !== n) strip.insertBefore(n, strip.children[k] || null);
    const sl = S.slides[d] || {}, hid = !!h[d], cur = k === S.i;
    n.dataset.pos = k;
    n.classList.toggle('is-current', cur);
    n.classList.toggle('is-hidden', hid);
    if (cur && !strip.contains(document.activeElement)) n.tabIndex = 0;
    else if (!cur && n !== document.activeElement) n.tabIndex = -1;
    n.setAttribute('aria-selected', cur ? 'true' : 'false');
    if (cur) n.setAttribute('aria-current', 'true'); else n.removeAttribute('aria-current');
    const num = hid ? '' : String(++vn);
    text(n.querySelector('.t-num'), hid ? '–' : num);
    text(n.querySelector('.t-label'), sl.label || '');
    n.setAttribute('aria-label', (hid ? 'Hidden' : num + ' of ' + vis) + ', ' + (sl.label || 'slide'));
    const box = n.querySelector('.t-box'), want = d + ':' + (thumbVer[d] || 0);
    if (box.__want !== want) { box.__want = want; fillThumb(box, d); }
  });
  if (before) {
    // LAST, INVERT, PLAY.
    strip.offsetWidth;
    const moving = [];
    for (const [d, n] of thumbEls) {
      const b = before.get(d); if (b === undefined) continue;
      const r = n.getBoundingClientRect(), dx = Math.round(b - (r.left + r.width / 2)), settle = d === settleD;
      if (!dx && !settle) { n.style.transition = ''; continue; }
      n.style.transform = settle ? 'translate3d(' + dx + 'px,-6px,0) scale(1.04)' : 'translate3d(' + dx + 'px,0,0)';
      moving.push([n, settle]);
    }
    strip.offsetWidth;
    for (const [n, settle] of moving) {
      n.style.transition = settle ? 'transform 320ms ' + EASE_SPRING : 'transform 280ms ' + EASE_OUT;
      n.style.transform = '';
      if (settle) n.classList.add('is-settling');
      setTimeout(() => { if (!drag || drag.n !== n) { n.style.transition = ''; n.classList.remove('is-settling'); } }, settle ? 340 : 300);
    }
  } else if (reflow) for (const n of thumbEls.values()) n.style.transition = '';
  if (settleD >= 0) { const n = thumbEls.get(settleD); if (n) { n.classList.remove('is-lifted'); if (!before) n.style.transform = ''; } settleD = -1; }
  lastOrderSig = orderSig;
  if (justMoved >= 0) {
    const n = thumbEls.get(justMoved); justMoved = -1;
    if (n) {
      n.classList.add('just-moved'); setTimeout(() => n.classList.remove('just-moved'), 600);
      const l = n.offsetLeft - strip.scrollLeft;
      if (l < 0 || l + n.offsetWidth > strip.clientWidth) reveal(+n.dataset.pos);
    }
  } else if (reflow) reveal(S.i);
  if (refocusD >= 0) { const n = thumbEls.get(refocusD); refocusD = -1; if (n) n.focus({ preventScroll: true }); }
  updateStripFades();
}
function focusThumb(pos) {
  const n = E.strip.children[clamp(pos, 0, E.strip.children.length - 1)];
  if (n) { n.focus({ preventScroll: true }); const l = n.offsetLeft - E.strip.scrollLeft; if (l < 0 || l + n.offsetWidth > E.strip.clientWidth) n.scrollIntoView({ inline: 'nearest', block: 'nearest' }); }
}
// Keys on a focused thumbnail act on that slide; plain arrows, Space and Page keys still step the
// deck, so a clicker keeps working wherever focus is.
function thumbKey(e, n) {
  const pos = +n.dataset.pos, k = e.key;
  if (e.metaKey || e.ctrlKey) return;
  const stop = () => { e.preventDefault(); e.stopPropagation(); };
  if (k === 'Enter') { if (S.jump) return; stop(); go(pos); return; } // a typed slide number goes first
  if ((k === 'ArrowLeft' || k === 'ArrowRight') && (e.altKey || e.shiftKey)) {
    stop();
    const dir = k === 'ArrowRight' ? 1 : -1;
    if (e.shiftKey) { refocusD = +n.dataset.d; moveAt(pos, pos + dir); }
    else focusThumb(pos + dir);
    return;
  }
  if ((k === 'h' || k === 'H') && !e.altKey) { stop(); toggleHidden(pos); return; }
  if (k === 'ContextMenu' || (e.shiftKey && k === 'F10')) { stop(); const r = n.getBoundingClientRect(); openThumbMenu(pos, r.left + 16, r.top + 16, true); }
}

/* Dragging a thumbnail: it lifts after a few pixels of travel, follows the pointer 1:1, the
   others part to make room, and on release it settles into its new place. A plain click still
   shows the slide. */
function thumbDown(e, n) {
  if (e.button !== 0 || e.ctrlKey || e.metaKey || S.mode !== 'stage' || drag) return;
  drag = { n, d: +n.dataset.d, pos: +n.dataset.pos, x0: e.clientX, y0: e.clientY, px: e.clientX, id: e.pointerId,
    lifted: false, t: +n.dataset.pos, s0: E.strip.scrollLeft, raf: 0 };
  window.addEventListener('pointermove', dragMove, true);
  window.addEventListener('pointerup', dragUp, true);
  window.addEventListener('pointercancel', dragCancelEv, true);
}
function dragMove(e) {
  const g = drag; if (!g || e.pointerId !== g.id) return;
  g.px = e.clientX;
  if (!g.lifted) { if (Math.abs(e.clientX - g.x0) < 4) return; lift(); }
  e.preventDefault();
  updateDrag();
}
function lift() {
  const g = drag;
  g.lifted = true; swallowClick = true;
  try { g.n.setPointerCapture(g.id); } catch (err) {}
  g.nodes = [...E.strip.children];
  g.W = g.n.offsetWidth + THUMB_GAP;
  g.n.style.transition = 'none';
  g.n.classList.add('is-lifted');
  document.documentElement.classList.add('is-reordering');
  closeThumbMenu();
  g.raf = requestAnimationFrame(autoTick);
}
function updateDrag() {
  const g = drag; if (!g || !g.lifted) return;
  const dx = g.px - g.x0 + (E.strip.scrollLeft - g.s0), n = g.nodes.length;
  const t = clamp(g.pos + Math.round(dx / g.W), 0, n - 1);
  g.n.style.transform = reduced() ? 'translate3d(' + dx + 'px,0,0)' : 'translate3d(' + dx + 'px,-6px,0) scale(1.04)';
  if (t === g.t && g.parted) return;
  g.t = t; g.parted = true;
  g.nodes.forEach((m, k) => {
    if (m === g.n) return;
    const shift = (k > g.pos && k <= t) ? -g.W : (k < g.pos && k >= t) ? g.W : 0;
    m.style.transform = shift ? 'translate3d(' + shift + 'px,0,0)' : '';
    // With reduced motion the others jump, so a bar shows where the slide will land.
    m.classList.toggle('caret-l', reduced() && t !== g.pos && k === (t > g.pos ? t + 1 : t) && t < g.pos);
    m.classList.toggle('caret-r', reduced() && t !== g.pos && k === t && t > g.pos);
  });
}
// Near either end of the strip it scrolls, faster the closer the pointer is to the edge.
function autoTick() {
  const g = drag; if (!g || !g.lifted) return;
  const r = E.strip.getBoundingClientRect(), zone = 64;
  let v = 0;
  if (g.px < r.left + zone) v = -Math.round(16 * Math.min(1, (r.left + zone - g.px) / zone));
  else if (g.px > r.right - zone) v = Math.round(16 * Math.min(1, (g.px - (r.right - zone)) / zone));
  if (v) { const was = E.strip.scrollLeft; E.strip.scrollLeft = was + v; if (E.strip.scrollLeft !== was) updateDrag(); }
  g.raf = requestAnimationFrame(autoTick);
}
// `held`: the gesture ends while the button is still down (Esc, or a deck being opened).
function endGesture(held) {
  window.removeEventListener('pointermove', dragMove, true);
  window.removeEventListener('pointerup', dragUp, true);
  window.removeEventListener('pointercancel', dragCancelEv, true);
  const g = drag; drag = null;
  if (g && g.raf) cancelAnimationFrame(g.raf);
  document.documentElement.classList.remove('is-reordering');
  if (g && g.nodes) g.nodes.forEach(m => m.classList.remove('caret-l', 'caret-r'));
  if (g && g.lifted && !held) { try { g.n.releasePointerCapture(g.id); } catch (err) {} }
  if (held && g && g.lifted) {
    // The click that follows the release would show the slide the drag was cancelled on. The
    // thumbnail keeps the pointer until then, so the release comes here and its click is
    // swallowed; if the release is lost anyway (a new deck replaced the strip), the next
    // press starts afresh.
    const types = ['pointerup', 'pointercancel', 'pointerdown'];
    const done = ev => {
      if (ev.pointerId !== g.id) return;
      types.forEach(t => window.removeEventListener(t, done, true));
      if (ev.type === 'pointerdown') swallowClick = false; else setTimeout(() => { swallowClick = false; }, 0);
    };
    types.forEach(t => window.addEventListener(t, done, true));
  } else setTimeout(() => { swallowClick = false; }, 0);
  return g;
}
function dragUp(e) {
  if (!drag || e.pointerId !== drag.id) return;
  const g = endGesture();
  if (!g.lifted) return;
  e.preventDefault();
  if (g.t !== g.pos) { settleD = g.d; moveAt(g.pos, g.t, 'drag'); }
  else springBack(g);
}
function springBack(g) {
  g.nodes.forEach(m => {
    if (m === g.n || !m.style.transform) return;
    m.style.transition = 'transform 240ms ' + EASE_OUT; m.style.transform = '';
    setTimeout(() => { m.style.transition = ''; }, 260);
  });
  const n = g.n;
  n.classList.remove('is-lifted'); n.classList.add('is-settling');
  n.style.transition = 'transform 320ms ' + EASE_SPRING;
  n.style.transform = '';
  setTimeout(() => { n.style.transition = ''; n.classList.remove('is-settling'); }, 340);
}
function cancelDrag(held = true) { const g = endGesture(held); if (g && g.lifted) springBack(g); }
function dragCancelEv(e) { if (drag && e.pointerId === drag.id) cancelDrag(false); }

/* Right-click on a thumbnail: act on that slide without showing it to the audience. */
function thumbMenuOpen() { return !E.thumbMenu.hidden && !E.thumbMenu.__leave; }
function openThumbMenu(pos, x, y, byKey) {
  const d = S.order[pos]; if (d === undefined || S.mode !== 'stage') return;
  const hid = !!S.hidden[d], n = S.order.length, m = E.thumbMenu;
  m.textContent = '';
  const title = document.createElement('span'); title.className = 'menu-title ellipsis'; title.style.maxWidth = '240px';
  title.textContent = (S.slides[d] || {}).label || 'Slide'; m.appendChild(title);
  const items = [
    ['Show this slide', () => go(pos), pos === S.i, 'i-display'],
    null,
    [hid ? 'Unhide slide' : 'Hide slide', () => toggleHidden(pos), false, hid ? 'i-eye' : 'i-eye-slash'],
    null,
    ['Move to start', () => moveAt(pos, 0), pos === 0],
    ['Move earlier', () => moveAt(pos, pos - 1), pos === 0, 'i-arrow-l'],
    ['Move later', () => moveAt(pos, pos + 1), pos === n - 1, 'i-arrow-r'],
    ['Move to end', () => moveAt(pos, n - 1), pos === n - 1]
  ];
  items.forEach(it => {
    if (!it) { const s = document.createElement('div'); s.className = 'menu-sep'; m.appendChild(s); return; }
    const b = document.createElement('button');
    b.className = 'menu-item' + (it[3] ? ' has-ico' : ''); b.setAttribute('role', 'menuitem'); b.disabled = !!it[2];
    b.innerHTML = svgUse(it[3] || 'i-check') + '<span></span>'; b.lastChild.textContent = it[0];
    b.addEventListener('click', () => { closeThumbMenu(); it[1](); });
    m.appendChild(b);
  });
  setShown(m, true);
  const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = Math.max(8, Math.min(x, innerWidth - w - 8)) + 'px';
  m.style.top = Math.max(8, Math.min(y, innerHeight - h - 8)) + 'px';
  m.style.transformOrigin = (x > innerWidth - w - 8 ? 'right' : 'left') + ' ' + (y > innerHeight - h - 8 ? 'bottom' : 'top');
  if (byKey) { const f = m.querySelector('.menu-item:not(:disabled)'); if (f) f.focus(); }
}
function closeThumbMenu() { if (E.thumbMenu && !E.thumbMenu.hidden) setShown(E.thumbMenu, false); }
// ↑ / ↓ move between items of any open menu.
function menuKeys(e) {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const items = [...e.currentTarget.querySelectorAll('.menu-item:not(:disabled)')].filter(b => b.offsetParent);
  if (!items.length) return;
  e.preventDefault(); e.stopPropagation();
  const at = items.indexOf(document.activeElement);
  items[at < 0 ? 0 : clamp(at + (e.key === 'ArrowDown' ? 1 : -1), 0, items.length - 1)].focus();
}

/* ── Toasts: one at a time, above the strip (or the window bottom in the basic view). ───── */
function toast(msg, o) {
  o = o || {};
  const kind = o.kind || 'info';
  [...E.toasts.children].forEach(c => { clearTimeout(c.__t); c.remove(); });
  const el = document.createElement('div');
  el.className = 'toast'; el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.innerHTML = svgUse(kind === 'ok' ? 'i-ok' : kind === 'info' ? 'i-info' : 'i-warn', 'toast-ico ' + kind) + '<span class="toast-msg"><span></span></span>';
  const m = el.querySelector('.toast-msg');
  m.firstChild.textContent = msg;
  if (o.sub) { const s = document.createElement('span'); s.className = 'toast-sub'; s.textContent = ' · ' + o.sub; m.appendChild(s); }
  const action = o.undo ? { label: 'Undo', fn: undo } : o.action;
  if (action) {
    const b = document.createElement('button'); b.className = 'btn'; b.textContent = action.label;
    b.addEventListener('click', () => { dismissToast(el, true); action.fn(); });
    el.appendChild(b);
  }
  const ms = o.ms || (kind === 'ok' ? 3500 : kind === 'error' ? 0 : 6000);
  if (!ms || kind === 'error') {
    const x = document.createElement('button'); x.className = 'btn btn-ghost btn-icon'; x.setAttribute('aria-label', 'Dismiss');
    x.innerHTML = svgUse('i-xmark'); x.addEventListener('click', () => dismissToast(el));
    el.appendChild(x);
  }
  const arm = t => { clearTimeout(el.__t); if (ms) el.__t = setTimeout(() => dismissToast(el), t); };
  el.addEventListener('mouseenter', () => clearTimeout(el.__t));
  el.addEventListener('mouseleave', () => arm(2000));
  E.toasts.appendChild(el);
  arm(ms);
  return el;
}
function dismissToast(el, now) {
  if (el.__gone) return; el.__gone = true; clearTimeout(el.__t);
  if (now || reduced()) { el.remove(); return; }
  el.classList.add('is-leaving'); setTimeout(() => el.remove(), 170);
}

/* ── A small confirmation sheet. The safe choice is the default. ──────────────────────────── */
let confirmCb = null, confirmReturn = null;
function confirmSheet(o) {
  confirmCb = o.onOk; confirmReturn = document.activeElement;
  E.confirmTitle.textContent = o.title; E.confirmBody.textContent = o.body || '';
  E.confirmOk.textContent = o.ok; E.confirmCancel.textContent = o.cancel || 'Cancel';
  set({ confirm: true });
  requestAnimationFrame(() => E.confirmCancel.focus());
}
function closeConfirm(ok) {
  const cb = confirmCb; confirmCb = null;
  set({ confirm: false });
  try { if (confirmReturn && confirmReturn.focus && confirmReturn !== document.body) confirmReturn.focus({ preventScroll: true }); else E.confirmCancel.blur(); } catch (e) {}
  if (ok && cb) cb();
}

/* ── Talking to the app ───────────────────────────────────────────────────────────────────── */
let lastDirty = null, liveT = 0, liveLast = 0;
// The window's edited dot.
function postDirty(v) { if (v === lastDirty) return; lastDirty = v; post({ cmd: 'dirty', value: v }); }
// Where the talk is, so the app can put it back after a web-content crash (kept in memory only).
function postLive(now) {
  if (!isNative || !S.loaded) return;
  const send = () => {
    liveLast = Date.now(); liveT = 0;
    post({ cmd: 'live', deckIndex: S.order[S.i], pos: S.i, elapsed: timerNow(), running: S.running, audience: audienceOpen(), black: S.black });
  };
  if (now || Date.now() - liveLast > 2000) { clearTimeout(liveT); send(); }
  else if (!liveT) liveT = setTimeout(send, 2000 - (Date.now() - liveLast));
}

/* ── Notes panel extras ──────────────────────────────────────────────────────────────────── */
// Notes longer than the panel end on a whole line, with the More pill in a strip of its own
// below them, never over half a line of text. Lines are 1.5 × the text size (presenter.css).
const NOTES_PAD = 18, MORE_STRIP = 40;
const notesLine = () => (parseFloat(getComputedStyle(E.notes).fontSize) || S.notesSize) * 1.5;
function updateNotesMore() {
  const n = E.notes, w = E.notesWrap, H = w.clientHeight;
  if (!H) return;
  const lh = notesLine(), snapped = w.classList.contains('is-snap');
  // The text's own height: the bottom padding is dropped while snapped.
  const textH = n.scrollHeight - NOTES_PAD - (snapped ? 0 : NOTES_PAD);
  const over = !n.classList.contains('is-empty') && textH + 2 * NOTES_PAD > H + 1;
  const lines = over ? Math.floor((H - NOTES_PAD - MORE_STRIP) / lh) : 0;
  const snap = lines >= 1;
  if (snap) {
    const h = NOTES_PAD + lines * lh;
    if (n.style.height !== h + 'px') n.style.height = h + 'px';
    E.notesMore.style.bottom = Math.max(4, Math.round((H - h - 24) / 2)) + 'px';
  } else if (n.style.height) { n.style.height = ''; E.notesMore.style.bottom = ''; }
  w.classList.toggle('is-snap', snap);
  const more = over && n.scrollHeight - n.scrollTop - n.clientHeight > 4;
  w.classList.toggle('is-more', more);
  E.notesMore.hidden = !more;
  n.classList.toggle('is-scrolled', over && n.scrollTop > 1);
}
function hiddenDiff(h) {
  const fh = new Set(fileHidden); let added = 0, removed = 0;
  for (const k of Object.keys(h)) if (h[k] && !fh.has(+k)) added++;
  for (const k of fileHidden) if (!h[k]) removed++;
  const n = added + removed;
  return { n, text: !removed ? plural(added, 'slide') + ' hidden' : !added ? plural(removed, 'slide') + ' shown' : plural(n, 'visibility change') };
}

/* ── Rendering ──────────────────────────────────────────────────────────────────────────── */
let lastNotesFor = -1, timeSaid = '';
function render() {
  // A deck that shows notes only in its own panel: read it once the views have moved.
  if (liveNotes) scheduleHarvest();
  const s = S, o = s.order, h = s.hidden, total = o.length, here = o[s.i], cur = s.slides[here] || {};
  const mirror = s.mode === 'mirror', stage = s.loaded && !mirror;
  const reordered = o.some((v, k) => v !== k), edited = s.edited > 0;
  const vis = o.filter(d => !h[d]), at = vis.indexOf(here), hereHidden = total > 0 && !!h[here];
  const hid = stage ? hiddenDiff(h) : { n: 0, text: '' };
  const name = (deck && deck.title) || (s.fileName ? s.fileName.replace(/\.html?$/i, '') : '');

  E.app.classList.toggle('is-native', isNative);
  E.app.classList.toggle('is-loaded', s.loaded || s.reloading);
  E.app.classList.toggle('is-mirror', mirror);
  E.app.classList.toggle('is-editing', s.editing);
  text(E.deckName, name || 'No deck loaded');
  E.deckName.title = name;
  text(E.clock, s.now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));

  // Timer. With a talk length set, the time left is the big number.
  const el = s.elapsed, counting = s.target > 0, left = s.target * 60 - el;
  text(E.timer, counting ? (left >= 0 ? mmss(left) : '+' + mmss(-left)) : mmss(el));
  E.timerSub.hidden = !counting; text(E.timerSub, left >= 0 ? 'left' : 'over');
  E.remain.hidden = !counting; text(E.remain, mmss(el) + ' elapsed');
  const warn = counting && left >= 0 && left <= Math.max(120, s.target * 6);
  E.timerBox.classList.toggle('is-warn', warn);
  E.timerBox.classList.toggle('is-over', counting && left < 0);
  E.timerBar.hidden = !counting;
  if (counting) E.timerBar.firstChild.style.width = (Math.min(1, el / (s.target * 60)) * 100).toFixed(2) + '%';
  const said = counting && s.running ? (left === 120 ? '2' : left === 0 ? '0' : '') : '';
  if (said && said !== timeSaid) say(said === '2' ? 'Two minutes left' : 'Time is up');
  timeSaid = said || (counting && left > 120 ? '' : timeSaid);
  const tUse = E.btnTimer.querySelector('use'), tIco = s.running ? '#i-pause' : '#i-play';
  if (tUse.getAttribute('href') !== tIco) tUse.setAttribute('href', tIco);
  const tLabel = s.running ? 'Pause timer' : el ? 'Resume timer' : 'Start timer';
  if (E.btnTimer.getAttribute('aria-label') !== tLabel) { E.btnTimer.setAttribute('aria-label', tLabel); E.btnTimer.title = tLabel + ' (⌥⌘T)'; }
  E.btnTimerReset.hidden = !el;
  E.timer.title = counting ? mmss(el) + ' elapsed of ' + s.target + ' min' : 'Elapsed';
  text(E.targetLabel, s.target ? s.target + ' min' : 'Length');
  renderTargetMenu();
  setShown(E.targetMenu, s.targetMenu);
  E.btnTarget.setAttribute('aria-expanded', s.targetMenu ? 'true' : 'false');
  [...E.targetMenu.querySelectorAll('.menu-item')].forEach(b => {
    const onIt = +b.dataset.min === s.target; b.classList.toggle('is-on', onIt); b.setAttribute('aria-checked', onIt ? 'true' : 'false');
  });

  // Previous and Next dim at either end of the visible slides. With the audience screen black
  // they stay live: the first press brings the screen back.
  const noPrev = !s.loaded || (stage && !s.black && stepFrom(s.i, -1) < 0);
  const noNext = !s.loaded || (stage && !s.black && stepFrom(s.i, 1) < 0);
  E.btnPrev.setAttribute('aria-disabled', noPrev ? 'true' : 'false');
  E.btnNext.setAttribute('aria-disabled', noNext ? 'true' : 'false');

  E.btnPointer.classList.toggle('is-on', s.pointer);
  E.btnPointer.setAttribute('aria-pressed', s.pointer ? 'true' : 'false');
  E.btnSwitch.hidden = !(s.loaded && s.folder && s.folder.items && s.folder.items.length > 1);
  setShown(E.jump, !!s.jump);
  if (s.jump && E.jump.__v !== s.jump) { E.jump.__v = s.jump; E.jump.innerHTML = 'Go to slide <b></b> <span class="dim">· Return</span>'; E.jump.querySelector('b').textContent = s.jump; }

  // Position: "Slide 3 of 49".
  E.pos.classList.toggle('is-hidden-slide', stage && hereHidden);
  E.pos.classList.toggle('is-mirror', s.loaded && mirror);
  if (!s.loaded) { text(E.posMain, s.reloading ? E.posMain.textContent : ''); text(E.posOf, s.reloading ? E.posOf.textContent : ''); }
  else if (mirror) { text(E.posMain, 'Basic view'); text(E.posOf, ''); }
  else if (hereHidden) { text(E.posMain, 'Hidden slide'); text(E.posOf, ''); }
  else if (total) { text(E.posMain, 'Slide ' + (at + 1)); text(E.posOf, ' of ' + vis.length); }

  // Audience: a call to action while closed, a status chip while open.
  E.btnAudience.classList.toggle('is-live', s.audience);
  E.btnAudience.classList.toggle('btn-primary', !s.audience);
  E.btnAudience.classList.toggle('is-black', s.audience && s.black);
  text(E.audLabel, s.audience ? (s.black ? 'Audience screen black' : 'Audience live') : 'Open audience window');
  E.btnAudience.title = s.audience ? 'Show the audience window' : 'Open the audience window (⌥⌘P)';
  E.btnAudienceClose.hidden = !s.audience;
  setShown(E.blackVeil, s.black);

  text(E.curLabel, mirror ? '' : (hereHidden ? 'Hidden · ' : '') + (cur.label || ''));
  // Notes. While notes are being typed for the slide on screen, the panel is left alone.
  const typingNotes = s.editing && document.activeElement === E.notes && E.notes.__d === here;
  if (!typingNotes) {
    const empty = stage && !cur.notes && !s.editing;
    text(E.notes, mirror ? MIRROR_NOTE : (cur.notes || (empty ? 'No notes' : '')));
    E.notes.__d = mirror ? undefined : here;
    E.notes.classList.toggle('is-empty', !!empty);
    E.notes.classList.toggle('is-info', mirror);
  }
  const notesFor = mirror ? -1 : here;
  if (notesFor !== lastNotesFor) {
    // A new slide: its notes start at the top, and fade in.
    if (!typingNotes) {
      E.notes.scrollTop = 0;
      if (lastNotesFor !== -1 && stage) animate(E.notes, [{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: 180, easing: EASE_OUT });
    }
    lastNotesFor = notesFor === undefined ? -1 : notesFor;
  }
  E.notes.classList.toggle('is-editable', s.editing);
  E.notes.dataset.placeholder = s.editing ? 'Type notes for this slide' : '';
  E.notes.style.fontSize = s.notesSize + 'px';
  text(E.notesSize, s.notesSize + ' px');
  E.btnSmaller.disabled = s.notesSize <= 12;
  E.btnBigger.disabled = s.notesSize >= 72;
  requestAnimationFrame(updateNotesMore);

  // Layout.
  E.main.style.gridTemplateColumns = 'minmax(0,1fr) 20px minmax(280px,' + (s.side * 100).toFixed(2) + '%)';
  E.colHandle.setAttribute('aria-valuenow', Math.round(s.side * 100));
  // The CSS caps this on a short window so the notes keep their room.
  E.nextBox.style.setProperty('--next-scale', s.nextScale >= 0.995 ? '1' : s.nextScale.toFixed(4));
  E.nextBox.style.display = s.nextScale > 0 ? '' : 'none';
  E.rowHandle.setAttribute('aria-valuenow', Math.round(s.nextScale * 100));
  text(E.btnNextToggle, s.nextScale > 0 ? 'Hide' : 'Show');
  E.btnNextToggle.setAttribute('aria-expanded', s.nextScale > 0 ? 'true' : 'false');
  E.endCard.hidden = !(total > 0 && nextVisible(o, h, s.i) < 0);
  E.stripHandle.setAttribute('aria-valuenow', s.stripOpen ? s.thumbW : 0);

  // Editing.
  E.editHint.hidden = !s.editing;
  text(E.editHint, 'Click text on the slide or in Notes · Return keeps · Esc cancels' + (s.audience ? ' · the audience sees each change on Return' : ''));
  text(E.editLabel, s.editing ? 'Done' : 'Edit text');
  E.btnEdit.setAttribute('aria-pressed', s.editing ? 'true' : 'false');
  E.btnEdit.title = s.editing ? 'Finish editing (⌘E)' : 'Edit text on this slide and its notes (⌘E)';

  // Footer: count, arrange, unsaved changes.
  E.foot.classList.toggle('is-collapsed', !s.stripOpen);
  E.strip.hidden = !s.stripOpen;
  E.btnStripShow.hidden = s.stripOpen || !stage;
  const hc = vis.length < total ? total - vis.length : 0;
  text(E.slideCount, stage ? total + (hc ? ' · ' + hc + ' hidden' : '') : '');
  E.btnEarlier.disabled = !stage || s.i <= 0;
  E.btnLater.disabled = !stage || s.i >= total - 1;
  E.btnHide.disabled = !stage;
  const hideHref = hereHidden ? '#i-eye' : '#i-eye-slash';
  if (E.hideIco.getAttribute('href') !== hideHref) E.hideIco.setAttribute('href', hideHref);
  const hideLabel = hereHidden ? 'Show slide' : 'Hide slide';
  E.btnHide.setAttribute('aria-label', hideLabel); E.btnHide.title = hideLabel + ' (⇧⌘H)';
  const dirty = stage && (reordered || edited || hid.n > 0);
  setShown(E.changes, dirty);
  if (dirty) {
    const parts = [];
    if (reordered) parts.push('New order');
    if (hid.n) parts.push(hid.text);
    if (edited) parts.push(plural(s.edited, 'text edit'));
    text(E.changesText, parts.join(' · '));
    E.changes.title = 'Not saved to the deck file yet. Presenter keeps these changes for this deck until you save or revert.';
    E.btnSave.setAttribute('aria-disabled', s.canSave ? 'false' : 'true');
    text(E.btnSave, isNative ? 'Save' : 'Download copy');
    E.btnSave.title = !s.canSave ? 'This file can’t be written back. Your changes are kept in Presenter for this deck.'
      : isNative ? 'Save into the deck file (⌘S) · the previous version goes to Backups' : 'Download a copy of the deck with your changes';
    E.btnSaveCopy.hidden = !isNative || !s.canSave;
    E.btnResetOrder.hidden = !reordered;
    E.btnResetHidden.hidden = !hid.n;
    E.btnResetText.hidden = !edited;
    E.btnRevert.setAttribute('aria-haspopup', (reordered + edited + (hid.n > 0)) > 1 ? 'menu' : 'false');
  }
  setShown(E.revertMenu, s.revertMenu && dirty);
  E.btnRevert.setAttribute('aria-expanded', s.revertMenu && dirty ? 'true' : 'false');
  if (s.loaded || !s.reloading) postDirty(dirty);
  E.shield.hidden = !s.resizing;
  E.shield.style.cursor = s.resizing === 'col' ? 'col-resize' : 'row-resize';

  // Welcome card, loading and errors.
  setShown(E.drop, (!s.loaded && !s.reloading) || s.drag);
  E.drop.classList.toggle('is-dragging', s.drag);
  E.dropCard.classList.toggle('is-drag', s.drag);
  text(E.dropTitle, s.drag ? 'Drop to open' : 'Deck Presenter');
  E.dropError.hidden = !s.error || s.drag; text(E.dropErrorText, s.error);
  E.dropRetry.hidden = !s.error || s.drag;
  E.btnRetry.hidden = !(s.errorRetry && lastOpen);
  E.dropLoading.hidden = !s.loading || s.drag;
  text(E.dropLoadingText, s.slow >= 5 ? 'Still opening… ' + s.slow + ' s' : 'Opening ' + (name || 'deck') + '…');
  E.btnCancelOpen.hidden = !(s.slow >= 5);
  E.dropActions.hidden = s.loading || !!s.error || s.drag;
  E.dropHint.hidden = s.loading || !!s.error || s.drag;
  E.dropText.hidden = s.drag;
  setShown(E.help, s.help);
  setShown(E.confirm, !!s.confirm);
  renderRecent();
  renderPicker();
  renderStrip();
  document.title = name ? name + ' — Presenter' : 'Deck Presenter';
}

let recentSig = '';
function renderRecent() {
  const list = S.loaded || S.drag || S.loading ? [] : (S.recent || []).slice(0, 5);
  const sigNow = JSON.stringify(list);
  if (sigNow === recentSig) return;
  recentSig = sigNow;
  E.recent.hidden = !list.length;
  E.recent.textContent = '';
  if (!list.length) return;
  const t = document.createElement('span'); t.className = 'eyebrow'; t.textContent = 'Recent'; E.recent.appendChild(t);
  list.forEach(r => {
    const b = document.createElement('button'); b.className = 'recent-item'; b.title = r.path;
    b.innerHTML = svgUse(/\.zip$/i.test(r.path || '') || !/\.html?$/i.test(r.path || '') ? 'i-folder' : 'i-doc');
    const n = document.createElement('span'); n.className = 'recent-name'; n.textContent = r.name;
    const p = document.createElement('span'); p.className = 'recent-path'; p.textContent = r.display || r.path;
    b.append(n, p);
    b.addEventListener('click', () => post({ cmd: 'openPath', path: r.path }));
    E.recent.appendChild(b);
  });
}
function recentKey(e) {
  const rows = [...E.recent.querySelectorAll('.recent-item')]; if (!rows.length || E.recent.hidden) return;
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  e.preventDefault();
  const at = rows.indexOf(document.activeElement);
  rows[at < 0 ? 0 : clamp(at + (e.key === 'ArrowDown' ? 1 : -1), 0, rows.length - 1)].focus();
}

/* ── Events ─────────────────────────────────────────────────────────────────────────────── */
const on = (node, type, fn, opt) => node.addEventListener(type, fn, opt);
on(E.btnOpen, 'click', browse);
on(E.btnOpenFile, 'click', browse);
on(E.btnChooseOther, 'click', browseNow);
on(E.btnRetry, 'click', () => { if (lastOpen) openDeck(lastOpen); });
on(E.btnCancelOpen, 'click', cancelOpen);
on(E.file, 'change', e => openFile(e.target.files && e.target.files[0]));
on(E.btnTheme, 'click', cycleTheme);
on(E.btnTimer, 'click', () => setRunning(!S.running));
on(E.btnTimerReset, 'click', () => resetTimer(true));
on(E.btnAudience, 'click', openAudience);
on(E.btnAudienceClose, 'click', askCloseAudience);
on(E.btnPrev, 'click', () => advance(-1));
on(E.btnNext, 'click', () => advance(1));
on(E.btnReplay, 'click', replay);
on(E.btnEdit, 'click', () => setEditing(!S.editing));
[['col', E.colHandle], ['next', E.rowHandle], ['strip', E.stripHandle]].forEach(([kind, el]) => {
  on(el, 'pointerdown', e => startResize(kind, e));
  on(el, 'dblclick', () => resetHandle(kind));
  on(el, 'keydown', e => handleKey(kind, e));
  on(el, 'blur', () => hideTip(0));
});
on(E.btnNextToggle, 'click', toggleNext);
on(E.btnSmaller, 'click', () => stepNotes(-1));
on(E.btnBigger, 'click', () => stepNotes(1));
on(E.notesSize, 'click', () => { setNotesSize(20); flashNotesTip(); });
on(E.notes, 'scroll', updateNotesMore, { passive: true });
on(E.notesMore, 'click', () => scrollNotes(1, true));
// ⌘-scroll or pinch over the notes changes their size.
on(E.notes, 'wheel', e => {
  if (!(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  setNotesSize(S.notesSize * Math.exp(-e.deltaY * 0.01), true); flashNotesTip();
}, { passive: false });
let pinch0 = 0;
on(E.notes, 'gesturestart', e => { e.preventDefault(); pinch0 = S.notesSize; });
on(E.notes, 'gesturechange', e => { e.preventDefault(); if (pinch0) { setNotesSize(pinch0 * e.scale, true); flashNotesTip(); } });
on(E.notes, 'gestureend', e => { e.preventDefault(); pinch0 = 0; });
on(E.btnEarlier, 'click', () => moveAt(S.i, S.i - 1));
on(E.btnLater, 'click', () => moveAt(S.i, S.i + 1));
on(E.btnHide, 'click', () => toggleHidden());
on(E.btnRevert, 'click', e => {
  e.stopPropagation();
  const reordered = S.order.some((v, k) => v !== k), hd = hiddenDiff(S.hidden).n > 0, ed = S.edited > 0;
  if (reordered + hd + ed > 1) { set({ revertMenu: !S.revertMenu }); return; }
  if (reordered) resetOrder(); else if (hd) restoreHiddenFromFile(); else if (ed) resetText();
});
on(E.btnResetOrder, 'click', () => { set({ revertMenu: false }); resetOrder(); });
on(E.btnResetHidden, 'click', () => { set({ revertMenu: false }); restoreHiddenFromFile(); });
on(E.btnResetText, 'click', () => { set({ revertMenu: false }); resetText(); });
on(E.btnSave, 'click', () => {
  if (!S.canSave) { toast('This deck can’t be saved from here', { kind: 'warn', sub: 'Its slides couldn’t be matched in its file. Your changes are kept in Presenter for this deck.' }); return; }
  saveDeck('save');
});
on(E.btnSaveCopy, 'click', () => saveDeck('copy'));
on(E.btnPointer, 'click', togglePointer);
on(E.btnTarget, 'click', e => { e.stopPropagation(); set({ targetMenu: !S.targetMenu }); });
on(E.btnHelpHint, 'click', () => set({ help: true }));
on(E.btnHelpClose, 'click', () => set({ help: false }));
on(E.help, 'click', e => { if (e.target === E.help) set({ help: false }); });
on(E.confirmOk, 'click', () => closeConfirm(true));
on(E.confirmCancel, 'click', () => closeConfirm(false));
on(E.confirm, 'click', e => { if (e.target === E.confirm) closeConfirm(false); });
on(E.picker, 'click', e => { if (e.target === E.picker && S.loaded) set({ picker: null }); });
on(E.pickerFilter, 'input', renderPicker);
on(E.btnStripShow, 'click', toggleStrip);
[E.targetMenu, E.revertMenu, E.thumbMenu].forEach(m => on(m, 'keydown', menuKeys));
on(document, 'click', e => {
  if (S.targetMenu && !E.targetMenu.contains(e.target)) set({ targetMenu: false });
  if (S.revertMenu && !E.revertMenu.contains(e.target)) set({ revertMenu: false });
  if (thumbMenuOpen() && !E.thumbMenu.contains(e.target)) closeThumbMenu();
});
on(document, 'contextmenu', e => { if (thumbMenuOpen() && !E.thumbMenu.contains(e.target) && !(e.target.closest && e.target.closest('.thumb'))) closeThumbMenu(); });
on(E.btnSwitch, 'click', () => { if (S.folder) set({ picker: S.folder }); });
on(E.btnPickerClose, 'click', () => set({ picker: null }));
on(E.notes, 'blur', commitNotes);
on(E.strip, 'scroll', () => { updateStripFades(); if (thumbMenuOpen()) closeThumbMenu(); }, { passive: true });
on(E.strip, 'dragstart', e => e.preventDefault());
on(window, 'resize', () => { if (thumbWidth() !== shownThumbW) setThumbVars(); updateStripFades(); updateNotesMore(); });
on(E.notes, 'input', updateNotesMore);
// The notes panel changes size with the window, the column handle and the preview handle.
if (window.ResizeObserver) new ResizeObserver(() => updateNotesMore()).observe(E.notesWrap);
if (reduceMQ && reduceMQ.addEventListener) reduceMQ.addEventListener('change', () => { stripSig = ''; render(); });
if (sysDark && sysDark.addEventListener) sysDark.addEventListener('change', () => renderThemeButton());
// The footer's height places the toasts and the slide-number pill just above it.
if (window.ResizeObserver) new ResizeObserver(() => E.app.style.setProperty('--foot-h', E.foot.offsetHeight + 'px')).observe(E.foot);
// Buttons never keep focus, so Space and the arrow keys always drive the slides.
on(document, 'mousedown', e => { if (e.target.closest && e.target.closest('button') && !e.target.closest('.sheet')) e.preventDefault(); });
on(window, 'keydown', key);
watchFieldFocus(document);

// Dropping a deck file. In the Mac app the window itself handles drops (files, folders, zips).
const isFileDrag = e => !!(e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files'));
on(E.app, 'dragenter', e => { if (!isFileDrag(e)) return; dragDepth++; if (!S.drag) set({ drag: true }); });
on(E.app, 'dragleave', e => { if (!isFileDrag(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) set({ drag: false }); });
on(E.app, 'dragover', e => { if (isFileDrag(e)) e.preventDefault(); });
on(E.app, 'drop', e => {
  if (!isFileDrag(e)) return;
  e.preventDefault(); dragDepth = 0; set({ drag: false });
  const item = e.dataTransfer.items && e.dataTransfer.items[0];
  const entry = item && item.webkitGetAsEntry && item.webkitGetAsEntry();
  if (entry && entry.isDirectory) { presenterError('Folders open in the Mac app. In a browser, choose a single-file deck.'); return; }
  const f = e.dataTransfer.files && e.dataTransfer.files[0];
  if (f && audienceOpen() && S.loaded) {
    confirmSheet({ title: 'Replace the deck on the audience screen?', body: '“' + f.name + '” will show in the audience window from its first slide.',
      ok: 'Open deck', cancel: 'Keep presenting', onOk: () => openFile(f) });
    return;
  }
  openFile(f);
});
// A failure while a deck is showing must not take the presenter away from it: say so in a toast.
function presenterError(msg) {
  msg = String(msg || '');
  if (S.loaded && deck) { toast(msg || 'That could not be opened', { kind: 'error' }); return; }
  set({ loading: false, reloading: false, loaded: false, error: msg, errorRetry: false });
}

// One tick a second: the clock, and the timer from wall-clock time.
setInterval(() => { set({ now: new Date(), elapsed: timerNow() }); }, 1000);

E.dropText.textContent = isNative
  ? 'Present an HTML deck, made with Claude or another tool: a single file, a folder exported with its images and videos, or a .zip export. Everything stays on this Mac.'
  : 'Present a standalone HTML deck, made with Claude or another tool. Everything stays on this computer. Folders with images and videos open in the Mac app.';
E.dropHint.textContent = isNative ? 'or drop a file, folder or .zip anywhere · ⌘O' : 'or drop an HTML file anywhere';

// For the self-test: where the panels are, and whether any of them runs into another.
function debugLayout() {
  const r = el => { if (!el || !el.offsetParent) return null; const b = el.getBoundingClientRect(); return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height), bottom: Math.round(b.bottom) }; };
  const L = { viewport: innerWidth + 'x' + innerHeight, main: r(E.main), cur: r(E.curBox), controls: r(E.btnPrev && E.btnPrev.closest('.controls')),
    next: r(E.nextBox), notesWrap: r(E.notesWrap), notes: r(E.notes), foot: r(E.foot), thumbW: shownThumbW,
    notesSnap: E.notesWrap.classList.contains('is-snap'), notesMore: !E.notesMore.hidden,
    notesVisibleLines: Math.floor((E.notes.clientHeight - NOTES_PAD) / notesLine()) };
  const mainBottom = L.main ? L.main.bottom - 16 : 0, problems = [];
  for (const k of ['cur', 'controls', 'next', 'notesWrap']) if (L[k] && mainBottom && L[k].bottom > mainBottom + 1) problems.push(k + ' runs past the main area');
  if (L.notesWrap && L.notesWrap.h < 100) problems.push('notes are ' + L.notesWrap.h + ' px tall');
  if (L.foot && L.main && L.foot.y < L.main.bottom - 1) problems.push('the footer overlaps the main area');
  L.problems = problems;
  return L;
}

/* ── API for the Mac app ────────────────────────────────────────────────────────────────── */
window.Presenter = {
  init(o) {
    mem = Object.assign({}, (o && o.store) || {}); restoreLayout();
    if (o && o.recent) set({ recent: o.recent });
    if (o && o.appearance) applyTheme(o.appearance, o.resolved);
  },
  loadDeck(d) { openDeck(d); },
  // A failure while presenting becomes a toast; the deck stays up and every key keeps working.
  error(msg) { presenterError(msg); },
  // View ▸ Appearance in the app: 'system' | 'light' | 'dark'.
  setAppearance(v, resolved) { applyTheme(v, resolved); },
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
      case 'timer': setRunning(!S.running); break;
      case 'resetTimer': resetTimer(true); break;
      case 'replay': replay(); break;
      case 'notesBigger': stepNotes(1); break;
      case 'notesSmaller': stepNotes(-1); break;
      case 'toggleNext': toggleNext(); break;
      case 'toggleStrip': toggleStrip(); break;
      case 'resetLayout':
        glide(); set({ side: 0.37, notesSize: 20, thumbW: THUMB_W, stripOpen: true }); setThumbVars();
        setNextScale(1, S.nextScale === 0); break;
      case 'help': set({ help: !S.help }); break;
      case 'undo': if (S.loaded && S.mode === 'stage') undo(); break;
      case 'redo': if (S.loaded && S.mode === 'stage') redo(); break;
      case 'theme': if (arg && typeof arg === 'object') applyTheme(arg.choice, arg.resolved); else applyTheme(arg); break;
      case 'appearance': applyTheme(arg); break;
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
    if (typeof notesText === 'string') { E.notes.classList.remove('is-empty'); E.notes.textContent = notesText; commitNotes(); }
    setEditing(false);
    return { before, edited: countEdits() };
  },
  // For the self-test: moves the slide at one place in the running order to another, as a drag does.
  debugMove(from, to) { move(+from, +to); return S.order.slice(); },
  // Where each slide's notes came from, and the notes, for the self-test.
  debugNotes() {
    return { src: noteSrc.slice(), script: scriptNotes ? { name: scriptNotes.name, kind: scriptNotes.kind, field: scriptNotes.field || '', from: scriptNotes.from || '', path: scriptNotes.path || [] } : null,
      live: !!liveNotes, notes: S.slides.map(x => x.notes || '') };
  },
  // A snapshot of what every view shows, for the app's self-test.
  debugState() {
    const cd = docOf(E.cur), nd = docOf(E.nxt), ad = audDoc();
    const media = d => d ? [...d.querySelectorAll('video,audio')].map(m => ({
      ready: m.readyState, paused: m.paused, muted: m.muted, t: +m.currentTime.toFixed(2), err: m.error ? m.error.code : 0,
      src: (m.currentSrc || m.getAttribute('src') || '').split('/').slice(-2).join('/')
    })) : null;
    const imgs = list => list.filter(i => !/^data:/.test(i.src)).map(i => ({ ok: i.complete && i.naturalWidth > 0, src: i.src.split('/').slice(-2).join('/') }));
    const idx = d => { const x = stageOf(d); return x && typeof x.index === 'number' ? x.index : null; };
    const how = d => { const x = d && stageOf(d); return x && x.__dpAdapter ? x.__dpAdapter.strategy || '' : null; };
    const boxes = [...E.strip.querySelectorAll('.t-box')];
    return {
      loaded: S.loaded, loading: S.loading, error: S.error, mode: S.mode, name: S.fileName, slides: S.slides.length,
      // An adapted deck (not <deck-stage>): what it was taken for and how each view moves it.
      adapter: adaptHint ? { kind: adaptHint.kind, container: adaptHint.containerSelector, activeTokens: adaptHint.activeTokens,
        size: adaptHint.size, strategy: { cur: how(cd), next: how(nd), audience: how(ad) } } : null,
      position: S.i, deckIndex: S.order[S.i], curIndex: idx(cd), nextIndex: idx(nd), audience: audienceOpen(),
      audienceIndex: idx(ad), black: S.black, timerRunning: S.running, canSave: S.canSave,
      order: S.order.map(d => (S.slides[d] || {}).label),
      label: (S.slides[S.order[S.i]] || {}).label || '', notes: (S.slides[S.order[S.i]] || {}).notes || '',
      thumbs: boxes.length, thumbsFilled: boxes.filter(b => b.shadowRoot && b.shadowRoot.querySelector('[data-deck-active]')).length,
      curMedia: media(cd), audMedia: media(ad), nextMedia: media(nd),
      curImages: cd ? imgs([...cd.images]) : null, audImages: ad ? imgs([...ad.images]) : null,
      thumbImages: imgs(boxes.flatMap(b => b.shadowRoot ? [...b.shadowRoot.querySelectorAll('img')] : [])),
      // Images (data: URIs included) still broken after their retries, and how many retries ran.
      curBroken: brokenIn(cd), nextBroken: brokenIn(nd), audBroken: brokenIn(ad), imageRetries: imgRetries,
      layout: debugLayout()
    };
  }
};

/* ── Start ──────────────────────────────────────────────────────────────────────────────── */
if (isNative) {
  post({ cmd: 'ready' });
} else {
  restoreLayout();
  let pick = 'system'; try { pick = localStorage.getItem(THEME_KEY) || 'system'; } catch (e) {}
  applyTheme(pick);
  // Development: /app/index.html?deck=<url>&name=<file name> opens a deck served next to the presenter.
  const q = new URLSearchParams(location.search), u = q.get('deck');
  if (u) {
    const url = new URL(u, location.href).href;
    openDeck({ url, name: q.get('name') || decodeURIComponent(url.split('#')[0].split('/').pop()), id: q.get('id') || url });
  }
}
renderThemeButton();
render();
})();
