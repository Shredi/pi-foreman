// Record native descendants just before the replay driver signals a stuck Pi.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { basename } from "node:path";

export function recordDescendants(parent: number, record: string): void {
  const [file, ...args] = process.platform === "win32"
    ? ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | ForEach-Object "
      + "{ '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.Name }"]
    : ["ps", "-A", "-o", "pid=", "-o", "ppid=", "-o", "comm="];
  // On an overloaded machine the listing takes over 4 s; without it nobody waits for the children of the Pi that is stopped.
  // driver.py stops this script after 45 s; its limit must stay the longer one.
  const r = spawnSync(file!, args, { timeout: 30_000, windowsHide: true, encoding: "utf8" });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${file} exited ${r.signal ?? r.status}`);
  const children = new Map<number, [number, string][]>();
  for (const line of r.stdout.split(/\r?\n/)) {
    const row = /^\s*(\d+)\s+(\d+)\s*(.*)$/.exec(line);
    if (!row) continue;
    const [, pid, ppid, command] = row;
    const key = Number(ppid);
    const pair: [number, string] = [Number(pid), basename(command ?? "").replace(/\t/g, " ")];
    const siblings = children.get(key);
    if (siblings) siblings.push(pair);
    else children.set(key, [pair]);
  }
  const pending = [parent];
  const seen = new Set(pending);
  const rows: string[] = [];
  for (const pid of pending) {
    for (const [child, command] of children.get(pid) ?? []) {
      if (child <= 0 || seen.has(child)) continue;
      seen.add(child);
      pending.push(child);
      rows.push(`${child}\t${command}\n`);
    }
  }
  if (rows.length) appendFileSync(record, rows.join(""));
}

if (import.meta.main) recordDescendants(Number(process.argv[2]), process.argv[3]!);
