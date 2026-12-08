# Deck Presenter

A Mac app for presenting HTML decks, the kind Claude makes. You get a presenter view on your
screen (current slide, next slide, speaker notes, timer, every slide in a strip) and an
audience window on the projector, kept in step.

<img src="macos/Resources/icon-1024.png" width="128" alt="Deck Presenter icon">

## Download

**[Download the latest version](https://github.com/SamPlvs/deck-presenter/releases/latest)**: open
the `.dmg` and drag Deck Presenter to Applications. macOS 13 or later, Apple silicon or Intel.

The first time you open it, macOS warns that it can't check the app, because this build isn't
notarized by Apple. Dismiss the warning, then go to **System Settings ▸ Privacy & Security**
and click **Open Anyway**. After that it opens normally.

## What it opens

- **A single HTML file.** Claude's one-file decks, including the "(with presenter)" bundles,
  which carry the deck inside them, and HTML decks made with other tools.
- **A folder exported with its media.** Images and videos load from the folder by their
  relative paths, and video streams and seeks the way it does on the web.
- **A .zip export.** Unpacked into the app's cache; save a copy to keep changes.
- **A folder with several decks.** A picker lists them (up to three folders deep); switch
  between them at any time with **File ▸ Switch Deck** (⇧⌘O).

Any deck whose slides the presenter can find gets the full presenter: notes, next slide,
slide strip, reordering, hiding, editing and saving. That includes decks built on
`<deck-stage>` (Claude's format) and most other HTML decks (see
[Other deck formats](#other-deck-formats)). A page without separate slides opens in the
**basic view**: the presenter couldn't find separate slides, so the slide strip, next slide,
notes and editing aren't available, and the arrow keys, Page Up/Down and Space move your
screen and the audience screen together.

## Presenting

1. Open a deck: drag it onto the window, or **File ▸ Open…** (⌘O).
2. **Present ▸ Open Audience Window** (⌥⌘P). With a second display, it fills that display.
   With one display it opens as a window; press **F** on it for full screen.
3. Step with the arrow keys, Space, Page Up/Down or a clicker.

The timer starts with the show. Set a talk length to count down. The Mac's display stays
awake while the audience window is open.

## Changing the deck

- **Reorder:** drag a slide in the strip, or press Shift + ← / →.
- **Hide a slide:** hidden slides are skipped when stepping; click one in the strip to show it.
- **Edit text:** **Edit ▸ Edit Slide Text** (⌘E), then click any text on the slide. The notes
  become editable too.
- **Save** (⌘S) writes the order, hidden slides, text and notes into the deck file. The
  previous version goes to *~/Library/Application Support/Deck Presenter/Backups* first
  (**File ▸ Show Backups**). **Save a Copy…** (⇧⌘S) writes a new file instead.

Until you save, changes are kept by the app for that deck, and the file is untouched.

## Other deck formats

Decks that don't use `<deck-stage>` get the same presenter when their slides can be found:

- **reveal.js.** Every slide, vertical slides included. Notes from `<aside class="notes">`,
  `data-notes` or reveal's own notes.
- **Marp.** The HTML export (one slide at a time), with its presenter notes. A plain export
  that stacks the slides scrolls from slide to slide.
- **remark, impress.js and shower.**
- **Decks exported by other tools.** A container whose slides are all the same kind of
  element (`<section>`s, say, or elements with a `slide` class), either shown one at a time
  (the one on show marked with a class such as `on`, `active` or `current`, or the others
  hidden) or stacked as full-screen pages that scroll.

The presenter moves these decks through their own controls (their API, their slide number
in the address such as `#3`, or their arrow keys), so anything a deck does when a slide comes
up still happens. A slide's name in the strip is its `data-label`, else its first heading.
The deck's own floating hints, notes and slide list are hidden in every view, and its slide
counter, progress bar and controls in your own views. The audience screen shows those as the
deck draws them while the slides run in the file's order with none hidden; they count in the
file's order, so once slides are moved or hidden they're hidden there too.

**Save** writes into the slides in the file, the same way as for Claude decks: the new order,
hidden slides (marked `data-deck-skip`), text edits, and notes (as `data-speaker-notes`, and in
the deck's own notes where it keeps them on the slide or, for Marp, beside it). A reveal.js
slide stays a top-level or a vertical slide, as it was. Hidden slides are skipped when you
present the saved file in Deck Presenter; opened in a browser on its own, a deck from another
tool still shows them, because its own controls don't know the mark. A deck that keeps slide
titles in its script (for its own slide list, say) also still lists them in the old order
there. A deck that builds its slides with a script while it runs (remark, for example)
can be presented and changed, but not saved back into its file.

## Speaker notes

The presenter finds a deck's speaker notes wherever it keeps them:

- **On each slide:** `data-speaker-notes` (what Deck Presenter writes), `data-notes`,
  `data-note`, `data-presenter-notes`, an `<aside class="notes">`, an element such as
  `.speaker-notes` or `.presenter-notes`, a `<template class="notes">`, a
  `<script type="text/notes">`, or an `<aside>` the deck keeps hidden.
- **In the deck's script:** a list matched to the slides by position (`NOTES = ['…', …]`, even
  inside the script's own function), slide records with a notes field
  (`slides: [{ title, notes }, …]`), a map keyed by slide id or number, or a JSON block. The
  script's text is read, not run.
- **Only in the deck's own notes panel**, filled by its script as each slide comes up: read
  as your views reach each slide, so a slide's notes appear once it's next or on screen.

Notes written as HTML show as text, a blank line between paragraphs. When you reorder and
save, notes stay with their slides: a notes list in the script is put in the new order, with
edited notes in place, so the deck's own notes panel agrees when it's opened in a browser.
Where the deck's notes can't be rewritten (slide records, a map, a JSON block, or a list its
script builds), each slide gets its notes as `data-speaker-notes`, which Deck Presenter reads
first; the deck's own notes panel then still follows the old order when it's opened in a
browser. Before a deck that shows notes only in its own panel is saved in a new order, the next
slide view steps through the slides once to read them all.

Not read: slide records that hold functions as well as text, inside the script's own function
(the same records as a page variable are read).

## Keyboard

| Key | Action |
| --- | --- |
| → Space Page Down | Next slide |
| ← Page Up | Previous slide |
| Home / End | First / last slide |
| digits, then Return | Go to slide |
| Shift + ← / → | Move the current slide earlier / later |
| B or . | Black the audience screen |
| L | Pointer on the audience screen |
| F (on the audience window) | Full screen |
| ⌘+ / ⌘− | Larger / smaller notes |
| ⌘0 | Reset the layout |
| ⌘/ | All shortcuts |

## Build it yourself

Instead of [downloading it](#download), build and install it from this repository (needs the
Xcode command line tools, macOS 13 or later):

```bash
make install
```

## Development

| Command | What it does |
| --- | --- |
| `make run` | Build for this Mac and open the app |
| `make dev DECK=path` | Run the native app against `web/` on disk |
| `make serve` | The presenter in a browser, on the sample deck |
| `make test` | Self-test on `examples/sample-deck` |
| `make app` / `make dmg` | Universal app / disk image in `build/` |
| `make icon` | Redraw the icon |

Layout:

- `web/`: the presenter itself (HTML, CSS, vanilla JS). Runs in the app or in any browser.
- `macos/Sources/DeckPresenter/`: the native shell. `DeckServer` serves the presenter and
  each deck folder over the `deckpresenter://` scheme, so every window shares one origin and
  relative media works. `DeckLibrary` finds decks in folders and zips. `SelfTest` drives the
  app end to end.
- `examples/sample-deck/`: a small deck exported as a folder, with an image, a video and a
  hidden slide.

The self-test opens a deck, opens the audience window, steps through slides, and prints what
every view shows, including media state:

```bash
.build/debug/DeckPresenter --selftest examples/sample-deck --steps 4 --snap /tmp/snaps
```

## Distribution

- **Direct download:** sign with a Developer ID certificate and notarize:
  `SIGN_ID="Developer ID Application: …" make dmg`, then `xcrun notarytool submit` and
  `xcrun stapler staple`.
- **Mac App Store:** build with `SANDBOX=1` (see `macos/DeckPresenter.entitlements`). In the
  sandbox the app can read a deck file you open but not, at first, the media beside it; it
  asks once for the folder and remembers the permission.

## Privacy

Everything stays on the Mac. Decks are read from disk and served to the app's own windows;
nothing is uploaded. A deck that loads web fonts or online embeds fetches those itself.

Fonts: Figtree and Space Mono, SIL Open Font License 1.1 (`web/fonts/OFL.txt`).
