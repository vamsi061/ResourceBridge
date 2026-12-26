#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
export CLANG_MODULE_CACHE_PATH="$PWD/.build/modules" SWIFTPM_MODULECACHE_OVERRIDE="$PWD/.build/modules"
plugins="$(dirname "$(xcrun --find swiftc)")/../lib/swift/host/plugins/testing"
if [[ -f "$plugins/libTestingMacros.dylib" ]]; then
    swift test --cache-path .build/cache --manifest-cache local -j 4 -Xswiftc -plugin-path -Xswiftc "$plugins" "$@"
else
    swift test --cache-path .build/cache --manifest-cache local -j 4 "$@"
fi
