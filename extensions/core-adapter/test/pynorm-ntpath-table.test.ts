// The win32-host model of ntpath against a real Windows host (Windows Server, CPython 3.13.5, cwd on C:): every row of the parent's probe table
// (.workflow/scratch/ntpath-probe-mgmt01.md): abspath (GetFullPathNameW), normpath and splitroot. `␠` stands for a trailing space; `|` stands for one backslash.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ntAbspath, ntpath } from "../pynorm.ts";

const sp = (s: string): string => s.replaceAll("␠", " ");
/** A raw path: `|` stands for one backslash (a raw template cannot end in one). */
const R = (t: TemplateStringsArray): string => t.raw[0]!.replaceAll("|", "\\");
const same = "=";

/** [input, abspath, normpath, [drive, root, tail]]; "=" repeats the input. */
const ROWS: [string, string, string, [string, string, string]][] = [
  [R`||||?|C:|x`, R`|||?|C:|x`, same, [R`|||`, R`|`, R`?|C:|x`]],
  [R`||||`, R`|||`, same, [R`|||`, R`|`, ``]],
  [R`||||a|b`, R`|||a|b`, same, [R`|||`, R`|`, R`a|b`]],
  [R`||||?|C:|x␠`, R`|||?|C:|x`, same, [R`|||`, R`|`, R`?|C:|x␠`]],
  [R`||||.|C:|x.`, R`|||C:|x`, R`||||C:|x.`, [R`|||`, R`|`, R`.|C:|x.`]],
  [R`||?|C:|xtrail␠`, R`||?|C:|xtrail`, same, [R`||?|C:`, R`|`, R`xtrail␠`]],
  [R`||.|C:|xtrail␠`, R`||.|C:|xtrail`, same, [R`||.|C:`, R`|`, R`xtrail␠`]],
  [R`||?|C:|x.`, R`||?|C:|x`, same, [R`||?|C:`, R`|`, R`x.`]],
  [R`||?|C:|x|..|y`, R`||?|C:|y`, R`||?|C:|y`, [R`||?|C:`, R`|`, R`x|..|y`]],
  [R`||.|C:|x|..|y`, R`||.|C:|y`, R`||.|C:|y`, [R`||.|C:`, R`|`, R`x|..|y`]],
  [R`||trail␠`, R`||trail`, same, [R`||trail␠`, ``, ``]],
  [R`||trail␠|share`, same, same, [R`||trail␠|share`, ``, ``]],
  [R`||trail␠|share|x␠`, R`||trail␠|share|x`, same, [R`||trail␠|share`, R`|`, R`x␠`]],
  [R`||srv|share␠`, R`||srv|share`, same, [R`||srv|share␠`, ``, ``]],
  [R`||srv␠|share␠|x`, same, same, [R`||srv␠|share␠`, R`|`, R`x`]],
  [R`||`, same, same, [R`||`, ``, ``]],
  [R`||c:/`, R`||c:|`, R`||c:|`, [R`||c:/`, ``, ``]],
  [R`z:rel`, R`Z:|rel`, same, [R`z:`, ``, R`rel`]],
  [R`z:rel␠`, R`Z:|rel`, same, [R`z:`, ``, R`rel␠`]],
  [R`C:|x␠`, R`C:|x`, same, [R`C:`, R`|`, R`x␠`]],
  [R`C:|x.`, R`C:|x`, same, [R`C:`, R`|`, R`x.`]],
  [R`C:|x. .`, R`C:|x`, same, [R`C:`, R`|`, R`x. .`]],
  [R`C:|`, same, same, [R`C:`, R`|`, ``]],
  [R`||a|b`, same, same, [R`||a|b`, ``, ``]],
  [R`||server|share`, same, same, [R`||server|share`, ``, ``]],
  [R`||?|`, same, same, [R`||?|`, ``, ``]],
  [R`||.|`, same, same, [R`||.|`, ``, ``]],
  [R`||?|UNC|srv|share|x␠`, R`||?|UNC|srv|share|x`, same, [R`||?|UNC|srv|share`, R`|`, R`x␠`]],
  [R`||?|UNC|srv␠|share`, same, same, [R`||?|UNC|srv␠|share`, ``, ``]],
];

const host = { win32: true, env: {} };

for (const [i, a, n, s] of ROWS) {
  test(`ntpath model on a Windows host: ${JSON.stringify(sp(i))}`, () => {
    const input = sp(i);
    const want = (x: string): string => (x === same ? input : sp(x));
    assert.equal(ntAbspath(input, "C:\\work", host), want(a), "abspath");
    assert.equal(ntpath.normpath(input), want(n), "normpath");
    assert.deepEqual(ntpath.splitroot(input), s.map(sp), "splitroot");
  });
}
