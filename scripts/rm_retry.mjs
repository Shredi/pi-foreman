import { rmSync } from "node:fs";

const transient = new Set(["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"]);
const sleeper = new Int32Array(new SharedArrayBuffer(4));

/** Node 22's first rmdir can throw EBUSY without honoring maxRetries. Retry the whole removal. */
export function removeTreeWithRetry(dir, { rm = rmSync, wait = (ms) => Atomics.wait(sleeper, 0, 0, ms) } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      rm(dir, { recursive: true, force: true });
      return;
    } catch (e) {
      if (attempt === 5 || !transient.has(e?.code)) throw e;
      wait(500);
    }
  }
}
