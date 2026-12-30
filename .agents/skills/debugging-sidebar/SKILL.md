---
name: debugging-sidebar
description: "Debugs what the herdr-app sidebar (its Agents view) shows against what the data says: a missing row, a count that disagrees with its rows, a wrong state or Needs you. Use when the owner reports a sidebar row, count or state that looks wrong, or after a change to integrations/herdr-app. Not for the radar's own logic and not for tests of the model alone."
---

# Debugging the sidebar

## Rule

Compare the picture the owner sees with the data the sidebar renders from, node by node, before reading code. Every screenshot stays under `.workflow/`; a full-screen shot is never committed, attached or pasted.

## Harm

A full-screen shot holds notifications, other apps and names that are private. A shot read at full size costs context for nothing. A fix made without the data compared first fixes the guess.

## See what the owner sees

1. Capture the Herdr window to `.workflow/shots/`, never elsewhere.
   - macOS: `screencapture -x <file>` (whole screen, no sound), `-R x,y,w,h` for a region, `-l <windowid>` for one window.
   - Linux: `grim <file>` (Wayland), `gnome-screenshot -f <file>`, or `import -window root <file>` (ImageMagick, X11); which one exists depends on the desktop.
   - Windows: no built-in command line tool; a PowerShell snippet with `System.Drawing` (`CopyFromScreen` into a `Bitmap`, `Save`) does it, else ask the owner for a cropped shot.
2. Downscale before you read it: macOS `sips --resampleWidth 1400 <file>`; elsewhere `magick <file> -resize 1400x <out>`.
3. Crop to the sidebar: macOS `sips -c <height> <width> --cropOffset 0 1 <file>` (`0 0` centres the crop); elsewhere `magick <file> -crop WxH+X+Y +repage <out>`. Read only the crop.
4. Only a cropped sidebar shot that you checked for private data (names, hosts, paths, notifications) may go into a PR, through `attach`. Anything else stays in `.workflow/`, which git ignores.

## Read the data and compare

- `foreman radar --json`: the registry tree the sidebar joins (`roots[].children[]`, per node `key`, `state`, `sym`, `machine`, `hcTerminal`, `attach`).
- `hc ls --json`: the terminals (`address`, `parent`, `state`, `status`, `where`); a local `hc attach` mirror of a remote session is one of them.
- `hc get <t> --json`: one terminal's records.
- [herdr-app and herdr-core](../../../docs/herdr.md#herdr-app-and-herdr-core): the rules for sidebar rows, counts, order and remote mirrors.

Go node by node: for each live session in the radar tree, is there one row in the shot, with the state the radar gives (`blocked` or an open ask is Needs you)? Does the "N sessions" count equal the parent plus the rows beneath it? A count above the rows means the model drops a node after counting it: look at what `sessionTree` and `hcChildItems` in `integrations/herdr-app/pi-foreman/model.js` skip (`skip`, `skipKeys`, `isEnded`, hidden status). Then build the same inputs with neutral names in a render test (`render.*.test.mjs` next to `main.js`), watch it fail, and fix the cause.

## Reproduce in a fresh pane

1. Open a fresh Pi pane in Herdr (or drive a herdr-app terminal remotely) and create the situation: for a remote child, `foreman session open --machine <name>`.
2. The installed mod is a copy: after a mod change run `foreman setup --mods`, then `herdr-app check <dir>`, before judging the shot.
3. Capture, crop and compare again as above.

## Drive the window yourself

Check a mod change in the real window without asking the owner to click. `scripts/herdr_live.mjs` (below) wraps the steps in one call each.

1. **Sources of truth.** `herdr-app --skill` (how to drive the window), `herdr-app commands` (every command and its arguments), and, read only, `~/.config/herdr-app/AGENTS.md` and `herdr.d.ts` (the app rewrites them; do not copy them into the repo).
2. **Install.** The installed mod is a copy: do step 2 of "Reproduce in a fresh pane" (`foreman setup --mods`, then `herdr-app check <installed mod dir>`), then `status`, then a shot. `check <dir>` runs the mod's `init()` and writes `gpui-kit.d.ts` (and `jsconfig.json` when missing) into the mod folder, so it is not a read.
3. **Inspect.**
   - `herdr-app ls`: spaces, tabs, terminals, pane ids. `herdr-app status`: `space`, `tab`, `focused_pane`, `overlays`, `errors`. A broken mod save keeps the old version running and shows its error here, with render-failure details; a still-working screen proves nothing, so read `errors` after every save.
   - Reading `status` raw in your own context is fine. Page ids it prints (`/` plus 26 characters of `a-z2-7`) are secret links: mask them before any text leaves the session (PR text, report, result, intercom, shot). `node scripts/herdr_live.mjs status [--errors]` prints it masked.
4. **Act.** `herdr-app do <command> ...` (or `node scripts/herdr_live.mjs do ...`; `focus <terminal>` for `agent.focus`):
   - `agent.focus --terminal <t>`, `tab.select --id <id>`, `space.select --id <id>`, `pane.focus --pane <id>`, `mod.open --name <mod>` (calling it again closes it).
   - A mod command uses `<mod>.<command>`, for example `pi-foreman.watch`. See [Command palette](../../../docs/herdr.md#command-palette) for the focused-session page commands.
   - `overlay.close` with no id closes the top terminal peek. The kept watch window does not close this way: click its ×.
   - A reply `{"error": ...}` means it failed; the helper exits nonzero with the reason.
5. **Local tab first.** A plugin that splits a pane (a browser plugin's `pane.split`) runs on the focused space's machine. Focus a local tab before it.
6. **Shot, crop, click.**
   - `node scripts/herdr_live.mjs shot <name> [--crop x,y,w,h | --sidebar [--sidebar-px N]] [--width N]` (`--sidebar` crops 480 points times the frame scale, read from the window list, 2 without it; `--sidebar-px` overrides) writes `.workflow/shots/<name>.png` and prints the path. With a crop or width the full frame is `<name>-full.png`.
   - `click <x> <y> --from <name> [--shot <after>]` (macOS only) clicks at a pixel of the shot `<name>.png`, which must be a full frame (`--from <name>-full` after a crop). It brings Herdr to the front, takes a fresh `<name>-pre.png`, refuses when the window size changed or another window covers the point, and posts the click with CoreGraphics. A redraw at the same size (new rows) can still move a button: look at the fresh shot when unsure. The first click needs Accessibility for the app that runs your terminal (System Settings, Privacy and Security, Accessibility); without it the helper says so and clicks nothing.
7. **Permissions.** The read-only forms (`herdr-app ls`, `status`, `commands`, `--help`, `--version`, `--skill`, `check --help`, `check --version`) skip the judge. `herdr-app do`, `shot`, `feedback`, `check <dir|main.js>` (it writes into the mod folder, see step 2) and the helper go to the judge and need an allow sentence on the machine. When it sends them to the owner again and again, add an allow sentence for the check ([Your allow sentences](../../../docs/permissions.md#your-allow-sentences)) or load the shipped skill `adding-allow-sentences` (find it with `tool_search`).
8. **Undo.** Before you change anything run `node scripts/herdr_live.mjs snap`; at the end close what you opened and run `restore` (space, tab and pane the owner had). Shots stay under `.workflow/shots/`; crop before you read, and check a cropped shot for a secret link before it goes anywhere.
