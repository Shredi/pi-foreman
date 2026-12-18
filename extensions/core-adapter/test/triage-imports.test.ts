import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

test("triage loads without Pi packages", async (t) => {
  const hook = registerHooks({
    resolve(specifier, context, next) {
      assert.doesNotMatch(specifier, /^(?:@earendil-works\/)?pi-/, `${context.parentURL ?? ""} imports ${specifier}`);
      return next(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  const { triageScope } = await import("../triage.ts");
  assert.deepEqual(triageScope({ what: " Work dropped ", why: " Less work " }, []), {
    what: "Work dropped",
    why: "Less work",
    risks: [],
  });
});
