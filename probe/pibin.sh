#!/bin/bash
# The official standalone Pi program (Bun inside) on Windows, no `node` on PATH. usage: pibin.sh <i>/<n>
set +e
V=1.11.0
mkdir -p probe/pibin
curl -fsSL -o probe/pibin/pi-windows-x64.zip "https://github.com/earendil-works/pi/releases/download/v$V/pi-windows-x64.zip" || exit 1
curl -fsSL -o probe/pibin/SHA256SUMS "https://github.com/earendil-works/pi/releases/download/v$V/SHA256SUMS" || exit 1
(cd probe/pibin && grep 'pi-windows-x64.zip' SHA256SUMS | sha256sum -c -) || exit 1
python -m zipfile -e probe/pibin/pi-windows-x64.zip probe/pibin/x || exit 1
exe=$(find "$PWD/probe/pibin/x" -name 'pi.exe' | head -1)
[ -n "$exe" ] || { echo "no pi.exe"; exit 1; }
node probe/pibin-patch.mjs || exit 1
clean=""
IFS=: read -ra parts <<< "$PATH"
for p in "${parts[@]}"; do
  if [ -e "$p/node.exe" ] || [ -e "$p/node.cmd" ] || [ -e "$p/node" ]; then echo "left out: $p"; else clean="$clean:$p"; fi
done
mkdir -p probe/only-bun
cp probe/shim/bun.exe probe/only-bun/bun.exe
export PATH="$PWD/probe/only-bun$clean"
echo "node on PATH: $(command -v node || echo none)"
export PROBE_PI_BIN; PROBE_PI_BIN=$(cygpath -w "$exe")
export FOREMAN_PI_CLI="$PWD/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" FOREMAN_REPLAY_REQUIRED=1
echo "pi: $("$exe" --version)  bun inside: $(BUN_BE_BUN=1 "$exe" --version)"
i=${1%/*}; n=${1#*/}; k=0; pass=0; fail=0
run() {
  timeout 600 python -m unittest discover -s tests/replay -p "$1" > "probe/pibin/$1.log" 2>&1 < /dev/null
  rc=$?
  echo "$1 exit $rc : $(tail -1 "probe/pibin/$1.log" | tr -d '\r')"
}
mine=()
for f in tests/replay/test_*.py; do
  if [ $((k % n)) -eq $((i - 1)) ]; then mine+=("$(basename "$f")"); fi
  k=$((k + 1))
done
for ((j = 0; j < ${#mine[@]}; j += 2)); do
  run "${mine[j]}" & [ -n "${mine[j+1]}" ] && run "${mine[j+1]}" &
  wait
done | tee probe/pibin/result.txt
grep -vE ' exit 0 ' probe/pibin/result.txt | cut -d' ' -f1 | while read -r m; do
  echo "== $m"
  grep -E '^(FAIL|ERROR):' "probe/pibin/$m.log" | cut -c1-160
  grep -aE 'Error:|not found|Cannot|ENOENT' "probe/pibin/$m.log" | cut -c1-500 | sort | uniq -c | sort -rn | head -5
done
echo "shard $1: $(grep -c ' exit 0 ' probe/pibin/result.txt) of ${#mine[@]} files pass"
exit 0
