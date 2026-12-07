# Parity recorder

> Covers the temporary recorder of the TypeScript move: `foreman parity record on|off|status`, what one record holds,
> masking, caps, failure behaviour and the cover run.
> It is deleted together with `scripts/parity_hook.py` when the harness Python is removed.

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
