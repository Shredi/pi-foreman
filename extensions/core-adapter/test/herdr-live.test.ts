// scripts/herdr_live.mjs: page-id masking, name checks, shot planning, the click conversion and cover check, and the commands with injected runners (no real herdr-app, no real clicks).
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import {
  maskPageIds, validName, pngSize, parseShotArgs, cropRect, imageCommands, normalizeWindows, findHerdrWindow, toScreenPoint, coverCheck, findRoot, main, SIDEBAR_PT, sidebarWidthPx,
} from "../../../scripts/herdr_live.mjs";

const ID = "abcdefghijklmnopqrstuvwxyz"; // 26 chars, none outside a-z (no 0, 1, 8, 9)
const ID2 = "a2b3c4d5e6f7g2h3i4j5k6l7m2"; // 26 chars of [a-z2-7]

let tmp = "";
beforeEach(() => {
  tmp = fs.realpathSync(mkTestTmp("herdr-live-"));
  fs.writeFileSync(path.join(tmp, ".git"), "gitdir: x\n");
});
afterEach(() => rmTestTmp(tmp));

function png(w: number, h: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "latin1");
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

type Call = { cmd: string; args: string[] };
type Reply = { code?: number; stdout?: string; stderr?: string };
/** Fake dependencies: `handler` answers each run; `shot` calls write a PNG of `frame` to the path unless the handler answers. */
function deps(handler: (c: Call) => Reply | undefined, opts: { platform?: string; frame?: () => Buffer } = {}) {
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const d = {
    cwd: tmp,
    platform: (opts.platform ?? "darwin") as NodeJS.Platform,
    out: (s: string) => out.push(s),
    err: (s: string) => err.push(s),
    sleep: () => {},
    fs,
    run: (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      const r = handler({ cmd, args });
      if (r) return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      if (cmd === "herdr-app" && args[0] === "shot") {
        fs.writeFileSync(args[1], (opts.frame ?? (() => png(4112, 2580)))());
        return { code: 0, stdout: args[1] + "\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  return { d, calls, out, err };
}

// ---- masking and names ------------------------------------------------------------------------------------------------------------------

test("maskPageIds hides a 26-char [a-z2-7] segment before / or the end, and nothing else", () => {
  assert.equal(maskPageIds(`https://h.example/p/${ID}/page`), "https://h.example/p/<id>/page");
  assert.equal(maskPageIds(`see /${ID2}`), "see /<id>");
  assert.equal(maskPageIds(`{"url":"/${ID}"}`), `{"url":"/<id>"}`);
  assert.equal(maskPageIds(`/${ID}/a /${ID2}/b`), "/<id>/a /<id>/b");
  // 27 chars, 25 chars, a digit outside 2-7, uppercase: no id
  for (const s of [`/${ID}a`, `/${ID.slice(1)}`, `/${ID.slice(1)}9`, `/${ID.toUpperCase()}`, "m1/spb18bdbefe2c03a678d0ecd5c685a1d2e"]) assert.equal(maskPageIds(s), s, s);
});

test("validName accepts [A-Za-z0-9._-]+ and nothing with a slash, space or empty", () => {
  for (const n of ["a", "shot-1", "A.b_c", "x.y"]) assert.equal(validName(n), true, n);
  for (const n of ["", "a/b", "../x", "a b", "a;b", "é", "a\n"]) assert.equal(validName(n), false, JSON.stringify(n));
});

test("pngSize reads the header", () => {
  assert.deepEqual(pngSize(png(4112, 2580)), { w: 4112, h: 2580 });
  assert.equal(pngSize(Buffer.from("not a png at all, long enough to be read")), null);
  assert.equal(pngSize(Buffer.alloc(3)), null);
});

// ---- shot planning ------------------------------------------------------------------------------------------------------------------------

test("parseShotArgs: name, crop, sidebar, width; bad input is an error", () => {
  assert.deepEqual(parseShotArgs(["a"]), { name: "a", crop: null, sidebar: false, sidebarPx: null, width: null });
  assert.deepEqual(parseShotArgs(["a", "--crop", "1,2,30,40", "--width", "800"]), { name: "a", crop: { x: 1, y: 2, w: 30, h: 40 }, sidebar: false, sidebarPx: null, width: 800 });
  assert.equal(parseShotArgs(["a", "--sidebar", "--sidebar-px", "500"]).sidebarPx, 500);
  for (const bad of [[], ["../x"], ["a/b"], ["a", "--crop"], ["a", "--crop", "1,2,3"], ["a", "--crop", "1,2,0,4"], ["a", "--crop", "1,2,3,4", "--sidebar"], ["a", "--width", "0"], ["a", "--x"], ["a", "b"], ["a", "--sidebar-px", "x"]]) {
    assert.ok(parseShotArgs(bad).error, JSON.stringify(bad));
  }
});

test("cropRect clamps to the frame, fills the sidebar, and refuses a crop outside", () => {
  const size = { w: 4112, h: 2580 };
  assert.equal(cropRect(parseShotArgs(["a"]), size), null);
  assert.deepEqual(cropRect(parseShotArgs(["a", "--sidebar"]), size), { x: 0, y: 0, w: 960, h: 2580 });
  assert.deepEqual(cropRect(parseShotArgs(["a", "--sidebar"]), size, 3), { x: 0, y: 0, w: 1440, h: 2580 });
  assert.deepEqual(cropRect(parseShotArgs(["a", "--sidebar", "--sidebar-px", "500"]), size, 3), { x: 0, y: 0, w: 500, h: 2580 });
  assert.equal(sidebarWidthPx(2), SIDEBAR_PT * 2);
  assert.equal(sidebarWidthPx(NaN), SIDEBAR_PT * 2);
  assert.deepEqual(cropRect(parseShotArgs(["a", "--crop", "4000,0,500,100"]), size), { x: 4000, y: 0, w: 112, h: 100 });
  assert.ok(cropRect(parseShotArgs(["a", "--crop", "5000,0,5,5"]), size)?.error);
});

test("imageCommands: sips on macOS, magick elsewhere; crop first, then width", () => {
  const rect = { x: 3, y: 4, w: 50, h: 60 };
  const size = { w: 100, h: 100 };
  assert.deepEqual(imageCommands("darwin", "in.png", "out.png", rect, 300, size), [
    ["sips", ["-c", "60", "50", "--cropOffset", "4", "3", "in.png", "--out", "out.png"]],
    ["sips", ["--resampleWidth", "300", "out.png"]],
  ]);
  assert.deepEqual(imageCommands("linux", "in.png", "out.png", rect, 300, size), [
    ["magick", ["in.png", "-crop", "50x60+3+4", "+repage", "out.png"]],
    ["magick", ["out.png", "-resize", "300x", "out.png"]],
  ]);
  assert.deepEqual(imageCommands("linux", "in.png", "out.png", null, null, size), [["magick", ["in.png", "out.png"]]]);
});

for (const [w, h, offsetY, offsetX] of [[50, 100, "0", "1"], [100, 60, "1", "0"], [100, 100, "0", "0"]] as const) {
  test(`imageCommands: sips origin crop ${w}x${h} of 100x100 uses offset ${offsetY} ${offsetX}`, () => {
    assert.deepEqual(imageCommands("darwin", "in.png", "out.png", { x: 0, y: 0, w, h }, null, { w: 100, h: 100 }), [
      ["sips", ["-c", String(h), String(w), "--cropOffset", offsetY, offsetX, "in.png", "--out", "out.png"]],
    ]);
  });
}

test("imageCommands: magick still crops from the exact origin", () => {
  assert.deepEqual(imageCommands("linux", "in.png", "out.png", { x: 0, y: 0, w: 50, h: 100 }, null, { w: 100, h: 100 }), [
    ["magick", ["in.png", "-crop", "50x100+0+0", "+repage", "out.png"]],
  ]);
});

// ---- click conversion and cover check ---------------------------------------------------------------------------------------------------------

const WINS = normalizeWindows([
  { o: "Window Server", l: 24, b: { X: 0, Y: 0, Width: 2056, Height: 39 } },
  { o: "Herdr", l: 0, b: { X: 0, Y: 39, Width: 2056, Height: 44 } },
  { o: "Herdr", l: 0, b: { X: 0, Y: 39, Width: 2056, Height: 1290 } },
  { o: "Notes", l: 0, b: { X: 100, Y: 600, Width: 500, Height: 400 } },
]);

test("findHerdrWindow picks the largest layer-0 window whose owner contains herdr, case-insensitively", () => {
  assert.deepEqual(findHerdrWindow(WINS), { owner: "Herdr", layer: 0, x: 0, y: 39, w: 2056, h: 1290 });
  assert.equal(findHerdrWindow(normalizeWindows([{ o: "Notes", l: 0, b: { X: 0, Y: 0, Width: 5, Height: 5 } }])), null);
  assert.equal(findHerdrWindow(normalizeWindows([{ o: "Herdr", l: 3, b: { X: 0, Y: 0, Width: 5, Height: 5 } }])), null);
  assert.equal(findHerdrWindow(normalizeWindows([{ o: "my-HERDR-app", l: 0, b: { X: 0, Y: 0, Width: 5, Height: 5 } }]))?.owner, "my-HERDR-app");
  assert.equal(findHerdrWindow([]), null);
});

test("toScreenPoint: scale from frame and window width, title bar offset when the frame is shorter", () => {
  const win = { owner: "Herdr", layer: 0, x: 10, y: 39, w: 1000, h: 700 };
  // frame 2x the window, same height: no offset
  assert.deepEqual(toScreenPoint(200, 400, { w: 2000, h: 1400 }, win), { x: 110, y: 239 });
  // frame lacks a 28 pt title bar: 2 * 700 - 1344 = 56 px offset, 28 pt
  assert.deepEqual(toScreenPoint(200, 400, { w: 2000, h: 1344 }, win), { x: 110, y: 39 + (400 + 56) / 2 });
  // frame taller than window x scale: no negative offset
  assert.deepEqual(toScreenPoint(0, 0, { w: 1000, h: 800 }, win), { x: 10, y: 39 });
  // outside the frame
  for (const [x, y] of [[2000, 0], [0, 1400], [-1, 5]]) assert.ok(toScreenPoint(x, y, { w: 2000, h: 1400 }, win).error, `${x},${y}`);
  // a frame whose offset pushes the point below the window
  assert.ok(toScreenPoint(5, 1399, { w: 2000, h: 1400 }, { ...win, h: 500 }).error);
});

test("coverCheck: the frontmost layer-0 window holding the point must be Herdr's", () => {
  assert.deepEqual(coverCheck(WINS, { x: 50, y: 300 }), { ok: true });
  assert.deepEqual(coverCheck([WINS[3], WINS[2]], { x: 150, y: 700 }), { ok: false, by: "Notes" });
  assert.deepEqual(coverCheck(WINS, { x: 150, y: 700 }), { ok: true }); // Herdr is first in this list order
  assert.deepEqual(coverCheck(WINS, { x: 5000, y: 5 }), { ok: false, by: "no window" });
  // a menubar (layer 24) over the point does not count as covering
  assert.deepEqual(coverCheck(WINS, { x: 5, y: 10 }), { ok: false, by: "no window" });
});

test("findRoot walks up to the folder that holds .git", () => {
  const sub = path.join(tmp, "a", "b");
  fs.mkdirSync(sub, { recursive: true });
  assert.equal(findRoot(sub), tmp);
  assert.equal(findRoot(path.parse(tmp).root, () => false), null);
});

// ---- commands -------------------------------------------------------------------------------------------------------------------------

const STATUS = { zoom: 1, space: "m/sp1", tab: "m/tb1", focused_pane: "m/p1", errors: [`bad link https://h/${ID}/x`, "second"] };

test("status prints the JSON with page ids masked; --errors prints one masked error per line", () => {
  const a = deps((c) => (c.args[0] === "status" ? { stdout: JSON.stringify(STATUS) } : undefined));
  assert.equal(main(["status"], a.d), 0);
  assert.ok(!a.out.join("\n").includes(ID));
  assert.equal(JSON.parse(a.out.join("\n")).errors[0], "bad link https://h/<id>/x");
  const b = deps((c) => (c.args[0] === "status" ? { stdout: JSON.stringify(STATUS) } : undefined));
  assert.equal(main(["status", "--errors"], b.d), 0);
  assert.deepEqual(b.out, ["bad link https://h/<id>/x", "second"]);
  const c = deps(() => ({ stdout: JSON.stringify({ errors: [] }) }));
  assert.equal(main(["status", "--errors"], c.d), 0);
  assert.deepEqual(c.out, []);
});

test("status fails with a reason when herdr-app fails or answers no JSON", () => {
  const a = deps(() => ({ code: 1, stderr: "no window running\nmore" }));
  assert.equal(main(["status"], a.d), 1);
  assert.match(a.err[0], /herdr-app status failed: no window running/);
  const b = deps(() => ({ stdout: "plain" }));
  assert.equal(main(["status", "--errors"], b.d), 1);
  assert.equal(main(["status", "x"], deps(() => undefined).d), 1);
});

test("snap writes the state file, restore selects space, tab and pane by id", () => {
  const a = deps((c) => (c.args[0] === "status" ? { stdout: JSON.stringify(STATUS) } : undefined));
  assert.equal(main(["snap"], a.d), 0);
  const file = path.join(tmp, ".workflow", "shots", "herdr-state.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { space: "m/sp1", tab: "m/tb1", focused_pane: "m/p1" });
  const b = deps(() => ({ stdout: "{}" }));
  assert.equal(main(["restore"], b.d), 0);
  assert.deepEqual(b.calls.map((c) => c.args), [["do", "space.select", "--id", "m/sp1"], ["do", "tab.select", "--id", "m/tb1"], ["do", "pane.focus", "--pane", "m/p1"]]);
});

test("restore without a state file fails; a failing step stops it", () => {
  const a = deps(() => ({ stdout: "{}" }));
  assert.equal(main(["restore"], a.d), 1);
  assert.match(a.err[0], /no state recorded/);
  fs.mkdirSync(path.join(tmp, ".workflow", "shots"), { recursive: true });
  fs.writeFileSync(path.join(tmp, ".workflow", "shots", "herdr-state.json"), JSON.stringify({ space: "s", tab: "t", focused_pane: "p" }));
  const b = deps((c) => (c.args[1] === "tab.select" ? { stdout: '{"error":"no such tab"}', code: 1 } : { stdout: "{}" }));
  assert.equal(main(["restore"], b.d), 1);
  assert.match(b.err[0], /no such tab/);
  assert.equal(b.calls.length, 2);
});

test("focus and do pass through; an {error} reply fails with the reason, also with exit 0", () => {
  const a = deps(() => ({ stdout: '{"ok":true}' }));
  assert.equal(main(["focus", "t7"], a.d), 0);
  assert.deepEqual(a.calls[0].args, ["do", "agent.focus", "--terminal", "t7"]);
  assert.equal(main(["do", "mod.open", "--name", "pi-foreman"], a.d), 0);
  assert.deepEqual(a.calls[1].args, ["do", "mod.open", "--name", "pi-foreman"]);
  for (const reply of [{ stdout: '{"error":"unknown terminal t9"}', code: 1 }, { stdout: '{"error":"unknown terminal t9"}', code: 0 }]) {
    const b = deps(() => reply);
    assert.equal(main(["focus", "t9"], b.d), 1);
    assert.match(b.err[0], /unknown terminal t9/);
  }
  const c = deps(() => ({ code: 1, stderr: "boom" }));
  assert.equal(main(["do", "x"], c.d), 1);
  assert.equal(main(["do"], c.d), 1);
  assert.equal(main(["focus"], c.d), 1);
  assert.equal(main(["nothing"], c.d), 2);
});

test("do masks page ids in what it prints", () => {
  const a = deps(() => ({ stdout: `{"url":"/${ID}"}` }));
  assert.equal(main(["do", "x"], a.d), 0);
  assert.equal(a.out[0], '{"url":"/<id>"}');
});

test("shot: a plain shot goes to .workflow/shots/<name>.png and prints the path; a crop keeps the full frame and runs the image tools", () => {
  const a = deps(() => undefined);
  assert.equal(main(["shot", "one"], a.d), 0);
  const p = path.join(tmp, ".workflow", "shots", "one.png");
  assert.deepEqual(a.out, [p]);
  assert.deepEqual(a.calls.map((c) => c.cmd), ["herdr-app"]);
  assert.deepEqual(a.calls[0].args, ["shot", p]);
  const b = deps(() => undefined);
  assert.equal(main(["shot", "two", "--sidebar", "--width", "600"], b.d), 0);
  assert.deepEqual(b.calls.map((c) => c.cmd), ["herdr-app", "osascript", "sips", "sips"]);
  assert.deepEqual(b.calls[2].args.slice(0, 6), ["-c", "2580", "960", "--cropOffset", "0", "1"]);
  assert.ok(b.calls[2].args[6].endsWith("two-full.png"));
  assert.ok(b.out[0].endsWith("two.png"));
  const c = deps(() => undefined, { platform: "linux" });
  assert.equal(main(["shot", "three", "--crop", "1,2,3,4"], c.d), 0);
  assert.equal(c.calls[1].cmd, "magick");
});

test("shot --sidebar takes its default width from the window list scale (480 points), 2 without a window", () => {
  const wide = JSON.stringify([{ o: "Herdr", l: 0, b: { X: 0, Y: 39, Width: 1371, Height: 800 } }]);
  const a = deps((c) => (c.cmd === "osascript" ? { stdout: wide } : undefined));
  assert.equal(main(["shot", "s", "--sidebar"], a.d), 0);
  assert.equal(a.calls.find((c) => c.cmd === "sips")?.args[2], "1440");
  const b = deps((c) => (c.cmd === "osascript" ? { stdout: "[]" } : undefined));
  assert.equal(main(["shot", "s", "--sidebar"], b.d), 0);
  assert.equal(b.calls.find((c) => c.cmd === "sips")?.args[2], "960");
  const c = deps((x) => (x.cmd === "osascript" ? { stdout: wide } : undefined));
  assert.equal(main(["shot", "s", "--sidebar", "--sidebar-px", "500"], c.d), 0);
  assert.equal(c.calls.find((x) => x.cmd === "sips")?.args[2], "500");
  assert.equal(c.calls.some((x) => x.cmd === "osascript"), false);
});

test("shot refuses a bad name and a failing image tool", () => {
  const a = deps(() => undefined);
  assert.equal(main(["shot", "../x"], a.d), 1);
  assert.equal(a.calls.length, 0);
  const b = deps((c) => (c.cmd === "sips" ? { code: 1, stderr: "sips broke" } : undefined));
  assert.equal(main(["shot", "x", "--width", "10"], b.d), 1);
  assert.match(b.err[0], /sips failed: sips broke/);
});

const WINDOW_JSON = JSON.stringify([
  { o: "Herdr", l: 0, b: { X: 0, Y: 39, Width: 2056, Height: 1290 } },
  { o: "Notes", l: 0, b: { X: 100, Y: 600, Width: 500, Height: 400 } },
]);
const COVERED_JSON = JSON.stringify([
  { o: "Notes", l: 0, b: { X: 100, Y: 600, Width: 500, Height: 400 } },
  { o: "Herdr", l: 0, b: { X: 0, Y: 39, Width: 2056, Height: 1290 } },
]);
function clickDeps(windows: string, opts: { freshFrame?: Buffer; click?: Reply } = {}) {
  return deps(
    (c) => {
      if (c.cmd !== "osascript") return undefined;
      if (c.args.includes("-e") && c.args[0] === "-e") return { stdout: "" };
      if (c.args[3]?.includes("CGWindowListCopyWindowInfo")) return { stdout: windows };
      return opts.click ?? { stdout: "OK\n" };
    },
    { frame: () => opts.freshFrame ?? png(4112, 2580) },
  );
}
function seedFrom(name: string, buf = png(4112, 2580)) {
  fs.mkdirSync(path.join(tmp, ".workflow", "shots"), { recursive: true });
  fs.writeFileSync(path.join(tmp, ".workflow", "shots", `${name}.png`), buf);
}

test("click: activates Herdr, takes a fresh pre shot, converts the point and posts one click", () => {
  seedFrom("base");
  const a = clickDeps(WINDOW_JSON);
  assert.equal(main(["click", "400", "600", "--from", "base"], a.d), 0, a.err.join("|"));
  const names = a.calls.map((c) => (c.cmd === "herdr-app" ? "shot" : c.args.includes("-e") && c.args[0] === "-e" ? "activate" : c.args[3]?.includes("CGWindow") ? "list" : "click"));
  assert.deepEqual(names, ["activate", "list", "shot", "click"]);
  assert.ok(a.calls[2].args[1].endsWith("base-pre.png"));
  assert.deepEqual(a.calls[3].args.slice(-2), ["200", String(39 + 300)]);
  assert.match(a.out[0], /clicked screen 200,339/);
});

test("click --shot takes a picture after the click", () => {
  seedFrom("base");
  const a = clickDeps(WINDOW_JSON);
  assert.equal(main(["click", "400", "600", "--from", "base", "--shot", "after"], a.d), 0);
  assert.ok(a.calls.at(-1)?.args[1].endsWith("after.png"));
});

test("click refuses, and posts nothing, when a window covers the point, the size changed, no Herdr window exists, or the shot is missing", () => {
  seedFrom("base");
  const clicks = (x: ReturnType<typeof clickDeps>) => x.calls.filter((c) => c.args.includes("-l") && !c.args[3]?.includes("CGWindow"));
  const covered = clickDeps(COVERED_JSON);
  assert.equal(main(["click", "400", "1400", "--from", "base"], covered.d), 1); // point 200,739 lies inside Notes (100..600, 600..1000)
  assert.match(covered.err[0], /covered by Notes/);
  assert.equal(clicks(covered).length, 0);
  const resized = clickDeps(WINDOW_JSON, { freshFrame: png(4000, 2580) });
  assert.equal(main(["click", "400", "600", "--from", "base"], resized.d), 1);
  assert.match(resized.err[0], /size changed/);
  assert.equal(clicks(resized).length, 0);
  const none = clickDeps("[]");
  assert.equal(main(["click", "400", "600", "--from", "base"], none.d), 1);
  assert.match(none.err[0], /no on-screen Herdr window/);
  const missing = clickDeps(WINDOW_JSON);
  assert.equal(main(["click", "400", "600", "--from", "nope"], missing.d), 1);
  assert.match(missing.err[0], /no shot nope\.png/);
  const outside = clickDeps(WINDOW_JSON);
  assert.equal(main(["click", "9000", "600", "--from", "base"], outside.d), 1);
  assert.match(outside.err[0], /outside the shot/);
  assert.equal(clicks(outside).length, 0);
});

test("click reports a missing Accessibility right; bad arguments and other platforms fail", () => {
  seedFrom("base");
  const a = clickDeps(WINDOW_JSON, { click: { stdout: "NOACCESS\n" } });
  assert.equal(main(["click", "400", "600", "--from", "base"], a.d), 1);
  assert.match(a.err[0], /Accessibility/);
  for (const bad of [[], ["1", "2"], ["1", "--from", "base"], ["1", "2", "--from", "../x"], ["a", "2", "--from", "base"]]) {
    assert.equal(main(["click", ...bad], clickDeps(WINDOW_JSON).d), 1, JSON.stringify(bad));
  }
  const l = deps(() => undefined, { platform: "linux" });
  assert.equal(main(["click", "1", "2", "--from", "base"], l.d), 1);
  assert.deepEqual(l.err, ["click: macOS only"]);
  assert.equal(l.calls.length, 0);
});
