# Host pressure gate

> Covers the `resources` keys, the host pressure levels, what the launch gate does at `high` and `critical`, the surfaces
> that show it and the trace events.
> Layer rules are in [safety](safety.md); fan-out and the ladder are in [ladder](ladder.md).

A sampler in the foreman session measures the host every `resources.sampleSeconds` and writes
`<agent dir>/pi-foreman/state/pressure.json`. The child-launch path only reads that file. A missing, unreadable or stale file
(older than 3 x `sampleSeconds`) counts as `ok`: a dead sampler never blocks work. Parallel full test suites are a common cause of load; `npm run test:node` and `npm test` queue behind a machine-wide test lock (see [development](development.md#tests)).

## Keys

| key | default | meaning |
|---|---|---|
| `resources.maxLoadPerCore` | 1.5 | Load average per core above which pressure is `high`. Both the 5-minute and the 1-minute value must be above it, so a short burst does not trip the limit and a load that has already dropped stops gating at once. |
| `resources.minFreeMemMB` | 1024 | Free memory (MB) below which pressure is `high`. |
| `resources.minFreeDiskGB` | 5 | Free disk (GB) of the workspace below which pressure is `high`. |
| `resources.sampleSeconds` | 30 | Sampling interval, integer of at least 5. User or overlay config only. |

The status strip of the herdr-app Agents view shows CPU, memory, swap, disks and the pressure level; see [herdr](herdr.md#status-strip).

The project layer can only tighten: it may lower `maxLoadPerCore` and raise `minFreeMemMB` and `minFreeDiskGB`; it cannot set `sampleSeconds`.

## Levels

- `high`: a limit is crossed (`load`, `mem` or `disk`). `load` needs both the 5-minute and the 1-minute load per core above `maxLoadPerCore`.
- `critical`: both load values are at least twice `maxLoadPerCore`, or free memory or disk is below half its limit.
  `critical` has a safety band: it starts at those lines and ends only at the exit lines, load 1.5 times `maxLoadPerCore` (both values) and free memory or disk 0.75 times its limit, so a short dip does not end it. The record lists the critical reasons in `severe`; the sampler keeps a reason critical while the previous record (not older than three sample intervals) had it in `severe` and the value is still past its exit line.
- `ok`: nothing is crossed. A probe that is `unknown` is skipped, never counted as a hit.

Swap adds a reason only at `critical`. It starts a hold when used swap is at least 50% of RAM **and** free memory is below
12.5% of RAM. It keeps the hold only while the previous sample is fresh with `swap` in `severe`, swap is still at least 40%
of RAM, and free memory is still below 18.75% of RAM. Either recovery, or an unknown swap, RAM size or free-memory value,
ends the swap hold. Swap staying full after free memory recovers does not block launches.

The strip color looks at used swap alone, not whether a launch waits: amber at 25% of RAM and red at 50%. The limits are fixed,
not configurable. Restart older sessions after updating: they can overwrite the shared pressure file without the swap fields,
which can temporarily hide the row or end a swap hold early.

## What the gate does

- Explorers are never gated: an explorer-only launch (a single `explorer`, or `tasks`/`chain` whose every entry is an explorer) runs at any level, is never queued or deferred and leaves no pressure trace event; the one exception is a `pressureOverride` field on such a launch, which is removed and traced as `pressure_override` `not_needed` (see [owner approval at critical](#owner-approval-at-critical)). A mixed call stays gated.
- `high`: child launches run one at a time. The first gated launch of an assistant message runs (explorers do not count for that slot); the others are refused with a
  queued reason and a `pressure` wait wakes the foreman, with their arguments, once no run is active so it can relaunch them.
  A `tasks` call keeps its first task and queues the rest. Pressure delays a launch, it never downgrades one: every climb (explicit strong, RUNG_UP handoff, revision after a FAIL, sizing) keeps its strong or top rung.
- `critical`: a launch is deferred (refused with a reason). A `pressure` wait wakes the foreman with the launch arguments when the
  level drops, or after 10 minutes at the latest. The refusal tells the session how to ask the owner for one launch (below).
- The add-on's `bg_run` is not gated: it is your own shell command.

## Owner approval at critical

A launch deferred at `critical` can start anyway when the owner says Yes in a dialog. Nothing is stored: one Yes is one launch.

- The session adds the top-level key `pressureOverride: "<why this launch cannot wait>"` to its `subagent` call. The harness removes the key before anything else sees the call (pi-subagents, a wake's relaunch JSON and the `high` queue never carry it), at every level and in every session.
- The dialog (Yes first, no time limit; it opens in this pane in the `tui` or `rpc` mode, the same test as `foreman_checkpoint`) shows the agent, the first line of the task, the reason (each cut to 300 characters) and the readings for the causes: 1-minute and 5-minute load per core with `resources.maxLoadPerCore`, and swap used, RAM size and free memory for `swap`. Yes starts this launch now; No keeps it deferred as above. Escape or an abort also keeps it deferred.
- The session never approves its own request: only the dialog answer counts, and there is no flag or config key that stands in for it.
- It is possible only when: the level is `critical` and every reason is `load` or `swap`, with at least one reason (memory, disk and unknown causes cannot be approved); the call is one new launch with `agent` and `task` at the top level (no `tasks`, `chain`, `parallel`, `workflow`, no `action`, so no resume; a field found only inside an entry does not count); the session can show the dialog (a headless session has no owner at its pane); and the owner did not decline or dismiss an earlier request since their last prompt (an `input` of source `interactive` or `rpc` clears this). Otherwise no dialog opens, the launch is deferred as above and the refusal names why.
- After a Yes, the harness checks pressure again: if it is still `critical` with a reason other than `load` or `swap`, or with no reason, the launch stays deferred and the answer does not count as a decline.
- A refusal without the field names the way out in one added sentence when it is possible, and says why not when it is not.
- A No, an Escape or an abort starts no second wait when an equal deferred launch already has one (and none when the call was aborted).
- An approval is spent at the end of the call: if the launch started, the open critical wait for the same arguments is cancelled (the session is not told to start it again); if a later check refused it (for example `worktree: true` in a nested submodule checkout), the approval is gone and the wait stays.
- At `ok` or `high`, for an explorer-only launch and in a subagent child the field is just removed.

## Surfaces

- `foreman doctor` / `/foreman doctor`: `INFO pressure: <level> (<reasons or none>) load5/core=<x> load1/core=<y> freeMem=<n>MB freeDisk=<n>GB swap=<n>GB`
  from a fresh sample; unknown fields print `unknown`. It never fails on a missing probe. If there is a swap cause record,
  doctor also shows the newest record, with its time, band, measurements, up to two process names and the file location.
- `/foreman status`: `pressure: <level> (<reasons>) sampled <age>s ago`, the open waits count and the ceremony tier.
- Retro: `pressure: deferred N, narrowed M` from the trace events below. The line is omitted when both are 0.

## Trace events

`launch_narrowed` (width 1, reasons), `launch_deferred` (level, reasons), and
`pressure_sampler` (the first sampler failure, once). `pressure_override` records each request and answer: `decision` is `approved`, `declined` (No), `dismissed` (Escape, abort or a failed dialog), `unavailable` (with `reason` `no_ui`, `cause`, `shape` or `declined_recently`), `not_needed` (with `reason` `level`, `explorer`, `child` or `action`), then `launched` or `not_launched` once per approval; the fields are `agent`, `hash` (the first 16 hex of the sha256 of the task), `level` and `reasons`, never the task or the reason text. The dialog also leaves a `dialog` record with `surface` `pressure_override`. `climb_suppressed` is no longer emitted (the trace key stays, unused).

## Probes

| OS | load | free memory | free disk | used swap and RAM size |
|---|---|---|---|---|
| Linux | `os.getloadavg` (the 5-minute and the 1-minute value must both be over the limit) | `/proc/meminfo` `MemAvailable` | `shutil.disk_usage` of the workspace | `/proc/meminfo`: `SwapTotal - SwapFree`, `MemTotal` |
| macOS | `os.getloadavg` (same) | `vm_stat` free + inactive + speculative pages | `shutil.disk_usage` | `/usr/sbin/sysctl -n hw.memsize vm.swapusage` |
| Windows | none (`unknown`) | `GlobalMemoryStatusEx` | `shutil.disk_usage` | `EnumPageFilesW` pages in use (not commit charge), `GlobalMemoryStatusEx` total physical memory |

A probe that fails reports `unknown` and takes no part in the level. In particular, `vm_stat` with a non-zero exit or no
`Pages free` line is unknown, not zero. No swap or no page file is a valid zero. The probes use OS interfaces and the standard library.

## Swap cause record

When used swap rises into amber or red, the sampler (or doctor) records the time and memory measurements in
`<agent dir>/pi-foreman/state/swap-causes.json`. It keeps the newest 20 crossings, each with up to eight process names, their
counts, resident memory and compressed/swapped memory where the OS reports it. It never keeps command lines. A failed process
measurement still leaves the crossing and the host numbers. An edge can record again after swap falls below four fifths of
that edge's entry line (20% or 40% of RAM); small movements around the lines do not fill the record. These lines do not gate launches.

macOS ranks by `top`'s memory column and joins resident memory by PID from `ps`; compressed/swapped and resident memory can
overlap the ranked number. Linux ranks by anonymous resident memory plus swap, not shared RSS. Windows ranks by private bytes,
reports the working set, and has no per-process swap figure here. The strip names the top process from the newest record when
`swap` is a critical reason.
