import { test } from "node:test";
import assert from "node:assert/strict";
import { world, type WorldOpts } from "./_r46world.ts";

test("plan comparison is not seeded by restored facts on fork, then reload", async (t) => {
  const sent: NonNullable<WorldOpts["sent"]> = [];
  const w = world(t, { sent, ceremony: { default: "standard" } });
  let a = await w.adapter("startup");
  const fail = async (text: string) => {
    const r = await a.reviewLaunch();
    assert.equal(r.blocked, null);
    a.endRunRecord(r.id, { verdict: "fail", findings: [{ kind: "defect", text }] });
  };
  const hints = () => sent.filter(({ message }) => message.customType === "pi-foreman-review-comparison");
  await fail("parent evidence");
  await a.down();
  a = await w.adapter("fork");
  await fail("first on fork");
  assert.equal(hints().length, 0);
  await a.down();
  a = await w.adapter("reload");
  await fail("first after reload");
  assert.equal(hints().length, 0);
  await fail("second after reload");
  assert.equal(hints().length, 1);
  assert.match(hints()[0].message.content, /first after reload[\s\S]*second after reload/);
});
