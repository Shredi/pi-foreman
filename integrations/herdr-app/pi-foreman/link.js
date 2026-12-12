// The terminal link handler (herdr-app `link_handlers` of mod.json, D15/D16): a Cmd/Ctrl-click on a page link a pi terminal shows opens in the browser pane
// of the tab when the herdr-web-browser plugin is found, through the same opener and owner rules as the sidebar buttons. Anything it does not own passes.
import { exec, readTextFile, writeTextFile, shared, setShared, notify, window, appHome, home, terminals, panes, spaces, run } from "herdr";
import { createOpener, PLUGIN, fileUrl } from "./opener.js";
import { parsePages, pageStamp, MAX_PAGE_CHARS, parsePagePath, pagePath } from "./pages.js";
import { chooseOwner, placedLocal, raiseCalls, servedRoot, rootKey, markSeen } from "./logic.js";
import { remotePage } from "./linkpath.js";
import { joinPath } from "./model.js";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The handler on host calls (`run` is optional; `exec, readTextFile, writeTextFile, shared, setShared, notify, window, appHome, home, terminals, panes, spaces`), so node tests drive it. */
export function createLinkHandler(host) {
  const opener = createOpener({ exec: (c, a, o) => host.exec(c, a, { timeout: o?.timeout }), window: host.window, notify: host.notify, readTextFile: host.readTextFile, writeTextFile: host.writeTextFile, appHome: host.appHome, home: host.home, slotPrefix: "l", placed: (a) => placedLocal(host.panes(), host.spaces(), a), raise: (a) => { for (const [n, g] of raiseCalls(host.panes(), host.spaces(), a)) host.run?.(n, g); } });
  // No timer here: a link handler has no cx and Herdr ends a handler after 30 s (a hung read ends with it).
  const read = (path, machine) => host.readTextFile(path, { on: machine });

  async function markSeenOf(machine, showDir, file) {
    try {
      const idx = parsePages((await read(joinPath(joinPath(showDir, "pages"), "pages.json"), machine)) ?? "");
      const p = idx?.pages.find((x) => x.file === file);
      if (p) host.setShared("pi-foreman.seen", markSeen(host.shared("pi-foreman.seen"), machine, showDir, p.id, pageStamp(p)));
    } catch { /* an unmarked page stays unread */ }
  }

  function owner(source) {
    const live = new Map((host.terminals() ?? []).filter((x) => x && typeof x.address === "string").map((x) => [x.address, x]));
    const isBrowser = (a) => { const x = live.get(a); return x !== undefined && JSON.stringify([x.argv, x.program, x.name, x.template]).includes(PLUGIN); };
    const v = host.shared("pi-foreman.browserOwner");
    const map = isObj(v) ? v : {};
    const tab = source.tab ?? "";
    const r = chooseOwner({ stored: map[tab], live: new Set(live.keys()), isBrowser, tab, focusedTab: tab, focusedTerm: source.terminal, clicked: source.terminal, parentOf: (a) => live.get(a)?.parent ?? null, placed: (a) => placedLocal(host.panes(), host.spaces(), a) });
    if (r.store) host.setShared("pi-foreman.browserOwner", { ...map, [tab]: r.owner });
    return r.owner;
  }

  return async function handleLink(click) {
    try {
      const { link, source } = click ?? {};
      if (!isObj(link) || !isObj(source)) return "pass";
      if (link.kind === "file" && source.machine) {
        const page = remotePage({ raw: link.raw, line: link.line, column: link.column, cwd: source.cwd });
        if (!page) return "pass";
        const path = pagePath(page.showDir, page.file);
        const text = await read(path, source.machine);
        if (typeof text !== "string" || text.length > MAX_PAGE_CHARS) { host.notify({ title: "Could not open the page", body: typeof text === "string" ? "the page is larger than 1 MiB" : "the page could not be read", level: "error" }); return "handled"; }
        const opened = await opener.openCopy(text, { owner: null, remote: true, session: `${source.machine}|${page.showDir}` });
        if (opened) await markSeenOf(source.machine, page.showDir, page.file);
        return "handled";
      }
      const found = await opener.pluginBinary();
      if (!found.bin) return "pass";
      if (source.machine) { await opener.log({ route: "link-pass", reason: "the browser pane works in tabs of this computer only", url: String(link.raw ?? "").slice(0, 300) }); return "pass"; }
      const who = owner(source);
      if (!who) { await opener.log({ route: "link-pass", reason: "browser pane: the clicked terminal sits in no tab of this computer", url: String(link.raw ?? "").slice(0, 300) }); return "pass"; }
      const ctx = { owner: who, remote: false, session: `link|${source.tab ?? ""}` };
      if (link.kind === "url") {
        const root = servedRoot(link.url);
        if (!root) return "pass";
        const opened = await opener.openUrl(link.url, ctx);
        const dir = (host.shared("pi-foreman.pageRoots") ?? {})[rootKey(root) ?? ""];
        if (opened && typeof dir === "string") await markSeenOf(null, dir, link.url.slice(link.url.lastIndexOf("/") + 1));
        return "handled";
      }
      if (link.kind === "file" && typeof link.path === "string") {
        const page = parsePagePath(link.path);
        const url = page ? fileUrl(link.path) : null;
        if (!url) return "pass";
        if (await opener.openUrl(url, ctx)) await markSeenOf(null, page.showDir, page.file);
        return "handled";
      }
      return "pass";
    } catch (e) {
      try { await opener.log({ route: "link-error", reason: String(e?.message ?? e).slice(0, 200) }); } catch { /* nothing more to do */ }
      return "pass";
    }
  };
}

/** The host the real handler runs on; a test checks it has every call the handler uses. */
export const linkHost = { exec, readTextFile, writeTextFile, shared, setShared, notify, window, appHome, home, terminals, panes, spaces, run };
const real = createLinkHandler(linkHost);
export const handleLink = (click) => real(click);
