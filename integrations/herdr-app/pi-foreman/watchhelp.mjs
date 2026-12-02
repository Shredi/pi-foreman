// Test helper: turns a view built by a test into the watch window's copy. `view` is "watch" and, before each render, the published doc and
// heartbeat are set on it (after a sidebar render, so the PRs of the session rows it draws are left out) from the view's radar (what the sidebar copy would have written), so the window draws what the sidebar's data holds.
export function asWatch(m) {
  m.view = "watch";
  const draw = m.render;
  m.render = function render(cx) {
    const now = Date.now();
    // The sidebar copy draws first, as in the app: its render stores the set of session rows the window's PR list leaves out.
    const hot = this.hotCard; // the sidebar draws no PR chips, which would end the pointer's rest on one
    this.view = "sidebar";
    try { draw.call(this, cx); } catch { /* a view the sidebar cannot draw: the window shows every PR */ } finally { this.view = "watch"; this.hotCard = hot; }
    this.watchDoc = { v: 1, ...this.buildWatch(now), cleared: [] };
    this.clockDoc = this.watchClock(now);
    this.dots ??= new Set();
    this.marks ??= new Map();
    return draw.call(this, cx);
  };
  return m;
}
