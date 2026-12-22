// The child-page window has three independent copies: the click can come from the sidebar or
// All Pages, and the title bar owns the close hook. Shared state contains terminal IDs, not URLs.
import { appHome, closeOverlay, openOverlay, panes, run, setShared, shared, terminals, window, writeTextFile } from "herdr";
import { randomUUID } from "crypto";
import { exists, unlink } from "fs/promises";
import { floatSignalPath, floatViewerArgv, platformOf } from "./opener.js";

const KEY = "pi-foreman.floatOwner";
const GRACE = 3000;
const SPAWN_DEADLINE = 20000; // The launcher gives up 15 s after it starts waiting for the signal.
const STEP = 100;
const ignore = (f) => { try { return f(); } catch { /* UI or storage unavailable */ } };
const live = () => terminals().filter((t) => t.state === "live" && typeof t.address === "string" && !t.address.includes("/"));
const present = (id) => live().some((t) => t.address === id);
const labels = ({ child, token }) => ({ "pi-foreman-role": "float-viewer", "pi-foreman-child": child, "pi-foreman-token": token });

function state() {
  const saved = shared(KEY) ?? ignore(() => JSON.parse(globalThis.localStorage.getItem(KEY)));
  return { bootId: saved?.bootId ?? null, seqByChild: { ...saved?.seqByChild }, activeByChild: { ...saved?.activeByChild }, viewers: { ...saved?.viewers } };
}

function save(s) {
  setShared(KEY, s);
  mirror(s);
}

function mirror(s) {
  ignore(() => {
    const storage = globalThis.localStorage;
    const text = JSON.stringify(s);
    if (storage.getItem(KEY) !== text) storage.setItem(KEY, text);
  });
}

function patch(token, changes) {
  const s = state();
  if (!s.viewers[token]) return;
  s.viewers[token] = { ...s.viewers[token], ...changes };
  save(s);
}

function windowSpec(entry, title) {
  const { child, viewer, token, gen } = entry;
  const block = (content) => ({ type: "block", content });
  return {
    kind: "window", key: `pi-foreman.child-page:${child}`, width: 0.9, height: 0.8,
    layout: { type: "column", children: [
      { ...block({ mod: "pi-foreman", props: { view: "child-page-bar", child, token, gen, title } }), size: { px: 32 } },
      { type: "row", children: [block({ terminal: child }), block({ terminal: viewer })] },
    ] },
  };
}

export class ChildFloats {
  constructor(opener, hc) {
    this.opener = opener;
    this.hc = hc;
    this.caller = randomUUID();
  }

  // The token set belongs to this sidebar boot, not to the state observed when its timer fires.
  start(cx, finishPage) {
    this.finishPage = finishPage;
    this.watching = new Set();
    const s = state();
    this.inherited = new Set(Object.keys(s.viewers));
    this.bootId = s.bootId = randomUUID();
    save(s);
    if (this.inherited.size) cx.spawn(async (cx) => {
      await cx.sleep(GRACE);
      if (state().bootId !== this.bootId) return;
      for (const token of this.inherited) {
        const v = state().viewers[token];
        if (v) patch(token, v.mounted && v.bootId === this.bootId ? { watch: null } : { state: "closing", watch: null });
      }
      this.inherited.clear();
      this.sweep(cx);
    });
  }

  begin(child) {
    const s = state();
    const seq = (s.seqByChild[child] ?? 0) + 1;
    s.seqByChild[child] = seq;
    save(s);
    return { child, seq, current: () => !this.closed && state().seqByChild[child] === seq };
  }

  closeCaller() {
    this.closed = true;
    const s = state();
    let changed = false;
    for (const v of Object.values(s.viewers)) {
      const spawning = v.caller === this.caller && v.state === "spawning";
      const reaping = v.reaping?.caller === this.caller;
      if (!spawning && !reaping) continue;
      s.viewers[v.token] = { ...v, ...(spawning ? { state: "closing" } : {}), ...(reaping ? { reaping: null } : {}) };
      changed = true;
    }
    if (changed) save(s);
  }

  mount({ child, token, gen }) {
    const s = state();
    const v = s.viewers[token];
    if (s.activeByChild[child] === token && v?.gen === gen && v.state === "active" && (!v.mounted || v.bootId !== s.bootId)) {
      patch(token, { mounted: true, bootId: s.bootId });
      if (!v.mounted && s.seqByChild[child] === gen) return v.watch?.page;
    }
  }

  close({ child, token, gen }, byButton) {
    const s = state();
    const v = s.viewers[s.activeByChild[child]];
    if (!v || v.token !== token || v.gen !== gen || v.state !== "active") return;
    const viewerPresent = present(v.viewer);
    const earlyExit = !byButton && present(child) && !viewerPresent;
    // Cancel a watchdog on a genuine close, but not a newer click already in flight or an auto-close
    // caused by the viewer disappearing while the child is still alive.
    if (!earlyExit && s.seqByChild[child] === gen) s.seqByChild[child]++;
    s.viewers[token] = { ...v, state: "closing", killIssued: viewerPresent, watch: earlyExit ? v.watch : null };
    save(s);
    if (viewerPresent) {
      try { run("terminal.kill", { terminal: v.viewer }); }
      catch { patch(token, { killIssued: false }); }
    }
  }

  async open(request, url, title, page, fallback, cx) {
    const { child, seq, current } = request;
    let token;
    let overlay;
    const spawning = () => {
      const v = state().viewers[token];
      return current() && v?.state === "spawning" && Date.now() - v.startedAt < SPAWN_DEADLINE;
    };
    const paneLess = () => present(child) && !panes().some((p) => p.terminal === child);
    const cancel = () => { if (token) patch(token, { state: "closing", watch: null }); return false; };
    const recover = async (reason) => {
      if (!current()) return cancel();
      if (token) {
        cancel();
        if (overlay) ignore(() => closeOverlay(overlay));
        await this.reap(token, cx);
        if (!current()) return false;
      }
      return fallback(reason);
    };
    try {
      const { bin } = await this.opener.pluginBinary();
      if (!current()) return cancel();
      if (!bin) return recover("browser pane: plugin not available");
      if (!paneLess()) return recover("child session is no longer pane-less");
      const app = appHome();
      token = randomUUID();
      const s = state();
      const entry = { token, child, viewer: null, gen: seq, caller: this.caller, startedAt: Date.now(), createdBoot: s.bootId, bootId: null, mounted: false, state: "spawning", runPending: true, signalPath: floatSignalPath(app, token), openAttempted: false, browserBin: bin };
      s.viewers[token] = entry;
      save(s);
      const args = floatViewerArgv(platformOf(window), app, bin, entry.signalPath);
      const result = await this.hc(["run", "--json", "--bg", "--no-notify", "--rm", ...Object.entries(labels(entry)).flatMap(([k, v]) => ["--label", `${k}=${v}`]), "--", ...args]);
      const viewer = result?.code === 0 ? ignore(() => JSON.parse(result.stdout)?.address) : null;
      patch(token, { runPending: false, ...(typeof viewer === "string" && viewer ? { viewer } : {}) });
      if (!spawning()) return cancel();
      if (typeof viewer !== "string" || !viewer) return recover("browser viewer could not start");
      if (!paneLess()) return recover("child session is no longer pane-less");
      const seenLive = present(viewer);
      patch(token, { openAttempted: true });
      const opened = await this.opener.openViewer(bin, viewer, url);
      if (!spawning()) return cancel();
      if (!opened.ok) return recover(opened.why);
      // A successful plugin reply does not prove that the launcher is still alive.
      // If hc cannot answer, leave the liveness check to the mount watchdog.
      const viewerAlive = await this.matchesViewer(entry, viewer).catch(() => null);
      if (!spawning()) return cancel();
      if (viewerAlive === false) return recover("browser viewer ended before opening the window");
      if (!paneLess()) return recover("child session is no longer pane-less");
      patch(token, { signalPending: true });
      try { await writeTextFile(entry.signalPath, "1", null); }
      finally { patch(token, { signalPending: false }); }
      if (!spawning()) return cancel();
      if (!paneLess()) return recover("child session is no longer pane-less");
      const next = state();
      const old = next.activeByChild[child];
      next.activeByChild[child] = token;
      if (next.viewers[old]) next.viewers[old] = { ...next.viewers[old], state: "closing" };
      // The bar may acknowledge immediately; the sidebar watches even when All Pages closes.
      // Hand off only the page identity for the seen mark and fallback, never `url`.
      const watch = { page, seenLive, deadline: Date.now() + GRACE };
      next.viewers[token] = { ...next.viewers[token], state: "active", watch };
      save(next);
      // Herdr 0.1.21 cannot pane.focus a terminal in a pane-less layout overlay.
      overlay = openOverlay(windowSpec(next.viewers[token], title));
      const armed = state().viewers[token]?.watch;
      if (armed) patch(token, { watch: { ...armed, overlay } });
      return false; // the title bar marks the page seen when it mounts
    } catch {
      const phase = state().viewers[token]?.state;
      if (!current() || (token && phase !== "spawning" && phase !== "active")) return cancel();
      return recover("browser viewer could not open the page");
    }
  }

  sweep(cx) {
    const s = state();
    if (s.bootId !== this.bootId) return;
    mirror(s); // localStorage is per copy; keep the long-lived sidebar's mirror in step too.
    for (const v of Object.values(s.viewers)) {
      if (this.inherited.has(v.token) || this.watching.has(v.token)) continue;
      if (v.state === "spawning") {
        // A live caller owns the outcome even if the viewer already exited. A close hook,
        // newer request, replacement boot, or the deadline hands abandoned spawns to us.
        if (s.seqByChild[v.child] === v.gen && Date.now() - v.startedAt < SPAWN_DEADLINE) continue;
        patch(v.token, { state: "closing" });
      } else if (v.watch && v.createdBoot === s.bootId) {
        if (s.seqByChild[v.child] === v.gen) {
          this.watching.add(v.token);
          cx.spawn(async (cx) => {
            try { await this.watchMount(v, cx); } finally { this.watching.delete(v.token); }
          });
          continue;
        }
        patch(v.token, { state: "closing", watch: null });
      } else if (v.state !== "closing") continue;
      if (v.reaping?.bootId !== s.bootId) cx.spawn((cx) => this.reap(v.token, cx));
    }
  }

  async watchMount(entry, cx) {
    const { token, child, viewer, gen, watch } = entry;
    const current = () => { const s = state(); return s.bootId === this.bootId && s.seqByChild[child] === gen; };
    const request = { child, seq: gen, current };
    const cancel = () => { if (state().bootId === this.bootId) patch(token, { state: "closing", watch: null }); };
    let seenLive = watch.seenLive;
    let reason = "browser window did not mount";
    try {
      for (let left = Math.min(GRACE, watch.deadline - Date.now()); current() && left > 0; left -= STEP) {
        const v = state().viewers[token];
        if (!v?.watch) return;
        const isLive = present(viewer);
        if (!present(child)) { cancel(); return; }
        if ((!isLive && seenLive) || v.state !== "active") {
          reason = "browser viewer ended before opening the window";
          break;
        }
        seenLive ||= isLive;
        await cx.sleep(Math.min(left, STEP));
      }
    } catch { reason = "browser window could not be checked"; }
    if (!current()) { cancel(); return; }
    if (!present(child)) { cancel(); return; }
    const v = state().viewers[token];
    if (!v?.watch) return;
    if (v.state === "active" && v.mounted && v.bootId === this.bootId && present(viewer)) {
      patch(token, { watch: null });
    } else {
      cancel();
      ignore(() => closeOverlay(v.watch.overlay));
      await this.reap(token, cx);
      if (current()) await this.finishPage(watch.page, cx, request, reason);
    }
  }

  async matchesViewer(v, id) {
    const r = await this.hc(["get", id, "--json"]);
    if (r?.code === 3) return false; // hc's not_found; other failures must not drop the saved id.
    if (r?.code !== 0) throw new Error("terminal labels unavailable");
    const doc = JSON.parse(r.stdout);
    return doc?.state === "live" && Object.entries(labels(v)).every(([k, value]) => doc.labels?.[k] === value);
  }

  async verifiedViewer(v) {
    if (v.viewer) return await this.matchesViewer(v, v.viewer) ? v.viewer : null;
    let failure;
    for (const t of live()) if (!t.status) {
      try { if (await this.matchesViewer(v, t.address)) return t.address; } catch (e) { failure = e; }
    }
    if (failure) throw failure;
    return null;
  }

  async reap(token, cx) {
    const s = state();
    const v = s.viewers[token];
    if (!v || v.state !== "closing" || v.reaping?.bootId === s.bootId || this.closed) return;
    const reaping = { bootId: s.bootId, caller: this.caller };
    patch(token, { reaping });
    const owns = (now) => now.bootId === s.bootId && now.viewers[token]?.reaping?.caller === this.caller;
    let done = false;
    let retryKill = false;
    let handledViewer = v.viewer;
    try {
      // The app snapshot can lag both spawn and exit. Confirm ownership and wait for exit at hc.
      const viewer = await this.verifiedViewer(v);
      const checked = state();
      if (!owns(checked) || checked.viewers[token].viewer !== v.viewer) return;
      if (!viewer && checked.viewers[token].runPending && Date.now() - v.startedAt < SPAWN_DEADLINE) return;
      if (viewer) {
        if (!v.viewer) patch(token, { viewer });
        handledViewer = viewer;
        if (!v.killIssued || v.createdBoot !== s.bootId) {
          if (present(viewer)) run("terminal.kill", { terminal: viewer });
          else {
            // Herdr's terminal.kill also needs a live entry in the app snapshot.
            const result = await this.hc(["kill", viewer, "--json"]);
            if (!owns(state())) return;
            if (result?.code !== 0 && result?.code !== 3) throw new Error("terminal kill failed");
          }
        }
        const deadline = Date.now() + 2000;
        for (;;) {
          await cx.sleep(STEP);
          if (!owns(state())) return;
          const alive = await this.matchesViewer(v, viewer);
          if (!owns(state())) return;
          if (!alive) break;
          if (Date.now() >= deadline) { retryKill = true; return; }
        }
      }
      const afterExit = state();
      if (!owns(afterExit)) return;
      // A canceled writer may still finish in the host. Do not unlink before its write settles.
      if (afterExit.viewers[token].signalPending && Date.now() - v.startedAt < SPAWN_DEADLINE) return;
      try { await unlink(v.signalPath); } catch (e) { if (await exists(v.signalPath)) throw e; }
      if (v.openAttempted && owns(state())) {
        const bin = v.browserBin ?? (await this.opener.pluginBinary()).bin;
        if (bin && owns(state())) await this.opener.gcViewers(bin);
      }
      done = true;
    } catch { /* retry closing from the sidebar, or recover on its next boot */ }
    finally {
      const now = state();
      if (owns(now)) {
        // A late hc run reply may have saved an id while the pre-ID scan or unlink was pending.
        if (done && now.viewers[token].viewer === handledViewer) {
          delete now.viewers[token];
          if (now.activeByChild[v.child] === token) delete now.activeByChild[v.child];
        } else now.viewers[token] = { ...now.viewers[token], reaping: null, ...(retryKill ? { killIssued: false } : {}) };
        save(now);
      }
    }
  }
}
