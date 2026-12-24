#!/bin/bash
# Fresh installation on Windows with the official Pi program only: no node, npm or separate bun on PATH.
set +e
V=1.11.0
F="$PWD/probe/fresh"
mkdir -p "$F/dl" "$F/bin" "$F/tool" "$F/project" "$F/home/.pi/agent"
curl -fsSL -o "$F/dl/pi-windows-x64.zip" "https://github.com/earendil-works/pi/releases/download/v$V/pi-windows-x64.zip" || exit 1
curl -fsSL -o "$F/dl/SHA256SUMS" "https://github.com/earendil-works/pi/releases/download/v$V/SHA256SUMS" || exit 1
(cd "$F/dl" && grep 'pi-windows-x64.zip' SHA256SUMS | sha256sum -c -) || exit 1
python -m zipfile -e probe/fresh/dl/pi-windows-x64.zip probe/fresh/dl/x || exit 1
exe=$(find "$F/dl/x" -name 'pi.exe' | head -1)
[ -n "$exe" ] || { echo "no pi.exe"; exit 1; }
EXEDIR=$(dirname "$exe")
WEXE=$(cygpath -w "$exe")
# the one helper file: the Pi program acting as Bun, for Pi's package command
printf '@echo off\r\nset "BUN_BE_BUN=1"\r\n"%s" %%*\r\n' "$WEXE" > "$F/tool/bun.cmd"
python - "$(cygpath -w "$F/tool/bun.cmd")" "$(cygpath -w "$F/home/.pi/agent/settings.json")" <<'PY'
import json, sys
open(sys.argv[2], "w").write(json.dumps({"npmCommand": [sys.argv[1]]}))
PY
clean=""
IFS=: read -ra parts <<< "$PATH"
for p in "${parts[@]}"; do
  if [ -e "$p/node.exe" ] || [ -e "$p/node.cmd" ] || [ -e "$p/node" ] || [ -e "$p/npm.cmd" ] || [ -e "$p/bun.exe" ] || [ -e "$p/bun.cmd" ]; then echo "left out: $p"; else clean="$clean:$p"; fi
done
export PATH="$EXEDIR$clean"
for n in node npm npx bun; do echo "$n: $(command -v $n || echo none)"; done
export HOME="$F/home" USERPROFILE; USERPROFILE=$(cygpath -w "$F/home")
export PI_CODING_AGENT_DIR; PI_CODING_AGENT_DIR=$(cygpath -w "$F/home/.pi/agent")
CL="$F/home/.pi/agent/git/github.com/Shredi/pi-foreman"
cd "$F/project" || exit 1
echo "--- pi install"
timeout 400 pi install git:github.com/Shredi/pi-foreman < /dev/null 2>&1 | tail -20
ls "$CL/node_modules" | wc -l
echo "--- first start, unpatched"
timeout 90 pi --list-models < /dev/null 2>&1 | head -4 | cut -c1-400
echo "--- setup, unpatched"
BUN_BE_BUN=1 timeout 300 "$exe" "$(cygpath -w "$CL/setup.mjs")" --dry-run < /dev/null 2>&1 | tail -4 | cut -c1-400
sed -i '0,/^import /s//delete process.env.BUN_BE_BUN;\nimport /' "$CL/setup.mjs"
sed -i 's|^export function npmCiReason(root) {|export function npmCiReason(root) {\n  if (process.versions.bun) return null;|' "$CL/setup.mjs"
sed -i 's|^if (process.argv\[1\] && fs.realpathSync(process.argv\[1\]) === fs.realpathSync(fileURLToPath(import.meta.url)))|if (process.argv[1] === fileURLToPath(import.meta.url))|' "$CL/scripts/foreman_release_steps.mjs"
git -C "$CL" diff --stat
echo "--- setup, patched"
BUN_BE_BUN=1 timeout 300 "$exe" "$(cygpath -w "$CL/setup.mjs")" --no-addons < /dev/null 2>&1 | tail -12 | cut -c1-300
echo "--- second setup run"
BUN_BE_BUN=1 timeout 300 "$exe" "$(cygpath -w "$CL/setup.mjs")" --no-addons < /dev/null 2>&1 | tail -2 | cut -c1-300
echo "--- start"
timeout 90 pi --list-models < /dev/null 2>&1 | head -3 | cut -c1-400
echo "--- doctor helper through the Pi program"
BUN_BE_BUN=1 timeout 90 "$exe" "$(cygpath -w "$CL/extensions/core-adapter/doctor-cli.ts")" < /dev/null 2>&1 | head -8 | cut -c1-200
echo "--- add-on"
timeout 200 pi install npm:pi-memory@0.4.2 < /dev/null 2>&1 | tail -4
timeout 60 pi list < /dev/null 2>&1 | tail -6
exit 0
