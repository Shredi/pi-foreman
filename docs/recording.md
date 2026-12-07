# Parity recorder

> Covers the temporary recorder of the TypeScript move: `foreman parity record on|off|status`, what one record holds,
> masking, caps, failure behaviour, the cover run and the shadow worker (`foreman parity shadow|status|replay|export|report`, gate rows, export privacy rules).
> Deleted together with `scripts/parity_hook.py` when the harness Python is removed (the worker and the commands follow in the last step).

The recorder captures what each harness script run reads, does and prints, so a TypeScript port can be checked against real runs. It is off by default.

## Switch

```
foreman parity record on [--days N]   # default 120, 1..3650
foreman parity record off
foreman parity record status
```

`on` writes `<agent dir>/pi-foreman/state/parity/record.on` with `until=YYYY-MM-DD` (local date). After that date, or when the file is missing or malformed, recording is off. The agent dir is the one of the calling process. `status` shows on or off, the end date, the record count and size, the lines in `hook-errors.log` and whether the hook file exists.

With the switch off, every spawn uses the same argv as before and nothing is written. With it on, the adapter (and `bin/ledger-run.mjs`) runs `python -X utf8 -E -s scripts/parity_hook.py record --dir <parity dir> --entry <adapter|launcher:name> [--detached] -- <script> <args>`. The hook runs the script in the same process, so exit code, stdout, stderr and files stay the same. If the hook file is missing, the call runs with the old argv and one line goes to `hook-errors.log`.

## What a record holds

One JSON file per call under `parity/corpus/<module>/<yyyymmdd>/<id>.json`, large payloads as `parity/blobs/<sha256>`: the argv, selected environment, cwd, clock, the files read, the effects in order (write, rename, remove, mkdir, rmdir, copy, move, child processes), folder listings, stdin, stdout, stderr, exit code and time. A detached cleanup run keeps the envelope only. A call with a TTY on stdin is not recorded. A script that connects a socket gets `flags2.network`.

## Masking and secrets

Everything stored passes the rules of `trace.ts` `redactCommand` and the token rules of `scripts/safe_ops.py`. A masked value becomes `«masked:<16 hex>»`, an HMAC with the key in `parity/mask.key` (mode 0600), so equal values give equal placeholders. Files on a secret path (keys, tokens, credentials) are stored as a keyed hash only (HMAC with the same key, so a guessable file cannot be confirmed from the corpus). Masking is monotone over views of the text (harvest, then replace): the rules run on the text itself, on every JSON string literal decoded with its own context (recursively, so JSON inside a string; a value under a key such as `password`, `pass`, `credentials`, `secret*`, `auth`, `authorization`, `private_key` or `token` whole), on a run of string literals read as an argv (`["mysql", "--password", "x"]`) and on the whole text with its JSON escapes (`\"`, `\\`, `\n`, `\uXXXX`) decoded, repeatedly for nested escaping (up to six levels). The secret substrings every view finds are then replaced in the stored text wherever they occur, in their JSON-escaped forms too, longest first (a secret under six characters only as a whole token), so anything any view masks is masked and untouched bytes stay as written. The argv of the script and of its child processes is masked with the space-joined argv as one more view (`--password` `x` as two elements); environment values are masked with their key name in view. The key must be at least 32 bytes; a shorter file is replaced, and if no key can be had the call records nothing. The git-work-tree check uses the real path, so a symlink into a repository is refused. `extensions/core-adapter/test/parity-mask-vectors.json` is run by both a TypeScript test and the hook's Python test, so the two rule sets cannot drift apart.

## Caps and failure

Blob 256 KiB (larger: hash only), record 2 MiB, 2000 new records per module and day, 500 MiB in total (over: envelope only). The hook may spend 200 ms per call; past that it stops recording. Parity folders are 0700, and the hook never writes inside a git work tree. A fault in the hook (audit callback, stream tee, record write) never changes the script's result: it ends recording for the call and appends one line to `hook-errors.log`.

## Cover run

`npm run test:parity-cover` runs the whole Python test suite under `parity_hook.py cover` (line coverage by `sys.monitoring`, output in `.parity-cover/`). A Linux CI job runs it. In cover mode the hook also routes child runs of the harness scripts through itself. `foreman_worktree_remove` deletes `.parity-cover/` like a cache, so a worktree that ran it can still be removed; `scripts/parity_cov.mjs` reads it.

`node scripts/parity_cov.mjs <module>` reports, for one Python module, the lines and branches that the parity inputs reach, that only the Python unit tests reach and that nothing reaches (branches print "not recorded" until the hook writes them), and lists the Python children the cover run does not follow. `npm run test:parity-fuzz` feeds seeded random inputs to the registered Python functions and their TypeScript ports (`--target`, `--seeds N`).


## Roots in masking

A known root of the run (home, the repository top, the temp folder, the agent dir and the package root, each also in its real-path form and, on Windows, with both slash forms, case-insensitive) is not masked when it appears as an exact string. On macOS the temp folder holds a 30-character segment (`/var/folders/<2>/<30>/T`) that the key rules would otherwise mask, which made every record with a temp path `masked` and never replayable. Only the root string itself is spared: it must be followed by the end of the text or a separator, so a token right behind it (`<tmp>/<token>`) and a token anywhere else in the same text are still masked. A root that holds a known token prefix (`ghp_...`) is still masked, because only a root that passes the token rules on its own is spared. The masker key, the placeholder and all other rules are unchanged. Records already on disk are not rewritten: an old `masked` record stays `masked`. The `roots` block of a record is paths and is never masked.

## Shadow run

While the switch is on and its end date is today or later, a Pi session starts one background worker per machine (`foreman parity shadow`, lowest priority, own process, at most one: the lock is `parity/shadow/worker.lock/`). With the switch off or expired nothing starts and nothing is written. The worker stops by itself after ten idle minutes, when the switch goes off, or when another worker has taken the lock. A starter that loses a takeover race (the fresh lock folder was moved away before its owner file was written) does not start and never throws; after writing its owner file a starter reads it back and counts as the owner only when its own token is still in it, so in normal operation there is at most one owner at a time (the heartbeat owner check ends a worker that lost its lock); a lock folder left without an owner file counts as stale after five minutes, so the next start takes it.

For each new record (a `"new": true` line of a corpus `index.jsonl`; the cursor is kept in `parity/shadow/state.json`; with more than 500 waiting records only the newest one is replayed and the others are counted as skipped) the worker runs `foreman parity shadow-one` (internal) in its own process. That process is killed with everything it started after 60 seconds (outcome `skipped`, reason `timeout`).

1. **Python replay.** `parity_hook.py replay` runs the harness script again in a throw-away sandbox under `parity/shadow/tmp/` with the recorded argv, stdin, environment, clock and files read. Every program the script starts is answered from the recorded children (a start that does not match the record is `diverged` and nothing runs); no network, no write outside the sandbox. The replay is faithful when its streams, exit, files, effects and children equal the record under root mapping, the module's volatile rules and a map of random temp names. Not faithful: `stale` when the script changed since the record (its hash differs), else `unfaithful`. Masked, capped, interactive, detached, network and partial records, records made with another Python version and records whose input could not be stored are `skipped` with a reason.
**Refusals** (outcome `skipped`, nothing is judged): `unsafe-root` when a root of the record (working folder, home, temp folder, ...) is `/`, empty or otherwise does not map strictly below the sandbox folder: nothing is built, no file is written, and every path the sandbox builder writes is checked to lie inside the sandbox folder; `guard-fault` when the replay guard (audit hook or child stubs) could not be installed: the script does not run; `bad-volatile` when a volatile rule of the module is not a valid pattern for JavaScript or for Python: the rule is named once in `hook-errors.log` and every record of the module is skipped until the rule is fixed. A replay also refuses a `multiprocessing` process start and loading native code through `ctypes` (when only those were refused, the outcome is `skipped` with reason `multiprocessing` or `ctypes`, so a Windows-only branch does not count against the gate), and writes by `os.mkfifo`, `os.mknod`, `os.setxattr`, `os.removexattr`, `os.chflags` and `os.lchflags` outside the sandbox. A replay refuses every `sqlite3` connection (the audit event is raised for each connect, including `:memory:`, `sqlite3.dbapi2.connect` and `_sqlite3.connect`; when only sqlite was refused, the outcome is `skipped` with reason `sqlite`), and importing `_interpreters`, `_interpqueues`, `_interpchannels`, `concurrent.interpreters`, `_xxsubinterpreters`, `_testcapi` or `_testinternalcapi` (a subinterpreter runs without the audit hook; denied entry `import`, and when only those were refused the outcome is `skipped` with reason `subinterpreter`), and starting the multiprocessing resource tracker (a real process that `Lock` and `Semaphore` start) or `_posixsubprocess.fork_exec` is refused; each refusal is a `denied` entry of the outcome, the resource tracker counts as a `multiprocessing` refusal. The env seams `PI_FOREMAN_PARITY_PORTS` and `PI_FOREMAN_PARITY_SCRIPTS_DIR` are test seams: they work only under a test run (`NODE_TEST_CONTEXT` or `PI_FOREMAN_TEST=1`). A new worker removes only temp folders older than 10 minutes, `shadow-one` ends itself after 60 seconds, and with more than 500 waiting records the newest by record clock stays.

2. **TypeScript twin.** A faithful record runs through the port registered for the module (`extensions/core-adapter/parity-ports.ts`) on the same input and is compared with the Python replay: `equal`, `explained` (a difference the module's `parity-explained.json` names) or `unexplained`. A faithful record without a port is `skipped` with reason `no-port` and counts as faithful.

One outcome line per record goes to `parity/shadow/<module>.jsonl`: ids, module, op, record day, OS, script, port and package hashes, the outcome and its reason. No paths, no contents. A file stops growing at 50 MiB and the worker logs it in `hook-errors.log`.

## Commands

```
foreman parity shadow                                  # the worker, in the foreground (the adapter starts it detached)
foreman parity status [--module m]                     # outcome counts per module for the current port
foreman parity status --module m --gate --since YYYY-MM-DD [--with report.json]... [--coverage f] [--fuzz f]
foreman parity replay --module m [--since YYYY-MM-DD]  # replay stored records again after a fix; exit 4 while the worker runs
foreman parity export --module m --out <dir>           # test data, see Export
foreman parity report [--out f] [--driven]             # counts only, to pass to the other machine
```

`replay` takes the worker lock and runs at the lowest priority. The days of the gate window are always the days the real calls ran, never the day of a replay.

## Gate check

`status --gate` prints one line per row and exits 0 only when every row is met. `--since` is the day the module's first port was merged; only records of that day or later count. All rows use outcomes of the current port version (the row says how many stored records still need `replay`).

| Row | Needs |
| --- | --- |
| Window | records on at least 7 calendar days, at least 5 of them with records, on macOS and on Windows (the other OS comes from `--with` reports of real runs) |
| Port version | outcomes only for the current port hash |
| Compared calls | at least 200 distinct faithful records for `ledger`, `ledger_guard_write`, `ledger_guard_spawn`, `ledger_guard_stop`, `ledger_bind`, `shell_write_guard` and `foreman_config` (op `merged`); at least 50 for the others (a port may raise it) |
| Breadth | every operation of the port has at least 3 distinct faithful records |
| Differences | no `unexplained` |
| Faithful share | `unfaithful / (faithful + unfaithful)` at most 20 % (`stale`, `masked` and skipped records other than `no-port` are excluded) |
| Coverage and fuzz | `--coverage` with `{module, commit, complete: true}` and `--fuzz` with `{module, commit, green: true, seeds}`, `commit` equal to the package HEAD |

Modules that are checked outside the shadow run (live parity tests and the owner check, or every record `network`) print `n/a` for the window, port-version, compared-calls, breadth, difference and share rows; the coverage and fuzz rows still apply.

**The gate needs a package checkout:** the coverage and fuzz rows compare with `git rev-parse HEAD` of the package, so an npm install cannot pass them. Run the gate on the checkout machine and hand it the other machine's counts with `report` and `--with`. A report holds counts only (module, OS, port hash, first day, op, latest outcome, skip counts per reason, dates with records). `--driven` marks a report made with calls driven on purpose in a test agent dir: those count for breadth and the minimum, not for the window.

## Export

`foreman parity export --module m --out <dir>` writes test data for the port of a module: the fewest records that still reach every line the recorded calls reach.

- **Candidates:** records whose latest outcome is faithful, not masked, not capped, not network, with no binary (non-UTF-8) blob anywhere. Records with binary data are left out and counted.
- **Selection:** each candidate is replayed once with line coverage (`parity_hook.py replay --cover`, lines of files under the package). A greedy set cover picks the record that adds the most uncovered lines (ties: the smaller record) until no record adds a line.
- **Rewrite**, in every string field and in the inlined text blobs:
  - the roots (repository top, agent dir, home, temp folder; also their real-path and macOS `/private` spellings) become `/REPO`, `/AGENT`, `/HOME`, `/TMP` (Windows records: `C:\REPO`, ... in the slash form of the record), longest root first;
  - user, host, repository, branch and session names and mail addresses become stable made-up names (`user-`, `host-`, `repo-`, `branch-`, `session-` plus six hex characters, `mail-xxxxxx@example.invalid`): an HMAC of the original under the recorder's `mask.key`, so one machine always gets the same names and another machine gets other ones. The private set: the home folder name, the names of the repository folder and of working-folder parts outside the roots, the host name, remote URLs (and their owner and repository parts) and branch names seen in recorded `git` children (`remote`, `rev-parse --abbrev-ref`, `branch`, `symbolic-ref`), host (other than github.com, gitlab.com, bitbucket.org), organisation, repository and logins in `gh` output and in `git config --get remote.<x>.url`, `git remote get-url` and `git ls-remote` children, values of session environment variables and every mail address;
  - for a branch `<prefix>/<topic>` the topic and each `/`-segment beyond the generic prefixes (`round`, `feature`, `fix`, ...) are private names too, also inside the harness's own spellings (`LEDGER-<topic>.md`, `plan-<topic>.md`, `result-<topic>`, a worktree folder named `<topic>`): there a name only needs non-alphanumerics around it, and it gets the same made-up name everywhere, so a ledger record from a worktree layout is exported with the topic replaced instead of dropped;
  - only whole names are replaced: a match must not touch a letter, digit, `_` or `-` on either side, so the same letters inside another word stay. Inside Pi's session folder form (`--Users-<user>-Documents-git-<repo>--`, `--home-<user>-...--`, `C--Users-<user>-...`) `-` separates names, so user, host and repository names are replaced there too. A session folder under a root is also rewritten by the root's own folder form (Pi turns `/`, `\` and `:` into `-` and keeps every other character, so spaces, `+` and `@` stay): `--<root as Pi writes it>-...` becomes the same form of the placeholder, whatever the names hold. The folder names of a worktree layout (`<repo>.worktrees`, the main checkout from git's common dir) are private too. Windows records match roots and names in any letter case; roots and names are also found in percent-encoded and `file://` spellings;
  - a private name shorter than 3 characters that occurs in a record makes the export refuse (exit 3) instead of guessing;
  - `pi-foreman`, `main`, `master` and `origin` are public and never replaced.
- **Check:** each rewritten record is replayed once more with the placeholder roots. One that is no longer faithful is dropped (counted in the summary) and the cover picks the next record.
- **Session folders and the safety net:** every folder directly below `<agent dir>/sessions/` (`--<working folder>--`, in any text, URL or `file://` spelling) is replaced as a whole by `--session-<12 hex>--` (HMAC under `mask.key`, so one folder gets one name across records). After all rewriting, a record is checked by a normalised default-deny net: a record that still holds a private string in any spelling is dropped, never written, and named by id prefix in the summary as `private-residue`. Before the check every string is turned into views: as written and with JSON `\uXXXX` escapes (surrogate pairs too), doubled backslashes and percent escapes decoded, each in Unicode NFC and NFKC, case-folded, and each also with every run of non-letters and non-digits reduced to one separator. Each private string gets the same views. It matches when its folded form is a plain substring of the folded text, or when its separator-reduced form occurs between separators (or at the string edges) of the separator-reduced text. The private strings are every name the rewrite knows (user, host, repository, main-checkout and worktree-parent names, remote owner and repository, branch names, folders of a working directory outside the roots, session values, mail addresses) of three characters or more, the original root strings, the Windows 8.3 short names of every private folder name that is not already a plain short name (the part before the last dot as base, spaces and invalid characters removed, upper case, first 6 characters plus `~1`..`~9`, plus the first 3 characters after the last dot: `john.smith` is `JOHN~1.SMI`) and the `+`, `%20` and backslash-escaped-space spellings of a name with a space; a private name under three characters refuses the export. These generic words never count: `Users`, `home`, `git`, `Documents`, `tmp`, `var`, `private`, `src`, `main`, `master`, `origin`, `pi-foreman`; so a host named `home` leaves `home-nas` in the text (a generic word identifies nobody). Only the exact placeholder roots (`/HOME`, `C:\HOME`, `\HOME`, the same for `REPO`, `AGENT`, `TMP`, `CWD`, and the `--HOME-` session form) and the made-up names are ignored by the check, so a private name that contains `HOME` is still seen. The record's own field names are not data.
- **Deny list:** an optional `<parity dir>/export-deny.txt` holds one string per line (case-insensitive). When any string is still in a rewritten record, the whole export is refused with exit 3, naming the record id and the line of the entry (never the string), and nothing is written.
- **Output:** one JSON file per record in `<dir>`, named after the first 16 characters of the call's identity, in the replay kit's record format (`os` kept). The files still need the review before a pull request: the rewrite covers the private kinds listed here, anything else is caught only by the deny list and that review.

**Per-OS fixtures:** a fixture replays only on its own OS family (`os` `win32` against POSIX); the corpus test of a port counts the fixtures of the other family as skipped.
