#!/bin/sh
# foreman-undo: supported
# Adds allow or deny sentences to a permission file. Template: copy it, fill the settings below, propose the copy with foreman_script.
# The harness runs these bytes from a temp file with no extra arguments: `--dry-run` (dry run), nothing (real run) or `undo`.
# Run it only after the owner approved it. Needs Node (Pi always has it). Exit 0: done, nothing to do, or undo with no record. Exit 1: a refusal, no file touched.

# ---- fill in ---------------------------------------------------------------------------------------------------------------------------
# Where to add: user = <agent dir>/pi-foreman/permissions.json (agent dir = $PI_CODING_AGENT_DIR, else ~/.pi/agent);
# or the absolute path of a trusted project file, <main checkout>/.workflow/permissions.json.
TARGET=user
# Which list to add to: allow (classifier.allow) or deny (classifier.deny).
KIND=allow

# The sentences, one per line, at most 300 characters each. Quote them exactly in the foreman_script description.
sentences() {
  cat <<'EOF_SENTENCES'
Replace this line with the first sentence.
EOF_SENTENCES
}
# ---- end of fill in ---------------------------------------------------------------------------------------------------------------------

MODE=add
DRY=0
case "${1:-}" in
  undo) MODE=undo ;;
  --dry-run) DRY=1 ;;
esac
[ "${DRY_RUN:-}" = 1 ] && DRY=1

if [ "$TARGET" = user ]; then
  FILE="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/pi-foreman/permissions.json"
else
  case "$TARGET" in
    /*permissions.json) FILE="$TARGET" ;;
    *) echo "TARGET must be user or an absolute path ending in permissions.json" >&2; exit 1 ;;
  esac
fi

node_program() {
  cat <<'EOF_NODE'
const fs = require("fs");
const path = require("path");
const file = process.env.FILE;
const kind = process.env.KIND;
const backup = file + ".before-allow-sentences";
const absent = backup + ".absent";
const say = (s) => console.log(s);
const die = (s) => { console.error(s); process.exit(1); };
const rm = (p) => { try { fs.unlinkSync(p); } catch (e) { if (e.code !== "ENOENT") throw e; } };

if (kind !== "allow" && kind !== "deny") die("KIND must be allow or deny");

if (process.env.MODE === "undo") {
  if (fs.existsSync(backup)) {
    fs.copyFileSync(backup, file);
    rm(backup);
    say("undo: restored " + file + " from its backup");
  } else if (fs.existsSync(absent)) {
    rm(file);
    rm(absent);
    say("undo: removed " + file + " (it did not exist before)");
  } else {
    say("undo: no record of a run; " + file + " left as it is");
  }
  process.exit(0);
}

// Both lists in the loader (permconfig.ts) cap trimmed sentences at 300 characters. Apply the allow list's character rules to the template too.
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u180e\p{Cf}]/u;
const wanted = [];
for (const raw of fs.readFileSync(0, "utf8").split("\n")) {
  const s = raw.trim();
  if (s === "") continue;
  if (HIDDEN.test(raw.replace(/\r$/, ""))) die("refused: a sentence holds a control, invisible or direction-changing character: " + JSON.stringify(s.slice(0, 60)));
  if (s.length > 300) die("refused: a sentence has " + s.length + " characters (the limit is 300): " + JSON.stringify(s.slice(0, 60)));
  if (!wanted.includes(s)) wanted.push(s);
}
if (wanted.length === 0) die("refused: no sentence given");

let doc = {};
const existed = fs.existsSync(file);
if (existed) {
  try { doc = JSON.parse(fs.readFileSync(file, "utf8")); } catch { die("refused: " + file + " is not valid JSON; fix it by hand first"); }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) die("refused: " + file + " is not a JSON object");
}
if (doc.classifier === undefined) doc.classifier = {};
if (doc.classifier === null || typeof doc.classifier !== "object" || Array.isArray(doc.classifier)) die("refused: classifier in " + file + " is not an object");
if (doc.classifier[kind] === undefined) doc.classifier[kind] = [];
if (!Array.isArray(doc.classifier[kind])) die("refused: classifier." + kind + " in " + file + " is not a list");

const fresh = wanted.filter((s) => !doc.classifier[kind].includes(s));
for (const s of wanted) if (!fresh.includes(s)) say("already there, skipped: " + s);
if (fresh.length === 0) { say("nothing to add"); process.exit(0); }

const verb = process.env.DRY === "1" ? "would add" : "adding";
say((existed ? "file: " : "file (does not exist yet, would be created): ") + file + " (classifier." + kind + ")");
for (const s of fresh) say(verb + ": " + s);
if (process.env.DRY === "1") process.exit(0);

// Undo record: drop an old one, then keep the file as it is (a copy) or the fact that it did not exist (a marker).
rm(backup);
rm(absent);
fs.mkdirSync(path.dirname(file), { recursive: true });
if (existed) fs.copyFileSync(file, backup);
else fs.writeFileSync(absent, "");
doc.classifier[kind].push(...fresh);
fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
say("added " + fresh.length + " sentence(s); check them with /foreman perms list");
EOF_NODE
}

sentences | FILE="$FILE" KIND="$KIND" MODE="$MODE" DRY="$DRY" node -e "$(node_program)"
