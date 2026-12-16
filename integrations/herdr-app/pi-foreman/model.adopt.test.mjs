import test from "node:test";
import assert from "node:assert/strict";
import { ORPHANS, adoptOrphans } from "./model.js";
import { sess, treeOf } from "./fixtures.mjs";

test("ORPHANS is a sentinel string that is not a terminal address", () => {
  assert.equal(typeof ORPHANS, "string");
  assert.ok(ORPHANS.length > 0);
});

test("restart case: reparents a live child to its radar parent's present terminal without mutating input", () => {
  const raw = [
    { address: "t-new", state: "live", name: "round" },
    { address: "t-kid", state: "live", parent: "t-old", name: "fm-kid-111111" },
  ];
  const snap = structuredClone(raw);
  const tree = [treeOf(sess("r-new", "round", { hcTerminal: "t-new" }, [
    sess("fm-kid-111111", "kid", { hcTerminal: "t-kid", parent: "r-new" }),
  ]))];
  const out = adoptOrphans(raw, tree, ["t-new"]);
  assert.deepEqual(raw, snap, "input records are not mutated");
  assert.notEqual(out, raw);
  assert.equal(out.find((t) => t.address === "t-kid").parent, "t-new");
  assert.equal(out.find((t) => t.address === "t-kid").orphan, undefined);
});

test("restart from a grandchild: rejects a cycle even through listed tabs and tries the next radar ancestor", () => {
  const raw = [
    { address: "t-a", state: "live", parent: "t-c" },
    { address: "t-b", state: "live", parent: "t-old" },
    { address: "t-c", state: "live", parent: "t-b" },
  ];
  const round = sess("a", "resumed", { hcTerminal: "t-a" }, [
    sess("b", "waiting", { hcTerminal: "t-b" }, [sess("c", "caller", { hcTerminal: "t-c" })]),
  ]);
  assert.deepEqual(adoptOrphans(raw, [treeOf(round)], ["t-b", "t-c"]), raw);
  const ancestor = { address: "t-top", state: "live" };
  const tree = [treeOf(sess("top", "top", { hcTerminal: ancestor.address }, [round]))];
  const out = adoptOrphans([...raw, ancestor], tree, ["t-b", "t-c", ancestor.address]);
  assert.deepEqual(out, [raw[0], { ...raw[1], parent: ancestor.address }, raw[2], ancestor]);
});

test("cycle check follows parent links adopted earlier in the same pass", () => {
  const raw = [
    { address: "t-a", state: "live", parent: "t-c" },
    { address: "t-x", state: "live", parent: "t-old" },
    { address: "t-b", state: "live", parent: "t-old" },
    { address: "t-c", state: "live", parent: "t-b" },
  ];
  const tree = [treeOf(sess("a", "resumed", { hcTerminal: "t-a" }, [
    sess("x", "intermediate", { hcTerminal: "t-x" }, [
      sess("b", "waiting", { hcTerminal: "t-b" }, [sess("c", "caller", { hcTerminal: "t-c" })]),
    ]),
  ]))];
  const out = adoptOrphans(raw, tree, ["t-c"]);
  assert.deepEqual(out, [raw[0], { ...raw[1], parent: "t-a" }, { ...raw[2], parent: ORPHANS, orphan: true }, raw[3]]);
});

test("adoption does not restore a radar parent-key edge rejected by buildTree", () => {
  const raw = [
    { address: "t-a", state: "live", parent: "t-old" },
    { address: "t-b", state: "live" },
  ];
  const root = treeOf(sess("a", "a", { hcTerminal: "t-a", parent: "b" }, [
    sess("b", "b", { hcTerminal: "t-b" }),
  ]));
  assert.equal(root.key, "a", "buildTree leaves a at the root rather than cycling back through b");
  assert.deepEqual(adoptOrphans(raw, [root], ["t-a", "t-b"]), raw);
});

test("chain case: when radar parent has no present terminal, walks up to grandparent", () => {
  const raw = [
    { address: "t-top", state: "live" },
    { address: "t-kid", state: "live", parent: "t-old" },
  ];
  const tree = [treeOf(sess("top", "top", { hcTerminal: "t-top" }, [
    sess("mid", "mid", { hcTerminal: "t-mid-gone", parent: "top" }, [
      sess("kid", "kid", { hcTerminal: "t-kid", parent: "mid" }),
    ]),
  ]))];
  const out = adoptOrphans(raw, tree, ["t-top"]);
  assert.equal(out.find((t) => t.address === "t-kid").parent, "t-top");
});

test("parent present in terminals but unreachable (parentless pane-less round) is skipped for next ancestor or ORPHANS", () => {
  const raw = [
    { address: "t-top", state: "live" },
    { address: "t-unreach", state: "live" }, // parentless, not a listed agent
    { address: "t-kid", state: "live", parent: "t-old" },
    { address: "t-kid2", state: "live", parent: "t-old" },
  ];
  const tree = [
    treeOf(sess("top", "top", { hcTerminal: "t-top" }, [
      sess("unreach", "unreach", { hcTerminal: "t-unreach", parent: "top" }, [
        sess("kid", "kid", { hcTerminal: "t-kid", parent: "unreach" }),
      ]),
    ])),
    treeOf(sess("unreach-root", "unreach-root", { hcTerminal: "t-unreach" }, [
      sess("kid2", "kid2", { hcTerminal: "t-kid2", parent: "unreach-root" }),
    ])),
  ];
  const out = adoptOrphans(raw, tree, ["t-top"]);
  assert.equal(out.find((t) => t.address === "t-kid").parent, "t-top");
  const kid2 = out.find((t) => t.address === "t-kid2");
  assert.equal(kid2.parent, ORPHANS);
  assert.equal(kid2.orphan, true);
});

test("listed parent missing from terminal snapshot keeps child unchanged, and can adopt via radar", () => {
  const raw = [
    { address: "t-direct", state: "live", parent: "t-tab-missing" },
    { address: "t-adopt", state: "live", parent: "t-old" },
  ];
  const tree = [treeOf(sess("p", "p", { hcTerminal: "t-tab-missing" }, [
    sess("c", "c", { hcTerminal: "t-adopt", parent: "p" }),
  ]))];
  const out = adoptOrphans(raw, tree, ["t-tab-missing"]);
  assert.equal(out.find((t) => t.address === "t-direct").parent, "t-tab-missing");
  assert.equal(out.find((t) => t.address === "t-adopt").parent, "t-tab-missing");
});

test("a radar node with no present, reachable local ancestor gets ORPHANS and orphan: true", () => {
  const raw = [{ address: "t-kid", state: "live", parent: "t-gone" }];
  const tree = [treeOf(sess("k", "kid", { hcTerminal: "t-kid" }))];
  const out = adoptOrphans(raw, tree, []);
  assert.deepEqual(out, [{ address: "t-kid", state: "live", parent: ORPHANS, orphan: true }]);
});

test("unchanged cases: no radar node (shell or pi mirror), no parent, remote address, closed terminal", () => {
  const raw = [
    { address: "t-shell", state: "live", parent: "t-gone" },
    { address: "t-mirror", state: "live", parent: "t-gone", agent: "pi" },
    { address: "t-noparent", state: "live" },
    { address: "t-emptyparent", state: "live", parent: "" },
    { address: "box1/t1", state: "live", parent: "t-gone" },
    { address: "t-closed", state: "closed", parent: "t-gone" },
  ];
  const tree = [
    treeOf(sess("np", "np", { hcTerminal: "t-noparent" })),
    treeOf(sess("ep", "ep", { hcTerminal: "t-emptyparent" })),
    treeOf(sess("cl", "cl", { hcTerminal: "t-closed" })),
    treeOf(sess("rm", "rm", { machine: "box1", hcTerminal: "box1/t1" })),
  ];
  const out = adoptOrphans(raw, tree, []);
  assert.deepEqual(out, raw);
});

test("listed agent with gone parent is adopted when a reachable ancestor exists, never ORPHANS", () => {
  const raw = [
    { address: "t-top", state: "live" },
    { address: "t-tab-adopted", state: "live", parent: "t-gone" },
    { address: "t-tab-alone", state: "live", parent: "t-gone" },
  ];
  const tree = [
    treeOf(sess("top", "top", { hcTerminal: "t-top" }, [
      sess("sub", "sub", { hcTerminal: "t-tab-adopted", parent: "top" }),
    ])),
    treeOf(sess("alone", "alone", { hcTerminal: "t-tab-alone" })),
  ];
  const out = adoptOrphans(raw, tree, ["t-top", "t-tab-adopted", "t-tab-alone"]);
  assert.equal(out.find((t) => t.address === "t-tab-adopted").parent, "t-top");
  assert.equal(out.find((t) => t.address === "t-tab-adopted").orphan, undefined);
  assert.equal(out.find((t) => t.address === "t-tab-alone").parent, "t-gone");
  assert.equal(out.find((t) => t.address === "t-tab-alone").orphan, undefined);
});

test("long label over 22 slug characters before live file is adopted through radar hcTerminal address", () => {
  const longLabel = "very-long-child-session-label-over-22-chars";
  const raw = [
    { address: "t-new", state: "live" },
    { address: "t-trust", state: "live", parent: "t-old", name: "fm-very-long-child-ses-abcdef" },
  ];
  const tree = [treeOf(sess("r-new", "round", { hcTerminal: "t-new" }, [
    sess("fm-other-key", longLabel, { hcTerminal: "t-trust", parent: "r-new" }),
  ]))];
  const out = adoptOrphans(raw, tree, ["t-new"]);
  assert.equal(out.find((t) => t.address === "t-trust").parent, "t-new");
});

test("lost or stale radar node with a live terminal decides placement, while done/closed/remote nodes do not match", () => {
  const raw = [
    { address: "t-new", state: "live" },
    { address: "t-lost", state: "live", parent: "t-old" },
    { address: "t-stale", state: "live", parent: "t-old" },
    { address: "t-done", state: "live", parent: "t-old" },
    { address: "t-closed", state: "live", parent: "t-old" },
  ];
  const tree = [treeOf(sess("r-new", "round", { hcTerminal: "t-new" }, [
    sess("k-lost", "lost-kid", { hcTerminal: "t-lost", state: "lost", parent: "r-new" }),
    sess("k-stale", "stale-kid", { hcTerminal: "t-stale", state: "stale", parent: "r-new" }),
    sess("k-done", "done-kid", { hcTerminal: "t-done", state: "done", parent: "r-new" }),
    sess("k-closed", "closed-kid", { hcTerminal: "t-closed", state: "closed", parent: "r-new" }),
  ]))];
  const out = adoptOrphans(raw, tree, ["t-new"]);
  assert.equal(out.find((t) => t.address === "t-lost").parent, "t-new");
  assert.equal(out.find((t) => t.address === "t-stale").parent, "t-new");
  assert.equal(out.find((t) => t.address === "t-done").parent, "t-old");
  assert.equal(out.find((t) => t.address === "t-closed").parent, "t-old");
});

test("chain of orphans: child of an orphan adopts orphan parent regardless of terminal array order", () => {
  const raw = [
    { address: "t-b", state: "live", parent: "t-gone" },
    { address: "t-a", state: "live", parent: "t-gone" },
  ];
  const tree = [treeOf(sess("a", "a", { hcTerminal: "t-a" }, [
    sess("b", "b", { hcTerminal: "t-b", parent: "a" }),
  ]))];
  const out = adoptOrphans(raw, tree, []);
  const a = out.find((t) => t.address === "t-a");
  const b = out.find((t) => t.address === "t-b");
  assert.equal(a.parent, ORPHANS);
  assert.equal(a.orphan, true);
  assert.equal(b.parent, "t-a");
  assert.equal(b.orphan, undefined);
});

test("reused hcTerminal: adoptOrphans prefers a non-ended node over an ended lost node", () => {
  const raw = [
    { address: "t-parent", state: "live" },
    { address: "t5", state: "live", parent: "t-old" },
  ];
  const tree = [
    treeOf(sess("ended", "old-lost", { hcTerminal: "t5", state: "lost" })),
    treeOf(sess("p", "parent", { hcTerminal: "t-parent" }, [
      sess("open-kid", "new-lost", { hcTerminal: "t5", state: "lost", regOpen: true, parent: "p" }),
    ])),
  ];
  const out = adoptOrphans(raw, tree, ["t-parent"]);
  assert.equal(out.find((t) => t.address === "t5").parent, "t-parent");
  assert.equal(out.find((t) => t.address === "t5").orphan, undefined);
});
