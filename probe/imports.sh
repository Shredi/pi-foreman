#!/bin/bash
# Which spellings of an absolute preload path does each runtime accept, and does module.register() have an effect?
d=$(mktemp -d); w=$(cygpath -m "$d")
echo 'globalThis.PRELOADED = 1;' > "$d/pre.mjs"
echo 'console.log(globalThis.PRELOADED ? "loaded" : "NOT loaded");' > "$d/main.mjs"
echo 'export async function resolve(s, c, n) { return s === "probe-virtual" ? { url: "data:text/javascript,export default 1", shortCircuit: true } : n(s, c); }' > "$d/hooks.mjs"
printf '%s\n' 'import { register } from "node:module";' 'register("./hooks.mjs", import.meta.url);' 'try { await import("probe-virtual"); console.log("register(): hook used"); } catch (e) { console.log("register(): hook ignored"); }' > "$d/reg.mjs"
for r in node probe/shim/node.exe; do
  echo "=== $r"
  for p in "file:///$w/pre.mjs" "$w/pre.mjs" "$(cygpath -w "$d")\\pre.mjs"; do
    printf '%s -> ' "${p/$w/<dir>}"; "$r" --import "$p" "$w/main.mjs" 2>&1 | grep -E 'loaded|not found|Error' | head -1
  done
  "$r" "$w/reg.mjs"
done
exit 0
