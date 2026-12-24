#!/bin/bash
# Windows without any `node` on PATH: Pi's npm start file, then five replay modules on bun.exe; the control adds a hard link node.exe to Bun.
# Every PATH entry that holds a node program is left out. The preload call sites are patched before, so only the name fault can show.
set +e
clean=""
IFS=: read -ra parts <<< "$PATH"
for p in "${parts[@]}"; do
  if [ -e "$p/node.exe" ] || [ -e "$p/node.cmd" ] || [ -e "$p/node" ]; then echo "left out: $p"; else clean="$clean:$p"; fi
done
mkdir -p probe/only-bun probe/linked
cp probe/shim/bun.exe probe/only-bun/bun.exe
cp probe/shim/bun.exe probe/linked/bun.exe
MSYS_NO_PATHCONV=1 cmd.exe /c "mklink /H probe\\linked\\node.exe probe\\linked\\bun.exe"
BARE="$PWD/probe/only-bun$clean"
LINK="$PWD/probe/linked$clean"
echo "node without the name: $(PATH="$BARE" command -v node || echo none)"
echo "node with the hard link: $(PATH="$LINK" node -p 'process.versions.bun')"
echo "--- pi.cmd without node"
PATH="$BARE" MSYS_NO_PATHCONV=1 cmd.exe /c "node_modules\\.bin\\pi.cmd --version" 2>&1 | head -3
export FOREMAN_PI_CLI="$PWD/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" FOREMAN_REPLAY_REQUIRED=1
sed -i 's/_tool("node")/_tool(os.environ.get("PROBE_RUNTIME", "node"))/' tests/replay/driver.py
sed -i '26s/shutil.which("node")/shutil.which(__import__("os").environ.get("PROBE_RUNTIME", "node"))/' tests/replay/test_replay.py
grep -c PROBE_RUNTIME tests/replay/driver.py tests/replay/test_replay.py
for m in test_replay_permissions test_replay_intercom test_replay_review_flow test_replay_launch_wait test_replay; do
  PATH="$BARE" PROBE_RUNTIME=bun timeout 400 python -m unittest discover -s tests/replay -p "$m.py" > nonode.log 2>&1 < /dev/null
  echo "$m bare exit $? : $(tail -1 nonode.log)"
  grep -oE 'Executable not found in .{1,60}|prerequisites missing.*|pi exited \(code [0-9]+\)' nonode.log | sort | uniq -c
  PATH="$LINK" PROBE_RUNTIME=node timeout 400 python -m unittest discover -s tests/replay -p "$m.py" > nonode.log 2>&1 < /dev/null
  echo "$m hard link exit $? : $(tail -1 nonode.log)"
done
exit 0
