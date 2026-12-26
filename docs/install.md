# Install and configure

> Covers installing pi-foreman as a Pi package, `foreman setup`, what setup writes, the `foreman.json` provider map, config layers, updating and removing, developing from a checkout, Windows notes (a fresh Windows machine, step by step) and the Claude bridge login.
> Read it when you set up pi-foreman, change models, or after pulling a pin change.
> Run `/foreman setup --dry-run` first; a second run changes nothing and says "up to date". In this page `foreman setup` and `foreman config …` mean `/foreman setup` and `/foreman config …` in Pi, or `bin/foreman setup` and `bin/foreman config …` in a checkout; other commands name the form to type.

## Install

Setting up with an agent: give it the prompt in the README ([Let your agent do it](../README.md#let-your-agent-do-it)). The feature list for agents is [features.md](features.md).

First choose the published release marked [Latest](https://github.com/Shredi/pi-foreman/releases/latest), not the newest by date, and check its Pi requirements. Install the prerequisites, then Pi, replacing `<pi-version>` below with a version supported by that release:

```sh
# macOS
brew install node python@3.13 git
npm install -g @earendil-works/pi-coding-agent@<pi-version>
```

```sh
# Linux: Debian 13 or Ubuntu 25.04 and later (their python3 is 3.13)
sudo apt-get update && sudo apt-get install -y curl git python3
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs
sudo npm install -g @earendil-works/pi-coding-agent@<pi-version>
```

```powershell
# Windows (PowerShell)
winget install Git.Git
winget install OpenJS.NodeJS.LTS
winget install Python.Python.3.13
```

Open a new terminal, then:

```powershell
npm install -g @earendil-works/pi-coding-agent@<pi-version>
```

On another Linux distribution, install Node 22.19+, Python 3.13+ and git with its package manager, then the Pi line.

This checkout needs Node 22.19+, Pi 1.11 or a newer 1.x on `PATH` (a newer minor only warns) and Python 3.13+; check the selected release tag for its requirements. npm 11.9 to 11.12 cannot install pi-foreman (see [npm stops with EALLOWGIT](#npm-stops-with-eallowgit)); use npm 10, npm 11.8 or older, or npm 11.13 and later. CI tests the minimum, Node 22, on Linux, macOS and Windows, and Node 26 on Linux. pi-foreman is a [Pi package](https://pi.dev/docs/latest/packages):

```sh
pi install git:github.com/Shredi/pi-foreman@<tag>    # exact tag of GitHub's published Latest release; check its Pi requirements
pi install git:github.com/Shredi/pi-foreman            # unpinned: follows main; may include unreleased changes
pi install -l git:github.com/Shredi/pi-foreman         # project scope (.pi/settings.json); append @<tag> to pin; then /foreman setup --project
```

To install a stable release, use the exact tag of the published release marked [Latest](https://github.com/Shredi/pi-foreman/releases/latest); GitHub's Latest label excludes prereleases and drafts, and publication date alone does not determine the stable release. Check that release's Pi requirements before installing or switching: requirements can differ from main. Do not copy a fixed example tag from old instructions. A pinned tag, candidate tag or commit stays pinned when updated; `pi update` does not move it. Without `@<ref>`, the package follows `main` and may include unreleased changes. See [Updating and removing](#updating-and-removing).

Pi clones the repository to
`<agentDir>/git/github.com/Shredi/pi-foreman` (`<agentDir>` is `$PI_CODING_AGENT_DIR`, default `~/.pi/agent`) and runs
`npm install --omit=dev --legacy-peer-deps` there. That brings the bundled `pi-subagents`, `pi-intercom`, `pi-background-tasks` (the `bg_run` tool) and
`@juicesharp/rpiv-ask-user-question` (the `ask_user_question` tool with notes), pinned in `package.json` and `package-lock.json` and loaded through `node_modules` resource paths (the
meta-package pattern Pi's docs prescribe). The manifest is the `pi` key of `package.json`: Pi reads `extensions`,
`skills`, `prompts` and `themes`; `pi.subagents.agents` (the `agents/` folder) is read by pi-subagents. pi-foreman has no lifecycle scripts, and the `.npmrc` in the clone turns off those of its dependencies (see [What an install runs on your machine](safety.md#what-an-install-runs-on-your-machine)). Project packages
load only after the project is trusted; headless runs need `pi --approve` (`-a`).

**`pi-intercom` is a fork pin.** `package.json` and `packages.lock.json` pin it as
`git+https://github.com/Shredi/pi-intercom.git#<sha>` (the explicit https form, so `npm ci` needs no SSH key), the `sync-0.19.0` branch (it keeps its old name), which is upstream `pi-intercom` v0.20.0 (7e1fc99) plus six patches: a
`crossMachine.transport: "hc"` option that sends `name@machine` messages through `hc exec` instead of SSH, and an optional boolean `noWake` in the extension outbox request that delivers the message without starting a turn in an idle receiver (pi-foreman sends the merge notice and the `foreman:closed` ack that way; an older pin drops the field and the notices wake as before), a per-machine relay command `crossMachine.machines.<name>.remoteArgv` that a send uses before the single `crossMachine.remoteArgv` (an older pin ignores it), the calm-view hook: pi-intercom listens on `pi.events` channel `intercom:calm-view` `{on}` and folds intercom messages and send rows to one line while pi-foreman's calm view is on (an older pin ignores the event), a broker that keeps running when its output pipes close with the Pi that started it (upstream v0.20.0 covers only stderr), and the place of a helper session: in the Herdr app, `list` shows it at its parent's pane. Upstream has
no such transport yet. Renovate is switched off for it: it follows version numbers, not the commits of upstream. `/foreman update-check` asks GitHub about upstream instead
(see [What the source of a fork has](#what-the-source-of-a-fork-has)). To take an upstream update into this pin (work on pi-foreman itself; an installation gets it with the next pi-foreman update): rebase or port the fork's commits onto the new upstream main or tag in a new
branch, push it to the fork and run the fork's tests, then set the new commit in both files together (the two specs must be identical) and run `npm install`. pi-foreman
returns to the upstream `pi-intercom` at the first release that contains the transport: pin that version again in both
files and delete the `pi-intercom` rule in `renovate.json`.

Then run setup once:

```sh
/foreman setup --dry-run   # inside Pi: show the planned changes, write nothing
/foreman setup             # inside Pi: apply
bin/foreman setup          # from a checkout (or: node setup.mjs)
```

Setup removes a user-level `npm:` copy of any bundled package (also `@juicesharp/rpiv-ask-user-question`), so one copy
remains; a git or path install of the same package is not detected and would register the tool twice (known gap, remove
it by hand).

**Upgrading from the separate `pi-background-tasks` add-on.** The add-on now ships with pi-foreman, so a second copy would stop
Pi at start with a tool conflict. Run `foreman setup` from the pi-foreman clone (or `/foreman setup` in a Pi that still starts);
a plain run removes the user `npm:pi-background-tasks` entry (pinned or not) with `pi remove`. A project copy stays: run
`foreman setup --project` in that project, or `pi remove -l npm:pi-background-tasks`. Heads-ups:

- Pi stops at start while the separate copy is still listed, so run the setup command from a shell, not from inside Pi.
- A git or path install of the add-on is not detected: remove it by hand with `pi remove <source>`.
- A `PI_BG_FEATURES` line an earlier setup wrote into your shell profile stays where it is; it is harmless (pi-foreman only sets
  the variable when it is unset) and you may delete it.

Upgrading from a setup that installed `pi-subagents` or `pi-intercom` as top-level `npm:`
packages: Pi stops at start with a tool conflict until setup has removed them, so `/foreman setup` cannot run yet. Run
setup from the clone once: `node <agentDir>/git/github.com/Shredi/pi-foreman/setup.mjs`.

Flags: `--dry-run`, `--project` (project-local settings), `--overlay npm:<pkg>@<exact-version>` (organisation overlay;
ranges are refused, see [overlays](overlays.md)), `--no-intercom` (see below), `--develop` (see
[Developing](#developing)), `--remove`, `--agent-dir <dir>` (overrides `PI_CODING_AGENT_DIR` / `~/.pi/agent`),
`--profile <name>`, `--enable <id>[,<id>]`, `--disable <id>[,<id>]`, `--addon <id>`, `--no-addons`, `--skip-addon <id>[,<id>]`, `--no-env`, `--github-hosts <host>[,<host>]`, `--pick` and `--mods` (see
[Profiles, features and add-ons](#profiles-features-and-add-ons), and [herdr](herdr.md#herdr-app-and-herdr-core) for `--mods`).
If pi-foreman is not installed as a Pi package, setup stops and prints the `pi install` line above.
Setup checks `pi --version` for up to 90 s and tries once more after a timeout. If Pi still does not answer, setup says so (a first start after an install can be slow: run `pi --version` once, then rerun setup); the "Install Pi" hint is only for a Pi that cannot be run at all.

### npm stops with EALLOWGIT

The install fails with `EALLOWGIT` ("Fetching non-root packages of type "git" have been disabled"), naming `pi-intercom`. npm prints an `EBADENGINE` warning for pi-foreman just before it.

Cause: npm 11.9 to 11.12 has a bug. The `.npmrc` line `allow-git=root` should allow git dependencies that this package names itself, and the `pi-intercom` fork is such a dependency, but those npm versions refuse it anyway. npm 11.8 and older, and npm 11.13 and later (also npm 12), work.

Node releases that ship an affected npm: 24.14 to 24.15, 25.6.1 to 25.9 and 26.0. Node 24.16+ and 26.1+ ship npm 11.13.

Fix: update npm with `npm install -g npm@latest` (npm 11.13 or later), or use Node 24.16+ / 26.1+, then install again. In a checkout, `bin/foreman setup` checks the npm version before it runs `npm ci` and stops with this advice.

## Profiles, features and add-ons

Setup has a feature axis next to the model-map presets ([presets](presets.md)): three shipped **profiles**, per-feature
**toggles** declared in `config/features.json` (see [features](features.md)) and consent-only **add-ons** from
`config/addons.json`. The choice is written into the user `foreman.json` (`profile` plus the toggle leaves) and shown by
`/foreman doctor`.

### Flags

- `--profile <name>`: apply `orchestration`, `standard` or `full`. Applying a profile assigns every toggleable feature: the
  ones it names as given, every other one to its shipped state. So `full` followed by `standard` turns the relaxations back off.
- `--enable <id>[,<id>]` and `--disable <id>[,<id>]`: switch toggleable features after the profile; both are repeatable.
  On Windows repeat the flag instead of using a comma list, because `cmd` splits arguments on commas.
- `--addon <id>`: install exactly the named add-ons (repeatable), instead of the default set.
- `--no-addons`: install no add-on. `--skip-addon <id>[,<id>]`: install the default set minus these. Both are refused together with `--addon` (and each other).
- `--no-env`: do not write environment variables into your shell profile (see [Add-ons](#add-ons)); the resume block (below) is not written either.
- `--no-resume-hook`: write no [resume block](#the-resume-hook) and remove an existing one.
- `--github-hosts <host>[,<host>]`: the GitHub hosts the PR tracker covers (`tools.prGithubHosts`, see [GitHub hosts for PR tracking](#github-hosts-for-pr-tracking)); 1 to 20 host names, lowercased and deduplicated. Counts as a flag (the picker does not open); refused with `--remove`, `--preview` and `--pick`.
- `--pick`: open the picker again.
- `--mods`: refresh the installed herdr-app mods (`pi-foreman`, and the `pi-foreman-plan` stub) from this package and stop; nothing else runs and no config is written. Only the files that differ are copied (never the test files or the app's `cache/`); a mod that is not installed is left alone. It prints the changed files and the next step (save reloads a mod, or restart the app; then `herdr-app check` the folder). `--dry-run` lists the changes and writes nothing. Run it in a terminal, since a session cannot write user config. A normal `foreman setup` lists installed mods that differ and asks before it refreshes them (no answer, or no terminal, leaves them as they are and prints this command). See [herdr](herdr.md#herdr-app-and-herdr-core).
- `--preview [screen]`: draw one setup screen (`home`, `plan`, `updates`, `config`, `models`, `workfolders`, `apply`; default `home`) from built-in sample data. On a terminal it opens the full-screen view (`1`-`7` or Tab switch screens, arrows move, `q` quits; the footer shows other keys, but they are inactive); without a terminal it prints one 100x30 frame. It reads and writes nothing of yours, exits 2 for an unknown screen, and cannot be combined with any other flag. Needs Node 22.19+.

Setup exits 2 and prints the valid ids or the rule for: an unknown profile, feature or add-on id; a feature that is not
toggleable (the message names the doc link and the enable snippet); the same id in `--enable` and `--disable`; `--remove`
combined with any of `--profile/--enable/--disable/--addon/--github-hosts/--pick`; and `--pick` when a picker precondition fails. `--pick`
needs every picker precondition below except "no profile recorded"; the message names the one that failed.

### The picker

The picker is an arrow-key menu (select, checkbox and confirm prompts from `@inquirer/prompts`, a runtime dependency pinned in
`package.json`). `setup.mjs` loads it with a dynamic `import()` only when the picker opens, so flag-driven and non-interactive
runs need no `node_modules`. Without a real terminal, `PI_FOREMAN_PICKER=force` uses a plain numbered readline menu
(`node:readline`) that asks the same questions and prints the same summary; so does a run where the import fails, after one
note line telling you to run `npm ci` (checkout) or reinstall the package. It opens only when stdin and stdout are terminals, `CI` is unset,
none of `--profile/--enable/--disable/--addon` is given, and either no profile is recorded yet or `--pick` is given.
`PI_FOREMAN_PICKER=force` overrides the terminal and `CI` tests and `PI_FOREMAN_PICKER=off` disables the picker; both are a
test and automation aid. `/foreman setup` inside Pi runs setup with piped output and sets `PI_FOREMAN_PICKER=off` for it, so
it stays flag-driven. A run that never prompts and has no recorded profile prints one hint naming `--pick` and `--profile`.

Steps: (1) pick a profile, with its summary and off-list; the recorded or `standard` one is preselected and Enter keeps it;
(2) "Adjust features?" (default no): per area, one checkbox list each (space flips; the readline menu flips by number), safety relaxations in a last group with a warning;
(3) add-ons not yet installed: purpose, exact spec, clash notes, `Y/n` (default yes); (4) summary with the `foreman.json` diff,
the planned `pi install` lines and the equivalent flag line, then `y/N`; (5) after "yes", the GitHub hosts step below. Ctrl-C, end of input or "no" prints "nothing
written" and exits 0.

### GitHub hosts for PR tracking

The PR tracker (`pr_follow`, `pr_watch`, `foreman prs poll` (checkout: `bin/foreman prs poll`), the open-PR search) covers the hosts of `tools.prGithubHosts` and has no built-in default; unset, those tools do nothing and say `no GitHub hosts configured: run \`foreman setup\` (tools.prGithubHosts)`, while `pr_create`, `pr_status`, `pr_checks` and `pr_comments` keep working. Setup asks for the list after the picker's "Apply?" yes. It is prefilled with the merged list when that is valid, else `github.com`. The arrow-key picker shows a checkbox of the prefill (uncheck removes an entry) and an "add host (empty to finish)" input that repeats until you stop; it will not finish with no host. The readline menu asks one line, `GitHub hosts (comma-separated) [<prefill>]`: Enter or end of input keeps the prefill, an invalid answer asks again, Ctrl-C writes nothing. A host is a name with an optional `:port`; at most 20.

Without a terminal use `--github-hosts a,b` (an invalid value exits 2). What gets written to the user `foreman.json`: your answer when it differs from the merged value; `["github.com"]` on a fresh install (no `foreman.json`) when no layer sets the key; otherwise nothing. A list an overlay sets is never copied into your file, and a value you already have (any letter case) is not rewritten. A run without flags on an existing file leaves it alone and prints a hint naming `--github-hosts` or `--pick` when the key is unset or invalid. When the written list differs from what the summary showed, setup prints `GitHub hosts: <list> (equivalent: foreman setup ... --github-hosts <list>)`.

### Write order

The `foreman.json` step runs before `generate-subagents` and the permission render, so a real run produces generated files
that reflect the new config. On `--dry-run` nothing is written, so those diffs reflect the file on disk, one run behind the
shown `foreman.json` diff. Steps: create the template if the file is absent, plan the changes, show the diff, validate the
candidate. Validation blocks only on an error the current file does not already have (error strings compare exactly);
safety-path findings are warnings and never block. A new error prints, nothing is written, setup exits 1. Otherwise setup
backs up `foreman.json.bak-<timestamp>` (the `YYYYMMDD-HHMMSSmmm` form of setup; `apply-preset` uses a date form), writes a
file beside it and renames. Profile and toggle leaves win over hand-set values; no user key is removed; a re-run with
nothing to change says "up to date".

Risks: `foreman.json` is written before the add-on installs and the settings write. If a later step fails, the new profile
stays and the backup exists. The recorded profile is the merged user-plus-overlay value; a project or session `profile` is dropped
with a warning. A recorded name that no longer exists warns, skips the picker and names `--profile` as the fix.

### The profiles

| Profile | Off | On |
|---|---|---|
| `orchestration` | `pr-ops`, `herdr`, `footer-ui`, `idle-cache`, `idle-downshift`, `retro`, `trace` | the rest in their shipped state |
| `standard` | none | every toggleable feature in its shipped state (the package defaults) |
| `full` | none | every toggleable feature, safety relaxations included |

`full` prints `WARN safety relaxations on: <ids>`. The relaxations are `git-tools`, `workflow-scripts`
and `remote-intercom`: the project layer may not switch them on. Safety rules (permissions, git, ops, ceremony gates, bridge) are never
toggleable. `idle-cache` has no fixed default (cache policy decides per provider): its shipped state is declared `on`, and
explicit `true` matches the policy for a built-in provider and turns the keep-alive on for any other provider with a TTL. A legacy per-request plan switches the keep-alive off with `keepalive.enabled: false`.

### Add-ons

`config/addons.json` lists exact-pinned Pi packages, all marked `default`. A plain `/foreman setup` installs every default add-on
that is not installed yet: `pi install npm:<package>@<version>` (`-l` with `--project`), recorded under `managed.addons`.
Interactively the picker asks per add-on with yes preselected; non-interactive runs install and say so. Opt out with
`--no-addons`, `--skip-addon <id>` or by answering no. If the package is already installed in either settings file at any
version, setup says "already installed" and runs nothing, because a second copy stops Pi at start. The ids offered so far are
recorded in `managed.addonsOffered`: an add-on added to the list in a later release is offered once on the next run, and one you
declined (answered no, `--skip-addon`, `--no-addons`) is not offered again; offer it again with `--addon <id>`.

`pi-background-tasks` is not in this list: it ships with pi-foreman. `--addon background-tasks` and `--skip-addon background-tasks`
are accepted and print "background-tasks ships with pi-foreman; nothing to install or skip".

When an add-on needs an environment variable (`env` in `addons.json`; none does today), setup writes it persistently: into a marked block
(`# >>> pi-foreman env >>>` ... `# <<< pi-foreman env <<<`) in `~/.zshrc` (zsh), `~/.bash_profile` (bash on macOS) or `~/.bashrc`
(bash elsewhere), `~/.config/fish/conf.d/pi-foreman.fish` (fish) or `~/.profile`, and with `setx` on Windows. It is idempotent: an unchanged block
is not rewritten. `--no-env` skips it; with a custom `--agent-dir` setup leaves your profile
alone unless `PI_FOREMAN_HOME` is set. Open a new shell for it to take effect.

When the Node test runner starts setup (`NODE_TEST_CONTEXT` is set), setup refuses to write or remove the real startup files, PowerShell profile folders, agent dir and herdr-app home, says why and exits 2; `PI_FOREMAN_ALLOW_REAL_HOME=1` allows it. With `--dry-run` it prints `real-home guard: would refuse <path>`. A person who runs setup by hand never sees this.

- `polish` (`pi-polish`): compact tool output; registers renderers only. It ships a second extension (`chrome`) you may filter.
- `quiver` (`pi-quiver`): `fetch` and `doc_to_md` tools. Session naming, header, fast mode and the stall watchdog are opt-in in its own
  settings and stay off. No name clash with pi-foreman.
- `memory` (`pi-memory`): persistent memory tools (`memory_write`, `memory_read`, ..., `scratchpad`). It injects its memory files into
  every turn and makes one extra model call at shutdown unless `PI_MEMORY_EXIT_SUMMARY=0`. `memory_search` needs the `qmd`
  command: with the add-on, setup always installs the pinned `@tobilu/qmd` (`config/addons.json`, `companions`) globally with
  `npm install -g <pin> --ignore-scripts` (install scripts off, like the add-ons, on every platform), unless `qmd` is already on PATH;
  it also does this on a later run when the add-on is installed and `qmd` is missing. `--dry-run` prints the `would run: npm install -g` line.
  If the install fails, setup prints a warning and goes on (the other memory tools work, only `memory_search` is missing), and
  `/foreman doctor` prints a WARN line telling you to run setup again.

`--remove` lists installed add-ons as `add-ons installed: <id> (<source>); kept, remove with: pi remove <source>` and runs
nothing for them.

### The resume hook

Setup also writes a second marked block, `# >>> pi-foreman resume >>>` ... `# <<< pi-foreman resume <<<` (nothing is written in a dry run or with `--no-env`). With a custom agent dir (`--agent-dir` or `PI_CODING_AGENT_DIR`, not `~/.pi/agent`) the block carries that dir as the
fallback of its note lookup (a `PI_CODING_AGENT_DIR` set in the shell still wins) and gives it to the restarted Pi for that one call, without exporting it. It restarts a Pi session in its pane after a crash
(see [herdr](herdr.md#crash-restart)). `foreman pane-resume` only decides and shows the countdown; it hands the shell one ready command line (`--emit-fd 3`, exit code 76) and the shell runs it as its own job, so the restarted Pi is the program in front of the terminal and the sidebar shows it like a session started by hand. In bash the line runs from `PROMPT_COMMAND` (`history -s`, then `eval`); in zsh a `zle-line-init` widget puts it on the command line and accepts it (zsh before 5.3, which has no `add-zle-hook-widget`, leaves it on the command line for you to accept with Enter; without a line editor or with `TERM=dumb` it runs directly; a line no widget took is printed at the next prompt); the fish block is unchanged: it calls `foreman pane-resume --shell-pid <pid>` as before, which starts Pi as a child of the shell, so under fish Pi stays hidden in the sidebar (fish limit). A key that cannot be passed safely (an odd name or a control character in an env value) makes the command start Pi itself instead, as before; that Pi stays hidden in the sidebar. **Run `foreman setup` again after an update to get this block**: a block written by an older version keeps the old start (the restart works, but Pi stays hidden in the sidebar). The fish, PowerShell and Git Bash blocks did not change. At a prompt with no pane note the block runs only file tests; a note is checked once per change (a marker file `pi-foreman-resume.<pid>` in `$XDG_RUNTIME_DIR` when set, else `$TMPDIR`, records the check; a missing marker means check again). The block removes its marker when the check should repeat at the next prompt: Pi is still ending after a signal, or `hc get` failed or another resume holds the lock (exit code 75; after three in a row in the same shell it exits 0 and the note waits for a new shell), or `node` was not found yet (exit code 127, for example a lazy-loaded nvm). Files by `$SHELL`: zsh `~/.zshrc`; bash `~/.bashrc` and, when it exists, the first of `~/.bash_profile`,
`~/.bash_login`, `~/.profile`; fish `~/.config/fish/conf.d/pi-foreman-resume.fish`. The block calls this checkout's `bin/foreman` by its absolute path, so
re-run `foreman setup` after the package moved (an nvm switch that moves the global npm root, a `pi update` into a new folder). Run setup on a remote machine too
if sessions there should come back. `--no-resume-hook` writes no block and removes an existing one; `foreman setup --remove` removes it too. With `--no-env`
setup prints one line instead; to add it by hand, copy the block from `~/.zshrc` of a machine where setup wrote it, or write
(bash; replace `<foreman>` with the absolute path of `bin/foreman`):

```sh
if [ -n "${BASH_VERSION:-}" ]; then
  __pi_foreman_resume() {
    __pi_foreman_rc=$?
    [ -n "${HC_TERMINAL_ID:-}" ] || return "$__pi_foreman_rc"
    [ -t 0 ] || return "$__pi_foreman_rc"
    __pi_foreman_note="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/pi-foreman/state/panes/$HC_TERMINAL_ID.json"
    [ -f "$__pi_foreman_note" ] || return "$__pi_foreman_rc"
    __pi_foreman_mark="${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}/pi-foreman-resume.$$"
    if [ -n "${__pi_foreman_resume_seen:-}" ] && [ -e "$__pi_foreman_mark" ] && ! [ "$__pi_foreman_note" -nt "$__pi_foreman_mark" ]; then return "$__pi_foreman_rc"; fi
    [ -x '<foreman>' ] || return "$__pi_foreman_rc"
    __pi_foreman_resume_seen=1
    : >| "$__pi_foreman_mark" 2>/dev/null
    { __pi_foreman_line="$('<foreman>' pane-resume --shell-pid "$$" --emit-fd 3 3>&1 1>&4 4>&-)"; __pi_foreman_st=$?; } 4>&1
    case "${__pi_foreman_st:-}" in
      75|127) rm -f "$__pi_foreman_mark" ;;
      76)
        if [ -n "${__pi_foreman_line:-}" ]; then
          history -s -- "$__pi_foreman_line"
          eval "$__pi_foreman_line"
        fi ;;
    esac
    return "$__pi_foreman_rc"
  }
  case "${PROMPT_COMMAND:-}" in
    *__pi_foreman_resume*) ;;
    *) PROMPT_COMMAND="__pi_foreman_resume${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;;
  esac
fi
```

On Windows `$SHELL` is ignored and setup writes the block of each shell that can run it, one line per file: the current-user profile of PowerShell 7
(`Documents\PowerShell\Microsoft.PowerShell_profile.ps1`, when `pwsh` is installed) and of Windows PowerShell 5.1 (`Documents\WindowsPowerShell\Microsoft.PowerShell_profile.ps1`),
and Git Bash (`~/.bashrc` and the first existing of `~/.bash_profile`, `~/.bash_login`, `~/.profile`; the Git Bash block passes the Windows pid from `/proc/$$/winpid`).
The terminal app restores a pane with its configured `shell`, so only the block of that shell fires ([herdr](herdr.md#crash-restart)). The PowerShell block is appended at the end of the file, wraps the
`prompt` function that exists at that point and starts `node` itself (Node 22.6 or newer), not `bin/foreman`; `foreman pane-resume` also runs from PowerShell and `cmd` by hand. Encodings: a new profile is UTF-8 with a byte order mark; a file with a UTF-8 or
UTF-16LE mark keeps it; a UTF-16BE file is skipped with a line; a file without a mark is read and written byte for byte, so ANSI characters survive a write, a re-run and a removal. A block with
non-ASCII characters (a user name in a path) goes into a file without a mark only for PowerShell 7 and only when the file is valid UTF-8; for 5.1 setup prints a line and you add the block by hand. Setup reads the execution policy and, under
`Restricted` or `AllSigned` (or none set), creates no new profile for that edition: it prints that the profile was not written and the `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` command, then you run setup again. A profile that already exists still gets the block, with a line that it does not load. Setup never changes the policy. A prompt theme or `prompt` set after the block replaces the hook. To add it
to a PowerShell profile by hand (replace `<cli>` with the absolute path of `extensions/core-adapter/paneresume-cli.ts`):

```powershell
function __PiForemanResumeCheck {
  if (-not $env:HC_TERMINAL_ID) { return }
  $dir = if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR } else { Join-Path $HOME '.pi\agent' }
  $note = Join-Path $dir ('pi-foreman\state\panes\' + $env:HC_TERMINAL_ID + '.json')
  if (-not (Test-Path -LiteralPath $note -PathType Leaf)) { return }
  $mark = Join-Path $env:TEMP ('pi-foreman-resume.' + $PID)
  if ((Get-Variable -Name __PiForemanResumeSeen -Scope Global -ValueOnly -ErrorAction Ignore) -and (Test-Path -LiteralPath $mark) -and -not ((Get-Item -LiteralPath $note).LastWriteTimeUtc -gt (Get-Item -LiteralPath $mark).LastWriteTimeUtc)) { return }
  $cli = '<cli>'
  if (-not (Test-Path -LiteralPath $cli -PathType Leaf)) { return }
  $global:__PiForemanResumeSeen = $true
  try { [IO.File]::WriteAllText($mark, '') } catch { }
  $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $node) { Remove-Item -LiteralPath $mark -Force -ErrorAction SilentlyContinue; return }
  $ver = $null
  try { $ver = [version]((& $node.Source --version) -replace '^v', '') } catch { }
  if (-not $ver -or $ver -lt [version]'22.6') { return }
  $p = Start-Process -NoNewWindow -PassThru -FilePath $node.Source -ArgumentList ('--no-warnings --experimental-strip-types "' + $cli + '" --shell-pid ' + $PID)
  $null = $p.Handle
  $p.WaitForExit()
  if ($p.ExitCode -eq 75) { Remove-Item -LiteralPath $mark -Force -ErrorAction SilentlyContinue }
}
function __PiForemanResume {
  if ([Console]::IsInputRedirected) { return }
  __PiForemanResumeCheck
}
if (-not (Get-Variable -Name __PiForemanResumeWrapped -Scope Global -ValueOnly -ErrorAction Ignore)) {
  $global:__PiForemanResumeWrapped = $true
  $__fn = Get-Command prompt -CommandType Function -ErrorAction SilentlyContinue | Select-Object -First 1
  $global:__PiForemanOriginalPrompt = if ($__fn) { $__fn.ScriptBlock } else { $null }
  function prompt {
    $__ok = $?
    $__rc = Get-Variable -Name LASTEXITCODE -Scope Global -ValueOnly -ErrorAction Ignore
    $__orig = Get-Variable -Name __PiForemanOriginalPrompt -Scope Global -ValueOnly -ErrorAction Ignore
    try { $null = __PiForemanResume } catch { }
    $global:LASTEXITCODE = $__rc
    if (-not $__ok) { Write-Error '-' -ErrorAction Ignore }
    if ($__orig) { & $__orig } else { 'PS ' + $executionContext.SessionState.Path.CurrentLocation + ('>' * ($nestedPromptLevel + 1)) + ' ' }
  }
}
```

To remove it by hand, delete the lines between the two markers.

### foreman features

These run in a terminal. `foreman` is not on `PATH` after a package install: use `<agentDir>/git/github.com/Shredi/pi-foreman/bin/foreman` (`bin\foreman.cmd` on Windows) for `foreman` below, or `bin/foreman` in a checkout. `--pick` and `--mods` need a terminal too: `node <agentDir>/git/github.com/Shredi/pi-foreman/setup.mjs --pick` (Pi always runs setup with the picker off).

- `foreman features list [--json]`: id, area, state (`on`, `off`, `auto`, `configured`, `n/a`), the recorded profile's
  expectation and a `*` on a deviation. It reads the user-plus-overlay merge, without the project layer.
- `foreman features addons [--json]`: the registry with the installed state from both settings files.
- `foreman features profile <name>`, `enable <id..>`, `disable <id..>` (plus `--dry-run`): these run the whole setup with the
  matching flags (Pi must be on `PATH`; in a checkout it may run `npm ci`), so there is one write path.

### Doctor lines

`/foreman doctor` prints `INFO profile: <name>` (or `none (run foreman setup --pick or --profile <name>)`, or `WARN profile
<name> unknown (valid: ...)`), `INFO profile deviations: <id> is <state>, profile says <state>; ...` (or `none`), and `WARN
safety relaxations on: <ids>` whenever a relaxation is on, with or without a profile.

With `crossMachine.transport: "hc"` it also starts the pi-intercom relay on each connected `hc machine ls` machine and prints `OK intercom relay on <machine>` or `FAIL intercom relay on <machine>: <detail>; set crossMachine.machines.<machine>.remoteArgv ...` (the per-machine entry is checked first, then `crossMachine.remoteArgv`) ([Intercom between machines](sessions.md#intercom-between-machines)).

The shell form `foreman doctor` prints the same lines (see [Checks inside Pi](#checks-inside-pi)).

### Intercom between machines

`foreman setup --intercom-hc [--machine-name <name>] [--remote-argv-word <word>]... [--peer <name>]` also writes `<agent dir>/intercom/relay.mjs` and `relay-argv.json` (the command that starts the pi-intercom relay on this machine), prints it as `Other machines reach this machine with: "remoteArgv": [...]`, and sets `crossMachine.remoteArgv` to it when none is set (right for peers with the same OS and install paths; `--remote-argv-word` replaces it; with `--peer <name>` the words go to `crossMachine.machines.<name>.remoteArgv` instead, the entry for that one machine). `foreman machine setup <name>` sets both sides' entries, so mixed-OS peers need no hand-set value. Settings per side, examples for Linux with Windows and macOS with Linux, and the test commands: [sessions](sessions.md#intercom-between-machines).

## What setup writes

Setup does not install pi-foreman or the bundled packages: the package brings them. It migrates a setup from before
the package install: leftover top-level `npm:` entries of the bundled packages in `settings.json` are removed with
`pi remove`, because a second copy registers the same tools and Pi stops with a fatal tool conflict. It no longer writes any
permission config: the tool gate decides from the shipped policy and your own policy file (see
[permissions](permissions.md)). If your `foreman.json` still has keys of the removed permission package
(`safety.permissions.*`, `review.headless`, `review.childDefer`, `review.fallback`, `providers.<p>.review.*`), setup maps them to
`gate.*` keys, prints one line per key, backs up your config and the package's rendered config under
`<agent dir>/pi-foreman/state/migration/`, and removes the rendered file. It never edits the package entry in
`settings.json`: run `node scripts/foreman_migrate_gate.mjs settings --dry-run`, then `node scripts/foreman_migrate_gate.mjs settings`
yourself (the doctor prints a `FAIL` line until you do). The way back is the previous pi-foreman release plus those
backups ([migration](permissions.md#from-the-permission-package)). Setup writes the generated `subagents` block into `settings.json` (backup
`settings.json.bak-<timestamp>` first), and creates `<agent dir>/foreman.json` only if absent. It also writes `control.notifyChannels: ["event"]` and, only when unset, `control.activeNoticeAfterMs: 600000` (the open-tool watchdog of pi-subagents, 10 minutes instead of 4; a value you set stays; `--remove` deletes only a 600000) into `<agent dir>/extensions/subagent/config.json`. Unless
`--no-intercom`, it writes `<agent dir>/intercom/config.json`
(`{"inboundTrigger":"always","busyDelivery":"human-first"}`) only if absent; an existing file that sets
`brokerCommand`, `brokerArgs` or `crossMachine` gets a warning. `--intercom-hc` (off by default) sets
`crossMachine.transport` to `"hc"` in that file, so a `name@machine` send travels over hc instead of SSH, and with
`--machine-name <name>` also `crossMachine.machineName`; it creates the file or merges the keys into an existing one, keeps
every other key and never touches `allowRemote`; it also writes the relay launcher files and a missing `crossMachine.remoteArgv` (see [Intercom between machines](#intercom-between-machines)). `--no-intercom` is a package filter: it adds
`!node_modules/pi-intercom/**` to the pi-foreman package entry and writes no intercom config (delete those filter
lines from `settings.json` to undo). When the Claude bridge is in use, setup prints a login hint (see
[below](#claude-bridge-log-in-once)).

### Your own model map

Map each provider you use to models in `foreman.json`:

```json
{
  "version": 1,
  "providers": {
    "my-provider": {
      "roles": {
        "foreman": { "model": "my-provider/big-model", "thinking": "high" },
        "explorer": { "model": "my-provider/small-model" },
        "builder": { "model": "my-provider/mid-model", "thinking": "medium" },
        "reviewer": { "model": ["my-provider/mid-model", "my-provider/other-model"] }
      }
    }
  }
}
```

Save it as `foreman.json` in Pi's agent folder (`~/.pi/agent`, `%USERPROFILE%\.pi\agent` on Windows, or the folder in `PI_CODING_AGENT_DIR`), with your own provider and model ids instead of the placeholders. For a built-in provider, log in first: type `/login` in Pi to connect a subscription or API key.

A role is a job with its own model: the foreman is the session you talk to, the explorer reads and searches, the builder makes one scoped change, the reviewer checks it. Give the foreman your strongest model and the helpers cheaper ones. When you start a session, the foreman switches to its mapped model (and `thinking` level, if you set one), unless you started Pi with `--model` or picked a model yourself. Set the reviewer model to an ordered list to avoid the live foreman and last completed builder where possible. Check the file with:

```
/foreman config validate
```

Setup must run again after a map change. Setup is what writes the mapped models and Pi's compaction points into Pi's settings, so run `/foreman setup` again.

Or apply a shipped preset: `/foreman config apply-preset <name> [--foreman <model id>] [--dry-run]` merges
`config/presets/<name>.json` into that file (preset values win, every other key is kept), validates the result
before writing, backs the old file up as `foreman.json.bak-YYYYMMDD` (`-HHMMSS` appended when that name exists)
and prints the merged JSON with `--dry-run` instead of writing. `--foreman` sets the foreman's model for the
preset's providers. An unknown name lists the presets and exits 2. `/foreman config validate` checks the result. Inside Pi these two forms take only those arguments (the agent dir is the session's); after a real apply they print "run /foreman setup to apply the models". In a checkout `bin/foreman config …` takes every flag of `scripts/foreman_config.py`.

While no `providers.<p>.roles.<id>.model` and no `providers.<p>.review.model` is set, children run on Pi's
default model, and each interactive top-level session start shows one notice naming the presets and this
command. It never appears in rpc, print or child sessions. The top-level key `quiet` (boolean, default `false`)
set to `true` hides it.

Then re-run `/foreman setup` to regenerate the block, and run `/foreman doctor` in Pi. Tests:
`node --test "tests/installer/*.test.mjs"`.

### Pi's built-in `tool-search`

pi-foreman registers its own `tool_search` (deferred tools and skills), which replaces Pi's built-in `tool-search` extension. Without
help Pi prints `built-in extension tool-search was not loaded` at every start. `/foreman setup` adds `-builtin:tool-search` to the
`extensions` list of the target `settings.json` (what `pi config` writes when you disable it under Built-in extensions) so the
replacement is silent. An existing `builtin:tool-search` entry of any kind (`+`, `-`, `!`) is left alone, and `--remove` keeps the entry.

### What setup writes for compaction

Pi decides when to compact; pi-foreman only sets the point. Setup derives one point per model and writes it as
`compaction.modelOverrides["<provider>/<id>"].reserveTokens` into the same `settings.json` as the `subagents` block
(global, `--project` or `--develop` file; same diff, `.bak-<timestamp>` backup and `--dry-run`). The point is the
smallest of: the context window minus the reserve Pi already uses for that model (per-model override, then your
`reserveTokens`, then 16384), 20000 tokens below the model's lowest price tier (`cost.tiers[].inputTokensAbove`), and
`compaction.maxTokens` from `foreman.json` (default 200000; a project value counts only with `--project`). The reserve is
the window minus that point. Setup writes an override only when it makes Pi compact earlier than it does now, and never
below `keepRecentTokens` + 20000 (such a model gets a warning naming it). It never touches `compaction.enabled`,
`reserveTokens`, `keepRecentTokens` or other fields of an override.

The window is the one Pi lists for the model after your `models.json` overrides: a `providers.<p>.models` entry or a
`modelOverrides.<id>.contextWindow` beats the catalog value, so a model you list at 200K with a 1M catalog window gets a reserve
below 200K. Setup never writes a reserve at or above that window (it warns and keeps what is there), and the compaction point is
never negative. `/foreman doctor` reports a configured reserve (a per-model override, or your global `reserveTokens` for the
current model) at or above the window Pi lists for that model as a `FAIL` line, not a warning; it names the model, the reserve
and the window, and the fix. A reserve at or above the window makes Pi compact after almost every message, so the check fails,
and `foreman doctor` exits 1. Rerun `/foreman setup` to derive a reserve below the window, or lower the reserve.

Models covered:

- the role map, every rung (`model`, `strong.model`, `idle.model`), `providers.<p>.review.model` and every reviewer list entry (thinking suffixes dropped);
- Pi's default model, `defaultProvider` + `defaultModel` joined as `<provider>/<model>` (with `--project` the project value wins per field);
- models of your providers that match a `providers.<p>.ranks` glob: in Pi's registry, or in Pi's live model list for a provider without a registry file;
- models an overlay declares under `providers.<p>.models` ([overlays](overlays.md#models-pi-does-not-list)).

Where a model's data comes from, first hit wins:

1. `providers.<p>.models.<id>` (window and tiers as declared).
2. Pi's registry file for the provider (`<p>.json`). A registry provider that lacks the id is skipped: `no model data; declare providers.<p>.models.<id>`.
3. A provider with no registry file, such as `claude-bridge` (an extension registers it at runtime), has a base: `providers.<p>.modelDataFrom` (user or overlay config only), else the built-in `claude-bridge` -> `anthropic`. Price tiers come from the base's registry entry; the context window comes from Pi's live list (`pi --list-models`), because the bridge registers 1M only for models it has measured and 200K for the rest. Borrowing the base's window would write a reserve far too large for a 200K runtime window.
4. No registry file and no base: the live window with no price tiers (the line says `(no price tiers known)`; setup writes only when that compacts earlier than Pi does now).

Setup runs `pi --list-models` at most once, only when a covered or recorded key needs it, also in `--dry-run` (Pi itself may migrate or refresh its own files when it runs). A one-decimal `262.1K` in the list is read as its upper bound (at most 100 tokens off, in the earlier-compacting direction); a one-decimal `N.NM` that does not match the base's window is skipped.

Skip lines and the fix:

- `no model data; declare providers.<p>.models.<id>` (with `or providers.<p>.modelDataFrom` for a provider without a registry file): declare the model's window and tiers, or point `modelDataFrom` at a provider that has the id.
- `Pi's model list unavailable` (one warning names the reason; recorded entries stay and are not removed): `pi --list-models` failed, timed out, or printed no list because nothing is logged in. Log in and re-run setup.
- `not in Pi's model list (provider not logged in, its extension not loaded, or the project untrusted)`: log in to the provider first and re-run setup after a plan change, since the bridge's windows depend on the credential. An untrusted project does not load project-local extensions.
- `window <N.NM> is not exact; declare providers.<p>.models.<id>`: declare the window.

Recorded entries of a provider without a registry file stay while the list is unavailable or has no row for the provider (`kept (...)`). Every covered or recorded model gets exactly one line.

Haiku: `anthropic/claude-haiku-5-5` (window 1M, first tier above 100000) gets point 80000 (reserve 920000); `claude-bridge/claude-haiku-5-5` at its live 200K window with the same tier also gets point 80000 (reserve 120000). The other Claude models have their first tier at 220000 or higher, so the 200000 cap wins.

Ownership: the values written are recorded per settings file in `<agent dir>/pi-foreman/managed.json`
(`compactionDerived`). A `reserveTokens` equal to the recorded value is ours and is updated or removed when the model
is no longer covered; any other value is yours and stays (`kept: user value`). `/foreman setup --remove` deletes only the
entries still equal to their recorded value, then the record. `/foreman doctor` reports a derived entry that drifted, in the global and the project settings file.

The model registry is read from the npm-global Pi package, found by path (no network): `PI_FOREMAN_PI_AI_DATA` (the
`pi-ai/dist/providers/data` folder), the folder of `PI_FOREMAN_PI_BIN`, every `pi` on `PATH` that resolves into
`@earendil-works/pi-coding-agent`, then `npm root -g` (the same lookup serves `/foreman doctor`, which prints an INFO line when nothing is found). That package can differ in version from the `pi` that runs. Only
`chat:` entries count; `classifier:`, `image:` and other prefixes are skipped. If the folder is not found or unreadable,
setup prints one warning and writes no registry-derived override. On Windows, `npm root -g` is not used when `npm.cmd`
is missing; set `PI_FOREMAN_PI_BIN` to Pi's `cli.js`. See [cache](cache.md) for where compaction fires.

Roles, ladders and the opt-in presets for the model map are in [roles](roles.md).

## Config layers

Config merges plain last-wins in the order: package defaults (`config/foreman.defaults.json`) -> organisation
overlay (`pi.foreman.config` of the overlay package) -> your user file (`<agent dir>/foreman.json`, honours
`PI_CODING_AGENT_DIR`) -> the repository's `.pi/foreman.json` (read only after Pi project trust is resolved) ->
session (launch flags, or `bin/foreman config ... --session-json '<json>'` in a checkout; not persisted). Maps deep-merge, leaves are last-wins.

**Tighten-only rule.** A project file (and the session) may only make `safety.*` and several ceremony keys
stricter: permissive booleans can only become stricter, lists can only gain entries, nothing is removed. A cloned
repository therefore cannot loosen your guards. Each key's direction is listed in the tables in
[ceremony](ceremony.md) and [safety](safety.md). A JSON Schema ships as `config/foreman.schema.json`; unknown keys
warn (see [Leftover keys](#leftover-keys)), an invalid safety key fails closed to the package values. Rationale: `design/architecture.md`
[section 3](../design/architecture.md#3-config-schema).

### Leftover keys

A key that pi-foreman does not know, such as a setting an update removed or a typo, has no effect and never stops the start. Where you see it:

| File | What you see |
|---|---|
| your user `foreman.json`, an overlay | A warning at each start: `unknown key <path>`. When the whole group is unknown, the line names the group. |
| a project `foreman.json`, the session layer | The same warning. For `gate.*`, `safety.*` and `providers.<p>.cache.byModel` it says `ignored` instead, and an empty group under `safety` gives no warning, because it holds no setting. |
| a `permissions.json` file | No warning at the start. `/foreman doctor` prints `INFO permissions: <file> <key>: unknown entry, ignored`, where `<file>` is `user`, `project` or `tracked`. |

Delete the key and the message stops. The after-update step of a release lists the keys that release removed.

### Worktree root

Round worktrees go to `../<repo>.worktrees` by default. To keep them elsewhere, for example on another disk, set an absolute
root in your user file (`<agent dir>/foreman.json`) or an overlay; it must contain `<repo>`:

```json
{ "close": { "worktreeDir": "/srv/build/<repo>" } }
```

Each repo then gets `/srv/build/<repo>/<label>`. Relative values (`../<repo>-wt`) and `~` values (`~/worktrees/<repo>`) work too.
A project file cannot set it. A value that would cover protected folders (`~/<repo>`) or a root that already holds another
repo's worktrees is refused and the default layout is used; `/foreman doctor` shows the effective root and any refusal.
Details: [close](close.md#the-worktree-root).

## Updating and removing

```sh
pi update git:github.com/Shredi/pi-foreman    # or: pi update --extensions
/foreman setup                                # inside Pi: regenerate the managed block after an update
```

`pi update` follows the branch only for an unpinned install; an install with a tag or commit stays on that ref. To move a pin, first choose the published stable release marked [Latest](https://github.com/Shredi/pi-foreman/releases/latest), check its Pi requirements, then remove the package with the exact source string `pi list` shows and install that exact tag:

```sh
pi remove <exact-source-from-pi-list>                  # retain @<old-ref> when present
pi install git:github.com/Shredi/pi-foreman@<tag>      # exact Latest release tag
/foreman setup                                         # inside Pi
```

For project scope, add `-l` to both `pi remove` and `pi install`, and run `/foreman setup --project`. To follow development instead, install without `@<ref>`; this follows main and may include unreleased changes.

Steps an update asks of you are listed as "After update": `foreman setup` prints the steps this install has not seen (grouped by setup, config, restart, reload, manual; new settings with their defaults) and remembers them in `<agentDir>/pi-foreman/state/after-update.json`; `foreman doctor` prints the same steps without recording them. A fresh install records the current steps and prints nothing. Users who pin tags read the steps of a version range with `node scripts/foreman_release_steps.mjs list <from>..<to>` (from exclusive, to inclusive).

After an update, reload or restart running sessions (the `foreman_session_restart` tool does it for you, with the Windows order: [sessions](sessions.md#restart-sessions-after-an-update)): a running session keeps the code it loaded and can call a file
the update removed. Run `pi update`, then `/foreman setup`: setup ends by listing the running sessions whose code is older than the installed one, each with its restart command (`foreman session restart <label>` for an opened child, `/quit` then `pi --session <id>` for another session); `scripts/foreman_update_check.py` prints the same list. A session started before the update has no verdict channel for its reviewers until it is restarted: its `review_verdict` refusal names the restart. Run `/foreman setup` again after an update that changes a role's tool list: setup writes the
reviewers' tool lists into your settings, and a reviewer without `review_verdict` in its list ends every review with no
verdict and the reason "run /foreman setup" (`/foreman doctor` flags the drift).

Pi runs `git clean -fdx` in the clone on update, so never edit files under `<agentDir>/git/...`; edit a checkout
(see [Developing](#developing)). To remove: `/foreman setup --remove` drops the managed
`settings.json` keys and the permission config it wrote, then `pi remove git:github.com/Shredi/pi-foreman` (for project scope run `/foreman setup --remove --project` first and add `-l`; use the same source string, `@<ref>` included, that `pi list` shows) removes the package.
`foreman.json`, `pi-foreman/managed.json`, the `.bak-<ts>` backups, the intercom config and any overlay stay; `intercom/relay.mjs` and `intercom/relay-argv.json` (written by `--intercom-hc`) are deleted. The
repository's `.npmrc` sets `legacy-peer-deps`, so a checkout's `npm install` resolves `package-lock.json` the same way
Pi's install does and leaves it unchanged.

### Update notice

pi-foreman looks for newer versions of the Pi packages you name and tells you; the check installs nothing (to install one, see [Update with an agent](#update-with-an-agent)). The setting is `updates.packages` in your user `foreman.json` (or an overlay), a list of package names as their `package.json` gives them. The default is `["pi-foreman"]`, an empty list turns the check off, and a project config cannot set it.

```json
{ "updates": { "packages": ["pi-foreman", "my-other-package"] } }
```

- **When.** The start of a new main session starts the check in a process of its own, at most once a day; the session does not wait for it. With `PI_OFFLINE` set to `1`, `true` or `yes` nothing is checked. A failed daily check says nothing.
- **What it asks.** An npm package is looked up with `npm view`, a git package with `git ls-remote` at the clone's own `origin`. Both run with your own npm and git credentials and never ask for a password. For a git package pinned to a commit it also asks the GitHub API, without a login ([what the source has](#what-the-source-of-a-fork-has)).
- **What you see.** One line at the start of a new main session while an update waits (the model does not see it), and the section "Your packages" in `/foreman update-check`. That command shows the stored result; `/foreman update-check --now` checks first. Outside Pi: `foreman update-check --packages [--now] [--json]` (Node 22.6 or later).
- **Which version.** A package without a pin, or with a range or dist tag, reports the version Pi would install. An exact npm version or a version tag reports the newest higher version. A prerelease is offered only when a prerelease is installed. A git package that follows a branch reports new commits.
- **What is left out.** Only the packages of your user settings are checked, not those of a project. The packages pi-foreman bundles are updated with it. The command names the reason when a package is not checked: a local path; an address that is not https, ssh or `git@`, or that holds a credential; a custom ssh command; an `npmCommand` that does not run npm; two entries for one package; a pin to a commit (for a commit of a GitHub fork it also names [what the source has](#what-the-source-of-a-fork-has)); or a package that is not installed.

The result is in `<agentDir>/pi-foreman/state/updates-state.json`. A result older than 14 days is not shown.

### What the source of a fork has

A package pinned to one commit of a fork gets no version offer. For such a pin the update check asks GitHub for the repository the fork was made from (the source) and prints what the pinned commit lacks. It does this for the packages pi-foreman bundles (`/foreman update-check`, `foreman update-check`) and for your own (`updates.packages`, at most once a day or with `--now`). Example:

```
my-package: fork pin 01234567 of me/my-package, source them/my-package
  18 new commits on main: https://github.com/me/my-package/compare/...
  1 new release: v2.0.0 (2026-10-04)
  to take them, see docs/install.md
```

- **Commits.** The number of commits on the source's default branch that the pinned commit does not contain. The address shows them on GitHub.
- **Releases.** The stable GitHub releases the pinned commit does not contain, from the newest back to the first one it contains, at most five (`at least 5` when there may be more). Drafts and prereleases are left out. A project that publishes on npm only has no GitHub releases, and the line says so.
- **Not checked.** `source not checked` or `releases not checked` names the reason: no answer, `rate limited`, an HTTP status, an unexpected answer, no fork, no GitHub address, or a pin without a commit. It never means that there is nothing new.
- **Your own packages** get the same facts in one line, and `--json` holds them in the field `source`. They get no line at the session start and no update button. A clone that is no GitHub fork keeps the plain text "pinned to a commit".

**Limits.** The check asks without a login. GitHub allows 60 such requests per hour for each network address, and one fork needs up to eight. A private fork reads `HTTP 404`, because it needs a login. Only forks on github.com are covered. All source questions of one check share 20 seconds; what is left after that reads `no answer`.

**To take changes of the source into your fork**, in a clone of the fork:

1. Add the source once and fetch it: `git remote add source https://github.com/<owner>/<repository>.git`, then `git fetch source --tags`.
2. Read what is new: `git log --oneline <pinned commit>..source/main`.
3. In a new branch from the pinned commit, take what you want: `git merge source/main` (or a release tag) for everything, `git cherry-pick <commit>` for single commits. A cherry-picked commit gets a new id, so the check goes on counting the original.
4. Run the package's tests and push the branch to your fork.
5. Move the pin to the new commit: `pi remove <old source>`, then `pi install <source>@<new commit>`.

The pin of a bundled package belongs to pi-foreman and moves with a pi-foreman update.

### Update with an agent

A Pi session can install a waiting update for you. It follows the skill `skills/updating-packages`, and nothing changes before you approve the script it shows.

**Start it.** Press **Hand to agent** in the sidebar ([herdr](herdr.md#package-updates); macOS and Linux), or run `foreman update-check --packages --hand-over <name>` and then the command it prints. Both write a brief into a new folder below `<agentDir>/pi-foreman/updates/`, and Pi starts in that folder.

**What happens on macOS and Linux:**

1. The agent fetches the exact new version into a scratch folder and checks it: its name and version, the Pi version it needs, and its after-update steps. It asks you what it cannot decide, for example whether to go on when the package declares install hooks, which the update does not run.
2. It proposes one script ([owner scripts](safety.md#owner-scripts)). The dialog names both versions, the exact commit or npm version, and the settings the update adds or removes.
3. After your yes and a dry run, the script installs that version and checks it before any of its code runs. Then it changes the settings, and for pi-foreman it runs `foreman setup --no-env`. If a step fails, the script puts the old version back.
4. The agent offers to restart the other sessions ([sessions](sessions.md#restart-sessions-after-an-update)) and lists the steps left for you.

A setting you have set keeps your value. Your entry in `packages` keeps its form: without a version it stays without one, a branch stays a branch, and an exact version or a version tag moves to the new one.

**On Windows** a running Pi locks its files, so you run the script yourself. The agent prepares it, quits the other sessions with your yes and prints the rest of the order: quit the agent's session, run the script in Git Bash with `--dry-run` and then without it, start one session, resume the others from there.

**Undo.** The agent's last message ends with the undo line. Close Pi, then run it (on Windows in Git Bash):

```sh
sh "<agentDir>/pi-foreman/updates/<folder>/run/update-<package>-<hash>.sh" undo
```

It installs the old version from its source again, so it needs the network and, for npm, a registry that still has that version. It restores the settings the update changed and leaves alone what you changed since. The after-update steps `foreman setup` showed during the update count as unseen again, so a repeated update shows them again. With `--dry-run` behind `undo` it only prints what it would do. On macOS and Linux the agent can also undo the update from the same session, for an hour after the run.

One update runs at a time. When one stopped halfway (a crash, a closed terminal), `foreman update-check --packages` and the sidebar show its undo line, and no other update starts until you have run it.

Update by hand (`pi update <source>`) when the agent says so: a package that is not in Pi's own npm folder, npm set to write no lock file, or `npmCommand` set to pnpm or bun.

### Updating Pi

The Pi version a pi-foreman release needs lives in that release's `packages.lock.json`: read it in the release you installed (the tag you chose or pinned; it can differ from main). Install that Pi version, replacing `<pi-version>` below. `setup.mjs` refuses a Pi older than the lock file's range or of a different major version; a newer minor of the same major only prints a warning, since
a Pi change can break a feature at runtime. The messages name the `pi` that setup found; with several Pis
installed, check `which -a pi` (Windows: `where pi`). After a pin change, update the global Pi and re-run setup:

```sh
npm i -g @earendil-works/pi-coding-agent@<pi-version>
/foreman setup --dry-run   # inside Pi
/foreman setup             # inside Pi
```

Children load MCP through Pi's own loader, `dist/extensions/mcp/config.js` relative to the Pi package root (core-adapter
reads it, so a Pi update that moves or renames it refuses MCP in children with `mcp_child_unsupported`; a compiled Pi
binary has no such file). Check it after each Pi update. MCP changes (`mcp.json`, `roles.<id>.mcp`) need no setup re-run;
the one exception is the upgrade from the older `mcp:` grant, where one `/foreman setup` rewrites the generated agent files.

If you use the Claude bridge, also install pi-claude-bridge 0.11.0 or later (`pi install npm:pi-claude-bridge@0.11.0`):
earlier versions drop Pi's custom prompt sections, which carry the foreman's rules.
pi-claude-bridge registers `claude-fable-5-2` with a 200K context window until its upstream fix (pi-claude-bridge PR #256) is released; `claude-fable-5-2[1m]` serves 1M, but `/foreman setup` writes no compaction override for a `[1m]` id.

## Developing

To work on pi-foreman itself, run it from a checkout instead of the installed copy:

```sh
git clone https://github.com/Shredi/pi-foreman.git && cd pi-foreman
npm ci
bin/foreman setup --develop   # checkout only
```

After pulling a checkout that changed `package.json`, run `npm ci` again (setup keeps top-level bundled copies when a
manifest entry is missing and prints the same hint; `/foreman doctor` FAILs on a missing bundled entry). `bin/foreman setup` in a checkout also runs `npm ci` itself when `package-lock.json` is newer than `node_modules/.package-lock.json` (or `node_modules` is missing); after a merge that changes `package-lock.json`, run `npm ci` (or `bin/foreman setup`) in the main checkout. Setup stops instead of running `npm ci` when `node_modules` is a symlink or junction (the target would be emptied); remove the link and run it again. `/foreman doctor` FAILs for any live worktree whose `node_modules` links into the package root's `node_modules`. If a worktree's `node_modules` was linked into the package root and an `npm ci` ran there, the package root's packages are gone: remove the link in that worktree (`rm node_modules`; Windows `rmdir node_modules`), then run `npm ci` in the package root. A launch refusal `launch_refused:package_modules_missing` and `/foreman doctor` name the worktree and the repair.

`--develop` writes `.pi/settings.json` inside the checkout with `".."` as a package plus an empty-filter override of
the installed pi-foreman source. Project packages load before global ones and only after project trust (`pi -a` when
headless). Double-load rule: the checkout wins in its own tree. Without the override Pi exits with a tool conflict
("Tool ... conflicts with ..."), because two copies register the same tools. The core adapter also carries a
once-guard: a second core copy registers nothing and posts one notice naming both roots. The override also covers a
local-path global entry (setup writes its absolute path). Pi loads user packages once before the project is trusted;
the checkout copy takes over a claim left by that untrusted bootstrap pass when the project settings disable the
holder and the holder never started a session. The self-host protect
narrows only when the checkout copy is the active one (see [permissions](permissions.md)). Tests and the replay rig:
[development](development.md).

## Python on macOS

The Command Line Tools `/usr/bin/python3` is Python 3.9, which pi-foreman refuses. Install 3.13 with
`brew install python@3.13` or from [python.org](https://www.python.org/downloads/). The POSIX launchers (`bin/foreman`,
`bin/ledger`, `bin/foreman-worktree-setup`) use `PI_FOREMAN_PYTHON` as it is when it is set; otherwise they take the
first of `python3`, `python3.14`, `python3.13`, `python` that is Python 3.13+. Setup and the adapter share that list from `profiles.mjs`; the `bin/` launchers keep a copy pinned equal by a test. None found: exit 2 with
`pi-foreman needs Python 3.13+; found <cmd> <version>`. To pin an interpreter, set `PI_FOREMAN_PYTHON` or `python.path`
in `foreman.json` (`null` auto-detects; the adapter tries `python.path` before `PI_FOREMAN_PYTHON`).

## Node for apps that start `foreman`

A GUI app (the herdr-app mod) starts commands with a short `PATH` that has no nvm or fnm Node, so `foreman prs poll` would stop with
`needs Node >= 22.6`. Each Pi session writes the path of its own Node to `<agent dir>/pi-foreman/state/node-path` (only when it changed).
When `node` is not on `PATH`, the Node subcommands of `bin/foreman`, `foreman.cmd` and `foreman.ps1` use that file's Node if it still exists;
without a record, nothing changes.

## Windows

`pi` is a `.cmd` shim there and Node cannot spawn `.cmd` directly, so setup reads the shim and runs Pi's JS entry with
Node. Python is found as `py -3`, then `python`; the Microsoft Store alias stub is rejected. If none works, install
Python 3.13+ from python.org (or `winget install Python.Python.3.13`) with the py launcher.
For Pi's shells, pi-foreman removes only PowerShell 7's built-in `Modules` directory from `PSModulePath`, so Windows PowerShell 5.1 can find its own modules.

### A fresh Windows machine, from zero

Pi's `bash` tool and the add-on's `bg_run` run commands in Git Bash, so Git for Windows is a prerequisite, not an extra. In a new PowerShell window:

1. **Git for Windows**: `winget install Git.Git` (or the installer from git-scm.com). Keep the default location (`C:\Program Files\Git`); setup also finds `bash.exe` on `PATH`, but never the WSL launcher in `C:\Windows\System32`.
2. **Node 22.19 or newer**: `winget install OpenJS.NodeJS.LTS`. Check with `node --version`.
3. **Python 3.13 or newer** with the py launcher: `winget install Python.Python.3.13`. Check with `py -3 --version`.
4. **Open a new terminal**, so `PATH` has all three. Choose the published release marked [Latest](https://github.com/Shredi/pi-foreman/releases/latest), check that tag's Pi requirements and `packages.lock.json`, then install a supported Pi version with `npm i -g @earendil-works/pi-coding-agent@<pi-version>` (replace the placeholder). Check with `pi --version`.
5. **The package**: run `pi install git:github.com/Shredi/pi-foreman@<tag>` with that exact tag. Without `@<ref>`, the package follows main and may include unreleased changes.
6. **Setup**: `/foreman setup --dry-run` in Pi, read it, then `/foreman setup` (or `node <agentDir>/git/github.com/Shredi/pi-foreman/setup.mjs` before Pi has loaded the package; `<agentDir>` is `%USERPROFILE%\.pi\agent` unless `PI_CODING_AGENT_DIR` is set).

On Windows setup also finds Git Bash (`%ProgramFiles%\Git\bin\bash.exe`, then `%ProgramFiles(x86)%\Git\bin\bash.exe`, then `bash.exe` on `PATH`) and handles Pi's `shellPath` setting in `<agentDir>\settings.json`:

- `shellPath` unset: setup writes it and prints `shell: wrote shellPath <path> to <settings file>`. It changes no other key, and never writes `shellPath` to a project settings file.
- `shellPath` set (in the user or the project settings): left as it is; setup prints `shell: shellPath already set in <file> (<value>); kept`.
- Git Bash not found and `shellPath` unset: setup finishes every other step, then prints `missing step: Git Bash not found. Install Git for Windows ...` and exits non-zero. Install Git for Windows (step 1), or set `"shellPath"` in `<agentDir>\settings.json` to your `bash.exe`, and run `/foreman setup` again. A rerun is safe: it changes only what is still missing.

`--dry-run` prints `shell: would write shellPath ...` and writes nothing; `--remove` and `--preview` do not touch the setting. Off Windows setup prints nothing about the shell.

First check: start `pi` in a project, then ask the foreman to run a background command (`bg_run`) with `echo hello; uname -s` and read the log file it names; the log shows `hello` and `MINGW64_NT-...`. If Git Bash is still not found when the session starts, pi-foreman prints one line at the start (`no bash found, so background commands run in cmd.exe ...`); fix Git Bash as above and restart Pi. Setting `PI_BG_SHELL` or `PI_BG_SHELL_PATH` yourself turns that line off.

## Claude bridge: log in once

When `claude-bridge` is the session provider, in Pi's model registry, or in the user or trusted project
Pi package list, pi-foreman points `CLAUDE_CONFIG_DIR` at its own folder, `<agent dir>/pi-foreman/claude-config/`.
Under the default `"auto"`, this stays on until Pi restarts. It keeps host Claude Code settings, hooks,
plugins and `CLAUDE.md` out of bridge calls, including judges in sessions on other providers. The
setting is `bridge.isolateClaudeConfig` (`"auto"`, `true`, or `false`); a project file cannot set it.
The shell tools also inherit this folder, so `claude` run from them uses the separate login even on
other providers. An extension listed before pi-foreman that calls the bridge in its own
`session_start` still sees the host setting. If the bridge registers while Pi resolves a virtual model
route, at most the one model operation already in flight can use the host Claude folder, because Pi has no
provider-registration hook (a split-turn compaction is one such operation and sends two summary requests).
The next operation is isolated.

The folder starts without a login, and the
installer does not log in; setup prints the log-in hint (worded "if you are not logged in yet") only when it finds no login: a credentials file in that folder, a macOS keychain entry, or `CLAUDE_CODE_OAUTH_TOKEN` in setup's own environment. A token you exported only in another shell is invisible to setup, so the hint can appear although you are logged in; ignore it then. Do one of these once:

```sh
CLAUDE_CONFIG_DIR=<agent dir>/pi-foreman/claude-config claude    # then /login
claude setup-token                                                 # then export CLAUDE_CODE_OAUTH_TOKEN
```

`/foreman doctor` fails if the folder holds host config and reports whether a login is present
(never its value).

**Renewing the login on a remote machine.** A child that runs on another machine with `claude-bridge` uses that machine's own isolated folder, and its OAuth login expires there. When a request of the provider `claude-bridge` fails with an authorization error, pi-foreman prints one notice that names the folder. Renew the login on that machine:

```sh
CLAUDE_CONFIG_DIR=<agent dir>/pi-foreman/claude-config claude auth login
```

`<agent dir>/pi-foreman/claude-config` is the isolated folder `/foreman doctor` shows for that machine; run the command there (for example through `hc exec --on <machine>` or in a terminal on it), not on the parent's machine.

## Checks inside Pi

- `foreman doctor` runs the file, config and environment checks of `/foreman doctor` from a terminal, without a running Pi: `bin/foreman doctor` in a checkout, `<agentDir>/git/github.com/Shredi/pi-foreman/bin/foreman doctor` in a package install, `bin\foreman.cmd doctor` on Windows. It prints the same `OK`, `INFO`, `WARN` and `FAIL` lines from the same code, and reads the config without a provider and without the project layer. The checks that need the session (models, login and rank policy, the classifier model, the idle cache, child extension registration, marker, tier, sidebar, loaded tools) print an `INFO … needs a running Pi: run /foreman doctor` line, never `FAIL`. Exit code 0: no `FAIL` line; 1: at least one; 2: a usage error (`foreman doctor warm` is slash-only). Without Python 3.13 or newer it still prints the Python `FAIL` line and the checks that need no Python, and exits 1.
- `/foreman doctor` checks Python, that the generated block is in sync, required child extensions and auth per
  provider, and reports permission-config drift and the bridge folder state. Its last lines include
  `INFO dormant: <ids>`, the features whose switch is off in the merged config (see [features](features.md)).
- `/foreman doctor` checks that the builder and explorer models pass the rank policy under the foreman model (the base model, not an idle rung): `OK builder and explorer models are launchable under the foreman model (rank policy)`, else `FAIL <role>'s normal model <m> is not launchable under the foreman model <f> (rank policy <policy>) — fix: run the foreman on a model ranked <above|at or above> it, or map the role to a lower-ranked model` ("at or above" for a role under `at-or-below`) (`FAIL … cannot be rank-checked: <model> is in no providers.<p>.ranks list — fix: add a ranks entry for it` when a model is unranked). The `claude-bridge` presets need an Opus or stronger foreman ([presets](presets.md)). No line for a child session, a missing model, no ranks or policy `any`.
- With the PR tools on, `/foreman doctor` reports the PR tracker: `OK PR tracker: last poll <n>s ago`, or `WARN no PR tracker running: … — fix: run herdr-app, or foreman prs poll on a timer`, `INFO PR tracking is off (radar.openPrs.enabled or tools.prHost)`, or `WARN PR tracker not checked: <error>`. PR tracking needs the herdr-app or `foreman prs poll` on a timer; the app belongs to the pi-foreman setup, and without it not the whole feature set works.
- `/foreman doctor` reports the page server ([pages](pages.md)): `OK   page server: running on <bind>:<port>`, `WARN page server: baseUrl set but the server listens on port <n>, not <configured>; links fall back to files — fix: free port <configured> or change pages.server.port`, `WARN page server: bind <addr> is not loopback and baseUrl is empty; links fall back to files`, `INFO page server is off (pages.server.enabled)` or `INFO page server not running (starts on first link)`. No line for a child session; no line names a secret.
- `/foreman doctor` warns `WARN herdr-app mod <mod> differs from the package: <files> — fix: foreman setup --mods` when an installed herdr-app mod under the app home (`HERDR_APP_HOME`, default `~/.config/herdr-app`) differs from the package; it says nothing when the mod is not installed or the app home does not exist (see [herdr](herdr.md#herdr-app-and-herdr-core)).
- `/foreman update-check [--now]` lists newer versions of the pinned packages with release-note links, then the last result for your own packages (`--now` checks them first, see [Update notice](#update-notice)). It installs nothing.
  Outside Pi, in a checkout: `bin/foreman update-check` (see [sessions](sessions.md)). It and `/sync` also remind you when `foreman knowledge check` (the launcher path form of [foreman features](#foreman-features), or `bin/foreman` in a checkout) has not run for `knowledge.nudgeDays` days ([sessions](sessions.md#knowledge-sources)).
