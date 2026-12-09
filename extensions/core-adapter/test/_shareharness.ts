// Fixture for the share server tests: a started server (control listener on 127.0.0.1 port 0, public listener on the port `open` names) with an injected
// clock, a show dir with plan.html and pages.json, and small helpers for control commands and handler-level public requests (no sockets).
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { startShareServer, shareControl } from "../shareserver.ts";
import type { Limits, Reply, ShareDeps, ShareServer } from "../shareserver.ts";
import { shareStateDir } from "../sharecert.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

// A shell file as the server serves it: read from disk with CRLF/CR turned into LF (a Windows checkout may hold CRLF), the same rule as shareserver.ts.
export const readShellFile = (file: string): string => fs.readFileSync(file, "utf8").replace(/\r\n?/g, "\n");

export const PLAN_HTML = "<!doctype html><html><body><h1>Plan</h1><ul><li>one</li><li>two</li></ul></body></html>";

export interface Clock {
  t: number;
  now: () => number;
  advance: (ms: number) => void;
}
const jsonStr = (v: unknown): string => (typeof v === "string" ? v : "");

export const mkClock = (): Clock => {
  const c: Clock = { t: Date.now(), now: () => c.t, advance: (ms) => void (c.t += ms) };
  return c;
};

export interface Rig {
  tmp: string;
  agentDir: string;
  stateDir: string;
  clock: Clock;
  logs: string[];
  exits: number[];
  delays: number[];
  server: ShareServer;
  planFile: string;
  pagesIndex: string;
  /** A control command through the real control listener, with the right key unless `key` is given. */
  ctl(cmd: string, body?: Record<string, unknown>, key?: string): Promise<{ status: number; json: Record<string, unknown> }>;
  /** `open` for a session (default s1); returns the answer's fields. */
  open(over?: Record<string, unknown>): Promise<{ shareId: string; pin: string; expiresAt: number; fingerprint256: string; url: string }>;
  /** A public request at handler level. */
  pub(method: string, url: string, o?: { token?: string; body?: unknown; raw?: Buffer }): Promise<{ status: number; headers: Record<string, string>; body: string; json: Record<string, unknown> | null }>;
  login(shareId: string, pin: string, over?: Record<string, unknown>): Promise<{ token: string; frame: string; status: number; json: Record<string, unknown> }>;
  close(): void;
}

export function pagesJson(version: number, state = "draft"): string {
  return JSON.stringify({ v: 1, pages: [{ id: "plan", kind: "plan", title: "Plan", state, version, at: "2026-12-07T10:00:00Z", file: "plan.html" }], events: [] });
}

/** A show-like folder `<root>/show/<id>/pages` with plan.html and pages.json. */
export function mkShow(root: string, id: string): { planFile: string; pagesIndex: string } {
  const dir = path.join(root, "show", id, "pages");
  fs.mkdirSync(dir, { recursive: true });
  const planFile = path.join(dir, "plan.html");
  const pagesIndex = path.join(dir, "pages.json");
  fs.writeFileSync(planFile, PLAN_HTML);
  fs.writeFileSync(pagesIndex, pagesJson(1));
  return { planFile, pagesIndex };
}

export async function mkRig(o: { limits?: Partial<Limits>; agentDir?: string; clock?: Clock; transformFrame?: (h: string) => string; appDir?: string; sleepGapMs?: number | null } = {}): Promise<Rig> {
  const tmp = o.agentDir ? path.dirname(o.agentDir) : mkTestTmp("pf-shareserver-");
  const agentDir = o.agentDir ?? path.join(tmp, "agent");
  const clock = o.clock ?? mkClock();
  const logs: string[] = [];
  const exits: number[] = [];
  const delays: number[] = [];
  const { planFile, pagesIndex } = fs.existsSync(path.join(tmp, "show", "s1", "pages", "plan.html")) ? { planFile: path.join(tmp, "show", "s1", "pages", "plan.html"), pagesIndex: path.join(tmp, "show", "s1", "pages", "pages.json") } : mkShow(tmp, "s1");
  const deps: ShareDeps = {
    agentDir,
    version: "0.0.0-test",
    build: "testbuild",
    now: clock.now,
    log: (l) => logs.push(l),
    exit: (c) => exits.push(c),
    delay: async (ms) => void delays.push(ms),
    // most tests move the clock in big steps and tick by hand: no sleep detection unless a test asks for it
    // null = the production default
    ...(o.sleepGapMs === null ? {} : { sleepGapMs: o.sleepGapMs ?? Number.POSITIVE_INFINITY }),
    ...(o.limits ? { limits: o.limits } : {}),
    ...(o.transformFrame ? { transformFrame: o.transformFrame } : {}),
    ...(o.appDir ? { appDir: o.appDir } : {}),
  };
  const server = await startShareServer(deps);
  if (!server) throw new Error("share server did not start");
  const rig: Rig = {
    tmp,
    agentDir,
    stateDir: shareStateDir(agentDir),
    clock,
    logs,
    exits,
    delays,
    server,
    planFile,
    pagesIndex,
    async ctl(cmd, body = {}, key) {
      // a given key is sent as it is, without the health check shareControl does first (that check would refuse to send a wrong key at all)
      if (key !== undefined) return rawControl(server.record.controlPort, cmd, body, key);
      const rec = server.record;
      const a = await shareControl(rec, cmd, body);
      if (!a || !a.json) throw new Error(`no control answer for ${cmd}`);
      return { status: a.status, json: a.json };
    },
    async open(over = {}) {
      const r = await rig.ctl("open", { sessionId: "s1", planFile, pagesIndex, title: "A plan", hours: 8, master: "Foreman", host: "localhost", port: 0, ...over });
      if (r.status !== 200) throw new Error(`open failed: ${JSON.stringify(r.json)}`);
      return r.json as never;
    },
    async pub(method, url, p = {}) {
      const headers: Record<string, string> = p.token ? { authorization: `Bearer ${p.token}` } : {};
      const body = p.raw ?? (p.body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(p.body)));
      const r: Reply = await server.handlePublic({ method, url, headers, body });
      const text = r.body.toString("utf8");
      let json: Record<string, unknown> | null = null;
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        json = null;
      }
      return { status: r.status, headers: r.headers, body: text, json };
    },
    async login(shareId, pin, over = {}) {
      const r = await rig.pub("POST", `/s/${shareId}/api/login`, { body: { name: "Ana", pin, kind: "human", ...over } });
      return { token: jsonStr(r.json?.token), frame: jsonStr(r.json?.frame), status: r.status, json: r.json ?? {} };
    },
    close() {
      server.shutdown(0, "test end");
      rmTestTmp(tmp);
    },
  };
  return rig;
}

/** One control request with exactly the key given (a test of the server's own key check). */
export function rawControl(port: number, cmd: string, body: Record<string, unknown>, key: string): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request({ host: "127.0.0.1", port, path: `/control/${cmd}`, method: "POST", headers: { "Content-Type": "application/json", "Content-Length": String(data.length), "X-Share-Control-Key": key } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> }));
    });
    req.on("error", reject);
    req.end(data);
  });
}
