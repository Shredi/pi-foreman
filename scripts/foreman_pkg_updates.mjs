#!/usr/bin/env node
// The package update check (docs/install.md#update-notice): `--daily --pi-root <dir>` is the detached check a Pi session starts, silent and at most once
// a day; `--packages [--now] [--json] [--pi-root <dir>]` prints the last result (`foreman update-check --packages`), with --now after a new check;
// `--packages --hand-over <name> [--json]` writes the brief of one waiting update and prints how to start Pi on it.
// Usage (Node >= 22.6): node --no-warnings --experimental-strip-types scripts/foreman_pkg_updates.mjs …
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { main } from "../extensions/core-adapter/pkgcli.ts";

// the real path: an install may be reached through a link
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await main(process.argv.slice(2));
