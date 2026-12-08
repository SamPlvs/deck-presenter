# Deck formats: regression fixtures

Small one-file decks in the shapes other tools export. Use them to check that Deck Presenter
gives the full presenter (slide strip, next slide, notes, Edit text, reorder, hide, Save,
audience window) to decks that are not built on `<deck-stage>`. `not-a-deck.html` is an ordinary
page and must open in the basic view.

Every file is self-contained and works offline: inline CSS and scripts, images as inline SVG or
`data:` URIs, and videos with no source (some with a `data:` poster). Each has 3 to 6 slides with
a heading on every slide. They were written for these tests and copy how each kind of export
behaves (markup, classes, URL hash, keys), not its code.

`expected.json` lists what the presenter should find in each file: full presenter or fallback,
slide count, how to find the slides in the file (`slideSelector`), the heading and the speaker
notes of each slide in file order, and the deck's own URL hash on each slide.

## The fixtures

| File | Slides | How a slide is shown | URL | Notes |
| --- | --- | --- | --- | --- |
| `stage-on.html` | 5, 1920×1080 | `#stage > section`, class `on`; others `display:none !important` | `#N` from 1, written after the first move | closure array, all empty |
| `reveal-mini.html` | 5 (4 across, one vertical stack of 2), 1280×720 | reveal.js classes `present` / `past` / `future`, `hidden` attribute, inline `display` | `#/h` or `#/h/v` from 0; none on the first slide | `aside.notes` and `data-notes` |
| `active-class.html` | 4, 1280×720 | `.deck > .slide`, class `active`; others `opacity:0; visibility:hidden` | never changes | `aside.notes` |
| `display-toggle.html` | 4, fill the window | inline `style.display` only, no classes | never changes | none |
| `scroll-snap.html` | 4, each 100vh | all on one long page, CSS scroll snapping, no script | `#id` links scroll to a slide | none |
| `marp-like.html` | 5, 1280×720 | `svg[data-marpit-svg] > foreignObject > section`; the `svg` gets `bespoke-marp-active`; others transparent | `#N` from 1, written on load | `div.bespoke-marp-note[data-index]` outside the slides |
| `not-a-deck.html` | – | an article page | `#id` links | – |

### stage-on.html

The `#stage > section.on` pattern of one-file decks exported by another tool, which Deck
Presenter used to open in mirror mode only. A 1920×1080 `#stage` is centred and scaled with
`transform: scale(k) translate(-50%,-50%)`. One script, an IIFE with nothing global:

- `show(i)` moves class `on`, empties the `.xe` boxes of the slide it leaves and builds a
  `srcdoc` iframe in each `.xe` of the slide it shows, updates `#pv-bar` / `#pv-count`, and writes
  `#N` with `history.replaceState`. Loading does not write a hash.
- `hashchange` goes to the slide in the hash.
- Keys: → ↓ Page Down Space Return next; ← ↑ Page Up Backspace previous; Home / End; digits then
  Return jump; G slide list (`#pv-list`); N notes overlay (`#pv-notes`); F full screen; R replay.
  A click on the stage moves too (left 30% back), and so does a swipe.
- Its own chrome sits outside `#stage`: `#pv-bar`, `#pv-count` (shown while the mouse moves),
  `#pv-hint` (shown for five seconds after load), `#pv-notes`, `#pv-list`.
- Speaker notes, slide titles for the list and the embedded figures live in closure arrays
  indexed by file position. Notes are all empty here; `notes-closure-list.html` has a filled
  list, which the presenter reads from the script's text. A saved copy in a new order keeps
  the titles in the old order.
- Traps: `.tile.on` inside a slide uses the same class name; `.xe` iframes come and go.

The real exports also have a cover slide with no heading element (its title is styled text);
this fixture gives every slide a heading so the checks can name the slides.

### reveal-mini.html

reveal.js markup (`.reveal > .slides > section`, one vertical stack, `aside.notes`, a
`data-notes` attribute) with a small inline `window.Reveal` that behaves like reveal.js 4/5 for
what a presenter touches: `initialize`, `slide(h, v)`, `next`, `prev`, `left` / `right` / `up` /
`down`, `getIndices`, `getTotalSlides` (5), `getSlidePastCount`, `getSlides`, `getCurrentSlide`,
`getSlideNotes` (returns HTML), `getState` / `setState`, `getConfig`, `isReady`, `on` / `off`.
`ready` and `slidechanged` (with `indexh`, `indexv`, `currentSlide`, `previousSlide`) are DOM
events on the `.reveal` element. Slides that are not shown carry `hidden` and `aria-hidden`, and
an inline `display` by view distance. Keys are read from `event.keyCode`, on the document:
→ / L next across, ← / H back, ↓ / J and ↑ / K within a stack, Space / N / Page Down next,
P / Page Up previous, Home / End. Headings use `text-transform: uppercase`, so `innerText` and
`textContent` differ. Returning to the stack resumes at the vertical slide it left
(`data-previous-indexv`). Like reveal.js, a page opened at `#/h/v` starts on that slide.

### active-class.html

A generic hand-written or generated deck: `.deck > div.slide`, the shown one has class `active`,
hidden slides use `opacity` and `visibility` (still laid out, not `display:none`). Keys → Space
Page Down / ← Page Up / Home / End, plus on-screen ‹ › buttons. Slides are 1280×720 scaled to fit.

### display-toggle.html

An older hand-written style: `main#slides > section` with inline `style="display: …"`, nothing
else changes. The slides fill the window (sizes in `vh`, `vw`, `vmin`), so there is no fixed
slide size. Keys come from `event.keyCode` in a global `document.onkeydown`; `slides`, `current`
and `show()` are globals.

### scroll-snap.html

No script at all. Four 100vh sections stacked down the page with `scroll-snap-type: y mandatory`
on the root. The browser's own keys move it (Space, Page Down / Up, ↑ ↓, Home, End), and the dot
links on the right (`#survey`, `#sites`, …) scroll to a slide.

### marp-like.html

Shaped like Marp's HTML export with the bespoke template: one `svg[data-marpit-svg]
viewBox="0 0 1280 720"` per slide, holding a `foreignObject` with the `section` (Marpit
attributes: `id="N"`, `data-marpit-pagination`, …). The shown `svg` has class
`bespoke-marp-active`; the others are transparent and do not take clicks. Keys → ↓ Page Down
Space / ← ↑ Page Up Shift+Space / Home / End, an on-screen controller, and `#N` (from 1) written
with `replaceState` from the first slide on. Notes are `div.bespoke-marp-note[data-index]` after
the slides.

In WebKit (Safari and Deck Presenter's own views) a positioned `section` inside `foreignObject`
is laid out scaled but painted unscaled. Marp's export ships a fix; this file does the same in its
second script: in WebKit only, every frame, each `section` gets `transform-origin: 0 0` and
`transform: translate3d(x, y, 0) scale(k)`. So in WebKit the sections carry an inline transform
and their `getBoundingClientRect()` is scaled twice; in Chromium they have no transform.
The pagination numbers and the notes' `data-index` follow file order, so a saved copy in a new
order shows the old numbers.

### not-a-deck.html

An article page that must stay in the fallback view. It has things a slide detector could take
for slides: several `<section>`s with headings, a grid of sibling cards, a nav link with class
`active`, in-page `#` links, a closed `<details>`, and a small script.

## Speaker notes fixtures

`notes-*.html` are four-slide decks (`#stage > section`, class `on`, `#N` in the address), one
per place a deck keeps its speaker notes. `expected.json` lists each one's notes as the
presenter should show them (`notesFrom` says where they are):

| File | Notes kept in |
| --- | --- |
| `notes-closure-list.html` | `NOTES`, a list of HTML strings inside the script's function, shown in the deck's `#notes` panel |
| `notes-global-const.html` | `const speakerNotes`, a page-level list of plain strings |
| `notes-records.html` | `window.DECK.slides`, records with a `notes` field (a string or a list of paragraphs) |
| `notes-map.html` | `notes`, a map keyed by section id, with a comment, `+` joins, a template string and a trailing comma |
| `notes-json.html` | a `<script type="application/json">` block's slide records (`speakerNotes`) |
| `notes-aside.html` | an `<aside>` in each slide, hidden by the deck's CSS |
| `notes-template.html` | `<template class="notes">`, `data-note`, `<script type="text/notes">`, `data-presenter-notes` |
| `notes-live.html` | nowhere readable: the script builds each note in a closure and shows it in `#notes`, with a "No notes" line for the third slide |

Most have a slide without notes, to check that it stays empty.
`Presenter.debugNotes()` reports each slide's notes and where they came from.

## Checking

Each file works on its own in a browser: open it and use its keys.

In the presenter's browser build, any file here can be opened from one dev server:

```bash
node scripts/dev-server.mjs examples/formats/stage-on.html --port 5178
# then open, for any file in this folder:
# http://localhost:5178/app/index.html?deck=/deck/dev/reveal-mini.html&name=reveal-mini.html
```

In the Mac app's self-test (real windows open briefly; prints JSON; exit 0 when it went well):

```bash
swift build
DECK_PRESENTER_WEB="$PWD/web" .build/debug/DeckPresenter --selftest examples/formats/stage-on.html \
  --steps 3 --edit "Edited" --move 1,3 --save-to /tmp/stage-on-saved.html
```

`Presenter.debugState()` should report `mode` other than `mirror`, `slides` as in
`expected.json`, and every thumbnail filled, for every file except `not-a-deck.html`.
