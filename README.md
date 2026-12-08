# Deck Presenter

A Mac app for presenting HTML decks, the kind Claude makes. You get a presenter view on your
screen (current slide, next slide, speaker notes, timer, every slide in a strip) and an
audience window on the projector, kept in step.

<img src="macos/Resources/icon-1024.png" width="128" alt="Deck Presenter icon">

## What it opens

- **A single HTML file.** Claude's one-file decks, including the "(with presenter)" bundles,
  which carry the deck inside them.
- **A folder exported with its media.** Images and videos load from the folder by their
  relative paths, and video streams and seeks the way it does on the web.
- **A .zip export.** Unpacked into the app's cache; save a copy to keep changes.
- **A folder with several decks.** A picker lists them (up to three folders deep); switch
  between them at any time with **File ▸ Switch Deck** (⇧⌘O).

Decks built on `<deck-stage>` (Claude's format) get the full presenter: notes, next slide,
slide strip, reordering and editing. Any other HTML deck runs in **mirror mode**: the arrow
keys, Page Up/Down and Space move your view and the audience window together.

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

## Install

Download *Deck Presenter.dmg*, open it and drag the app to Applications. A build that is not
notarized by Apple needs one extra step the first time on another Mac: open the app, dismiss
the warning, then go to **System Settings ▸ Privacy & Security** and click **Open Anyway**.

Or build it yourself (needs the Xcode command line tools, macOS 13 or later):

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
