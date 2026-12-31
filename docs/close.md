# Session close

> Covers the ownership manifest, the CLOSE report, cleanup at close, handovers to the parent and `foreman worktree sweep`.
> Read it when a session ends, when `/sync` reports `CLOSE: open`, or when a parent has to take or drop a child's leftovers.
> Cleanup removes only paths the manifest lists and only when every precondition passes; anything else is handed over.

A close cancels the session's own pending `foreman_wait`s (trace `waits_cancelled {count, note}`, notice `cancelled waits: <ids>`; the holder also deletes the session's stored timer file); it is refused only while a child run is still active.

## Artifact classes

| Class | Examples | Owner | Lifetime |
| --- | --- | --- | --- |
| session-private | worktrees and scratch dirs a session made for itself, `<state>/scratch/<session>/` | the creating session (a child's entries carry its launch id as `owner`) | removed at that session's close when the preconditions pass, else a handover |
| round-shared | a topic dir `.workflow/scratch/<topic>/` several sessions of one round write into | the session that created it; a parent takes or drops its children's | removed by whoever holds the manifest entry at close |
| durable | handoff dirs, files directly in `.workflow/scratch/` (plan, ledger, result) | the repository or the parent | never removed by close; handoff entries are always `kept:` |

## Locations

- Worktrees: the convention is `../<repo>.worktrees/<branch>` (config `close.worktreeDir`), for example
  `../myrepo.worktrees/feature-x`. Agent worktrees under `<repo>/.claude/worktrees` also count as convention.
  Any other linked worktree is `off-convention:` in a sweep.
- The worktree root is `close.worktreeDir` ([below](#the-worktree-root)); the default and every example here use `../<repo>.worktrees`.
- To have a builder work in a worktree under `close.worktreeDir`, create the worktree first with `foreman_worktree_add` (below), then launch the builder with `cwd` set to it: a child's write area is its launch cwd's worktree, so its `npm ci` writes `node_modules` there ([sessions](sessions.md#parallel-rounds)).
- **`foreman_worktree_add {name, base?}`** (deferred, foreman only, no dialog) creates one linked worktree for a parallel builder with the code behind
  `foreman_session_open {worktree: true}` (`foreman_session.py add_worktree`): a new branch `<sessions.worktree.branchPrefix>/<name>` and a new folder
  `<close.worktreeDir>/<name>`; `name` follows the session label rules (1-40 characters of `A-Z a-z 0-9 . _ -`, starting with a letter or digit).
  `base` is a local branch or commit, by default the branch checked out in the current folder. It does not fetch and needs no `origin`; `npm ci` runs
  only when a lockfile is declared, as for session open. It returns the path, branch and base sha, and refuses an existing branch or path, a base that is
  no commit, a detached HEAD without `base`, a path outside the worktree root and a call from a child; it never checks out or moves an existing branch.
  Once the branch is merged into the base, `foreman_worktree_remove` cleans the folder up.
- Worktree setup hook: `foreman setup` registers `bin/foreman-worktree-setup` as pi-subagents'
  `worktreeSetupHook` (Linux and macOS, only when unset; see [install](install.md)). pi-subagents symlinks the main
  checkout's `node_modules` into each managed worktree before the hook runs; for a repository with a lockfile the hook
  replaces that link with a plain copy (or runs `npm ci` when the main checkout has none), so a builder's `npm ci`
  does not rewrite the main checkout. That holds once the hook has replaced the link; `foreman setup` and
  `foreman session open --worktree` refuse to run `npm ci` through a linked `node_modules`. The hook is global for the user: it runs for every pi-subagents worktree and is a
  no-op without the symlink and lockfile. `/foreman doctor` lists every live worktree whose `node_modules` is a symlink or junction or resolves outside the worktree: a FAIL when it resolves into the package root's own `node_modules` (an `npm ci` there empties pi-foreman; remove the link, then run `npm ci` in that worktree), a WARN otherwise.
- Notice channels: the same file (`<agent dir>/extensions/subagent/config.json`) also gets `control.notifyChannels: ["event"]` and, when the key is unset, `control.activeNoticeAfterMs: 600000` (the open-tool watchdog of pi-subagents: a child's tool call that stays open 10 minutes, not the default 4, sends the parent a notice and a turn; a value you set stays) from `foreman setup` on every platform, other keys kept (`foreman setup --remove` deletes only `notifyChannels` and an `activeNoticeAfterMs` of 600000). Without it pi-subagents delivers a child's attention notice twice for an async run (the native notice and a pi-intercom message); `/foreman doctor` warns when the key is not `["event"]`. A foreground run would get no attention notice with this setting; the harness starts every child in the background, so none arises.
- Scratch: `<state>/scratch/<session>/` (an implicit private entry, no recording needed) and topic dirs
  `.workflow/scratch/<topic>/`. Files directly in `.workflow/scratch/` are never recorded and never removed.
- Handoff dirs of `/foreman session open` are durable.

## Manifest

`<state>/sessions/<session>/manifest.json` (`<state>` = `<agent dir>/pi-foreman/state`, or `PI_FOREMAN_STATE_DIR`):
`{v, session, entries: [{path, kind, class, owner, branch?, base?, ts, removed?}], dropped: [path]}`.
Kinds are `worktree`, `scratch` and `handoff`; classes `private`, `round`, `durable`. Entries are additive and
deduplicated by real path; `scripts/foreman_close.py` is the only writer.

Entries get there silently, with no model turn and no tokens:

- The adapter watches successful bash calls. `git [-C d] worktree add ...` records the worktree (branch from
  `-b`/`-B`, else the path's basename when there is no commit-ish and no `--detach`). `mkdir [-p]` of a new dir under
  `.workflow/scratch/<topic>/` or `<state>/scratch/<x>/` records that topic dir.
- `foreman_worktree_add` records the successful worktree's path and branch in the same manifest, including when called from codemode. A builder launched there can write to it; a reviewer can only read it.
- A write or edit into a new `.workflow/scratch/<topic>/` subdir records the topic dir.
- The adapter records the session folder (a worktree the session made itself at its first builder launch, see [sessions](sessions.md#parallel-rounds)) with the session as owner and the branch `<sessions.worktree.branchPrefix>/<slug>`, so close and `foreman worktree sweep` clean it under the usual preconditions.
- `foreman close record --kind worktree|scratch|handoff --path P [--branch B] [--base B] [--owner O] [--class private|round|durable] [--session S]`
  appends one by hand.

A child's entries go into its parent session's manifest with `owner` = the child's launch id.

A record call that fails (a time-out, a non-zero exit or a throw) is not retried; the trace gets `manifest_record_failed {kind, error}` (the first line of the script's text, paths scrubbed).

## CLOSE report

`foreman close [--session S] [--cwd D] [--state D] [--dry-run] [--result PATH] [--json] [--base-ci JSON]` prints at most 40 lines:

| Line | Meaning |
| --- | --- |
| `CLOSE: ready` or `CLOSE: open` | The verdict. |
| `base CI on <sha> (PR #n): <state>` | Only when the session's branch has a merged pull request: the CI state on its merge commit, looked up by the adapter (`pr_find`, `pr_status` `mergeCommit`, then the `commit_ci` op) and passed as `--base-ci`. States: `green`, `red: <failed jobs>` (followed by `; cancelled or not started: <jobs>` when cancelled jobs are named too, so a job that never got a runner does not read as a failed test), `running`, `cancelled or not started: <jobs>` (a cancelled, stale or never-started job is its own state, not red), `none (no checks found)`, `not checked: <reason>` (lookup failed, timed out after 20 s, or the host is not GitHub). Report only: it never changes `ready` and never blocks the close. |
| `uncommitted:`, `unmerged:` | Dirty repositories (only changes made since the session's baseline); branches this session created that are not merged. |
| `note:` | Information, never blocking: files that were already changed before the session; a missing baseline. |
| `open item:` | An open `- [ ]` item of the bound ledger. |
| `pending child:` | A child session or run that is not done. |
| `removed:` / `would remove:` | Cleaned up (`would remove:` with `--dry-run`). |
| `kept:` | Durable entry, left alone. |
| `handover: <path> — <reason>` | Own entry that could not be removed. |
| `child handover: <path> — <reason> (from <session>)` | A child's handover, not yet taken or dropped. |

Ready means nothing is uncommitted (since the session's baseline), unmerged, open, pending or an untaken child handover. The session's own
handovers block only a top session (no parent); with a parent they are passed up and do not block.

After the `## Close` section the adapter appends the review rounds of the session's changes to the result file, one line per branch the session's reviews ran on (`Review rounds: 4 (2 fail, 2 pass; 1 high-stakes), plan reviews 2, PR #301`; with more than one branch each line starts with `<branch>: `). The counts cover every session's reviews of that change; see [review](review.md#review-rounds). Nothing is appended when the session ran no counted review; an unreadable store or result file appends nothing and never fails the close.

### The baseline and the close report

The adapter writes `<state>/sessions/<session>/baseline.json` (`{v: 1, roots: [{repo, head, paths}]}`, or `{v: 1, legacy: true}` for a session saved before it) at every session start and whenever it takes a new baseline ([ceremony](ceremony.md#session-baseline)). With a valid file the close report lists only the checkouts the session wrote in: the session's own folder (as before), the checkouts of its builder launches and of its own edits, minus its own worktrees (a dirty own worktree stays the `worktree_dirty` handover). Repositories of `sync.repos` are no longer listed, and `/sync` still shows them. In each checkout only the paths whose content differs from the file's record count as `uncommitted:`; paths that are still the same become `note: preexisting uncommitted in <repo>: <n> file(s), not this session's` and do not make the close open. `.workflow/` files are compared like any other path. A nested repository (`dir:` fingerprint) and an unreadable file never count as unchanged, and the executable bit is part of a file's fingerprint. A root recorded without a per-file map (more than 2000 changed files, or a first record that failed) lists every changed file, with a note. The comparison hashes the files at close time (the spec is in `scripts/foreman_close.py` and `extensions/core-adapter/dirtybase.ts`), so the file cannot be stale.

A `legacy` or unreadable file keeps the roots of today (the session's folder plus `sync.repos`) and adds `note: no session baseline: every configured repository listed`. No file at all (`foreman close` outside a session, a failed write) is today's output exactly, without a note.

`close.json` next to the manifest holds `{v, session, parent, ts, dryRun, uncommitted, unmerged, openItems,
pendingChildren, removed, wouldRemove, kept, handovers, childHandovers, ready, lines}`; `--dry-run` writes
nothing. `--result PATH` appends `## Close` with the lines to that file. Exit 0 ready, 3 open, 1 lock timeout
(another writer holds the manifest lock), 2 usage or config error. `/foreman close` runs the report (with
`--trusted-project` in a trusted project, as `/sync`) and traces `close` with decision `report`.
A removed entry is marked `removed: <ts>` in the manifest, so a second run of the same session lists it as
`removed:` again (never as a handover); other entries whose path is already gone are skipped.

## Child sessions

`/foreman close` first asks the session's own child sessions (registry entries opened with `foreman session open`, status
`open` or `pending`) to close, waits up to `close.childWaitMs`, and prints one line per child (`closed`, `refused`,
`timeout`, `not sent`) under the CLOSE report. This never fails the parent's close. See
[sessions](sessions.md#closing-the-children-with-the-parent).

When a local child turns `closed` (it answered the close), its kept terminal is ended and removed: `hc rm` for a finished one, `hc kill` then `hc rm` for one a shell took over after a grace period, and only when the terminal still carries the child's name (another name is left alone). Never a tab or pane close. The close flow runs this once, bounded, and `foreman session list` or `prune` retries what is left. After the terminal is gone the child's worktree and local branch are removed the safe way (never `--force`; the worktree's top-level `.workflow/` is first copied to `<handoff>/workflow` (a fixed folder: a retry overwrites the same files, so it never grows) and only a complete copy of the required files lets it go with the worktree; a link outside a disposable folder, an unreadable entry, or a note over the 64 MiB cap keeps the worktree and names what was left out. Omitted disposable files and links are reported but do not keep the worktree. An entry with no handoff dir keeps its worktree too; a branch that is not merged stays). An entry that `foreman session prune` closed (a crashed child that may be restarted) keeps its worktree and branch; its terminal is still removed.

For a child on another machine, run `foreman session close-remote <label>@<machine>`. The result wake names that address. The `intercom` tool refuses a cross-machine `foreman:close` request before sending, even with `intercom.allowRemote` set. Its refusal names the command and uses the registry's address when known. A local `foreman:close` from the child's parent works as before.

A confirmed remote order marks the entry `closing`; otherwise it says `not sent` and keeps the entry's status. A refused or failed close removes nothing on either machine. An order nobody answered expires at the next `foreman session list` or `prune`. The next list can remove a `closed` child's leftover terminal only if its name still matches, and can end a program still running there only after the closed notice and a two-minute wait; the local copy of the child's files is kept. If an `open` remote child ended without closing, `foreman session prune` (or `list` after an expired close attempt) can close its registry entry and clean up its terminal under the restart lock without preventing a restart. It does not remove any worktree on the remote machine. To check for one the child may have created, run `foreman worktree sweep` on that machine from the checkout the child was opened from, if given in the prune output. The rules are in [sessions](sessions.md#remote-child-sessions).

## Close refused while a PR is open

A session that holds a [PR watch](tools.md#watch) on a PR that is not merged or closed refuses every close (`/foreman close`,
an intercom `foreman:close`, a remote parent's close order): `pi-foreman: close refused: PR #n open and watched (wait for the
merge, or pr_unwatch)`. A session waits for the watch to report the merge or the close of the PR, or ends the watch with `pr_unwatch`, then closes again; no session merges a PR. The check is part of the same
refusals as a running child run or a pending `foreman_wait`, so a parent's close of a child gets the refusal as a reply.

A PR merged after the last poll does not block: before refusing, a close runs one fresh `pr_status` per watched PR and ends
the watches of merged or closed PRs (without a message; a merged one is remembered, see [Self-finish on merge](#self-finish-on-merge)). While that lookup runs the close counts as in progress, so a second
close (say from Herdr and from intercom) is refused as `a close is already in progress`. A session with a handoff remembers the PRs it opened even after `pr_unwatch` or a reload. Close also checks each such unwatched PR not yet known to be merged. An open PR without a watch, or a failed lookup for one, does not refuse close. With no watch or unwatched PR to check, close starts at once. A lookup that fails for a watched PR keeps the watch, and so the refusal. For a main session a merged PR found this way also gets the return to the base branch of [Watch](tools.md#watch) (one UI notice, no message); a child session never does.

## Self-finish on merge

A child foreman session (`PI_FOREMAN_HANDOFF_DIR` set) never closes itself, and a PR merge starts no close: the session may have more work (more PRs, open ledger items) after a merge. When the watch reports `merged`, the session says so once per merged PR: a notice in its own pane and, unless the parent is remote (`PI_FOREMAN_REMOTE_PARENT=1`: pane only), one intercom line to the parent (sent quiet, `noWake`: it starts no turn in an idle parent), `PR #n merged; <label> stays open: it sends Result from when its brief is done, then close it with foreman:close (a session never closes itself)` (trace `close` with `cause` `merge`, `decision` `noticed`). A reload announces nothing again. The child goes on with its brief, writes `result.md` (PR numbers, merge commits, anything left open) and sends `Result from <label>` when the brief is done; the parent reviews it and sends `foreman:close`. The close sequence is the one above, with these differences when a PR was merged:

- **A close from any source.** The session remembers a watched PR it saw merged: the watch's `merged` event, or the fresh
  `pr_status` that ends the watch before a close (a PR closed without a merge is not remembered). The memory is saved with the
  watch state, so a reload keeps it. A close from any source (the parent's `foreman:close`, a remote parent's order,
  the owner's typed `/foreman close` in the child pane or a close Herdr drives with it) in a session with such a memory runs the self-finish: `## Merge cleanup` in
  the result file, the same checks and the detached cleanup as the last step. A refused close (for example a child run still active) leaves the memory for the next close.
  Without a handoff dir nothing changes. When the cleanup of a parent's close does not start, the
  parent gets the reason as its own reply, `PR #n merged, closing (cleanup: not started (<reason>); ...)` (for a PR the session did not open with `pr_create` or watch by number, a bare `pr_watch` that followed the branch's PR, the reply is `closing (cleanup: not started (<reason>); ...)`: the reason, no PR number), before the
  `foreman:closed <file>[ CLOSE: x]` line (the ack is sent quiet, `noWake`; the reason line keeps waking), which never carries the reason. A multi-PR reply names the PRs and reports every worktree that stays, why, and what to do next; any such refusal also makes the pane notice a warning.
  For a remote parent the child also appends `## Merge cleanup` to its handoff `result.md` before the `closed` notice sends it. It creates the file if missing. The handoff directory itself must not be a symlink or junction, but paths above it may use aliases. An existing `result.md` must be a regular file with one link. If the append fails, the child warns and closes anyway. The parent's watcher points to the section in the mirrored result when it received that section.
  A result file under a worktree that will be removed is first copied, with the final `## Merge cleanup` section, into the
  handoff dir under a name that is not taken (its own file name, with a number added when that exists; `result.md` and other
  files there are never overwritten), and the `foreman:closed <path>` reply names the copy. A copy that fails does not stop the
  close or the cleanup: the reply keeps the original path and a notice says so; the archive below still holds the file as it was
  before the section if its refresh also fails. When the file is in a worktree that stays, nothing is copied and the reply names the original file. Uncommitted files of another repository (a `sync.repos`
  entry) show in the CLOSE report only for a session without a baseline file (see above); they are no cleanup precondition.

- **Which PRs.** The close checks merged PRs the session created, newest first, from its own repository only (host and repository must match the checkout's repository, ignoring case). The list survives a reload. A created PR of another or unknown repository is reported but not looked up by number. If there are no remembered created merges, the close uses the old single-PR pick: the latest merged PR it watched by number, else the latest merged watch. A watched-only PR does not add another target. Two PRs sharing a worktree cause one check. A PR with no worktree gets a line and no separate snapshot when there is another target.
- **Target worktree.** The session cwd may be a subfolder: it is first resolved to its worktree root (the `git worktree list --porcelain` entry containing it, longest match, by real path) and that root is the worktree in every check and message. A cwd in no listed worktree refuses the cleanup with a line naming the cwd, removes nothing and prints no remove command; the cwd's `.workflow/` is still snapshotted. The adapter runs one `pr_status` first. When the session's cwd has the PR head ref checked out, that
  worktree is the target for that PR. Otherwise (a round that worked in a second worktree while the session sits in the main checkout)
  the target is the worktree of `git worktree list --porcelain` (run in the session cwd) that has `refs/heads/<head ref>`
  checked out; its path is compared by real path, separators and, on Windows, case. If the status call throws in a one-PR close,
  `## Merge cleanup` names the PR whose head branch could not be determined, names the worktrees left in place and snapshots the session checkout's `.workflow/`.
  The close does not report the PR as merged or start cleanup for it. The main (first) worktree and a head ref
  equal to the PR base branch are never a target: the adapter refuses with a line naming the worktree and branch, and
  `selfclean` refuses with `main_worktree` or `default_branch` (the repository's base branch). A head branch checked out in
  no worktree gives `merged fact: not verified (PR #n head branch <b> is not checked out in a worktree of this repository)`
  and `cleanup: not started; nothing is removed` in a one-PR close. If the manifest names a missing worktree for that branch (for example, the close report just removed it), the PR line instead says `worktree <path> is already removed` and does not count it as kept. The one-PR close still snapshots the session checkout's `.workflow/` when there is no target.
- **Other worktrees.** After the PR lines, `## Merge cleanup` names the remaining manifest worktrees and the session's own linked checkout, without repeating a PR target. Missing paths share one `no longer on disk: a, b` line. A handover gives `worktree <path> and branch <b> stay (<reason>)` (omitting the branch when unknown); another checkout on disk gives `worktree <path> stays (not checked)`. These lines are for reporting only, not extra removal targets. If no PR is known to have merged, there is no `## Merge cleanup` section and `## Close` still names handovers.
- **Verified-merged fact.** A squash or rebase merge leaves the branch tip outside the base branch, so `not_merged` would
  refuse. The fact is passed only when the PR is `merged`, its head ref is the target's branch and its `headSha` equals the
  target's branch tip. The fact is a `--verified-merged <sha>` flag of
  `foreman_close.py selfclean`. With it `not_merged` does not apply and the local branch is deleted with `git update-ref -d`
  against `<sha>`, for exactly that branch, and only while the branch tip and `HEAD` still are `<sha>` when the removal runs (a
  moved tip keeps the branch). Without it the rules
  of [Cleanup preconditions](#cleanup-preconditions) stay for the legacy single-PR fallback (`git branch -d`, merged into the base or its pushed upstream). Cleanup selected from created PRs requires each target's own verified fact. The
  `foreman_worktree_remove` tool asks the PR host for the same fact (a `pr_find` for the branch, then `pr_status`) and passes it as
  an adapter-only request key; a refusal, a missing PR or a failed lookup leaves the tool as it was.
- **The remove tool and `.workflow/`.** A top-level `.workflow/` in the worktree blocks `foreman_worktree_remove` until it is
  copied: the adapter looks the worktree up in the session registry and passes the folder as an adapter-only request key
  `workflowArchive` (never taken from the model's arguments): the newest closed entry's `<handoff>/workflow`, else a fixed
  folder per worktree under the state dir (`workflow-archive/<name>-<hash of the real path>`; each `foreman close` run, not a dry run, deletes the folders there whose newest file is older than 30 days, a fixed age with no setting; a link there is unlinked, never followed; the count is `archivesPruned` in `close.json`. The `<handoff>/workflow` copies stay: they belong to that round's record). The copy runs after every
  other check passed (including the verified-merge checks), uses the rules and caps below, and the folder goes with the
  worktree only when nothing required was left out; else `worktree_dirty` names the reason and the copy stays. Unreadable
  entries and devices block even in a disposable folder; sockets and FIFOs hold no data and do not block. If the folder
  became tracked, a case variant of the name appeared, a file was added or changed, or a link path changed while it was
  copied, `worktree_dirty` says so and nothing is removed (the copy stays). The tool also refuses (`worktree_in_use`) a worktree that a local registry session uses: one that is open,
  pending or closing, or that `prune` closed (it may be restarted there); the calling session's own registry entry (its intercom id or Pi session id) does not count, as the session close skips its own id; a session registry that exists but cannot be read is refused too (`registry_unreadable`). Untracked files of the user still block. `.pi-tmp/` and the replace rule of `safety.ops.worktreeDisposable` are in [safety.md](safety.md); a `.workflow/` with tracked files keeps the old rules (no archive, no exemption).
- **`.workflow/` archive.** In the self-finish close (`foreman close selfclean`) the copy runs before the checks; in the remove tool it runs after every other check (see above). The target worktree's `.workflow/` is snapshotted into
  `<handoff dir>/workflow/` for the first target and `workflow-2/`, `workflow-3/`, … for the others. Only the first target also takes a `<handoff dir>/workflow-cwd/` snapshot if the session cwd is another worktree. After the cleanup text is appended, the archive of the worktree holding the result is refreshed.
  The snapshot keeps only what the session itself produced. The age rule (only files written since the pi process started;
  the session's bound ledger and its `.done.md` and `.log` siblings are always kept) applies to the `.workflow/` of the repository's main worktree, the folder shared
  by all rounds, whether it is reached as the target or as the session cwd (decided from `git worktree list`, by real path).
  A linked worktree's own `.workflow/` belongs to its round: regular files are eligible whatever their age (a file the
  opener wrote before the session started does not block the cleanup). In both, never the top-level folders `closed/` and `archive/` (matched in any case; so a snapshot never contains a
  snapshot), never a symlink or junction (links are not followed or copied), never the destination itself. The bound ledger
  and its `.done.md` and `.log` siblings go first and are never treated as disposable, even by a custom pattern. Other files go next, disposable files last. The cap is 64 MiB per target, shared by the first target and the `workflow-cwd/` snapshot;
  disposable files can only use space within the first 16 MiB of that budget. A file that would cross its limit is skipped;
  smaller later ones still go in. `safety.ops.worktreeDisposable` patterns match from the worktree root (`.workflow/<path>`),
  so a top-level-only pattern like `.pi/tasks/` does not match inside `.workflow/`. There is no new config key.
  The line `workflow archive: <dir> (<n> files[, <k> sockets or pipes not copied])` goes into the report; a session cwd that is another worktree and has files
  in its snapshot adds `workflow archive (session cwd): <dir> (<n> files)` (the `workflow-cwd/` dir) for the second snapshot. When something was left out,
  `workflow archive left out: <what (why)>; ...` follows (`closed/ (other rounds)`, `archive/ (earlier snapshots)`, `N links`,
  `N files whose archive path holds a link`, `N unreadable or special entries` (unreadable or changed folders, files that fail `stat`, devices),
  `N files moved or replaced during the copy`, `N files older than the session` (main worktree only),
  `N files over the 64 MiB cap: a, b, ...`). Self-clean refuses
  if the target's archive leaves out anything required. Omissions from the separate session cwd archive are reported
  but do not keep the target worktree.
  The report separately counts disposable files and links left out and names up to three. In both removal paths, a
  link is disposable only if a folder above it matches a disposable directory pattern: the link goes with the
  worktree, never its target. A link matched only by a file pattern (such as `*.log`), or named like a disposable
  folder but not inside one, counts in `N links` and keeps the worktree. This applies to both ignored and untracked
  `.workflow/` folders. Sockets and FIFOs under `.workflow/` never block removal.
  When nothing required was left out, the whole folder no longer counts for `ignored_files`. Otherwise, an ignored
  `.workflow/` file that still matches its archive copy does not count. A file that changed after the copy or cannot be
  compared still counts. If the worktree check gives no more specific reason, `archive_left_out` names what was left out.
  The ignored-path check does not descend into disposable folders. A nested Git repository in an ignored `.workflow/`
  does not keep the worktree by itself: inside a disposable folder it can go without a copy; elsewhere its files are
  archived like other notes, and an omitted required file keeps the worktree. A Git removal error is reported as `remove_failed`.
  For an exact top-level untracked `?? .workflow/` record, the archive must still contain all required files, and the
  nested-repository scan still checks inside disposable folders: a `.git` at any depth, a read error or a scan over the
  entry cap keeps the worktree.
  When the adapter refuses up front (the target is the main checkout, or the head ref is the PR base branch), the session
  cwd's `.workflow/` is still snapshotted by the same rule, with the same lines; nothing is removed. Every other precondition stays: clean tree, no stash entry referencing the branch, not locked, no other live
  session with its cwd inside.
- **Checks before the exit.** The preconditions are checked in the session. A refusal (`worktree_dirty`, `stash_references_branch`,
  `ignored_files`, `not_merged`, `in_use (session X)`, ...) is written into `result.md` under `## Merge cleanup` and into the
  message to the parent (`PR #n merged, closing (cleanup: not started (<reason>); ...)`, or `closing (...)` without the number for a PR the session neither opened nor watched by number; for `ignored_files` the reason names the first files: `ignored_files: a, b, c, +N more`, and the user copies or deletes them). The refused worktree and branch stay, without stopping any other target. Each such line names the real worktree root (and the branch, where one is checked out) and what the user does:
  the action for the reason (commit or discard changes, copy or delete the ignored files, wait for the merge), then the owner
  reads the cleanup preconditions here before removing anything. For any other reason (an unknown one, or a check that gave no
  answer) the line names the worktree and branch, the reason, and says the user reads the cleanup preconditions here before
  removing anything. A worktree with no commit checked out says the user commits the round's work in it and a later close
  checks it again. No refusal line names a removal command or tool (neither `foreman worktree sweep`, `git worktree remove`
  nor `git branch -D`).
  For the main checkout and the default or PR base branch (`main_worktree`, `default_branch`, or the up-front refusal) the line
  says the main checkout is never removed and the branch stays while it is checked out there (a base branch in a linked worktree:
  the worktree stays and the branch is kept) and there is nothing for the user to do. When the head branch is checked out in no
  worktree, nothing is removed and the line names the session's worktree root and says the branch is checked out in no worktree
  and nothing is done with it: for the main checkout, that it is never removed and there is nothing for the user to do; for a
  linked worktree that has the default branch checked out (the check refuses it as `default_branch`), that the worktree and
  that branch are never removed and there is nothing for the user to do; for any other linked worktree, that the worktree stays
  and the user reads the cleanup preconditions here before removing anything; the same holds for a session cwd in no worktree
  of the repository and for a linked worktree with no branch checked out (which also says the user checks out the round's
  branch in it first). No line tells the user to check out a branch named by the PR status.
- **Detached cleanup.** The last step of the close spawns a detached process (`foreman_close.py selfclean --wait-pid`; node
  `spawn` with `detached` and `unref`, no console window on Windows). One process waits for Pi to exit, then checks each target again immediately before `git worktree remove` (never `--force`) and branch deletion. It takes the extra targets as separate `--also` JSON arguments (no shell), works in order, and writes `<handoff dir>/cleanup.json` for the first target and `cleanup-2.json`, `cleanup-3.json`, … for the others that passed the initial checks:
  `{"status": "removed" | "failed", "reason"?, "worktree", "branch", "branchDeleted"?, "ts"}`. Find these files on the child's machine. A recheck or git failure affects that target only. On Windows the close reports any targets it cannot fit into the detached command's argument limit. The process needs no parent adapter or closed notice, so it also works when Herdr starts the close. It gives up after 10 minutes if Pi does not exit.
- **Remote branch.** Nothing is deleted on the remote and no guard is lifted. If the remote head branch still exists, the report
  lists `kept: remote branch <b> (enable delete head branch on merge)`. Turn on the host's setting *Automatically delete head
  branches* (GitHub: repository settings, General, Pull Requests) so merging the PR removes it.
- **Closed unmerged.** A PR that is closed without a merge starts no close and no cleanup. The watch message says
  `report to the parent: PR #n closed unmerged`, and the session waits for the parent.

## Pushed branches without a PR

`/foreman close` also starts a check for branches this session pushed. For each pushed branch, in this order:

1. The base branch is skipped.
2. One `pr_find {head, state: all}` in the push directory: a PR of any state ends the check.
3. `foreman_close.py merged` asks whether the branch is already in the base branch; if so the check ends.

Otherwise the session gets one warning, `pi-foreman: pushed branch <name> has no pull request (open one)`. The notice is display only, through the UI, and never a message the model sees. The check is
fire-and-forget: it never delays the close and the notice appears when the check ends. One check runs at a time. Each branch
gets the notice once; a branch whose check failed (for example the host did not answer) is checked again after 10 minutes.
The finish gate starts the same check when a triaged session finishes, so a session that was never triaged gets the notice
only from `/foreman close`.

The `merged` subcommand: `foreman close merged --ws <dir> --ref <ref> --base <branch>` prints `{"merged": true|false}`. `<ref>`
is a full ref (`refs/remotes/<remote>/<name>`, else `refs/heads/<name>`). It needs no session, and it checks only the base
branch (no upstream clause, unlike the close cleanup). `--base` is passed only when `safety.ops.baseBranch` is set;
otherwise the remote's default branch applies.

## Cleanup preconditions

Cleanup runs when `close.autoClean` is on and not `--dry-run`. Per manifest entry:

- Worktree: clean (untracked files under `safety.ops.worktreeDisposable`, such as `node_modules/`, are deleted before the removal; links are never followed; a matched folder with a top-level `.git` refuses) including ignored files (outside `safety.ops.worktreeDisposable`; the defaults, listed in the `safety.ops.worktreeDisposable` row of [safety.md](safety.md), cover pi's task logs, OS litter and the caches of common Python and JavaScript tools; an entry is a glob matched against one path component, an entry without a trailing `/` matches a file only (write folder entries with a trailing `/`), and it belongs on the list only if a tool writes it, the next run rebuilds it and it never holds a person's work; a wholly ignored folder is walked file by file, symlinks are never followed, and a walk over 20 000 entries or an unreadable folder counts as an ignored file). `gpui-kit.d.ts` is covered; `jsconfig.json`, which `herdr-app check` (run on a mod folder) writes next to it, is not: it fails the last part of that rule, because people also write `jsconfig.json` by hand and nothing in the file tells the two apart, so it stays an `ignored_files` refusal. Run `herdr-app check` on a copy outside the worktree instead. The refusal names the first files: `ignored_files (a, b, c, +N more)` in the handover reason and in the sweep's `skipped:` line. Branch merged into the base
  branch or contained in its pushed upstream, not locked, no stash entry referencing the branch, no live session
  of another id with its cwd inside (a session on another machine never holds a local directory; a missing, empty or
  non-absolute working directory holds nothing). For `foreman_worktree_remove` in a foreman session, `not_merged` is lifted
  (for a worktree with a branch checked out, never a detached HEAD) also when HEAD is inside a `refs/remotes/*` ref the adapter names in the request key `containRefs` (never taken from the
  model's arguments): the upstream of every session checkout whose review gate stands, and each branch the session pushed
  (the structured push record, `refs/remotes/<remote>/<branch>`). The script ignores a ref that does not start with
  `refs/remotes/` or does not resolve; the adapter sends the refs only after a `not_merged` refusal. This is how a builder
  worktree whose commits are in the pushed round branch is removed. The sweep and `foreman close` cleanup use no such refs. Removal is `git worktree remove` without `--force`, then `git branch -d`
  (`-D` only with the verified-merged fact of a [self-finish](#self-finish-on-merge)). Cleanup of a manifest entry never uses `-D`.
  After Git deregisters the worktree, cleanup unlinks any Windows junctions left inside it without following them and removes empty directories.
  Folders on a different device from the original worktree are left untouched. If the folder remains, `worktree_remains`
  names what needs manual cleanup and says if the local branch was not deleted.

  When Git reports only `?? .pi/` for the task files and the disposable list covers `.pi/tasks/` but not `.pi/`,
  `.pi` must be a real folder containing only a real folder named `tasks`. Links and junctions in place of either folder,
  any sibling of `tasks` (even if ignored, empty or otherwise disposable), a read failure, or more than 20 000 entries
  in the task scan block cleanup. The scan does not follow links and refuses `.git` at any depth (also `.GIT` and other
  case variants on macOS and Windows, as in the scan of an untracked `.workflow/`). Cleanup deletes the whole `tasks`
  folder, including its ignored logs, but leaves `.pi/` itself for Git to remove. A new untracked, non-ignored file in `.pi/`
  makes Git refuse the removal; a file that appears only after the check and is ignored by Git can go with the worktree.
- Ignored settings: a top-level `.pi/settings.json` is allowed only if it is a regular file, not a link, no larger than
  64 KiB, and parses to the fresh `setup --develop` shape: only a `packages` key, with `".."` first and at most one override
  after it. The override must have exactly `source` (a string) and `extensions`, `skills`, `prompts`, `themes` (all empty
  lists). An identical hand-written file also qualifies; other settings, nested copies, and untracked or tracked settings
  keep their existing rules.
- Scratch: a directory inside `.workflow/scratch/` or `<state>/scratch/`, not a symlink, no live session inside.
  Removal uses `trash` when available, else removes exactly that path and nothing else.
- A failed precondition turns the entry into a handover with the reason (`worktree_dirty`, `ignored_files`,
  `not_merged`, `worktree_locked`, `stash_references_branch`, `in_use (session X)`, `in_use_by_caller` (sweep only),
  `symlink`, `outside_scratch`,
  `autoClean off`, ...).

## Commands

- `foreman close --dry-run`: the full report with `would remove:`; nothing is removed or written.
- `foreman close --take PATH` (on the parent): a child's handover becomes the parent's own manifest entry.
- `foreman close --drop PATH`: stop listing it; nothing is removed.
- Untaken child handovers are re-listed on every run and keep the parent's report open.
- `foreman close selfclean --ws <worktree> --branch <b> [--verified-merged <sha>] [--archive <dir>]`: the checks of a
  [self-finish](#self-finish-on-merge) as one JSON object (`ok`, `reason`, `archived`, `archivedBytes`, `leftOut`, `leftOutDisposable` and `leftOutDisposableMore` for disposable omissions, `archivedCwd`, `remoteBranch`; exit 0 ok, 3 refused; `--since <epoch s>` is the pi process start for the age rule of the main worktree's `.workflow/`; `--session-cwd <dir>` is a session cwd that is another worktree, snapshotted too).
  With `--wait-pid <pid> --exempt-workflow --out <file>` it is the detached removal. An adapter-internal command, not a model tool.
- `foreman worktree sweep [--cwd D] [--dry-run]`: removes every linked worktree of the repository that passes
  the same preconditions, listed in a manifest or not (`removed:`, `would remove:`, `skipped: <path> — <reason>`).
  A worktree outside `close.worktreeDir`, `.claude/worktrees` and `../worktrees/<repo>` also gets an `off-convention: <path>` line
  (information only). A branch with no commits beyond its base counts as merged, so a fresh empty worktree is swept.
  The worktree that contains `--cwd` (default: the current dir) is skipped with `in_use_by_caller`.
  Warning: sweep removes a freshly created worktree that has no commits beyond its base yet; use `--dry-run` first.
  A worktree on the default branch (`default_branch`) or on a `safety.git.protectedBranches` match (`protected_branch`)
  is skipped, also with `--dry-run`, and that branch is never deleted.

## The worktree root

`close.worktreeDir` (user or overlay config only) names the folder a repo's linked worktrees live in. One resolver
defines it for the TypeScript adapter and the Python scripts; `<repo>` is the basename of the main checkout, a trailing
`.git` dropped (a submodule resolves to its own checkout, not the superproject).

| Value | Resolves to |
| --- | --- |
| `../<repo>.worktrees` (default), `.claude/worktrees`, `../<repo>-wt` | relative to the main checkout |
| `/srv/build/<repo>` | absolute; each repo gets its own folder under `/srv/build` |
| `~/worktrees/<repo>` | `~` is your home directory |

An absolute or `~` value must contain `<repo>`. The root may sit on another filesystem than the repository, or behind a
symlink; both the spelled and the real path are recognised everywhere.

**Layout.** Besides the worktrees, the root holds `.foreman/scratch/<session>/<launch>`: the scratch dirs of child launches
(`$FOREMAN_SCRATCH`, see [ceremony](ceremony.md)), created with the first one. The root is made when missing (an existing
root keeps its mode); `.foreman`, `scratch` and the lanes are 0700 and never symlinks. The foreman's default reads and shell
writes do not reach `.foreman/scratch` through the owned root; a child writes only its own lane. A collision or a refused
value uses the default root for the scratch too; a root inside a git work tree, or any failure making the folders, makes the
session use the temp folder instead.

**Refusals.** A refused value falls back to the default layout; the session shows one notice and `/foreman doctor` prints a
`FAIL` line. The codes:

- `no_repo_placeholder`: an absolute or `~` value without `<repo>`.
- `root_blocks_protected`: the root, or the block glob made from it (`<repo>` becomes `*`, and `*` crosses `/`), would cover
  something children must keep reaching: the main checkout, your home directory, the agent dir, the pi-foreman package,
  the Pi install, the global npm root, the temp root or `/`. `~/<repo>` and `~/Documents/<repo>` are refused;
  `/srv/build/<repo>` and `~/<repo>.wt` pass.
- `root_inside_superproject`: a relative value for a submodule session would land inside the superproject's working tree; use
  an absolute root.
- `root_collision`: when a worktree is created, the root already holds a worktree of a different repository. This is a
  snapshot of what is there: two repos that start at the same moment on an empty shared root can both pass. The root is
  one owned folder, so it must stay single-repo; rename one checkout or use a relative value. Doctor runs the same scan.

The terminal `foreman session open --worktree` checks only the Python subset of these (main checkout, home, agent dir,
temp root, `/tmp`, `/`; it does not know the pi-foreman package root, the Pi install root or the global npm root). The
adapter checks all of them at session start, at a `--worktree` open (before Python runs) and in doctor. The global npm root
resolves in the background at session start; until it has answered (or failed) the root counts as unresolved: no custom
root is owned, and a `--worktree` open is refused with `root_unresolved` ("still resolving"; retry in a moment).

**Across filesystems.** `git worktree add` needs nothing special, and a worktree is removed with `git worktree remove`
(never the trash command, never `--force`). The trash command is used only for scratch dirs: if it fails (typically a
different mount) the removal is reported as `remove_failed` and the dir stays in place; when no trash command exists a
scratch dir is removed with `shutil.rmtree`, and the report then carries a note line for it (`notes`), not a
removed-path entry. `npm ci` runs only in a worktree pi-foreman creates and only when it holds a lockfile; a
`package.json` without one is skipped, and the open output says `install: skipped (package.json without a lockfile)`.

**Nested submodule trees.** An outside tool may build a monorepo worktree and nest submodule worktrees inside it
([sessions](sessions.md#nested-submodule-worktrees)). Cleanup removes only entries the manifest records. Inner entries go
first (the empty directory is recreated so the outer worktree shows no ` D <path>`), then the outer one; the pre-checks of
the whole group run before anything is removed, so one dirty inner checkout blocks the group and nothing is deleted. An
outer worktree that still contains a nested checkout pi-foreman did not create is handed over with
`contains nested checkouts not created by pi-foreman: <paths>; remove by hand`. Nothing is ever forced; if git refuses the
outer worktree its message is reported. A dry run lists `would remove <inner…> then <outer>` for a fully recorded group.
`foreman worktree sweep` skips any worktree that contains nested checkouts or is itself nested in another checkout.

## Sync

`foreman sync` and `/sync` run the same report and cleanup and show the block at the top of their output (at most
15 lines, JSON key `close`; the rest is in `close.json`). With `--dry-run` the block is the dry-run report. A
failure of the block is one line, never an exit code.

## Config

| Key | Default | Meaning |
| --- | --- | --- |
| `close.autoClean` | `true` | Remove manifest worktrees and scratch at close when the preconditions pass. A project or session may only set `false`; then every entry is a handover with reason `autoClean off`. |
| `close.worktreeDir` | `../<repo>.worktrees` | The worktree root: relative (to the main checkout), absolute or `~`, the latter two with `<repo>` (for example `/srv/build/<repo>`). Decides an owned read-write root. See [the worktree root](#the-worktree-root). User or overlay config only. |
| `close.childWaitMs` | `60000` | How long `/foreman close` waits for the session's own child sessions to close (see Child sessions). `0` sends and does not wait. User or overlay config only. |

## Known gaps

- Unread intercom messages are not reported (the adapter has no API for them).
- Recording skips bash chains it cannot parse, `~` paths and an unknown cwd; use `foreman close record` for those.
- Only manifest paths are cleaned at close; other worktrees need `foreman worktree sweep`.
