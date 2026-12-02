// Prints the replay numbers of one SidebarLive module: node --experimental-strip-types _sidebar-replay-report.ts [path to a sidebarlive.ts]
import path from "node:path";
import { pathToFileURL } from "node:url";
import { replay } from "./_sidebar-replay.ts";

const file = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(import.meta.dirname, "../sidebarlive.ts");
const { SidebarLive } = await import(pathToFileURL(file).href);
const { counts, seconds } = await replay(SidebarLive, { sessions: 50, working: 3, seconds: 60 });
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const w = counts.slice(0, 3);
const idle = counts.slice(3);
console.log(`module ${path.relative(process.cwd(), file)}, 50 sessions, 3 working, ${seconds} s fake clock`);
console.log(`working: reports/s per session ${(sum(w.map((c) => c.reports)) / 3 / seconds).toFixed(2)} (max ${(Math.max(...w.map((c) => c.reports)) / seconds).toFixed(2)}), spawns/min per session ${sum(w.map((c) => c.spawns)) / 3}`);
console.log(`idle: reports/min per session ${(sum(idle.map((c) => c.reports)) / idle.length).toFixed(1)}, spawns/min per session ${sum(idle.map((c) => c.spawns)) / idle.length}`);
console.log(`all 50: reports/s ${(sum(counts.map((c) => c.reports)) / seconds).toFixed(1)}, spawns/s ${(sum(counts.map((c) => c.spawns)) / seconds).toFixed(2)}`);
