#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
mode="${1:-release}"
export CLANG_MODULE_CACHE_PATH="$PWD/.build/modules" SWIFTPM_MODULECACHE_OVERRIDE="$PWD/.build/modules"
mkdir -p dist .build/Bridge.iconset
swift build --cache-path .build/cache --manifest-cache local -j 4 -c "$mode" --product ResourceBridge
app="$PWD/dist/ResourceBridge.app"
mkdir -p "$app/Contents/"{MacOS,Helpers,Resources}
cp ".build/$mode/ResourceBridge" "$app/Contents/MacOS/"
if [[ "$mode" == "release" ]]; then strip -S "$app/Contents/MacOS/ResourceBridge"; fi
cc -Os -mmacosx-version-min=14.0 Scripts/server-launcher.c -o "$app/Contents/Helpers/BridgeServer"
swift Scripts/icon.swift .build/Bridge.iconset
iconutil --convert icns .build/Bridge.iconset --output "$app/Contents/Resources/Bridge.icns"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>ResourceBridge</string>
<key>CFBundleIdentifier</key><string>com.vamsi061.ResourceBridge</string>
<key>CFBundleExecutable</key><string>ResourceBridge</string>
<key>CFBundleIconFile</key><string>Bridge</string>
<key>CFBundleShortVersionString</key><string>0.3.0</string>
<key>CFBundleVersion</key><string>3</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSPrincipalClass</key><string>NSApplication</string>
<key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
</dict></plist>
PLIST
codesign --force --sign - "$app/Contents/Helpers/BridgeServer"
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
echo "$app"
