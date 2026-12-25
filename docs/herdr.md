# Herdr integration

> Covers pi-foreman's Herdr integration: the Agents view and the herdr-app mod (status strip, watch window, open PRs,
> pages in the sidebar), pane status for remote clients, the `ui.symbols` glyph sets and the known limits.
> The old Herdr pane plugin (`fm_*` tokens, rows snippet, daemon) was removed; its rows are not documented here.

The session tree, the activity lines, the status strip, the watch window, the open PRs and the page buttons are shown by the herdr-app mod; radar
(`foreman radar --json`) and the presence files are its data. Pane-level session features (blocked shim, group tag) are in
[sessions](sessions.md#herdr).

## Remote clients and Pi pane status

Herdr holds one `agent_status` per pane. A remote client (a phone or web app installed as a Herdr plugin, or `herdr --remote`)
shows that status for each pane. It does not read pi-foreman's state directly.

- Herdr learns working and idle for a Pi pane from its Pi integration. That is a setting on the machine that runs Herdr:
  `herdr integration install pi` (check with `herdr integration status`). Nothing is installed or configured on the phone
  or the remote client for this.
- An `ask_user_question` or `plan_mode_question` call counts as blocked from its tool call to its end (`tool_execution_end`) on its own, without Pi's `ui_prompt_*` events; `turn_start` and `agent_end` release it too (labelled by the first question's header, else `question`). See [blocked shim](sessions.md#blocked-shim).
- pi-foreman adds the blocked state (a child's ask, a guard prompt, any dialog) through its `herdr:blocked` event on
  `pi.events`. See [blocked shim](sessions.md#blocked-shim), which also covers when the shim steps aside.
- Known gap: Pi's trust dialog before the session starts is not covered, so it does not show as blocked
  ([blocked shim](sessions.md#blocked-shim)).
- Remote clients get no pi-foreman metadata: the removed pane plugin's `fm_*` tokens are gone, and agent status comes from Herdr as above.

## Agents view

pi-foreman no longer sets Herdr's Agents view (`agent.view.set`): the pane plugin that did it was removed, so the TUI panel
uses Herdr's own sort (`ui.agent_panel_sort`, see below). In herdr-app the sessions are listed by the mod (see
[herdr-app and herdr-core](#herdr-app-and-herdr-core)).

### Attention highlight

Herdr marks an agent that needs you from its agent status, and it has no separate switch for the highlight in its
config reference (`herdr --default-config`): the highlight follows the status. pi-foreman raises that status through the
`herdr:blocked` event whenever a session needs you (✋ or `?` in radar and the herdr-app mod): a dialog or permission prompt, a checkpoint,
the ask-by-file `ask.md` of the session itself, and a forwarded child prompt that a child run is waiting on. See
[blocked shim](sessions.md#blocked-shim), including when the shim steps aside (Herdr's own integration, version 10 or
later, takes over) and the `herdr.blockedShim` switch.

Two Herdr keys change how the attention shows; check the names against your Herdr's reference (`herdr --default-config`)
before you set them in your own `config.toml`, which pi-foreman never writes:

| Key | Values | Effect |
|---|---|---|
| `ui.agent_panel_sort` | `"spaces"` (default, grouped by space), `"priority"` (the attention queue) | order of the Agents panel; with `priority`, agents that need you come first |
| `ui.sound.request_path` | path to an mp3 | the sound for needs-attention notifications (a blocked session); `path` and `done_path` set the others |

## Symbols

`ui.symbols` in `foreman.json` picks the glyph set for radar, the footer and the herdr-app mod (via
`foreman radar --json`): `unicode` (default, the broadest terminal support), `emoji`, `nerd` or `ascii`; an unknown value
reads as `unicode`. See [sessions](sessions.md#further-session-keys). The sets live in `config/symbols.json`.

`nerd` needs a terminal font that contains the Nerd Font symbols (a patched Nerd Font, or the symbols-only font as a
fallback); otherwise the glyphs render blank. `emoji` needs a font with colour emoji. `ascii` works everywhere but
has no colour rules. pi-foreman installs no fonts. Check the glyphs of a set in your terminal (zsh, bash 4.2+;
each glyph must show between its bars, with no blank or box):

```sh
python3 -c 'import json,sys; s=json.load(open(sys.argv[1]))[sys.argv[2]]; print("".join("|%s|" % v if isinstance(v, str) else "|%s|" % "".join(v) for v in s.values()))' config/symbols.json emoji
```

| State | `unicode` | `emoji` | `nerd` | `ascii` |
|---|---|---|---|---|
| working (static glyph) | ⏳ | ⏳ | U+F252 | `*` |
| waiting, idle | ⏸ | ⏸️ | U+F04C | `.` |
| asking (a run waits for you) | ? | ❓ | U+F128 | `?` |
| blocked, waiting-owner | ✋ | ✋ | U+F256 | `#` |
| done | ✓ | ✅ | U+F00C | `+` |
| lost | ✗ | ❌ | U+F00D | `x` |
| keep-alive | ♨ | ♨️ | U+F06D | `^` |
| waiting-external | ↻ | 🔄 | U+F017 | `@` |
| needs-you (a dialog or ask waits for you) | ❓ | ❓ | U+F128 | `?` |

Activity glyphs and the spinner frames (radar's glyph table):

| Key | `unicode` | `emoji` | `nerd` | `ascii` |
|---|---|---|---|---|
| `spinner` (frames) | `⣾⣽⣻⢿⡿⣟⣯⣷` | same | same | `\| / - \` |
| `review` | ◎ | 🔍 | U+F002 | `&` |
| `agent` | ◆ | 🤖 | U+F544 | `>` |
| `task` | ⚙ | ⚙️ | U+F013 | `=` |
| `wait` | ◷ | ⏱️ | U+F017 | `~` |
| `ask` | ? | ❓ | U+F128 | `?` |
| `recent` | ✓ | ✅ | U+F00C | `+` |
| `pr-fail` | ● | ● | U+F111 | `x` |
| `pr-run` | ◉ | ◉ | U+F192 | `*` |
| `pr-ok` | ○ | ○ | U+F10C | `o` |
| `pr-none` | ◌ | ◌ | U+F1DB | `.` |
| `rule` | ─ | ─ | ─ | `-` |

## Status strip

The herdr-app Agents view can show a small strip above the session list: how busy the computer is and how much of a usage
limit is spent.

```
 ● high   load
 CPU           [spark]          66%
 Memory        [bar]            80%  26 / 32 GB
 Swap          [bar]            27%  8.6 GB
 Disk          [bar]            87%  124 GB free
 Claude week   [bar|marker]     61%  Fri 21:00
 Fable week    [bar|marker]     13%  Fri 21:00
```

Every row is laid out in the same columns: name, bar (the CPU row a sparkline), percent, and one extra text. Bars start and end at the same
place and the percentages line up on the right; a name or extra text that is too long ends with "…" and never leaves the row. The head line holds only the load
dot, the pressure level and its reason (with the dot turned off it reads "Status"). Folded, the strip is one line: the dot, `CPU`, `Mem`, `Swap` when amber or red, and the first disk.
The spark line, the bars and the pace marker are drawn as small boxes, not as text characters; `[bar]` stands for a bar.

Only one session fills the strip at a time. `/foreman strip take` makes the session you type it in the one that fills it, and it measures at once. Use it to check a strip change live before it is merged, or when the wrong session fills the strip. The session that filled it before stands by on its next step; when the new one closes, it gives the strip back and another open session takes over.

A timer in the main Pi session measures every `sidebar.strip.sampleSeconds` (10 s) and writes
`<agent dir>/pi-foreman/state/strip.json`; `foreman radar --json` passes it on as the top-level `strip` field (without the
forecast samples). It shows the computer where Pi runs: for a Windows host with Pi inside WSL, point the `local` entry of the
mod's `foreman` prop at a command that runs foreman inside WSL, and CPU and memory are those of the WSL machine. Without a
main session the strip is `{"stale": true}` and the head reads "● no session measuring" (no rows). When the sidebar's last good read of this computer is older than 20 seconds (its radar call hangs or fails), the head reads "● stale <age>" in grey (seconds for the first minute, then minutes, hours, days), with no values and no rows, and this wins over the "no session measuring" head, whose data is old too. Child sessions never measure. When several main sessions share
an agent dir, one holds a lease (`strip.lease`) and measures; the others stand by and take over when it stops renewing it. A session that closes gives the lease back first, before its other shutdown work, and another open session takes over within one tick; if the process ends without that (a closed Windows console), the others take over once the lease is stale, after about 30 to 40 seconds.

| Key | Default | Meaning |
|---|---|---|
| `sidebar.strip.enabled` | `true` | `false` starts no sampler and drops `strip` from the radar output |
| `sidebar.strip.cpu` | `true` | CPU % with sparkline |
| `sidebar.strip.memory` | `true` | memory used %, and used swap when known; `false` hides both rows |
| `sidebar.strip.level` | `true` | the load guard's dot (reason shown at high or critical) |
| `sidebar.strip.disks` | `null` | paths whose disk is shown; `null` = the disk of the measuring session's folder, drawn as "Disk" (it can change when another session takes over), `[]` = none |
| `sidebar.strip.sampleSeconds` | `10` | seconds between measurements (at least 5) |
| `sidebar.strip.sparkline` | `12` | CPU values kept for the sparkline |
| `sidebar.strip.quotas.claude` | `true` | built-in Claude week and 5-hour rows |
| `sidebar.strip.quotas.sources` | `{}` | usage scripts by name, each `{ "command": "...", "seconds": 300 }` (see [overlays](overlays.md#usage-sources)) |
| `sidebar.strip.quotas.hide` | `[]` | row keys (`<source>:<id>`, built-in `claude:7d`, `claude:7d_oi`, `claude:5h`) to hide |
| `sidebar.strip.quotas.order` | `[]` | row keys shown first, in this order |

```json
{ "sidebar": { "strip": { "disks": ["/", "/data", "C:", "D:"], "quotas": { "hide": ["claude:5h"] } } } }
```

- **Where it may be set.** User config or an overlay only; the whole `sidebar.strip` block is ignored in the project and
  session config, so a project can neither start a script nor shorten the interval.
- **CPU and memory.** CPU is the busy share of all cores between two measurements (the first has no value). Memory used is
  `1 - available/total`, where available is the load guard's own number when its sample is fresh, else the operating system's free memory.
  Green while the load guard is calm (traffic-light colours: the herdr-app strip draws a calm cpu, memory, disk, level and usage value green; dashes, a missing disk, the stale line and the labels stay grey), amber past `resources.maxLoadPerCore`, red past twice that; memory and disks turn amber below
  `resources.minFreeMemMB` / `minFreeDiskGB` and red below half of it.
- **Swap.** The bar (capped at full) and percent show used swap compared with total RAM, not the swap file size. The GB
  value turns amber at 25% of RAM and red at 50%. Swap is shown only when the pressure sample is fresh and has both readings.
  The color is not a launch-stop signal by itself: the [pressure gate](resources.md#levels) also looks at free memory.
- **Disks.** The free space comes from the system's free-space call for each path (on btrfs the figure is what the system reports).
  A drive letter (`C:`, `c:`, `C:\`, `C:/`) is read as `C:\` on Windows and as `/mnt/c`, the WSL drive mount, everywhere else; a longer
  Windows path is not mapped. A row is named "Disk" for the default disk, "Disk C:" for a drive, "Disk /" for the root, else "Disk" and the last folder
  (two disks with the same last folder get the same name). A path that does not exist shows a dash and "not found", never an error.
- **Usage rows.** The fill is the share used; the marker `│` is the share of the period that has passed. Green up to 10
  points ahead of that pace, amber further ahead, red when the recent rate would use the limit up before the reset (from
  the row's own samples over the last seventh of the period) or at 100 % and beyond. A row without a reset has no marker.
  A value whose reset has passed, a failed script and a value above 200 % show a dash.
- **Combined and money rows.** A usage script can mark rows as one `group` (several accounts of one provider): the strip draws one
  combined bar for them, `<source>:<group>` is its key for `hide` and `order`, and its marker counts each account's own reset
  (fields and rules in [overlays](overlays.md#usage-sources)). A row with an `amount` (a credit balance) shows
  `41.20 €` in the extra column; without `used` it has no bar and no percent. In `strip.json` and `radar --json` a quota row
  may carry `amount` (number) and `unit` (text, at most 4 characters); a combined row never does, and a dash row carries none.
- **Hiding the 5-hour row.** Set `sidebar.strip.quotas.hide` to `["claude:5h"]`. To show only your own script's rows (the built-in
  rows see the active login only), turn the built-in rows off with `sidebar.strip.quotas.claude: false`.
- **Claude rows.** Rows are named "Claude 5h", "Claude week" and "Fable week" (the `7d_oi` window); a variant such as `7d_xyz` reads
  "Week (xyz)", `5h_xyz` "5h (xyz)", and any other window "Claude <id>". Claude replies carry the subscription windows as `anthropic-ratelimit-unified-<window>-utilization` and
  `-reset` headers. Every session notes them (at most every 30 s) in `strip-claude.json`; a row stays hidden until a
  value has arrived on this computer. Only windows the reply reports appear, and a window needs
  both headers. Sessions share the file only when they share the agent dir. If the bridge changes the headers the rows show dashes.
- **JSON.** `version`, `at`, `sampleSeconds`, then the parts that are on: `cpu` `{pct?, history, tone}`, `mem`
  `{pct, usedMB, totalMB, tone}`, `level` `{level, reasons}`, `disks` `[{label, usedPct, freeGB, tone, auto?}` or `{label, missing: true, auto?}]` (`auto: true` marks the default disk),
  `quotas` `[{key, label, used, pace?, resetsAt?, tone}]` (`used: null` = dash; tone `neutral`, `green`, `amber` or `red`).

## Bundled add-on: background tasks

`pi-background-tasks` ships with pi-foreman (exact pin in `package.json`, loaded from its `pi.extensions` list right after the core adapter), so there is nothing to install. It runs shell commands in the background with status, logs and kill (`bg_run`). When pi-foreman's extension loads it sets `PI_BG_FEATURES=process` and `PI_BG_DISABLE_UPDATE_CHECK=1` for the add-on, each only when you have not set it yourself; set `PI_BG_FEATURES` in your shell profile to change the features. On Windows it also sets `PI_BG_SHELL=bash` and `PI_BG_SHELL_PATH=<Git Bash>` unless you set either yourself, so `bg_run` runs under Git Bash instead of `cmd.exe`. The add-on reads these variables once when it loads, so the shell-policy section of its prompt guidance is fixed for the process. `PI_BG_FEATURES=process` selects the process features only. Its other feature, an attribution hook, overrides the provider
named `anthropic` and decides by provider name (`model.provider === 'anthropic'`). A `claude-bridge` provider serving `claude-*` ids is not
treated as an Anthropic route by that check, but the override takes over the global `anthropic` provider slot, so keep attribution off.
See [Profiles, features and add-ons](install.md#profiles-features-and-add-ons) for the other add-ons.

The add-on reads `PI_BG_FEATURES` when Pi starts, so `foreman session open` passes every `PI_BG_*` variable of the opener
(`PI_BG_FEATURES` first; names and values checked, one that fails is skipped with a note) into the child's launch line, and
writes that exact line to `<handoff>/launch.txt`: relaunching a child is a copy of that file. `/foreman doctor` prints the
effective `INFO PI_BG_FEATURES: <value>` (with the add-on present or the variable set) and a `WARN` when `attribution` is in
it while the `anthropic` credential is not OAuth (an api-key entry in the agent dir's `auth.json`, else `ANTHROPIC_API_KEY`):
Pi then fails Anthropic turns with "Anthropic attribution refuses non-OAuth Anthropic credential; subscription OAuth token
is required". The doctor reads only the credential's type, never its value.

What pi-foreman does with the add-on (detected by its `bg_run` tool or its package directory, the bundled copy included; `/foreman doctor` prints
`INFO background-tasks: present` or `absent`, and an info line comparing the add-on's declared
peer range for `@earendil-works/pi-coding-agent` with the running Pi version, never a failure):

- `bg_run` is the one tool for detached tasks; the former `foreman_bg` tool is gone;
- `/foreman waits` also lists the add-on's running tasks (read from `.pi/tasks/*/*.json`, with the last 5 lines of each output);
- `bg_run` passes the same bash guards as `bash` (overlay rules, the gate's floors and the shell-write guard), reading the command from its
  `command` field; a missing or non-string `command` is denied.

## herdr-app and herdr-core

**Experimental.** herdr-app is the desktop app on herdr-core, a terminal host driven by the `hc` command. Its panes set
`HC_TERMINAL_ID` (an address such as `t1`), `HC_SCOPE` and `HC_TERMINAL_SOCKET` and no `HERDR_*` variable, so the TUI-only
pane-level features (the `herdr:blocked` shim, the group tag) stay off there by construction. A Pi
in such a terminal reports its own state to herdr-core, so no shim is needed.
A pane's agent and status come from Pi's own report to the terminal (OSC 7501); setup installs nothing for it. A resumed Pi (pane-resume) reports like a fresh one, as long as the terminal sees Pi, not the shell, in front: on Unix the terminal clears a status when the root interactive shell returns to the foreground, so the shell block (rerun `foreman setup`) runs the restart line as the shell's own job under zsh and bash (under fish Pi stays a child, the fish limit); during the pane-resume countdown, before Pi starts, the pane shows no agent.

**Detection.** `foreman session open` reads `HC_TERMINAL_ID` and finds `hc` on PATH, or at `HC_BIN`. The rule lives in one
place, `backend_of` in `scripts/foreman_session.py`. With `HERDR_PANE_ID` set the TUI wins, even inside an herdr-app terminal.

**Presence field.** The presence file of a session (`<agent dir>/pi-foreman/live/<session id>.json`) gains `hcTerminal`: the
trimmed `HC_TERMINAL_ID`, only when `HERDR_PANE_ID` is empty (a herdr TUI inside an herdr-app terminal would otherwise stamp
every Pi with the same terminal), else `null`. `foreman radar --json` passes it through as `hcTerminal` on each node. The
machine stays on the radar node, as before: an address is relative to its viewer.

**Backend.** `sessions.backend` (user or overlay config only) picks where a local `foreman session open` runs the child:

| Value | Behaviour |
|---|---|
| `auto` (default) | `herdr` when `HERDR_PANE_ID` is set and herdr is found, else `hc` when `HC_TERMINAL_ID` is set and `hc` is found, else the printed command |
| `herdr` | the herdr tab; refused `[backend_unavailable]` without the binary or a server |
| `hc` | `hc run`; refused `[backend_unavailable]` without `hc`; without `HC_TERMINAL_ID` it runs parentless and the receipt says `not nested: no parent terminal` |
| `terminal` | the printed command |

The remote `open --machine` path runs over `hc exec --on`; the remote then runs `hc run` locally on that machine (see [sessions](sessions.md#remote-child-sessions)). `sessions.hc.outliveParent` (default `true`) passes `--outlive-parent`,
so a parent crash never kills a child with uncommitted work; set `false` to let hc end the child with its parent. A child
nests under the terminal that opened it; `--focus` is ignored for a local child (it has no pane of its own; a remote child's `--focus` runs `herdr-app do agent.focus` here, on the local attach terminal when one started) and `foreman close` still asks
the child over intercom. The child runs as `hc run --json --bg --no-notify --keep --cwd <dir> --name fm-<slug>-<hex> [--outlive-parent] -- env -u HERDR_ENV -u HERDR_PANE_ID PATH=<opener PATH> K=V… pi …` (argv, no shell). On Windows the argv after `--` is
`powershell -NoProfile -Command "Remove-Item Env:HERDR_ENV,Env:HERDR_PANE_ID …; $env:PATH = '…'; <the usual PowerShell line>"`.
Three decisions:

- `--no-notify` is always passed and not configurable. Without it hc types notes about a child (blocked, error, exit) into the
  parent terminal, which for a Pi parent is input to its editor. Intercom is the report channel.
- The child gets the core's environment, not the opener's, so the opener's `PATH` is passed explicitly (`pi` and `node` then
  resolve). The two `-u` options drop a TUI pane identity the core may carry, so the child's presence file never records a
  foreign `paneId`.
- `--keep` is always passed and not configurable. After core loss or a reboot a kept child comes back as a shell in its last
  folder at the same address; its command is not rerun. A child that exits or is killed is finished, not restarted, and
  `hc rm` removes it.

A local child gets no `herdr.space` or `herdr.tab` label, so herdr-app shows it as a sub-agent (a floating window) of the
parent's tab, not in a tab of its own: it is a sidebar row under the parent, never a Herdr tab. Keeping it as a tab stays available to the user in herdr-app.
The open says whether a window showed the new terminal at the open (`shown in <where>`), or that no window was found, with
`hc attach <t>`; see [where the new terminal shows](sessions.md#herdr-or-a-printed-command).

**Typing into a terminal.** `hc send` from inside an hc terminal wraps the text as a message to the receiving terminal; to send literal input, run it with `HC_TERMINAL_ID`, `HC_SCOPE` and `HC_TERMINAL_SOCKET` unset. `hc keys` cannot type `_` or an uppercase letter. So `foreman session restart` never types a command into an existing shell: it starts a new kept terminal (`hc run --keep`) with Pi as its program, as the open does, and the old finished terminal is removed with `hc rm` (a live shell left in it is killed first, only when it still carries the child's name). Nothing closes a tab or a pane.

A remote child (`--machine`) lives under the remote machine's hc. When the opener runs inside an hc terminal, a second, local
terminal is started for it: `hc run … --rm … -- hc attach <machine>/<t>`, named `fm-<machine>-<slug>-<hex4>` (machine lowercased, other characters `-`; at most 32 characters, slug cut first, then machine; so herdr-app shows the machine), with no herdr labels, so
it floats in the parent's tab like a local child. It uses `--rm` instead of `--keep`: Ctrl+\ (detach), the remote child
ending, or `close-remote` ends it and no terminal stays. The registry entry records it as `attach: {address}`. Without an hc
terminal the open prints `attach: hc attach <machine>/<t>` to run by hand. See
[remote child sessions](sessions.md#remote-child-sessions).

`foreman session list` shows the address (`hc:t2`); the registry entry has `backend: "hc"` and `hc: {address, parent, space}`
(`space` is `null` for a local child; a remote child records its machine's space, the id as `herdr-app ls` prints it, with the `machine/` prefix; `space.new` returns it as a string `space`).
`launch.txt` keeps the usual shell line, so a relaunch is a copy. The final screen of a finished child stays readable (no `--rm`).

**The `pi-foreman` mod.** `integrations/herdr-app/pi-foreman/` is an Agents view for herdr-app (own code on the public mod API;
it replaces the shipped `agents` block of your cloned layout). The list has one heading per workspace in every sort mode; under the priority sort the strict order across workspaces gives way to the grouping (groups are ordered by their first agent, the order inside a group is kept). Grouped by space, each agent that joins a top-most foreman session
gets: label · tier · cost of the session and every nested session (with "N sessions"); the open ask (red when blocked) or the
waits; the PRs of a session as a list below its row, whatever their number: one line per PR (the Open PRs line: the number in a state-coloured badge `PR #n`, the conflict mark, the title in the normal brightness, hover card, click), failing first, then pending, then green, newest first; no PR chip sits on the title row and there is no "N PRs" summary. The badge never wraps or truncates (`whitespace_nowrap`, `flex_none`); the title follows the badge (and the conflict mark, when there is one) after one small gap, so there is no aligned column; the plan, show and wait lines under the session are one step dimmer (`dim`) than the PR title. A click anywhere on a session row opens the session (the name's handler on the whole row; the fold chevron and the PR lines keep their own clicks). Resting on a PR line shows a tooltip naming the state and the PR ("#16 · CI failing", "#16 · CI failing, still running", "CI running", "CI passing", "no CI checks", "checks passed, waiting on required checks"; `.tooltip(text)`, Herdr 0.1.14) and opens its hover card (0.3 s delay), which adds the details. The host has no flip or offset for a HoverCard and only clamps it into the window, so the mod picks the card's `anchor` from the chip's window position (`on_mouse_move` bounds, the drawable size from the global `window.viewport_size()`, read as `globalThis.window` because main.js imports herdr's `window` under the same name, and read during `render` (where the host guarantees window measurements) and kept on the instance for the handler; `placeCard` in model.js). The card opens below the chip when it fits there, otherwise on the side with more room, otherwise beside the chip. It is never taller than the room on its side; long text is cut off. The card never covers the chip, which stays clickable. A chip click opens the PR without also focusing the pane (`cx.stop_propagation()`), and a chip with no known page shows a notice instead. Known limit: the mod sees only the Herdr window's size, not the screen's (the mod API has no display size). With the window dragged partly below the screen edge, the card can open below the chip off screen. Badge colours (the check part of the PR pill, see Open PRs; the badge has a tint of the colour behind its text and a border of it): amber and pulsing while any check runs or is not settled (also when some have passed; a draft pulses in violet; the card says "CI running", never "CI passing"), amber and still when all checks passed but the merge is blocked or the branch is behind (the tooltip says "CI passing, merge blocked" or "CI passing, branch behind"; an amber outlined badge without tint, still, when the tracker names required checks still to come: "checks passed, waiting on required checks"), a check mark before the number when ready to merge (see the pill below), green (a plain badge, the tooltip says "CI passing") when all finished and passed but nothing more is known (an older feed, or the merge is not known to be mergeable), red a job failed (at once, settled or not, on a draft too; it pulses while a job still runs or the checks are not settled, and stands still once all finished; the tooltip says "CI failing, still running" or "CI failing"), grey no CI data; merged or closed PRs drop (feed-twin state, or absence from a fresh feed that covers the repo). Non-root sessions (any depth) are bordered cards holding their header, PR lines, status lines and their own agent rows; nested child cards sit outside the parent's card, the root is uncarded and the tree line is continuous. A selected card gets the raised background and an accent border; the root keeps its filled header row. Workers are one
tree row "🤖 role model" (no status circle inside a card). An "Open PRs" section at the bottom lists the PRs of the `openPrs` radar field that no
session shows. The mod is the only PR and run display: Pi itself draws no PR or run widget and no PR or run parts in its footer,
and there is no fallback. Users without herdr-app keep `pr_status`, `pr_checks` and `foreman radar --json`; the feed is GitHub
only (through `gh`, one search per host of `tools.prGithubHosts`), so GitLab users get no PR display.

Background tasks post hc records too: the pi-background-tasks add-on's `bg_run` tasks write the same OSC 7501 escape pi-subagents writes (key `background-tasks/<id>`, app `pi-foreman`, state working while the task runs, done or error when it ended; no `hc` call, so it works locally, remotely and on Windows). A `bg_run` task marked as agent (`isAgent: true`) keys its record `background-agents/<id>` instead and gets an agent row (🤖). A shell task keeps `background-tasks/<id>`: the mod shows it only as the ⚙ status line of its session, never as an agent row. The reverse holds too: the status line names and counts shell tasks only, so a task with a `background-agents/<id>` record (matched by its id, in the record key's form) is its agent row alone. Only under herdr or hc (`HERDR_PANE_ID` or `HC_TERMINAL_ID`) in a TUI session on a terminal, and `PI_PROGRAM_STATUS=0` turns it off. Every record is cleared on session shutdown; after a reload the add-on's running tasks are posted again: the status request goes out at session start and, when the add-on is not ready yet (package load order) or does not answer, repeated after 2 seconds and on the first agent turn until one succeeds. Trace event `bgrecord`.

The mod reads `foreman radar --json` (every 3 s locally, 15 s per remote space) and, per agent terminal, `hc get <terminal> --json`
(prop `hc` names the binary like `foreman`, default `hc`; failures are ignored) for the `pi-subagents` child records and the `pi-foreman` records in state working or
blocked: subagent and `background-agents/` records count as running agents (`N agents: titles`, same filled spinner as working) or as a need, also for a terminal with no radar node; a `background-tasks/` shell-task record is no agent (no count, no row) but keeps its session busy; radar's
running child runs stay the source and a record with the title of a radar run is not counted twice. It joins a not-done node to an agent on
`hcTerminal` first (the `machine/` prefix for remote spaces; when both sides have a pid they must match, except that a live node, not lost, stale or ended, joins by the address alone: with a shell block from before the emit mode `pane-resume` ran Pi as a child, so the terminal's pid is its shell's, not pi's, D100; under zsh and bash a current block starts Pi as the shell's own job and the pids match; under fish Pi stays a child), else by the terminal's foreground pid (from the herdr terminal record; the pid fallback skips done, ended and remote nodes and terminals already matched). Without a radar it shows one
dim line and retries every 30 s. A pane-less child terminal (a session started with `hc run`) joins a node by `hcTerminal` alone while the node is live (its pid is the session's, the terminal's foreground pid is its launch shell's; the radar passes `hc.address` as `hcTerminal` for local registry-only entries too, so a child before its live file still matches by address; a node whose heartbeat is lost or stale still needs a matching pid, else the foreground pid) and shows the same detail rows under its child line, once, with records polled for it too; only a child that matches no node stays a bare line. A live local terminal whose parent terminal is gone (for example after `foreman session restart` started the parent in a new terminal) and that matches a local radar node (not `done`, `closed` or `finished`; `lost` and `stale` nodes match for placement) is re-linked (`adoptOrphans` in `model.js`) under the `hcTerminal` of its nearest reachable local radar ancestor; without one, a pane-less session appears in a top-level **Detached** group after the space groups (with any listed tab below it drawn once inside that tree, and the root's `N sessions` badge counting live non-dimmed session items before filters), while a listed tab without a reachable ancestor keeps its top-level row. Remote mirrors and parentless pane-less sessions keep their existing rules. Accepted gaps: a terminal without a local radar node (a plain shell, a hand-started Pi or a mirror) stays hidden when its parent terminal is gone, and when a stale node's pid differs from its terminal's foreground pid both the terminal row and the radar row stay visible. The prop `foreman` names the binary: a string for this computer, or an object keyed by machine
name with the key `local`; a missing entry means plain `foreman`. A chip click runs the platform opener (`open`, `xdg-open`,
`rundll32 url.dll,FileProtocolHandler`; never a shell) on an `https://` URL made of URL characters only (no whitespace, no
`& | ^ < > " '`). The URL is the `url` of the feed PR (`https://` only); the click opens the PR page. An opener that exits non-zero or cannot run raises an error notice "Could not open the link" with the exit code and the first error line; a successful open is silent (the page buttons and the terminal link handler do the same). Session status glyph (hc status of the joined terminal first, else radar; most urgent first):
"Needs you" pill (ask or hc `blocked`), spinner (working; also while child agents run, `N agents: roles`), filled dot (hc `done`, not yet seen), small square (background tasks), hollow muted ring (waits), hollow dot
(idle). Agent rows show 🤖; inside a card they carry no status circle, outside one they keep it. Status lines under a session read `⏳ note · age` (wait) and `⚙ name · age` (bg). Ended sessions are hidden under an agent. Under a session or agent row, each running async agent gets its own line (small
spinner, red when blocked; `explorer · Running bash` from the hc record `msg`; only for agents radar does not already show as a worker row; shell tasks get none), at most 4, then `+N more`. Install:

1. Copy `integrations/herdr-app/pi-foreman/` to `~/.config/herdr-app/mods/pi-foreman/`.
2. `herdr-app do layout.clone '{"name":"main","as":"foreman"}'`
3. In `~/.config/herdr-app/layouts/foreman.json` change the sidebar list block's `"mod": "agents"` to `"mod": "pi-foreman"` and add
   `"props": { "foreman": "<absolute path>" }` (optional when `foreman` is on the PATH of your environment). A remote machine's foreman comes from, first match wins: the prop's entry for that machine, `sessions.machines.<machine>.foremanArgv` in this computer's user config (carried to the mod by `foreman radar --json` as `machines`), plain `foreman`; the string prop is for this computer only. The Agents mod itself runs `foreman pages url` for the served page links; the `pi-foreman-plan` stub takes no props.
4. `herdr-app check ~/.config/herdr-app/mods/pi-foreman`, then switch to the layout.

**Remote machines and polling.** Every remote read the mod starts (`foreman radar --json`, `hc get`, the PR and watch polls) goes through `exec --on <machine>`, and on some hosts the app needs several seconds just to start such a process (on Windows 5-12 s). The mod therefore starts at most 2 of its remote execs per machine at a time (calls already queued when a slot frees may still go out); the rest wait in a queue of the mod, the radar read first, then `hc get`, and a long poll (PR or watch) holds only one of the two slots. The `hc get` calls hold one of the two slots at most, so the other slot always serves the radar read and the PR and watch polls (first come, first served) however many terminals the machine has. The watchdogs (radar 35 s, `hc get` its timeout plus 5 s, the plan and note reads 35 s, the PR and watch polls 20 minutes) and the `timeout` option count from the moment the exec leaves the queue, not from the moment it was queued. When a watchdog gives an exec up, its key is freed at once, so the next call goes out at its normal time (the PR and watch polls after their 30 s), and a remote exec hands its slot back to the calls already waiting; the abandoned exec is not killed (the app gives the mod no way to), and its late answer is ignored. An abandoned exec keeps running until it settles and no longer counts in the 2 slots. The cap of 2 abandoned execs per key, and per remote machine, is checked when a call is issued: a machine with 2 of them is issued no new call until one settles, and its rows go `stale <m>m` as above. Calls already queued before the cap was reached still go out, so the cap is not a hard bound for them. The page reads follow the same rule: the sidebar's show reads and the `pages.json` reads each run under the 35 s watchdog, and a read the watchdog gave up counts as abandoned (two per key, two per machine, as for execs) until it settles; there is no cap on reads in flight, only on abandoned ones. A click on a PR link starts the system opener directly and does not wait behind remote execs. When a refresh fails or times out (exec error, non-zero exit, watchdog, garbled output), the mod keeps the last good radar data (sessions, PR pills, plan and note links, child rows) and the last `hc get` records instead of clearing them, on every machine and for any number of misses once a first read was good (local polling stays at 3 s; a machine that never read good shows the "No foreman radar" line and retries every 30 s; a valid empty `hc get` answer still clears the records). After 3 minutes without a good read the remote rows say `stale <m>m`; for this computer a dim `last update HH:MM:SS` line under the Agents title appears once its radar data is older than 10 s (local time of the last good read) and goes with the next good read, also when that read returns an identical document. After a change to the mod, refresh the installed copy with `foreman setup --mods` (see below).

The copy is the first install only. To update an installed copy, run `foreman setup --mods` in a terminal (`--dry-run` lists the changed files and writes nothing first). It copies only the files that differ from the package into `mods/<mod>/` for each installed mod (never the test files, the app's `cache/`, or a file that exists only in the installed folder; a mod that is not installed is left alone) and prints the next step: save reloads a mod, or restart the app if it does not pick the change up, then `herdr-app check` the folder. `/foreman doctor` warns with the differing files and the fix command when an installed copy differs from the package, and `foreman setup` offers the refresh when it finds one. A session cannot write user config, so the refresh runs in a terminal (or the foreman proposes it as an owner script).

Tests: `node --test "integrations/herdr-app/pi-foreman/*.test.mjs" "integrations/herdr-app/pi-foreman-plan/*.test.mjs"` (both are part of `npm run test:node`).

### Crash restart

Experimental. A Pi session that runs in a kept `hc` terminal (`HC_TERMINAL_ID` set, no `HERDR_PANE_ID`) comes back in its pane after a crash
of the machine, the herdr core or the terminal. `hc keep` restores the terminal with a fresh shell; pi-foreman restarts Pi in it.

- **Pane note.** While Pi runs in the tui, it keeps `<agent dir>/pi-foreman/state/panes/<terminal id>.json`: the session id and file, the folder, the
  terminal's creation time and socket, and the terminal's root program pid. A normal quit (`/quit`, Ctrl+D) deletes it; Pi ending on SIGHUP or SIGTERM
  keeps it and writes `endedBy: "signal"` into the presence file. Notes of sessions idle for more than 14 days are swept at each start, and
  `foreman radar` keeps the presence file a note names for up to 14 days (`radar.doneTtlMinutes` does not delete it).
- **Hook.** `foreman setup` writes a marked block (`# >>> pi-foreman resume >>>`) into your shell startup file ([install](install.md#the-resume-hook)).
  At a prompt it runs `foreman pane-resume --shell-pid <pid> --emit-fd 3` (zsh and bash; the fish, Git Bash and PowerShell blocks keep the old call `foreman pane-resume --shell-pid <pid>`, unchanged) only when `HC_TERMINAL_ID` is set, stdin is a terminal, the note exists and this shell has
  not checked it yet (the note is new, or newer than the shell's marker file `pi-foreman-resume.<pid>` in `$XDG_RUNTIME_DIR` when set, else `$TMPDIR`, touched before each check; a missing marker means check again); otherwise it
  starts no process and prints nothing. With no note a prompt costs only file tests. The hook removes its marker, so the next prompt checks again, when the command exits 75 (Pi wrote `done` after a signal but is still ending) or 127 (`node` not found yet, for example a lazy-loaded nvm); a suspended Pi (record not `done`) is a plain keep.
- **Decision.** `foreman pane-resume` restarts the session only when all of these hold: `sessions.hc.resume` is not `off`; `hc get` answers; the terminal
  is the one the note names (same creation time and socket); this shell is the terminal's root program; the presence file exists, names this terminal and
  is not a normal end; its Pi process is gone (heartbeat before the last boot, or the pid is dead); the terminal's root pid differs from the note's (a lone
  Pi crash with the shell still the same program is not restarted: the note is cleared and the hand-resume line printed); the session was active within 14 days and its folder exists; and no other run holds the
  session's lock. Otherwise it keeps the note (a kept note is not decided again at every prompt: only in a new shell, or after the note changed, for example when Pi ran again in this shell) or clears it and, where you can resume by hand, prints `pi --session <id>` (the session id; for a session in a custom session dir, which is never restarted, the session file path).
- **Short faults.** When `hc get` fails or times out (`hc_error`) or another resume holds the lock (`locked`), the command keeps the note and exits 75, so the hook checks again at the next prompt. After three such exits in a row in the same shell it exits 0 (a new shell counts again from one) and the note waits for a new shell. Every decision (action, reason, exit code, session id) is written to `<terminal>.last` next to the note; the sweep removes it with the note.
- **Restart.** A 5 s countdown (Enter starts now, any other key cancels and deletes the note), then the command hands the shell one ready line (exit code 76) and deletes the note: `cd` into the note's folder, then `env` with the changes to the shell's environment (the session's plan phase and `PI_BG_*` variables again, `PI_CODING_AGENT_DIR`) and the absolute path of `pi --session <file>`. The shell runs the line as its own job, as if you had typed it (bash: `eval` from `PROMPT_COMMAND`; zsh: a `zle-line-init` widget accepts it, or `eval` without a line editor; the fish block is unchanged: `pane-resume` starts Pi itself as a child, so under fish the sidebar limit stays), so under bash and zsh the restarted Pi is the program in front of the terminal and the sidebar shows it like a session started by hand (the sidebar clears a status while the root shell is in front). The line stays in the shell history. An env key the shell cannot pass safely makes the command start Pi itself as a child (hidden in the sidebar). The Windows blocks are not changed. The shell is never replaced by Pi, so a cancelled countdown leaves the shell open. The session comes back with its history, identity (an opened child keeps its parent
  link) and ceremony state. It gets one message (appended, never system text, no turn) with the time of the last sign of life; waits are lost. After a crash of Pi alone (the machine kept running) the message also names background tasks and child runs of the old process that still run, with `kill <pid>` to stop one: they run without a turn of the session. Hold jobs that the terminal tool restarts are not visible to pi-foreman and are not named.
- **Limits.** One herdr core, one note per terminal. A lone Pi crash is not restarted, and neither is Pi ending on a signal in a shell that stays; the next prompt of that shell clears the note and prints the hand-resume line.
  Herdr TUI panes (`HERDR_PANE_ID`) are not covered. A custom session dir (not `<agent dir>/sessions`) clears the note and prints the hand-resume line.
  Pi as a kept terminal's own program that exits with an error code is final for hc and is not restored.
- **Windows.** Works the same, with these differences. The terminal app restores a pane with its configured `shell` (default PowerShell 7), whatever ran in the
  pane before, so the block that fires is the one of that shell: `foreman setup` writes the PowerShell profile block (`Documents\PowerShell` for 7,
  `Documents\WindowsPowerShell` for 5.1) and the Git Bash block (`~/.bashrc` and the first login file), and only the one of the configured shell runs. A 5.1
  or Git Bash block therefore acts after a crash of the machine only when `hc`'s `shell` is that shell; in a 5.1 or Git Bash pane whose Pi alone crashed it prints the hand-resume line.
  The block wraps the `prompt` function that exists when the profile loads, so a prompt theme or a `prompt` defined later (in the same file after the block, or in a profile that loads later) turns the hook off.
  Under the execution policy `Restricted` or `AllSigned` a profile does not load; setup creates no new profile then and prints the line to change the policy and run setup again (an existing profile still gets the block; setup never changes the policy). In Git Bash `$HOME`
  must be the Windows home so `~/.bashrc` is the file setup wrote. The pane note stays on every end but a normal quit: Pi has no SIGHUP handler on Windows, and closing the console, logging off, shutting down or killing the process end it without a clean quit. Checked in CI on the GitHub `windows-latest` runner (PowerShell 7, Windows PowerShell 5.1, Git Bash): the PowerShell block with a fake `node`
  (prompt wrapper, marker, exit codes, `$?`, `$LASTEXITCODE`), the Git Bash block parses and keeps `$?`, the decision logic with injected process data.
  A live crash test passed on Windows Server 2022 (build 20348) with `hc` 0.1.21, PowerShell 7, Windows PowerShell 5.1 and Git Bash 2.53: a holder kill with `hc`'s shell set to `pwsh`, `powershell.exe` and Git Bash, a reboot, a lone Pi kill (hand-resume line), `/quit` (no restart), Enter (start now) and another key (cancel).
  On Windows `hc` reads its `shell` from `%APPDATA%\herdr-core\config.toml` (`shell = [...]`). A scoop Git install is found through `GIT_INSTALL_ROOT` or the `shellPath` setting.
  Not tested live: Windows 10 and 11 desktops; Fast Startup (after such a boot `os.uptime()` is not reset, so the start notice may miss dead background tasks). Not supported: `cmd.exe` or WSL as the configured shell, Git Bash in its own window.
- **Off.** `sessions.hc.resume: "off"` (user or overlay config) writes no note and makes the hook do nothing; `foreman setup --no-resume-hook` writes no block.

### Versions

Minimum: Herdr app 0.1.21+ and `herdr-core` 0.1.23+. The optional `herdr-web-browser` plugin needs version 1.8.1+.
The mod passes a `timeout` to `exec` (radar read 30 s, PR poll 600 s, `hc get` 10 s local / 15 s remote,
`hc run` attach 15 s, URL opener 10 s). Separate `Promise.race` watchdogs let the mod give up waiting on stalled reads and polls
without killing the underlying job; see **Remote machines and polling** above for how the queue handles abandoned jobs.
The PR poll and the attach post one error notification per failure. A missing `foreman` (the program does not start: "cannot start ...: program not found" or "cannot run ...: No such file or directory") is a setup state, not a failed poll: the PR poll posts no notice for it, and the radar shows its hint.

Herdr runs a mod's top level once per source version, shared by all copies of the mod, so per-copy state lives in
`init`. These stay app-global on purpose: the keys `pi-foreman.filter` (it holds `{"needsMe": true}` or `{"idleHour": true}`, never both), `pi-foreman.watch` (the list the watch window shows, written by the sidebar copy only when its content changed), `pi-foreman.watch-clock` (a heartbeat with the ages, at most once a minute) and `pi-foreman.watch-seen` (what the bell counts against, per machine; written by the window copy only), `pi-foreman.seen` (read marks of pages), `pi-foreman.pageRoots` (digest of the served page root id to show dir), `pi-foreman.browserOwner` (Herdr tab to browser owner terminal), and the Agents order. The window is a second copy of the mod (props `{"view": "watch"}`); it reads the three watch keys and starts no program.

### Agent row labels

A row is labelled with its tab name. When two or more agents of a space share a tab name, each uses its own terminal title instead
(falling back to the tab name when it has none), so the rows stay distinguishable.

The pane header is separate from the sidebar row. The mod uses `pane.rename` to give an unnamed pane its joined Foreman session's
name. It remembers which names it set across sidebar reloads, so it can update the name when another Foreman session reuses the
pane or return the header to Herdr's automatic name when the session exits to a shell. Custom names and Foreman names you clear
by hand are left alone, including after reloads.

The sidebar uses Herdr's native `AgentInfo.since` for status ages, so the elapsed time in a busy or idle state survives a
sidebar reload. If Herdr does not report a timestamp, the age starts when the sidebar first sees that status.

### Needs-me filter

The Agents list has a "○ Needs me" chip in its title bar, next to the "?" and the watch bell; the three share one outlined look. Off, it shows
every session. On ("● Needs me"), it hides the busy ones and keeps those that need you:

- **Needs you** (shown): blocked (an ask, a dialog, a checkpoint, a blocked child or agent), idle, done (the turn ended and you have not looked), and any status the mod does not know.
- **Busy** (hidden): working, own agents still running (`agents`), background task (`bg`), waiting (`waiting`).

A busy session stays when something in its tree is blocked: a child session or an agent row that asks you or waits on you (`blockNeedsYou`
in model.js). An idle or done child does not keep a busy parent, because it usually waits for that parent. Hidden sessions keep their PRs,
so Open PRs and the status strip do not change.
Inside a shown session, only the children that are blocked and the rows on the way to them are drawn; busy, idle and done children are hidden.

The footer counts the hidden top-level sessions: `6 agents · 1 need you · 3 busy hidden`. A space header is drawn only for a space with a
shown session. When nothing needs you, the list has one line: `Nothing needs you · 3 busy hidden`. Items in the **Detached** group count in the footer, the hidden counts, and the `Nothing needs you` (and `Nothing idle 1h+`) lines like top-level sessions.

A click on the chip flips the filter. The choice is stored app-wide under the key `pi-foreman.filter` (`{"needsMe": true}`), not per
window, so it survives a restart of herdr-app.

### Idle 1h+ filter

A second chip, "○ Idle 1h+", sits right after "Needs me" and looks the same. On ("● Idle 1h+"), the list shows only the sessions that did
nothing for more than one hour, to find forgotten ones. A session shows when all of these hold:

- it is a Pi session with a radar node whose state is `idle`, and its row status is idle or done (a finished turn you did not look at yet counts as idle);
- the radar's `idle_s` (seconds since the live file's last event, [sessions](sessions.md#radar)) is over 3600; exactly one hour is not enough;
- it has no wait (timer, file, process, CI, child, or a watched pull request), no background task and no ask;
- nothing below it works: every child session, run and agent row is idle, done or hidden.

Sessions that ended, lost contact or hang are not listed. A plain terminal agent has no radar node and never shows. The two chips exclude each
other: turning one on turns the other off. The footer reads `12 agents · 1 idle 1h+ · 11 hidden`; with nothing idle the list has one line,
`Nothing idle 1h+ · 12 hidden`. The choice is stored under the same key `pi-foreman.filter` (`{"idleHour": true}`). The time is the radar's,
read at each refresh, so a session can appear up to one refresh interval late.

### Detached processes

What outlives a closed tab, and what does not:

- `bg_run` tasks belong to the add-on: pi-foreman neither starts nor kills them, so `/foreman close` leaves them to the add-on.

- A selfclean helper (`selffinish`) outlives pi on purpose.
- A local `hc run --keep --outlive-parent` session survives by design; `prune` only marks it.
- The mod's own `hc run` attach is not killed on tab close; the remote `hc events` ends with pi.
- Presence and status probes are killed when they time out.
- Gap: `worktree sweep` protects a tree only while a live session file uses it, so a `bg_run` task inside a removed tree is not protected.

### Legend of the sidebar markers

Every marker the herdr-app sidebar draws, with the one thing it means. The first column is the stable key: the sample view
(`docs/development.md`, "Sample view") has one row per key, and a test fails when a key has no row or a row has no key.

| Key | Shape | Motion | Colour | Meaning |
|---|---|---|---|---|
| `agent-working` | spinner (turning arc, 13 px) | turns | working | the agent's turn runs |
| `agent-needs-you` | pill "Needs you" | still | red | an ask or dialog waits for you |
| `agent-own-agents` | spinner (turning arc, 13 px) | turns | working | the turn ended but the agent's own agents still run |
| `agent-done` | filled dot (8 px) | still | blue | the turn ended and has not been seen yet |
| `agent-background` | small filled square (7 px) | still | working | a background task runs (the `⚙` line names it) |
| `agent-waiting` | hollow ring (8 px) | still | muted | a wait is armed (the `⏳` line names it) |
| `agent-idle` | hollow ring (8 px) | still | the theme's `idle` tone | nothing runs |
| `session-ended` | dimmed name, hollow ring, machine tag | still | ring in the theme's `idle` tone | a remote session that ended; its terminal still lives |
| `session-remote` | name with the machine tag, the status mark of the remote session | as the status mark | as the status mark | a session on another machine |
| `pr-draft` | badge `PR #n` on a PR line (`#n` in Open PRs) | still | violet | draft or work in progress, checks settled and passed (or none known) |
| `pr-draft-running` | badge | pulses | violet | draft or work in progress, checks run |
| `pr-running` | badge | pulses | amber | checks run or are not settled (some may have passed) |
| `pr-failed` | badge | still | red | a check failed and every job has finished (a draft or work-in-progress PR too; the tooltip says "CI failing") |
| `pr-failed-running` | badge | pulses | red | a check failed and a job still runs: red while the job runs, still once all finished (the tooltip says "CI failing, still running") |
| `pr-draft-failed` | badge | still | red | a draft or work-in-progress PR with a failed check and every job finished: red like any failed PR |
| `pr-merge-blocked` | badge | still | amber | checks settled and passed, but the merge is blocked or the branch is behind; the tooltip says so. When the tracker lists required checks still to come (`waiting`) and the merge is not behind, the outlined badge `pr-required-wait` replaces this one |
| `pr-required-wait` | outlined badge (amber border and text, no tint) | still | amber | checks settled and passed, the tracker names the required checks still to come (`waiting`), and the merge is not behind (blocked, or not known to be mergeable); the tooltip says "checks passed, waiting on required checks" and the card lists the names |
| `pr-not-reviewed` | badge | still | blue | checks green, the head is not reviewed, or the session's watch reports the head past its last reviewer PASS (`unreviewed`); the words "unreviewed head" are in the tooltip and the hover card, not on the line |
| `pr-ready` | ✓ inside the green badge of its PR line | still | green | ready to merge: checks settled green, mergeable, merge state fine, and reviewed when a session reviews (the tooltip says "ready to merge") |
| `pr-ci-passing` | badge | still | green | checks settled green and nothing more known: an older feed, or the merge is not known to be mergeable (the tooltip says "CI passing"); with waiting required checks the outlined badge `pr-required-wait` replaces it |
| `pr-legend` | "?" (outlined round button) in the Agents title bar, next to the Needs me chip | still | muted | resting on it lists every PR badge with its words (`PR_LEGEND` in model.js); always visible, its content is built only while the pointer rests there |
| `pr-conflict` | small disc with "!" beside the badge | still | red | the PR conflicts with its base; the badge keeps its colour |
| `pr-no-checks` | badge | still | grey | no check data |

A pulse is a native opacity loop of the badge (0.35 to 1, 1.2 s), drawn only while the PR is in a pulsing state; it adds no
timer and no redraw. The turning circle belongs to agents alone.

The Open PRs header shows an amber `stale` mark next to its age when tracked PRs exist and the tracked state is older than 3 min or missing (never while the tracker is `off`; `foreman radar --json` then adds `trackedOff: true`): `foreman radar --json` reports `trackedAt` (the `trackedAt` of `tracked-prs-state.json`, ISO, `null` when missing) and
`trackedN` (the lines of `tracked-prs.json`), and the mod compares `trackedAt` with its clock. The poll writes `trackedAt` at the start of every run
(a run less than 25 s after the last one skips the work and keeps it), the mark is set at 3 min because a run of a minute or more is normal. The
legend card (`pr-legend`) ends with a line that explains the mark. A poll that exits non-zero raises one error notice ("Foreman PR poll failed"
with the first stderr line); the next run that exits 0 clears it.

### Package updates

Under the Agents title the sidebar has one quiet line per Pi package with a waiting update (see [Update notice](install.md#update-notice)):
`Update: pi-foreman 0.3.0 (installed 0.2.0)`, or `new commits on <branch>` for a git package that follows a branch. When a remote
machine reports some too, the lines are grouped under the machine names. The lines come from two fields of `foreman radar --json`,
which reads the stored result and asks no network:

- `updates`: a list of `{name, installed, latest, branch?}` for a waiting update and `{name, interrupted: true, undoLine}` for an update run that stopped halfway.
- `updatesBlocked`: `true` while an update run is going on or one stopped halfway.

**Hand to agent.** A line of this computer has this button. On macOS and Linux it runs `foreman update-check --packages --hand-over <name> --json`,
which writes a brief into a new folder below `<agentDir>/pi-foreman/updates/`, and then starts Pi there in a kept terminal without a parent
(`hc run --json --bg --no-notify --keep --no-parent --cwd <folder> --name update-<package>-<hash> -- env -u HERDR_ENV -u HERDR_PANE_ID PATH=… PI_CODING_AGENT_DIR=… <node> <pi> <prompt>`).
On Windows a notice shows the command to run in a terminal. One start runs at a time; one that fails raises the notice
"Could not start the update of <name>" with the reason. The button installs nothing itself: the session it starts asks you first, see [Update with an agent](install.md#update-with-an-agent).

Remote lines have no button: update there on that machine. No line has a button while `updatesBlocked` is true. An update run that stopped
halfway shows as `update of <name> stopped halfway` with the command that undoes it, to run with Pi closed. A machine with an older pi-foreman sends neither field and shows no line.

### Watch window

A bell in the Agents title bar opens a floating window (a `window` overlay: no dimming, draggable, it stays where it was dropped and reopens at the next start until its × closes it). The window lists **CI failures** (the items of the watch sources, per source), **Issues** (the items of sources with `kind: "issues"`, one heading per source, between CI failures and Bot PRs), **Bot PRs** (open PRs whose author is on `radar.openPrs.authors`, `[bot]` ignored, case-insensitive; the PRs of a `hideRepos` repository are left out) and **Open PRs** (the former sidebar section with the same rows, folding, `+N more`, age and `stale` mark; it lists the non-bot PRs that no session row of the sidebar draws, headed "not tracked by a session": a PR on a drawn session row stays out of the window and the bell, the PRs of ended or undrawn sessions and untracked PRs stay). The sidebar no longer has an Open PRs section; session chips stay on the session lines.

The bell shows how many counted items are new since the window was last opened: quiet at 0, a red count otherwise (`99+` above 99). A counted item is a failing CI item, a PR with a failed check or a merge conflict, or a bot PR. It is new when it is not in the seen list, its `time` is later than the seen one, it turned red since it was seen, or it was seen red, went green or away and is red again. Opening the window zeroes the count and it stays at zero while the window is open; a row that was new at the open (and one that arrives while it is open) gets a blue `new` or an amber `changed` badge with a dot and a second line with the reason (`job failed`, `failed again`, `checks failing`, `conflict`, `new bot PR`, an issue's note); the bell and these marks come from one rule, so they always agree. A summary line "Since your last look: N new · N changed" heads the list; a folded source or group shows the count of its tagged rows. An issue counts after the baseline of its source (written at the first open that sees the source): later ones are `new`, ones updated since they were seen are `changed`. The marks stay until the window closes and are gone at the next open. The seen list is per machine (`pi-foreman.watch-seen`).

The window is a second copy of the `pi-foreman` mod (`props().view === "watch"`). The sidebar copy is the only poller: it publishes `pi-foreman.watch` (`{v, rev, prs, watch, sources, cleared}`, only when its content changed; `rev` rises with every change and the window parses a doc again only when it changes; nothing is built while nothing changed) and `pi-foreman.watch-clock` (a heartbeat once a minute); the window reads them and starts no program. When the heartbeat is older than 3 minutes it says "sidebar not running". Every control in the window stops the mouse-down, free space drags the window. Each machine runs its own `foreman watch poll` (only where `watchSources > 0` in its radar, 30 s after the previous run); a failing run raises one notice "Foreman watch poll failed". Sources are set in user or overlay config only: see [overlays](overlays.md#watch-sources). Known limits: the memory of "green in between" is lost at an app restart; a machine with an older version sends no CI items.

### Command palette

Open Herdr's Command Palette (`Cmd-Shift-P` on macOS) and look for the **Foreman** group:

| Action | Command | What it opens |
|---|---|---|
| Open Watch | `pi-foreman.watch` | The Watch window, just like the sidebar bell. |
| Open Session Plan | `pi-foreman.plan` | The focused session's plan. |
| Open Session Note | `pi-foreman.note` | The focused session's latest note. |
| Open Session Pages | `pi-foreman.pages` | The focused session's All Pages window. |

Only the sidebar listens for these commands. The page actions use the session that was focused before you opened the palette
and do nothing if there is no matching session or page. For a shortcut, bind the command in Herdr's `keys.json`, for example
`"alt-w": "pi-foreman.watch"`.

### Open PRs

This section now lives in the [watch window](#watch-window); the sidebar does not draw it.

The `openPrs` field of `foreman radar --json` is the shared open-PRs feed and the only source of PR data for the mod. It is on
by default (`radar.openPrs.enabled: false` turns it off). It lists your open PRs (author), the open PRs with your review
requested (`mine`), and the open PRs of configured bot authors inside a configured scope. The mod draws one badge per PR (the number, tinted and bordered in the state colour): amber and pulsing while any check runs or is not settled (some may have passed), red once one has
failed, a check mark before the number when ready to merge (the pill below), a plain green badge when all finished and passed but nothing more is known, and dim when unknown. The badge pulses (its opacity rises and falls, about once
in 1.2 s) while any job runs or the checks are not settled, also after a finished job failed (a red badge then pulses until all finished). The turning circle is
never used for a PR: it is the mark of an agent that works. For a PR with host facts these colours are the check part of the pill (below). Hovering the badge shows a card (title, the first
~200 characters of the description, the jobs grouped failed, running, waiting (the required checks named by the tracker, only in the outlined state) and passed, capped, and a CONFLICTING mark when the PR has
a merge conflict); a click opens the PR. Runs of a [PR source](tools.md#sources) appear as `<source>/<name>` in the chip and the dots; a counting source that has not answered for the current commit shows `<source>/(no answer)` with a pulsing badge. The cut to 20 names keeps GitHub's names first. A PR whose repository and head branch equal the `repo` and `branch` of a live session
is shown under that session; fork PRs match through `headRepo` (the head repository), so a fork PR gets a chip only on the session whose repo is the fork. An open PR whose number is in a live session's `pr_watch` `prs` (`pr_create` arms such a watch) also gets its chip there when its repo or head repo is the session's, whatever branch the session is on now, so a renamed or switched branch keeps the chip; a PR matching both ways shows one chip. A PR the session watches through a `prRefs` entry (number and repository, case-insensitive; the host too when both sides name one) gets its chip on that session in any repository, also when the session's working directory is no repository; a number-only watch (an older live file) keeps the rule above. A PR nobody owns or shows (for example one only tracked with `pr_follow`) is listed under **Open PRs**; merged and closed PRs drop. The open-PR lists of all machines are merged into one list with one entry per PR (repository and number, compared without case; the host too when both entries name one): the first entry wins and a later copy only fills what the first lacks, the check results coming as one block from one list. This list serves both the session chips and Open PRs, so a PR a session shows appears once.

**Many open PRs.** Open PRs is one group per repository. The group's heading (chevron, repository name, and on the right `N PRs` with ` · k failing` and ` · c conflict(s)` when there are some) is one click target that folds or opens the group. Under it every PR is one line, built by the chip code (the PR chip with its line option): the number in a badge `#n` (`PR #n` on a session's line), then the conflict mark when the PR conflicts, then the title right after, cut with … at the sidebar edge (no title: no title element); no fixed-width cell and no blank slot, the same form on a session's line; there is no `unreviewed head` token, a flagged PR shows the blue badge and the words are in its tooltip. The badge has `whitespace_nowrap` and `flex_none`. A line whose check failed shows a red badge; every title is in the foreground colour; a line with a conflict keeps the red `!` mark. Hover and click are the chip's: the hover card with the title, description, conflict and jobs, a click opens the page, and a line without a page address shows a notice instead. A group with a failing check (a red badge) or a conflict sorts before the others and starts open, drawing at most 8 lines (the conflicting PRs first, then the failing ones, then the rest in order) and then one `+N more` line; a click on it shows the whole group until the group is folded. The other groups keep the feed's order. With more than 15 PRs in the section the groups without a failing check or a conflict start folded (a PR that only waits for a review or runs its checks does not count). A group folded or opened by hand stays so while Herdr is open (memory only; a restart applies the rule again); a group without attention that is opened shows all its lines. A folded group builds no PR lines. There is no scroll box of the section's own: the Agents list scrolls to the last line. The "updated 3m ago" age of the header counts whole minutes ("<1m"). The hover card of a PR is built once the pointer rests on its line and stays built until the pointer rests on another line or the line is no longer drawn (the line keeps its tooltip and click at all times), so a render holds at most one built card instead of one per PR; a card for the same data keeps its id, and changed data builds a new one (the id carries a short key of the card's fields, `prCardKey`, not a dump of the card). The mod redraws only when something changed: a poll result (radar, `hc get` records, plan and note ages) is always stored but calls `notify` only when it differs from the stored one (the radar compared with every age replaced by the label it shows), and the one-second tick redraws only when a shown age that comes from now (a row's time in its status, a plan or note age, the Open PRs header) reads differently, in minute steps. A group that fails to build falls back to the repository name and `N PRs`, so one bad group does not stop the others or the rest of the view. There is no cap on repository groups, so a feed with 100 or more repositories stays unbounded, and the host's render budget is not documented; the PR twin lookup uses an index built once per open-PR list, so its cost is linear in that list, and a render the host stops (most likely for running too long) shows "interrupted". The mod notices that on its next one-second tick (a render that started and never finished) and when a PR part of the render fell back to its guard, and posts one warning notice, "The Agents view did not finish drawing", at most once every 10 minutes; the toast reads no error text. A render that did not finish also makes the tick ask for one redraw, at most once every 10 seconds, independent of the toast; a render that reaches its end cancels the request. The first error of a fallen-back PR part since the last log line (name and message, cut to 200 characters) goes to the log on the tick, also at most once every 10 minutes and whether or not the toast shows. A new radar answer is compared with the last one with every age as its label and without ended runs (they are not drawn), so many finished runs neither cost key time nor cause a redraw.

**The pill.** The badge of a PR with the host's head and merge state in the feed (a tracked PR) is one of seven states, not a function of the checks alone:

- work in progress: a draft on the host, or the session's review fact for the host's head says work is under way (violet; the badge pulses while its checks run, and the tooltip then reads "work in progress, CI running"; a draft whose check failed is red, see below);
- CI running: checks run or are not settled (amber, pulsing);
- merge blocked or behind: the checks are settled and passed, but the merge state is blocked or behind (amber and still; the tooltip reads "CI passing, merge blocked" or "CI passing, branch behind"; the summary and the sort count it as pending; a PR with no checks confirmed for the head and a blocked or behind merge gets the same still amber badge, and its tooltip reads "no CI checks, merge blocked" or "no CI checks, branch behind");
- checks passed, waiting on required checks: the checks are settled and all passed, the tracker names the required checks still to come (`waiting`, with no `unsettled`), and the merge state is not behind: an outlined amber badge (no tint, never pulses; the tooltip reads "checks passed, waiting on required checks", and the hover card lists the names under "waiting"). A ready PR keeps its check mark and a behind PR keeps "branch behind", so this state replaces only the merge-blocked badge and the plain green badge;
- phases (`tools.prPhases`, see [tools](tools.md#phases)): the badge, the pill and the counts read the checks of phase 1 only; the gate checks and the checks that are not counted never colour them. A repository with gate checks or a merge label is gated: there the merge state `blocked` counts as ready (the check mark, as `behind`, `dirty` and `unknown` do not), because the host holds the merge until the gate and the reviews are in. A gated head with no phase-1 run gets no ready mark. The gate state shows as text: the hover card's state line and, on an Open PRs line, a token after the title read `gate waiting`, `gate running`, `gate failed` (red) or `gate passed`. The hover card adds two groups: **Gate** (amber) and **Not counted** (grey), each name with its state. Both the tracked PRs and the search-feed PRs are classified (the tracker and `openprs.ts` write `phase` per check, `gate`, `gated` and `ruled`; the radar and the mod only pass them on). A PR from the search feed has no required-check list, so it never shows `gate waiting`. After a `tools.prPhases` edit one poll may still show the old classification.
- CI red: a check failed, on a draft or work-in-progress PR too (red; it pulses while a job still runs or the checks are not settled, and stands still once all finished; the tooltip says "CI failing, still running" or "CI failing"; counted as failing);
- green but not reviewed: the checks are green and the session's fact is missing for the host's head or says not reviewed;
- ready to merge: checks settled green (or no checks confirmed for a PR the session opened), mergeable, merge state not blocked, behind, in conflict or unknown, and the session's fact is `ok` on the host's head; a green check mark, bold, in the chip's box (it never pulses). A PR without a session fact is judged on host facts alone and gets the same check mark with no review claim.

The still green badge says only "CI passing": checks passed, with nothing more known (an older feed without head and merge state, or a PR that is not mergeable).

The session's review fact (the `review` field below) is used only when its head equals the host's current head, so a fact about an older head never shows ready on a newer one. A PR without a session fact (yours, a followed one, one in another repository, a session that ended) is judged on host facts alone: draft, running, red, or green and mergeable shown as ready with no review claim. An older live file without `review`, or an older feed without head and merge state, shows the badge as before. The rule behind "ready" is in [tools](tools.md#draft). An installed copy of the mod gets the pill with `foreman setup --mods`.

Owner and overlay config only (a project cannot change the GitHub search):

```json
{ "radar": { "openPrs": { "enabled": true, "refreshSeconds": 120, "mine": true,
                         "authors": ["renovate[bot]"], "scope": ["example-org", "acme/widgets"] } } }
```

| Key | Default | Meaning |
|---|---|---|
| `radar.openPrs.enabled` | `true` | search GitHub through `gh` |
| `radar.openPrs.refreshSeconds` | `120` | minimum seconds between two searches (60..86400) |
| `radar.openPrs.mine` | `true` | list PRs you authored and PRs with your review requested |
| `radar.openPrs.authors` | `[]` | other authors, for example `renovate[bot]` (a GitHub App `<name>[bot]` is searched as `author:app/<name>`) |
| `radar.openPrs.scope` | `[]` | owners (`example-org`) or `owner/repo`; authors are searched only inside it, never unscoped |
| `radar.openPrs.hideRepos` | `[]` | globs over the lowercased `owner/name` (`*`, `?`, case-insensitive; the matcher of `tools.prSources.<name>.repos`; at most 50 globs of 200 characters); the mod leaves the PRs of matching repositories out of the Open PRs list. Empty hides nothing; a malformed value hides nothing and is named by a manual `foreman prs poll` |

`hideRepos` is display only: a hidden PR is still polled, watched and wakes its session, and its session chip stays. The PR tracker (`foreman prs poll`) marks entries `hiddenRepo: true` in `open-prs.json` and `tracked-prs-state.json` on every poll, so a change shows within about 30 s while the tracker runs; without it the marks stay as they were (a Pi session's refresh only copies them per repo, so a repo it sees first stays unmarked until the next poll). The mod hides a repository when any machine's feed marks it, so list the pattern on each machine whose feed has the repo. A session's PR of a repository the feed does not list at all stays listed (there is nothing to judge it by). The header shows no hidden count.

A Pi session (not a child) or `foreman prs poll` refreshes `<agent dir>/pi-foreman/state/open-prs.json` in the background, at most once per
`refreshSeconds` across all sessions on the machine: one refresher per machine (an exclusive lock file with a stale timeout, then an atomic rename). One
`gh api graphql` search runs per query: `author:@me`, `review-requested:@me`, and one per author and scope entry. `foreman
radar --json` reads the file and never calls the network, so its 3 s polls cost nothing. It adds `openPrs` (`repo`, `number`,
`title`, `url` (https only), `state`, `author`, `headRefName`, `headRepo`, `baseRefName` (what a conflict is against), `bodyText` (the description with secret-shaped tokens redacted, cut to 500 characters), `mergeable` (`MERGEABLE`, `CONFLICTING` or `UNKNOWN`), `checks` as `{n, state, label}` with the states `fail`, `run`, `ok`, `none`, at most 20 check names) and
`openPrsAt`, the time of the last refresh in which a search succeeded (absent until a search succeeded; meanwhile the list shows only tracked PRs, without an age); the mod shows its age on the section header. When `gh` is missing, not
logged in or rate limited, the last file stays and carries `error` and `errorAt` (when only some queries fail, the others' PRs are kept and `error` counts the failed ones); radar and the sessions go on. Only `tools.prHost`
`auto` or `gh` is searched. Remote spaces: the radar on that machine reads its own file.

**Tracked PRs and the PR tracker.** `pr_follow {repo, number, host?}` (a host of `tools.prGithubHosts`; without `host`: the checkout's git remote, else the host the list has the PR on, else the only configured host, else refused), `pr_create` and `pr_watch` add a PR to the tracked list, always with its `host`; no tool removes one (a line added on a wrong host earlier stays, with its error, until removed by hand; `pr_unwatch`, then `pr_watch` from the checkout or with `host`, moves the watch). With more than one host configured, the first poll after the update removes the lines without a `host` once (the state file's `hostlessDroppedAt` marks it; follow such a PR again); a host-less line written later by older code stays and is polled as github.com. `foreman prs poll [--json]` is the tracker: herdr-app runs it per machine, 30 s after its previous run ended (run it by hand or from a scheduler without herdr-app; without a tracker, `pr_watch` watches stay armed and say `no PR tracker running`). One run polls up to 50 tracked PRs with `pr_batch` through `gh` and then calls the search refresh (`refreshOpenPrs`, the same throttle), so a Pi session is not needed. A merged or closed PR is written to the state file and dropped from the list; the ended entry stays 15 minutes so every session sees the ending. Gone and failed PRs stay with an `error`. Four files under `<agent dir>/pi-foreman/state/`:

| File | Writer |
|---|---|
| `open-prs.json` (`hiddenRepo` per entry) | `refreshOpenPrs` (a Pi session or `foreman prs poll`) the poll's re-mark of `hiddenRepo` (rewrites only when a mark changed) and the poll's clear (search or feature off: `openPrs: []`, once), each under `open-prs.json.lock` |
| `tracked-prs.json` `{v:1, prs:[{repo, number, addedAt, host?}]}` (at most 200 lines; `host` is written on every new line, `github.com` included; older lines may have none and mean `github.com`) | Pi adds, the poll drops, each under `tracked-prs.json.lock` |
| `tracked-prs-state.json` (snap, meta, `okAt`, `error`, `endedAt`, `hiddenRepo`, `unsettled`, `waiting` per PR; the snap's `gate`, `gated`, `ruled` and the runs' `phase`; `trackedAt`; `off`; `hostlessDroppedAt`) | the poll only |
| `tracked-prs-comments.json` | the poll only |

The stored snap also carries the host's review decision as the optional field `reviewDecision` (`approved`, `changes_requested` or `review_required`; left out when the host gives none, and an entry without it still reads). The files stay version 1. The snap also carries `threads` (`{open, more, lines}`) while review threads are open (the batch poll asks `reviewThreads` of the first 100; a host that rejects the field is asked again without it, and the count stays unknown). An open thread holds the child's ready line and keeps the ready label off, and a new or changed set is reported once with its count and first lines. The expected-checks set is filtered by the current `tools.prPhases` rules on every poll, so a rule edit takes effect at the next poll without a file watcher. Only the session's [ready label](tools.md#ready-label) reads `reviewDecision`; the radar feed, the pill and the child's blocked line do not.

`foreman radar --json` merges the tracked PRs into `openPrs`, sorted by repo (case-insensitive) and number, independent of session nodes: every search entry is listed; a tracked entry with a search twin replaces it while it is display-fresh (`okAt` within 15 minutes) or when its time (`okAt`, else the state `at` of an entry without `error`) is not older than the search file's `fetchedAt`, and keeps the twin's `author` and `bodyText` (a tracked entry carries its own `bodyText`, the first 500 characters of the PR body cleaned like the search feed's, from the batch poll; a non-empty `bodyText` of the search twin still wins); a tracked entry without a twin is listed whatever its age and carries `tracked: true`. A tracked-only entry never makes its repository "covered" in the mod, so it cannot drop a session chip the search alone would have kept. `openPrsAt` stays the search's success time. Merged and closed (ended) PRs are not listed; neither are tracked PRs while the state file's `off` is true (they show again once the feed is back on). The mod itself only runs the CLI and the radar; it never writes.

When the list is full (200), `pr_follow` says so; remove a stuck or unwanted line by editing `tracked-prs.json` by hand, and the next poll prunes its state. `radar.openPrs.enabled: false`, or a `tools.prHost` other than `auto`/`gh`, switches tracking and `pr_follow` off too (the state file gets `off: true`). The same poll clears the search list of `open-prs.json` once (`foreman prs poll` prints `search off, cleared <n> entries`; `--json` adds `cleared`).

Session PR pills for PRs that no session watches come only from the search; turning the search off (no `mine`, authors or scope) or the feature off removes them at the next poll, and the radar then lists only tracked PRs.

`tools.prGithubHosts` (user or overlay config, set by `foreman setup`; no built-in default) names the GitHub hosts the tracker and the search cover, for example `github.com` and a GitHub Enterprise host. The poll makes one `pr_batch` per host; the search runs its queries (at most 20 in all, shared round-robin) for each listed host, `github.com` with the unchanged command and another host with `--hostname <host>`, and `open-prs.json` entries of another host carry `host`. A host whose search fails keeps its previous entries and does not hide the others. Unset, the poll and the search make no `gh` call and record the one error `no GitHub hosts configured: run \`foreman setup\` (tools.prGithubHosts)`; an invalid list records an error naming the key. A tracked line whose host has left the list is skipped by the poll and pruned. `foreman radar --json` joins a tracked PR to its search twin by host, repository and number, so the same `owner/name#N` on two hosts stays two entries.

**Renovate.** The Renovate GitHub App opens PRs as `renovate[bot]`: list it under `authors` with the owners or repositories in
`scope`. A self-hosted Renovate that uses a personal token opens them as that user, which `mine` already covers.

### Retirement inventory

The TUI pane plugin, its `fm_*` tokens, the braille activity frame and the plugin's pane joins were removed in the step that deleted unused code; the TUI path keeps working through the `herdr:blocked` shim and the group tag. This is what herdr-app makes redundant and when each piece can go.

| Piece | Files | Under herdr-app | Removable now | Later, precondition |
|---|---|---|---|---|
| Sidebar plugin + token daemon | removed | replaced by the mod | done | n/a |
| `fm_*` tokens | removed with the plugin | not used (no token API) | done | n/a |
| `herdr:blocked` shim | `herdr.ts` | not needed (Pi's own state report is native) | no | TUI integration ≥ 10 as floor |
| Group tag | `herdrmeta.ts`, `report_group_tag` | not needed (native `parent`) | no | TUI support dropped |
| Braille activity frame | removed with the plugin; radar keeps its glyph table | not needed (native spinner) | done | n/a |
| Presence + radar | `livestate.ts`, `foreman_radar.py` | still the single source | never | n/a |
| Radar prune via `herdr pane list` | `foreman_radar.py` `provably_closed` | never answers, so done files are not pruned (as in plain terminals today) | no | `hc ls --json` as a second witness |
| Pane joins (`paneId`, `pane.agent_detected`) | removed with the plugin; `livestate.ts` still writes `paneId` | replaced by `hcTerminal` | done (plugin half) | n/a |
| `herdr pane open` backend | `foreman_session.py` `open_in_herdr` | replaced by `hc run` | no | TUI support dropped |
| Remote sessions | `remotesession.ts`, `cmd_open_remote` | replaced by `hc exec --on` and a local `hc run` on the remote | no | done |

## Pages in the sidebar

Plans, notes and results of a session open from its card in the sidebar (`integrations/herdr-app/pi-foreman/`, the Agents mod). The earlier Pages panel
(`pi-foreman-plan`) is a one-line stub for one release and its block can be removed from your layout; the mod posts one notice per Herdr run while a layout still lists it.

**The card.** A session card with a show folder has two lines. Line 1 is as before. Line 2 shows, left, the first PR row, else the status or waits text, else
the newest page (`Plan · title · new`, or the age once seen), else `no pages yet`; right, a group of three buttons: the plan (with a blue dot while unread), the
newest note (with the note count) and the list of all pages. A button with nothing behind it is greyed with a "No plan/note/pages yet" tooltip. The group shows
on the hovered card and on the shown session. A section header with unread pages shows an accent pill `N new` that opens the list window with only those pages.
Remote sessions get the same line and group.

**Reading pages.** The mod reads `<show dir>/pages/pages.json` of each session: when the plan/note version hint of the radar moves, else every 30 s (a new
`result.html` changes no hint, so it shows within 30 s); a remote session with neither a plan nor a note version at most every 5 minutes. Every read has its own key
and a 35 s watchdog; a read that outlives it stays counted as abandoned (two per key, two per machine) until it settles. A new page shows a dot and `new`; nothing
opens by itself. Read marks are kept in the shared state `pi-foreman.seen` (`<machine or local>:<show dir>|<page id>`: stamp), written once per successful open and
pruned for sessions the radar no longer lists (per machine, only after a good read of that machine). `pi-foreman.pageRoots` maps a served page root to its show
dir (for link clicks); only a SHA-256 digest of the root id is kept in Herdr's shared state (the id is a secret) and `opener.log` masks it. `pi-foreman.browserOwner` maps a Herdr tab to its browser owner terminal.

**How a page opens.** The same rules apply to the sidebar buttons and to entries in All Pages:

- **Local session in a pane.** With `herdr-web-browser`, the page opens in the session's Herdr tab with one browser view per tab
  (`herdr-web-browser --owner <terminal> open <url> --show`). The mod switches to the session's space and tab if needed and focuses
  its pane (`pane.focus`), even if another terminal owns the browser view or the page opens in the system browser instead.
- **Local child session without a pane.** With the browser plugin, the page opens in one floating window on macOS, Linux and
  Windows (Form (b)): the child terminal on the left and the live page on the right, with no new Herdr panes or tabs. The page URL
  and its secret stay out of the viewer terminal's arguments and metadata and out of the mod's saved float state. In Herdr 0.1.21
  keyboard focus stays on the backing tab until you click once inside the child terminal to type. If you click again to open a
  page for the same child, the newest click wins. Closing the float stops its viewer, not the child, and attempts browser-tab
  cleanup only if the browser is already running.
  If the plugin is missing or the float cannot start, the mod opens the system browser and shows the child with `terminal.peek`,
  still without adding a pane or tab.

  The float's browser tabs do not change another session's browser view when you switch between them. The reverse has a limit in
  `herdr-web-browser` 1.8.1: if you manually switch a placed browser view to the same browser tab as the float, closing the float
  can also close that shared browser tab.
- **Remote session.** The page opens in the system browser. If a local attach terminal for the session already exists, the mod
  focuses its pane or peeks it if it has no pane. A page click never starts an attach.

The opener looks for the optional plugin on `PATH`, then in `~/.local/bin`, and retries a miss after a minute. A fallback to
the system browser gives one notice per session and a capped log entry in `mods/pi-foreman/cache/opener.log`. A local page
prefers its served URL (`foreman pages url`; see [Page server](pages.md)). A remote page or a local page without a served URL
opens as a cache copy (at most 1 MiB) in `mods/pi-foreman/cache/pages/`.

**Links in the terminal.** The `link_handlers` in `mod.json` (`link.js`) handle Cmd/Ctrl-clicks on served page URLs and
`show/<id>/pages/<page>.html` file links in the terminal. They use the tab's browser view, not the child float, and mark known
pages read on a successful open. Herdr adds the mod to the personal layout active when the mod first loads. Add it at the root
of every other personal layout, including layouts cloned earlier that already list `link_handlers`:

```json
{ "link_handlers": ["pi-foreman"] }
```

A file link in a remote tab opens a copy in the system browser. Other links pass to Herdr's normal opener if the plugin is
missing or the tab is remote. For a link clicked in a local popup or float the mod can use a placed parent terminal (up to
four levels up) for the browser view. If it has no placed local owner, the mod passes the link to Herdr rather than letting
`herdr-web-browser` split whichever pane happens to have focus.

**Known limits.** A tab of another computer never uses the browser view. The list window is a snapshot taken when it opens. Seen keys compare paths as the radar reports them.

### Pages

Besides `plan.json` and `note.json`, the harness writes standalone HTML pages into `<show dir>/pages/` (made one level at a time and checked like `diagrams/`; the page server of [pages](pages.md) serves them, and the file links stay the fallback) and an index `pages.json` (`{v:1, pages, events}`). Pages are `plan.html` (title, version, hash prefix and a state: `draft`, `in review`, `waits for you`, `approved`, `revise`, `rejected`), `note-<n>.html` (one per `foreman_show` call, the last 20 kept) and `result.html` (a session's own `result.md`, read through the same guarded reader as a child's `plan.md`; no page when it is written some other way). The plan page is written on every plan write, `[plan-review]` launch, checkpoint call and plan notice, on the checkpoint answer and on a plan-review verdict, and again when its diagrams are ready. `file` of each entry is derived from its `id`, never taken from the file. `events` (at most 50) lists plan review PASS/FAIL, the checkpoint answer, PR opened, PR ready, PR merged and result written. Markdown is converted by `pages.ts` (raw HTML is escaped, links keep only http, https and relative targets; a blockquote whose first line is exactly `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]` or `[!CAUTION]` becomes a coloured box on every page, and the plan page is a wide two-column layout of cards, light and dark, see [ceremony](ceremony.md)); mermaid fences become a `<picture>` with both themes as data URIs, or stay a code block; a whole page over 900 KiB drops its diagrams, and still over it says it is too large and names the markdown file. An `html` note is stored as the model wrote it. For an HTML plan (`plan-<topic>.html`) the plan page is the model's page as written, with a state banner after the `<body>` open tag, each `<pre class="mermaid">` replaced by the rendered `<picture>` once its diagrams are ready, and the rulings (`rulings-<topic>.md`, escaped) in a block before `</body>`; over 900 KiB the diagrams go back to text, and still over it the page names the file. A page and its generated markdown copy are one tracked plan, and a child's handoff `plan.md` never replaces a tracked page. A child's pages go with its worktree when its session closes. The checkpoint dialog shows `Plan page: <served URL>` when the page server is on, else `Plan page: <file URL>` (a path on that session's machine), or why there is none. `plan.json`, `note.json`, `note.md` and the snapshots are written as before.

Brief pages: a session brief written as `.html` ([sessions](sessions.md#brief-pages)) is rendered with the same renderer as a plan page (banner `Session brief`, diagrams inline), written to `<agent dir>/pi-foreman/state/brief-pages/` (not the show folder) and linked from the session-open dialog; the page server serves it as a one-file root, and the file link stays the fallback. Click to enlarge works only when the page server serves it.

### Notes

The foreman can put a document in front of you with the `foreman_show({title, markdown | html})` tool: a design, a comparison, a report. It is for
things you should read rendered, not for status or questions, and it takes the text itself, never a path. Each call writes a new note and its page (the last 20 pages stay; `note.md` and `note.json` hold the latest
note; title up to 120 characters, text up to 256 KiB, larger input is refused with the limit named). The harness writes `note.md`, `note.json`
(`v`, `title`, `at`, `hash`, `prevHash`, `fences`, `diagrams`) and, only while the title stays the same, the previous text as `note.prev.md`; the
sidebar lists its page and bumps the `note` row's version. A new title drops the previous version, so there is nothing to compare.

**Contract for the mod.** `note.json` is written last, atomically, and its `v` rises by one with every call (it continues across a reload of the
session), with `at` the ISO time of the write. Code fence info strings (`ts`, `python title=x`, ...) are kept exactly as written in `note.md`. The
harness cannot see the Herdr layout, only the pane (`HERDR_PANE_ID` or `HC_TERMINAL_ID`): the `foreman_show` result says so when no pane is
detected, and otherwise only that the note shows as a page button on the session's card.

**Diagrams.** A fence whose first info word is `mermaid` (opening fence at column 0, closing fence of the same character and at least the same length)
is rendered by the harness after the document is published, never on the tool-result path: a `worker_threads` worker with a 2 s limit per
fence, in the dark and the light theme, into `show/<session>/diagrams/<sha256 of the fence text>-dark.svg` and `-light.svg`. `plan.json` and
`note.json` list the finished ones under `diagrams` (`{sha, dark, light}`, paths relative to the show dir) and their shas under `fences`; the page
builder embeds a fence's SVG only for a sidecar that is listed there. Limits: 16 KiB per fence, 200 nodes plus edges, 32 fences per
document, 512 KiB per SVG. The SVG is flattened (no `<style>`, no remote font, literal colours) and checked against an element allow-list; anything
refused, over a limit, timed out, or rendered without the optional `beautiful-mermaid` package stays a code block. The package is an optional
dependency; a missing one is traced once per session (`show_diagram`, `module_missing`).

Limits: a plan written through the shell is not observed; remote child sessions have no live file on this computer, so a parent shows no tab
for them; sidecars of older versions stay in the session's show dir until the session's live file is gone and the dir is pruned; the sidebar mod's
`mods/pi-foreman/cache/pages/` holds at most the eight slot copies (older versions of the mod also left `cache/<sha>-<theme>.svg` files, which are no longer used and can be deleted).

## Known limits

- The herdr-app mod's PR row ids are host-blind: two PRs with the same `owner/name#N` on two GitHub hosts get the same row id in the mod and can collide there. The feed and the tracker keep them apart; the mod's ids are to follow.
- Subagent runs inside a Pi session are text on that session's row, not rows: Herdr has rows only for real panes.
  Nested sessions opened in their own panes (`foreman session open`) are rows of their own, indented under the parent.
- The Idle 1h+ filter ([herdr-app](#idle-1h-filter)) exists only in the herdr-app mod, as Needs me does. A background task or subagent that ends without a notice is no event, so such a session can show as idle one hour after its last turn. A session on a machine with an older radar, and a remote child session known only from its parent's child list (a registry row), have no `idle_s` and never show.
