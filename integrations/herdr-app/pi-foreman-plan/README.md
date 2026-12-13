# pi-foreman-plan mod for herdr-app (stub)

The pages panel is gone: plans, notes and results open from the buttons on each session card of the sidebar (`../pi-foreman/`, see docs/herdr.md#pages-in-the-sidebar).
This folder stays for one release so a layout that still lists `{ "mod": "pi-foreman-plan" }` keeps loading. It draws one line saying so and does nothing else.
Remove the block from your layout (`layouts/<name>.json`); a later release deletes this mod. Updating (`foreman setup --mods`) never deletes the old files already installed here.

Files: `mod.json`, `main.js` (one line of text), this README, and `render.stub.test.mjs`.
