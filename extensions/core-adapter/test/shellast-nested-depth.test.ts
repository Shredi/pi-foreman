import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { parseShell } from "../shellast.ts";

const body = "( ".repeat(260) + "echo fixture" + " )".repeat(260);

test("a command substitution body past the parser limit is marked tooDeep", () => {
  const segments = parseShell(`echo $( ${body})`);
  const error = segments.find((segment) => segment.opaque === "parse_error");
  assert.equal(error?.program, "$(");
  assert.equal(error?.tooDeep, true);
  const syntax = parseShell("echo $( fi )").find((segment) => segment.opaque === "parse_error");
  assert.equal(syntax?.program, "$(");
  assert.equal(syntax?.tooDeep, undefined);
});

test("a forced overflow in the -c parser marks only the inner parse error tooDeep", async (t) => {
  // Substitute just the `parse` import of this instance of shellast. Only the inner call throws.
  const hook = registerHooks({
    resolve(specifier, context, next) {
      const real = next(specifier, context);
      if (specifier !== "unbash" || !context.parentURL?.endsWith("/shellast.ts?nested-overflow")) return real;
      const source = `export * from ${JSON.stringify(real.url)};
        import { parse as actual } from ${JSON.stringify(real.url)};
        export const parse = (text) => {
          if (text === 'echo fixture') throw new RangeError('Maximum call stack size exceeded');
          return actual(text);
        };`;
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    },
  });
  t.after(() => hook.deregister());
  const loaded = await import(String("../shellast.ts?nested-overflow")) as typeof import("../shellast.ts");
  const segments = loaded.parseShell("echo before; bash -c 'echo fixture'; echo after");
  assert.deepEqual(segments.map((s) => [s.program, s.opaque, s.tooDeep]), [
    ["echo", null, undefined], ["bash", "parse_error", true], ["echo", null, undefined],
  ]);
  const syntax = loaded.parseShell("bash -c 'fi'");
  assert.equal(syntax[0].opaque, "parse_error");
  assert.equal(syntax[0].tooDeep, undefined);
});
