import assert from "node:assert/strict";
import { test } from "node:test";
import { maskKeys } from "../judgereads.ts";
import { redactCommand, redactFileTextLine } from "../trace.ts";

const literals = ["null", "true", "false"].flatMap((word) => [word, `$${word}`]);
const ends = ["", ",", ";", ")", "]", "}", "})"];
const joins = [",", ")", "]", "}", "}{", ")(", ",,", ";", "&", "|", "<", ">"];
const redacted = "[redacted]";
const secret = ["synthetic", "Suffix", 37].join("");
const punctuation = Array.from({ length: 94 }, (_, i) => String.fromCharCode(i + 33)).filter((c) => !/[a-z0-9]/i.test(c));
const punctuationJoins = [...punctuation, ...punctuation.flatMap((a) => punctuation.map((b) => a + b))];

for (const mask of [maskKeys, redactFileTextLine]) {
  const forms = ["password=", "password: ", "--password=", ...(mask === maskKeys ? ["\"password\": ", "auth="] : []), "--password "];
  test(`${mask.name}: unquoted whole null, true and false remain visible`, () => {
    for (const form of forms) for (const literal of literals) for (const end of ends) {
      const line = `${form}${literal}${end}`;
      assert.equal(mask(line), line, line);
    }
  });

  test(`${mask.name}: quotes, longer and joined values, and other cases remain masked`, () => {
    for (const form of forms) for (const literal of literals) for (const end of ends) {
      for (const value of [`'${literal}'`, `"${literal}"`, `${literal}ish`, `${literal}123`, `${literal}-abc`, `${literal}$X`, `${literal}+x`, literal.toUpperCase()]) {
        const line = `${form}${value}${end}`;
        const masked = mask(line);
        assert.ok(masked.startsWith(`${form}${redacted}`), line);
      }
    }
  });

  test(`${mask.name}: an attached quote keeps the original masking boundaries`, () => {
    for (const form of forms) for (const literal of literals) for (const join of ['"abc"', '"abc"tail', "'abc'", "'abc'tail", '"abc', "'abc", '\\"abc"', "\\'abc'", "`abc`"]) {
      const suffix = `${join} token=${secret}`;
      const line = `${form}${literal}${suffix}`;
      const expected = mask(`${form}sample${suffix}`);
      assert.ok(expected.startsWith(`${form}${redacted}`) && !expected.includes(secret), line);
      assert.equal(mask(line), expected, line);
    }
  });

  test(`${mask.name}: a quote join cannot swallow a following secret assignment`, () => {
    const line = `password=null"abc"token=sample,${secret}`;
    assert.equal(mask(line), `password=${redacted}"abc"token=${redacted}`);
    if (mask === maskKeys) assert.equal(mask(`ordinary=null"abc"auth=${secret}`), `ordinary=null"abc"auth=${redacted}`);
  });

  test(`${mask.name}: closing punctuation can end a value before a quote`, () => {
    const json = '{"password":null,"user":"x"}';
    assert.equal(mask(json), json);
    for (const form of forms) for (const literal of literals) {
      const line = `${form}${literal},"user"`;
      assert.equal(mask(line), line, line);
    }
  });

  test(`${mask.name}: a literal before joined punctuation and text stays masked`, () => {
    for (const form of forms) for (const literal of literals) for (const join of joins) {
      const line = `${form}${literal}${join}${secret}`;
      assert.equal(mask(line), mask(`${form}sample${join}${secret}`), line);
    }
  });

  test(`${mask.name}: a second assignment on the same line still gets masked`, () => {
    for (const literal of literals) for (const sep of [",", ";", ", ", "; ", ") ", "] ", "} ", " "]) {
      const line = `password=${literal}${sep}secret=${secret}`;
      const expected = sep.endsWith(" ") ? `password=${literal}${sep}secret=${redacted}` : mask(`password=sample${sep}secret=${secret}`);
      assert.ok(!expected.includes(secret), line);
      assert.equal(mask(line), expected, line);
    }
  });

  test(`${mask.name}: printable punctuation never exposes a new suffix after a literal`, () => {
    for (const form of forms) for (const join of punctuationJoins) {
      const suffix = `${join}${secret}`;
      if (mask(`${form}sample${suffix}`).includes(secret)) continue;
      for (const literal of literals) {
        const line = `${form}${literal}${suffix}`;
        assert.ok(!mask(line).includes(secret), line);
      }
    }
  });
}

test("file-text password flags still mask nonliteral values with punctuation", () => {
  const value = ["sample", "suffix"].join(";");
  for (const mask of [maskKeys, redactFileTextLine]) assert.equal(mask(`--password ${value}`), `--password ${redacted}`);
});

test("command masking still hides bare null, true and false", () => {
  for (const form of ["password=", "password: ", "--password=", "--password "]) for (const literal of literals) {
    assert.equal(redactCommand(`${form}${literal}`), `${form}${redacted}`);
  }
});
