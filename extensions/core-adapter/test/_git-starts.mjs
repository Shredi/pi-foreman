// Shared data and recording channel for the adapter test-only Git ratchet.
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";

export const GIT_STARTS = Symbol.for("pi-foreman.git-starts");
export const GIT_STARTS_ROOT = fileURLToPath(new URL(".", import.meta.url));
export const GIT_STARTS_DATA = fileURLToPath(new URL("./git-starts.json", import.meta.url));
export const GIT_STARTS_COMMAND = "node extensions/core-adapter/test/_git-starts-record.mjs";

export function gitStartLimit(count) {
  return Math.ceil(count * 1.25);
}

export function readGitStarts(data) {
  const records = JSON.parse(fs.readFileSync(data, "utf8"));
  if (!Number.isSafeInteger(records?.default) || records.default < 1 ||
      !records.files || typeof records.files !== "object" || Array.isArray(records.files) ||
      Object.values(records.files).some((n) => !Number.isSafeInteger(n) || gitStartLimit(n) <= records.default)) {
    throw new Error("invalid default or file counts");
  }
  return records;
}
