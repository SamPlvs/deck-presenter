# Deck Presenter
#   make app       build "build/Deck Presenter.app" (universal)
#   make install   build it and copy it to /Applications
#   make dmg       build a disk image to share
#   make run       build for this Mac and open it
#   make dev       run the native app against web/ on disk (DECK=path to open one)
#   make serve     run the presenter in a browser on the sample deck
#   make test      self-test the app on the sample deck
#   make snaps     screenshots of the presenter in dark and light, in build/snaps
#   make icon      redraw the icon

.PHONY: app install dmg run dev serve test snaps icon clean

app:
	scripts/build-app.sh

install: app
	rm -rf "/Applications/Deck Presenter.app"
	cp -R "build/Deck Presenter.app" /Applications/
	@echo "✓ Installed in /Applications"

dmg: app
	scripts/make-dmg.sh

run:
	ARCHS=$$(uname -m) scripts/build-app.sh
	open "build/Deck Presenter.app"

dev:
	swift build
	DECK_PRESENTER_WEB="$(CURDIR)/web" .build/debug/DeckPresenter $(DECK)

serve:
	node scripts/dev-server.mjs examples/sample-deck

test:
	swift build
	DECK_PRESENTER_WEB="$(CURDIR)/web" .build/debug/DeckPresenter --selftest examples/sample-deck --steps 4

snaps:
	swift build
	mkdir -p build/snaps
	for a in dark light; do \
	  DECK_PRESENTER_WEB="$(CURDIR)/web" .build/debug/DeckPresenter --selftest examples/sample-deck --steps 2 \
	    --appearance $$a --snap "build/snaps/$$a" > "build/snaps-$$a.json" || exit 1; \
	done
	@echo "✓ build/snaps/dark and build/snaps/light"

icon:
	swift scripts/make-icon.swift macos/Resources/icon-1024.png 1024
	swift scripts/make-icon.swift web/icon.png 256

clean:
	rm -rf .build build
