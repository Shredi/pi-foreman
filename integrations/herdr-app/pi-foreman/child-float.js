// The child-page window has three independent copies: the click can come from the sidebar or
// All Pages, and the title bar owns the close hook. Shared state contains terminal IDs, not URLs.
import { appHome, closeOverlay, openOverlay, run, setShared, shared, terminals, window, writeTextFile } from "herdr";
import { randomUUID } from "crypto";
import { exists, unlink } from "fs/promises";
import { floatSignalPath, floatViewerArgv, platformOf } from "./opener.js";
import { sameTerminal, termId } from "./logic.js";

const KEY = "pi-foreman.floatOwner";
// Copies share this module. Unlike Herdr's shared store and localStorage, it is not persisted.
let liveBoot;
const GRACE = 3000;
const ORPHAN_IO_GRACE = 20000; // Bound recovery of abandoned host I/O, not live page requests.
const STEP = 100;
const ignore = (f) => { try { return f(); } catch { /* UI or storage unavailable */ } };
const live = () => terminals().filter((t) => t.state === "live" && termId(t.address) && !t.address.includes("/"));
const present = (id) => live().some((t) => sameTerminal(t.address, id));
const labels = ({ child, token }) => ({ "pi-foreman-role": "float-viewer", "pi-foreman-child": child, "pi-foreman-token": token });

function state() {
  const saved = shared(KEY) ?? ignore(() => JSON.parse(globalThis.localStorage.getItem(KEY)));
  return { bootId: saved?.bootId ?? null, seqByChild: { ...saved?.seqByChild }, activeByChild: { ...saved?.activeByChild }, viewers: { ...saved?.viewers } };
}

function pageRequest(key, seq, bootId) {
  return { key, seq, bootId, isCurrent: (s = state()) => s.bootId === bootId && Object.hasOwn(s.seqByChild, key) && s.seqByChild[key] === seq };
}

const viewerRequest = (v) => pageRequest(v.child, v.gen, v.createdBoot);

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
  constructor(opener, hc, canFloat) {
    this.opener = opener;
    this.hc = hc;
    this.canFloat = canFloat;
    this.caller = randomUUID();
    this.requests = new Map();
  }

  // The token set belongs to this sidebar boot, not to the state observed when its timer fires.
  start(cx, finishPage) {
    this.finishPage = finishPage;
    this.watching = new Set();
    const s = state();
    this.inherited = new Set(Object.keys(s.viewers));
    this.bootId = s.bootId = randomUUID();
    save(s);
    liveBoot = this.bootId;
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

  begin(key) {
    if (this.closed) return null;
    const s = state();
    const seq = (Object.hasOwn(s.seqByChild, key) ? s.seqByChild[key] : 0) + 1;
    s.seqByChild = { ...s.seqByChild, [key]: seq };
    const request = pageRequest(key, seq, s.bootId);
    this.requests.set(key, request);
    save(s);
    return request;
  }

  closeCaller() {
    this.closed = true;
    const s = state();
    let changed = false;
    // Revoke only our current tokens. This is visible even to a watchdog running in another view.
    for (const request of this.requests.values()) if (request.isCurrent(s)) {
      s.seqByChild[request.key]++;
      changed = true;
    }
    this.requests.clear();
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
    if (!sameTerminal(v?.child, child) || s.activeByChild[child] !== token || v.gen !== gen || v.state !== "active") return;
    // A surviving bar can re-adopt its window after a new boot, but cannot acknowledge a stale click.
    const current = viewerRequest(v).isCurrent(s);
    if (!current && v.createdBoot === s.bootId) return;
    if (!v.mounted || v.bootId !== s.bootId) {
      patch(token, { mounted: true, bootId: s.bootId });
      if (!v.mounted && current) return v.watch?.page;
    }
  }

  close({ child, token, gen }, byButton) {
    const s = state();
    if (!termId(child)) return;
    const v = s.viewers[s.activeByChild[child]];
    if (!sameTerminal(v?.child, child) || v.token !== token || v.gen !== gen || v.state !== "active") return;
    const viewerPresent = present(v.viewer);
    const earlyExit = !byButton && present(child) && !viewerPresent;
    // Cancel a watchdog on a genuine close, but not a newer click already in flight or an auto-close
    // caused by the viewer disappearing while the child is still alive.
    if (!earlyExit && viewerRequest(v).isCurrent(s)) s.seqByChild[child]++;
    const killIssued = viewerPresent && !!liveBoot && v.createdBoot === liveBoot;
    s.viewers[token] = { ...v, state: "closing", killIssued, watch: earlyExit ? v.watch : null };
    save(s);
    if (killIssued) {
      try { run("terminal.kill", { terminal: v.viewer }); }
      catch { patch(token, { killIssued: false }); }
    }
  }

  async open(request, url, title, page, fallback, cx) {
    const { key: child, seq, bootId, isCurrent } = request;
    if (!isCurrent()) return false;
    let token;
    const paneLess = () => this.canFloat(child);
    const cancel = () => { if (token) patch(token, { state: "closing", watch: null }); return false; };
    const recover = async (reason) => {
      if (!isCurrent()) return cancel();
      if (token) {
        cancel();
        await this.reap(token, cx);
        if (!isCurrent()) return false;
      }
      return fallback(reason);
    };
    try {
      const { bin } = await this.opener.pluginBinary(isCurrent);
      if (!isCurrent()) return cancel();
      if (!bin) return recover("browser pane: plugin not available");
      if (!paneLess()) return recover("child session is no longer pane-less");
      const app = appHome();
      token = randomUUID();
      const s = state();
      const entry = { token, child, viewer: null, gen: seq, caller: this.caller, startedAt: Date.now(), createdBoot: bootId, bootId: null, mounted: false, state: "spawning", runPending: true, signalPath: floatSignalPath(app, token), openAttempted: false, browserBin: bin };
      s.viewers[token] = entry;
      save(s);
      const args = floatViewerArgv(platformOf(window), app, bin, entry.signalPath);
      const result = await this.hc(["run", "--json", "--bg", "--no-notify", "--rm", ...Object.entries(labels(entry)).flatMap(([k, v]) => ["--label", `${k}=${v}`]), "--", ...args]);
      const viewer = result?.code === 0 ? termId(ignore(() => JSON.parse(result.stdout)?.address)) : null;
      // Even a stale reply can identify its own launcher for cleanup. It cannot open anything.
      const current = isCurrent();
      patch(token, { runPending: false, ...(viewer ? { viewer } : {}), ...(!current ? { state: "closing" } : {}) });
      if (!current) return false;
      if (!viewer) return recover("browser viewer could not start");
      if (!paneLess()) return recover("child session is no longer pane-less");
      const seenLive = present(viewer);
      patch(token, { openAttempted: true });
      const opened = await this.opener.openViewer(bin, viewer, url, isCurrent);
      if (!isCurrent()) return cancel();
      if (!opened.ok) return recover(opened.why);
      // A successful plugin reply does not prove that the launcher is still alive.
      // If hc cannot answer, leave the liveness check to the mount watchdog.
      const viewerAlive = await this.matchesViewer(entry, viewer).catch(() => null);
      if (!isCurrent()) return cancel();
      if (viewerAlive === false) return recover("browser viewer ended before opening the window");
      if (!paneLess()) return recover("child session is no longer pane-less");
      patch(token, { signalPending: true });
      try { await writeTextFile(entry.signalPath, "1", null); }
      finally { patch(token, { signalPending: false, ...(!isCurrent() ? { state: "closing" } : {}) }); }
      if (!isCurrent()) return false;
      if (!paneLess()) return recover("child session is no longer pane-less");
      const next = state();
      const old = next.activeByChild[child];
      next.activeByChild = { ...next.activeByChild, [child]: token };
      if (next.viewers[old]) next.viewers[old] = { ...next.viewers[old], state: "closing" };
      // The bar may acknowledge immediately; the sidebar watches even when All Pages closes.
      // Hand off only the page identity for the seen mark and fallback, never `url`.
      const watch = { page, seenLive, deadline: Date.now() + GRACE };
      next.viewers[token] = { ...next.viewers[token], state: "active", watch };
      save(next);
      // Herdr 0.1.21 cannot pane.focus a terminal in a pane-less layout overlay.
      const overlay = openOverlay(windowSpec(next.viewers[token], title));
      const armed = state().viewers[token]?.watch;
      if (armed) patch(token, { watch: { ...armed, overlay } });
    } catch {
      return recover("browser viewer could not open the page");
    }
    return false; // after dispatch, the sidebar alone owns the mount watchdog and its fallback
  }

  sweep(cx) {
    const s = state();
    if (this.closed || s.bootId !== this.bootId) return;
    mirror(s); // localStorage is per copy; keep the long-lived sidebar's mirror in step too.
    for (const v of Object.values(s.viewers)) {
      if (this.inherited.has(v.token) || this.watching.has(v.token)) continue;
      const request = viewerRequest(v);
      if (v.state === "spawning") {
        // Until handoff, the live click owns fallback regardless of how long startup takes.
        if (request.isCurrent(s)) continue;
        patch(v.token, { state: "closing" });
      } else if (v.watch) {
        if (request.isCurrent(s)) {
          this.watching.add(v.token);
          cx.spawn(async (cx) => {
            try { await this.watchMount(v, request, cx); } finally { this.watching.delete(v.token); }
          });
          continue;
        }
        if (!this.disarm(v)) continue;
      } else if (v.state !== "closing") continue;
      if (v.reaping?.bootId !== s.bootId) cx.spawn((cx) => this.reap(v.token, cx));
    }
  }

  disarm(v) {
    // Closing All Pages revokes its request, not a window that already mounted and is still alive.
    const keep = v.state === "active" && v.mounted && present(v.viewer);
    patch(v.token, keep ? { watch: null } : { state: "closing", watch: null });
    return !keep;
  }

  async watchMount(entry, request, cx) {
    const { token, child, viewer, watch } = entry;
    const { isCurrent } = request;
    let seenLive = watch.seenLive;
    let reason = "browser window did not mount";
    try {
      for (let left = Math.min(GRACE, watch.deadline - Date.now()); isCurrent() && !this.closed && left > 0; left -= STEP) {
        const v = state().viewers[token];
        if (!v?.watch) return;
        const isLive = present(viewer);
        if (!present(child) || (!isLive && seenLive) || v.state !== "active") {
          reason = "browser viewer ended before opening the window";
          break;
        }
        seenLive ||= isLive;
        await cx.sleep(Math.min(left, STEP));
      }
    } catch { reason = "browser window could not be checked"; }
    const s = state();
    if (this.closed || s.bootId !== this.bootId) return;
    const v = s.viewers[token];
    if (!v?.watch) return;
    if (!isCurrent(s)) { this.disarm(v); return; }
    if (v.state === "active" && v.mounted && v.bootId === this.bootId && present(viewer) && present(child)) {
      patch(token, { watch: null });
      return;
    }
    // Claim the fallback before cleanup. Cleanup is sidebar-owned even if the caller now closes.
    patch(token, { state: "closing", watch: null });
    ignore(() => closeOverlay(v.watch.overlay));
    await this.reap(token, cx);
    if (!this.closed && isCurrent()) return this.finishPage(watch.page, cx, request, reason);
  }

  async matchesViewer(v, id) {
    if (!termId(id)) return false;
    const r = await this.hc(["get", id, "--json"]);
    if (r?.code === 3) return false; // hc's not_found; other failures must not drop the saved id.
    if (r?.code !== 0) throw new Error("terminal labels unavailable");
    const doc = JSON.parse(r.stdout);
    return doc?.state === "live" && Object.entries(labels(v)).every(([k, value]) => doc.labels?.[k] === value);
  }

  async verifiedViewer(v, owns) {
    if (termId(v.viewer)) return await this.matchesViewer(v, v.viewer) ? v.viewer : null;
    let failure;
    for (const t of live()) if (!t.status) {
      if (!owns()) return null;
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
    const owns = (now = state()) => now.bootId === s.bootId && now.viewers[token]?.reaping?.caller === this.caller;
    let done = false;
    let retryKill = false;
    let handledViewer = v.viewer;
    try {
      // The app snapshot can lag both spawn and exit. Confirm ownership and wait for exit at hc.
      const viewer = await this.verifiedViewer(v, owns);
      const checked = state();
      // Compare the saved identity, including the absent pre-ID state, to detect a late hc run reply.
      if (!owns(checked) || termId(checked.viewers[token].viewer) !== termId(v.viewer)) return;
      if (!viewer && checked.viewers[token].runPending && Date.now() - v.startedAt < ORPHAN_IO_GRACE) return;
      if (viewer) {
        if (!termId(v.viewer)) patch(token, { viewer });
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
      if (afterExit.viewers[token].signalPending && Date.now() - v.startedAt < ORPHAN_IO_GRACE) return;
      try { await unlink(v.signalPath); } catch (e) { if (owns() && await exists(v.signalPath)) throw e; }
      if (!owns()) return;
      if (v.openAttempted) {
        const bin = v.browserBin ?? (await this.opener.pluginBinary(owns)).bin;
        if (bin && owns()) await this.opener.gcViewers(bin, owns);
      }
      done = true;
    } catch { /* retry closing from the sidebar, or recover on its next boot */ }
    finally {
      const now = state();
      if (owns(now)) {
        // A late hc run reply may have saved an id while the pre-ID scan or unlink was pending.
        if (done && termId(now.viewers[token].viewer) === termId(handledViewer)) {
          delete now.viewers[token];
          if (now.activeByChild[v.child] === token) delete now.activeByChild[v.child];
        } else now.viewers[token] = { ...now.viewers[token], reaping: null, ...(retryKill ? { killIssued: false } : {}) };
        save(now);
      }
    }
  }
}
