// Child of the takeLock race test: takes the lock, reports, and stays alive (its pid keeps the lock fresh) until stdin closes.
import { takeLock } from "../sessionops.ts";

const [agentDir] = process.argv.slice(2);
const d = { agentDir, hasParent: false, now: () => Date.now(), pidAlive: (p: number) => { try { process.kill(p, 0); return true; } catch { return false; } } };
process.stdout.write(`${takeLock(d as never)}\n`);
process.stdin.resume();
