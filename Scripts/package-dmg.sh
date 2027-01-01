#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
app=dist/ResourceBridge.app
codesign --verify --deep --strict "$app"
stage=$(mktemp -d "$PWD/.build/dmg.XXXXXX")
trap 'rm -rf "$stage"' EXIT
ditto "$app" "$stage/ResourceBridge.app"
ln -s /Applications "$stage/Applications"
name="ResourceBridge-0.3.1-$(uname -m)"
hdiutil create -volname ResourceBridge -srcfolder "$stage" -format UDZO -ov "dist/$name.dmg"
hdiutil verify "dist/$name.dmg"
ditto -c -k --keepParent "$app" "dist/$name.zip"
(cd dist && shasum -a 256 "$name.dmg" "$name.zip" > SHA256SUMS.txt)
