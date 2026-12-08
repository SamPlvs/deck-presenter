#!/bin/bash
# Packs build/Deck Presenter.app into build/Deck Presenter.dmg, with an Applications link
# to drag it onto.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -d "build/Deck Presenter.app" ] || scripts/build-app.sh
rm -rf "build/dmg"
rm -f "build/Deck Presenter.dmg"
mkdir -p "build/dmg"
cp -R "build/Deck Presenter.app" "build/dmg/"
ln -s /Applications "build/dmg/Applications"
hdiutil create -volname "Deck Presenter" -srcfolder "build/dmg" -ov -format UDZO "build/Deck Presenter.dmg" >/dev/null
rm -rf "build/dmg"
echo "✓ build/Deck Presenter.dmg"
