# After-update steps

One JSON file per step the user must do after an update: `<id>.json` holds `{id, kind, text, settings?, removed?, release?}`.

- `id` equals the file stem.
- `kind` is `setup`, `config`, `restart`, `reload` or `manual`.
- `settings` (optional) lists new settings as `[{key, default}]`.
- `removed` (optional) lists settings the release no longer reads, as dotted key names: `["a.b"]`.
- `release` stays empty; the release PR fills it (`node scripts/foreman_release_steps.mjs stamp <version>`).

`package.json` names this folder in `pi.foreman.afterUpdate`. Another package can ship steps in the same format, with stricter rules for `id` and
`release`: see docs/overlays.md (After-update steps).

`foreman setup` prints the steps this install has not seen and records them; `foreman doctor` prints them and records nothing.
See docs/development.md (Releases) for how a PR adds a step.
