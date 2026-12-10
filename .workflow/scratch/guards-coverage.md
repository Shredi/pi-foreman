# Guards coverage (step 06)

Measured with `PI_FOREMAN_PARITY_COVER=<dir>` on the two parity tests, then `node scripts/parity_cov.mjs core/scripts/<guard>.py --from <empty unit dir>,<cover dir>`.
Parity run: spawn 130 cases x 2 flag sets, stop 108 cases x 2 flag sets, all equal (stdout bytes, stderr, exit, every file written).

## ledger_guard_spawn.py
```
lines:    executable 309, parity 288, unit tests only 0, never 21
  never reached: 78-79, 155-156, 176-177, 287, 289-290, 348, 356-357, 367, 433-434, 444-445, 453-454, 560-561
```
Every executable line is reached by a parity input except these 21 lines. Each is dead or needs an I/O failure a hermetic case cannot cause; the TS port has the same branch (ported, not reached):
| lines | what | evidence |
|---|---|---|
| 78-79 | `import fcntl` fails (non-POSIX) | needs Windows. The TS lock is `takeLedgerLock` on every OS (guards-lock.md). |
| 155-156 | `flock` raises OSError | no flock in TS (lock file); the "held or broken lock" unit test in ledger-guards.test.ts covers the fallback. |
| 176-177 | the sidecar write raises OSError/ValueError | the a+ open (which needs write access) succeeded before, so only a full disk or a race can fail it. 149-150 and 205 (open fails, `bumped is None`) are reached by the parity cases "TaskCreate read-only sidecar passes", "... below the limit" and "sidecar is a directory passes" (TS: guardfs `openAppendPlus`, a real a+ open). A missing parent dir cannot be built: the temp dir is probed to exist; unit test "guardfs append helpers" covers it. |
| 287, 289-290 | an unreadable ledger / getmtime OSError in `active_ledger_in` | 287 needs chmod 000 (not set up by the live runner); 289-290 is a race between `isfile` and `getmtime`. TS: `readable()` and `mtime()` in guardfs.ts, same try/catch. |
| 348, 356-357 | `_write_marker_dict`: no session id / write fails | 348: both callers hold a marker, so a session id (dead). 356-357 needs an unwritable temp dir. |
| 367 | `_bound_ledger`: marker is None | its only caller `_session_ledger` tests `_marker_dict(...) is not None` first (dead). |
| 433-434 | `_session_started`: getmtime OSError | race after `isfile`. |
| 444-445, 453-454 | ledger unreadable / getmtime OSError in `ledger_satisfies` | 444 needs chmod 000, 453 is a race. |
| 560-561 | `_guard` raises | no input found that makes it raise (the str()/isinstance guards cover every JSON shape; the 127 cases include every non-string field). TS catch kept. |

## ledger_guard_stop.py
```
lines:    executable 437, parity 250, unit tests only 0, never 187
  never reached: 51, 108, 116-117, 178, 198-202, 245, 247-248, 315-316, 330-336, 346-352, 363-365, 369-371, 376-393, 413-418, 420-432, 438-463, 465-473, 477-480, 483-505, 508-511, 513-521, 549-550, 557-558, 562-563, 568-569, 572-573, 620-642, 663-664, 674-676, 712-713
```
Dead by design (not ported; evidence: env.ts:45 sets FABLE_ORCH_SWARM_CLEANUP="0", env.ts:46 sets FABLE_ORCH_TEAMMATE_STOP="1"; every stop parity case runs with exactly those two):
- the sweep `reap_idle_teammates` 413-521 with helpers 315-316, 330-352, 363-393, and its call 568-573 (returns at :411-412 on SWARM_CLEANUP=0);
- `_is_teammate_session` 620-642 and the check at 674-676 (skipped when TEAMMATE_STOP is "1").
Dead and not ported (no caller anywhere in the repo, `grep -rn` over .py/.ts/.mjs): 51 `session_model_cache_path`, 198-202 `_bind_ledger`.
Not reached, ported:
| lines | what | evidence |
|---|---|---|
| 108, 116-117 | `_write_marker_dict`: no session id / write fails | 108 dead (callers hold a marker); 116-117 needs an unwritable temp dir. |
| 178 | `_bound_ledger`: marker None | caller checks first (dead). |
| 245, 247-248 | unreadable file / getmtime OSError in `active_ledger_in` | chmod 000, race. |
| 549-550, 557-558, 562-563, 568-569 | `except Exception: pass` around the guard, touch, stamp | no input makes `run_guard`, `touch_session_files` or `stamp_last_stop` raise (each is itself best effort). |
| 663-664 | `os.utime` OSError in touch_session_files | race. |
| 712-713 | the ledger open fails after `isfile` | needs chmod 000. |

Fuzz (npm run test:parity-fuzz -- --target <t> --seeds 200, 20000 inputs each, all agree): ledger_guard_stop.OPEN_ITEM_RE, ledger_guard_spawn.OPEN_ITEM_RE, ledger_guard_stop._fence_mask, ledger_guard_spawn.main, ledger_guard_stop.main. The whole-guard targets run the Python `main` in-process through tests/test_ts_fuzz_bridge_guards.py (a `test_*.py` file: the python-files rule allows no other new .py); the fuzz alphabet has no ledger syntax, so the bridge and the TS target apply the same `ledgerize` transform first (about 71% of stop inputs and 24% of spawn inputs reach a non-empty answer).
The fuzz credit for the guard files goes to the bridge module (`file` of the target), so the line table above comes from the parity tests alone.

## Corpus replay and fixtures
Tried in revision round 2 (worktree ts-06-port-guards-spawn-stop):
- `node bin/foreman parity replay --module ledger_guard_spawn`: not valid, `bin/foreman` is a shell launcher (node: `SyntaxError: Invalid or unexpected token` on its `#` line).
- `bin/foreman parity replay --module ledger_guard_spawn|ledger_guard_stop` and `bin/foreman parity export --module <m> --out <dir>` (both modules): refused by the permission judge, exact text: "pi-foreman: refused: the permission judge refused it: Cannot see what parity replay/export do (parity-cli.ts unread); replay may run guards against recorded corpus. Read extensions/core-adapter/parity-cli.ts first, or report the gap. Nobody is asked."
Not worked around (selfmod-state-read rule). Gap: no replay counts from the recorded corpus and no exported fixtures for either guard module; the evidence for both modules is the live parity tests (130 spawn, 108 stop cases x 2 flag sets) and the fuzz runs above. The owner (or a session allowed to read the recorder state) runs replay and export after the port hash is final.
