#!/bin/bash
# Installs Bun and puts bun.exe plus a copy named node.exe into probe/shim. PATH is left alone; the caller decides.
set -e
npm install -g "bun@$BUN_VERSION"
root=$(npm root -g | tr '\\' '/')
exe=$(find "$root/bun" -name 'bun.exe' -size +10M | head -1)
[ -n "$exe" ] || exe=$(find "$root" -path '*bun*' -name 'bun.exe' -size +10M | head -1)
echo "bun binary: $exe"
mkdir -p probe/shim
cp "$exe" probe/shim/bun.exe
cp "$exe" probe/shim/node.exe
probe/shim/bun.exe --revision
probe/shim/node.exe -p "'as node: ' + process.versions.bun + ' ' + process.version"
