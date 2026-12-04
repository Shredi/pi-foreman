---
name: debugging-sidebar
description: "Debugs what the Herdr sidebar (the herdr-app Agents view or the pane-based plugin) shows against what the data says: a missing row, a count that disagrees with its rows, a wrong state or Needs you. Use when the owner reports a sidebar row, count or state that looks wrong, or after a change to integrations/herdr-app or integrations/herdr. Not for the radar's own logic and not for tests of the model alone."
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
3. Crop to the sidebar: macOS `sips -c <height> <width> --cropOffset <y> <x> <file>`; elsewhere `magick <file> -crop WxH+X+Y +repage <out>`. Read only the crop.
4. Only a cropped sidebar shot that you checked for private data (names, hosts, paths, notifications) may go into a PR, through `attach`. Anything else stays in `.workflow/`, which git ignores.

## Read the data and compare

- `foreman radar --json`: the registry tree the sidebar joins (`roots[].children[]`, per node `key`, `state`, `sym`, `machine`, `hcTerminal`, `attach`).
- `hc ls --json`: the terminals (`address`, `parent`, `state`, `status`, `where`); a local `hc attach` mirror of a remote session is one of them.
- `hc get <t> --json`: one terminal's records.
- `docs/herdr.md`, section "Agents view": the rules for rows, count, order and the mirror.

Go node by node: for each live session in the radar tree, is there one row in the shot, with the state the radar gives (`blocked` or an open ask is Needs you)? Does the "N sessions" count equal the parent plus the rows beneath it? A count above the rows means the model drops a node after counting it: look at what `sessionTree` and `hcChildItems` in `integrations/herdr-app/pi-foreman/model.js` skip (`skip`, `skipKeys`, `isEnded`, hidden status). Then build the same inputs with neutral names in a render test (`render.*.test.mjs` next to `main.js`), watch it fail, and fix the cause.

## Reproduce in a fresh pane

1. Open a fresh Pi pane in Herdr (or drive a herdr-app terminal remotely) and create the situation: for a remote child, `foreman session open --machine <name>`.
2. The installed mod is a copy: after a mod change run `foreman setup --mods`, then `herdr-app check`, before judging the shot.
3. Capture, crop and compare again as above.
