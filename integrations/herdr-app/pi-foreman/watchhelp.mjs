// Test helper: turns a view built by a test into the watch window's copy. `view` is "watch" and, before each render, the published doc and
// heartbeat are set on it from the view's radar (what the sidebar copy would have written), so the window draws what the sidebar's data holds.
export function asWatch(m) {
  m.view = "watch";
  const draw = m.render;
  m.render = function render(cx) {
    const now = Date.now();
    this.watchDoc = { v: 1, ...this.buildWatch(now), cleared: [] };
    this.clockDoc = this.watchClock(now);
    this.dots ??= new Set();
    return draw.call(this, cx);
  };
  return m;
}
