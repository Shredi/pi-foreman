// One table of the known secret-log leak shapes of the judge's file text (findings store, defects-1127 left-open list): one row per shape, synthetic values only.
// Every row asserts that the secret part is absent from the text maskKeys hands to the judge; the last table pins that ordinary code stays visible.
import { test } from "node:test";
import assert from "node:assert/strict";
import { maskKeys } from "../judgereads.ts";

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = prng(2011);
const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const gen = (alphabet: string, n: number): string => Array.from({ length: n }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join("");
/** Base64 key data in lines of `cols` characters. */
const keyLines = (n: number, cols: number): string[] => Array.from({ length: n }, () => gen(B64, cols));

interface Row {
  name: string;
  text: string;
  /** Parts that must not appear in the masked text. */
  secrets: string[];
  /** No `sk-` followed by a key character may remain. */
  noSkPrefix?: boolean;
}
const rows: Row[] = [];
const row = (name: string, text: string, secrets: string[], noSkPrefix = false): number => rows.push({ name, text, secrets, noSkPrefix });

// random sk-ant-api03 keys (the first body characters decide which shape a key had: dashes and underscores inside the first 20 word chars)
for (let i = 0; i < 12; i++) {
  const body = gen(B64URL, 80 + i);
  row(`random sk-ant-api03 key ${i}`, `# key: sk-ant-api03-${body}\n`, [body, body.slice(0, 16)]);
}
for (let i = 0; i < 4; i++) {
  const body = `${gen("abcdefghijklmnopqrstuvwxyz", 6)}-${gen("abcdefghijklmnopqrstuvwxyz", 6)}-${gen(B64URL, 70)}`;
  row(`sk-ant key with a dashed lowercase lead ${i}`, `export X=sk-ant-api03-${body}\n`, [body.slice(0, 24), body.slice(-24)]);
}

// provider keys inside a JSON string, ending in the `\n` escape: the long-run step must not eat the tail first and leave a prefix-only mask
for (const [name, prefix, alphabet, n] of [
  ["sk-ant-api03", "sk-ant-api03-", B64URL, 60],
  ["sk-proj", "sk-proj-", B64URL, 60],
  ["sk_live", "sk_live_", B64, 44],
  ["rk_live", "rk_live_", B64, 44],
  ["sk_test", "sk_test_", B64, 44],
  ["hf_", "hf_", B64, 44],
  ["ghp_", "ghp_", B64, 44],
  ["github_pat_", "github_pat_", B64URL, 60],
] as const) {
  const tail = gen(alphabet, n).replace(/[+/]/g, "x");
  row(`JSON-escaped ${name} key ending in \\n`, `{"v": "${prefix}${tail}\\n"}`, [tail, tail.slice(0, 16), tail.slice(-16)]);
}

// fixed ordering leaks: a dash/underscore early in the key body must not leave the lead of the key visible (fixed values, not random)
{
  const run = "Qm9yZW9tZXJUZXN0RmFrZUtleURhdGFYWFhYWFhYWFhYWFhYWFhY";
  row("JSON sk-ant-api03 key with a short mixed lead", `{"v": "sk-ant-api03-3gDgRlX-${run}\\n"}`, ["3gDgRlX"], true);
  row("JSON sk- key with an underscore in the lead", `{"v": "sk-abc_DEF12-${run}\\n"}`, ["abc_DEF12"], true);
  row("JSON sk-proj key with an underscore in the lead", `{"v": "sk-proj-ab_cdefghij-${run}\\n"}`, ["ab_cdefghij"], true);
  row("sk- key with an underscore in the lead", `sk-abc_DEF12-${run}\n`, ["abc_DEF12"], true);
  row("sk-proj key with an underscore in the lead", `sk-proj-ab_cdefghij-${run}\n`, ["ab_cdefghij"], true);
}

// unquoted secret-named values
row("unquoted password under 12 chars", "password=hunter2\n", ["hunter2"]);
row("unquoted API_KEY short value", "API_KEY=abc123\n", ["abc123"]);
row("unquoted token with colon", "token: q7Zxk\n", ["q7Zxk"]);
row("value with $ and !", "password: S3cr$tZq!\n", ["S3cr$tZq", "S3cr"]);
row("value with doubled $", "password=pa$$w0rdQz\n", ["w0rdQz"]);
row("value with ( ) [ ]", "DB_PASSWORD=ab(Zq1)ef[Lm2]\n", ["Zq1", "Lm2"]);
row("value with $( )", "password=Zq9$(Lm2)Xx7\n", ["Zq9", "Lm2", "Xx7"]);

// names base masks that the judge side used to miss
for (const [name, value] of [["MYSQL_PWD", "Zq9Lm2Xx"], ["DB_PWD", "Zq9Lm2Xy"], ["SIGNING_KEY", "Zq9Lm2Xz"], ["ENCRYPTION_KEY", "Zq9Lm2Xw"], ["STRIPE_KEY", "Zq9Lm2Xv"]] as const) row(`${name}=`, `${name}=${value}\n`, [value]);
row("camelCase apiKey (quoted, colon)", 'const cfg = { apiKey: "Zq9Lm2Xu" };\n', ["Zq9Lm2Xu"]);
row("camelCase secretKey (equals)", "secretKey = 'Zq9Lm2Xt'\n", ["Zq9Lm2Xt"]);
row("camelCase apiKey (unquoted)", "apiKey = Zq9Lm2Xs\n", ["Zq9Lm2Xs"]);
row("YAML single quote with '' escape", "password: 'Zq9''Lm2Xr'\n", ["Zq9", "Lm2Xr"]);
row("YAML double quote with \\\" escape", 'password: "Zq9\\"Lm2Xq"\n', ["Zq9", "Lm2Xq"]);

// URL, header and command-line shapes
row("redis URL with a password only", "REDIS=redis://:Hunter2Zq@localhost:6379\n", ["Hunter2Zq"]);
row("token-only URL userinfo (azure)", "git clone https://Zq9Lm2XoTokenAbc12@dev.azure.com/org/proj\n", ["Zq9Lm2XoTokenAbc12"]);
{
  const hex = gen("0123456789abcdef", 40);
  row("token-only URL userinfo (40 hex)", `git clone https://${hex}@github.com/o/r.git\n`, [hex]);
}
row("curl -u user:pw", "curl -u admin:Zq9Lm2Xn https://example.test/\n", ["Zq9Lm2Xn"]);
row("wget --password pw", "wget --user admin --password Zq9Lm2Xm https://example.test/f\n", ["Zq9Lm2Xm"]);
row("wget --password=pw", "wget --password=Zq9Lm2Xl https://example.test/f\n", ["Zq9Lm2Xl"]);
row("wget --http-password pw", "wget --http-user a --http-password Zq9Lm2Xk https://example.test/f\n", ["Zq9Lm2Xk"]);
row("wget --http-password=pw", "wget --http-password=Zq9Lm2Xj https://example.test/f\n", ["Zq9Lm2Xj"]);
row("Authorization with no scheme", "curl -H 'Authorization: Zq9Lm2Xi' https://example.test/\n", ["Zq9Lm2Xi"]);
row("Authorization header line", "Authorization: Zq9Lm2Xh\n", ["Zq9Lm2Xh"]);

// bare token prefixes
row("sk_live_ token", "const k = sk_live_ZZtestfake0123456789ab\n", ["ZZtestfake0123456789ab"]);
row("rk_live_ token", "const k = rk_live_ZZtestfake0123456789ab\n", ["ZZtestfake0123456789ab"]);
row("hf_ token", "export HUGGING=hf_ZZtestfake0123456789abcdefgh\n", ["ZZtestfake0123456789abcdefgh"]);
row("hf_ token in prose", "the token hf_ZZtestfake0123456789abcdefgh was pasted\n", ["ZZtestfake0123456789abcdefgh"]);

// PEM blocks
{
  const l = keyLines(3, 64);
  row("one-line JSON PEM with \\n escapes", `{"private_key": "-----BEGIN PRIVATE KEY-----\\n${l.join("\\n")}\\n-----END PRIVATE KEY-----\\n"}\n`, l);
}
{
  const l = keyLines(3, 64);
  row("indented PEM in a YAML key: | block", `key: |\n  -----BEGIN PRIVATE KEY-----\n${l.map((x) => `  ${x}`).join("\n")}\n  -----END PRIVATE KEY-----\n`, l);
}
{
  const l = keyLines(3, 64);
  row("comment-prefixed PEM lines", `# -----BEGIN RSA PRIVATE KEY-----\n${l.map((x) => `# ${x}`).join("\n")}\n# -----END RSA PRIVATE KEY-----\n`, l);
}
{
  const l = keyLines(3, 64);
  row("PEM lines with a JS \"...\\n\" + wrapper", `const k = "-----BEGIN PRIVATE KEY-----\\n" +\n${l.map((x) => `  "${x}\\n" +`).join("\n")}\n  "-----END PRIVATE KEY-----\\n";\n`, l);
}
{
  const l = keyLines(3, 64);
  row("PEM lines with a shell echo prefix", `echo "-----BEGIN PRIVATE KEY-----" > k\n${l.map((x) => `echo "${x}" >> k`).join("\n")}\necho "-----END PRIVATE KEY-----" >> k\n`, l);
}
{
  const l = keyLines(4, 30);
  row("PEM wrapped under 40 columns", `-----BEGIN PRIVATE KEY-----\n${l.join("\n")}\n-----END PRIVATE KEY-----\n`, l);
}
{
  const l = keyLines(6, 16);
  row("PEM wrapped at 16 columns", `-----BEGIN PRIVATE KEY-----\n${l.join("\n")}\n-----END PRIVATE KEY-----\n`, l);
}
{
  const l = [...keyLines(2, 64), gen(B64, 22)];
  row("JS last key line ending ';'", `const k = "-----BEGIN PRIVATE KEY-----\\n" +\n${l.slice(0, 2).map((x) => `  "${x}\\n" +`).join("\n")}\n  "${l[2]}\\n-----END PRIVATE KEY-----";\n`, l);
}
{
  const l = [...keyLines(2, 64), gen(B64, 22)];
  row("JS last key line ending '\";' before a separate END", `let k = "-----BEGIN PRIVATE KEY-----\\n" +\n${l.slice(0, 2).map((x) => `  "${x}\\n" +`).join("\n")}\n  "${l[2]}\\n";\nk += "-----END PRIVATE KEY-----\\n";\n`, l);
}
{
  const l = keyLines(3, 64);
  row("key lines of a window with no BEGIN marker", `  "${l[0]}\\n" +\n  "${l[1]}\\n" +\n  "${l[2]}\\n";\n`, l);
  // Python/Rust bytes literal: the one-letter prefix is part of the wrapper, also on the first line and the short last line
  {
    const l = [...keyLines(2, 64), gen(B64, 22)];
    row("bytes-literal PEM with a short last line", `k = (\n  b"-----BEGIN PRIVATE KEY-----\\n"\n${l.map((x) => `  b"${x}\\n"`).join("\n")}\n  b"-----END PRIVATE KEY-----\\n"\n)\n`, l);
    for (const pre of ["b", "r", "u"]) {
      const f = [gen(B64, 30), gen(B64, 30)];
      row(`${pre}"" PEM wrapped under 40 columns (first line)`, `-----BEGIN PRIVATE KEY-----\n${f.map((x) => `${pre}"${x}"`).join("\n")}\n-----END PRIVATE KEY-----\n`, f);
    }
  }
}

for (const r of rows) {
  test(`masked: ${r.name}`, () => {
    const out = maskKeys(r.text);
    for (const s of r.secrets) assert.ok(!out.includes(s), `${JSON.stringify(s)} leaked: ${out}`);
    if (r.noSkPrefix) assert.ok(!/sk-[A-Za-z0-9_-]/.test(out), `sk- plus key character left: ${out}`);
    assert.equal(out.split("\n").length, r.text.split("\n").length, "newlines are kept");
  });
}

// ordinary code the widened rules must not touch
const visible: [string, string][] = [
  ["plain counters", "const total = 3;\nlet maxLen = 1024;\n"],
  ["monkey and keyboard", "const monkey = 5;\nconst keyboard = 'us';\n"],
  ["a sha-256 constant", 'const sha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";\n'],
  ["a long import path", 'import { a } from "./lib/very/long/path/name/that/goes/on/for/a/while/and/ends/here/ok.ts";\n'],
  ["a CSS sk- class", '<div class="sk-fading-circle sk-spinner-circle-large"></div>\n'],
  ["a hugging word", "const hf = 1;\nconst shf_count = 2;\n"],
  ["wget without a password", "wget --user admin https://example.test/f\n"],
  ["a plain user url", "git clone https://github.com/o/r.git\n"],
  ["a pipe next to ordinary words", "cat file | grep token_count | wc -l\n"],
  ["a plain key in a map", "const m = { key: 1, value: 2 };\n"],
];
for (const [name, text] of visible) test(`visible: ${name}`, () => assert.equal(maskKeys(text), text));
