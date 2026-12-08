#!/bin/bash
# Builds "Deck Presenter.app" into build/: a universal binary (Apple silicon and Intel),
# the presenter's web files, the icon, and an ad-hoc signature so it runs on this Mac.
#
#   scripts/build-app.sh                  universal, not sandboxed
#   SANDBOX=1 scripts/build-app.sh        sandboxed, as the Mac App Store needs
#   ARCHS=arm64 scripts/build-app.sh      one architecture, faster
#   SIGN_ID="Developer ID Application: …" scripts/build-app.sh   sign for distribution
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION="${VERSION:-1.0.0}"
BUILD="${BUILD:-$(date +%Y%m%d%H%M)}"
ARCHS="${ARCHS:-arm64 x86_64}"
SIGN_ID="${SIGN_ID:--}"
APP="build/Deck Presenter.app"

bins=()
mkdir -p build/bin
for arch in $ARCHS; do
  echo "› Compiling for $arch"
  if ! swift build -c release --arch "$arch" --product DeckPresenter > build/bin/log-$arch.txt 2>&1; then
    grep -E "error" build/bin/log-$arch.txt || cat build/bin/log-$arch.txt
    exit 1
  fi
  dir="$(swift build -c release --arch "$arch" --show-bin-path)"
  cp "$dir/DeckPresenter" "build/bin/DeckPresenter-$arch"
  bins+=("build/bin/DeckPresenter-$arch")
done

echo "› Assembling $APP"
rm -rf "build/Deck Presenter.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
if [ ${#bins[@]} -gt 1 ]; then
  xcrun lipo -create "${bins[@]}" -output "$APP/Contents/MacOS/DeckPresenter"
else
  cp "${bins[0]}" "$APP/Contents/MacOS/DeckPresenter"
fi
sed -e "s/__VERSION__/$VERSION/" -e "s/__BUILD__/$BUILD/" macos/Info.plist > "$APP/Contents/Info.plist"
printf 'APPL????' > "$APP/Contents/PkgInfo"
rsync -a --exclude '.DS_Store' web/ "$APP/Contents/Resources/web/"

# The icon, from the 1024 px master that scripts/make-icon.swift draws.
rm -rf "build/AppIcon.iconset"
mkdir -p "build/AppIcon.iconset"
for s in 16 32 128 256 512; do
  sips -z $s $s macos/Resources/icon-1024.png --out "build/AppIcon.iconset/icon_${s}x${s}.png" >/dev/null
  sips -z $((s*2)) $((s*2)) macos/Resources/icon-1024.png --out "build/AppIcon.iconset/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "build/AppIcon.iconset" -o "$APP/Contents/Resources/AppIcon.icns"
rm -rf "build/AppIcon.iconset"

echo "› Signing (${SIGN_ID})"
if [ "$SIGN_ID" = "-" ]; then
  sign=(codesign --force --sign - --timestamp=none)
else
  sign=(codesign --force --sign "$SIGN_ID" --options runtime --timestamp)
fi
if [ "${SANDBOX:-0}" = "1" ]; then sign+=(--entitlements macos/DeckPresenter.entitlements); fi
"${sign[@]}" "$APP"
codesign --verify --strict "$APP"
echo "✓ $APP ($(du -sh "$APP" | cut -f1), $(xcrun lipo -archs "$APP/Contents/MacOS/DeckPresenter"))"
