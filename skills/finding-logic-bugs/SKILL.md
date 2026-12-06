---
name: finding-logic-bugs
description: Finds logic bugs in a changed checker, guard, parser or state machine by an informal correctness proof. Lists the invariants the unit must keep, tries to discharge each one from the code, and turns each gap into a failing probe with a concrete input. Use on a high-stakes review, or when asked to "find logic bugs", "check the invariants", "prove this check is sound", "audit the gate" or "is this parser correct". Not for style, performance or plan reviews, not for the threat-model pass of a diff (use security-review), and not for fixing a bug already diagnosed.
---

# Finding logic bugs

Source: Anthropic, "Finding logic bugs" (https://www.anthropic.com/research/finding-logic-bugs). Of the methods it compared, simple ones found the most bugs: an agentic code review and an informal correctness proof. Fuzzing and symbolic execution found none without a hint. The proof need not be correct or complete; it is a tool to surface bugs. Each claim the proof depends on that the code does not discharge becomes a concrete input that shows the violation. Given the invariant, testing it is the easy part. Naming the invariant is the hard part, so most of the effort goes into step 2.

Read the whole unit, not the hunk. Read the callers of the unit too, since a rule may be applied at a call site that skips its check.

## Steps

1. **Pick the unit.** The changed checker, guard, parser or state machine: one function or module that decides, transforms or holds state. Name it with `path:line`. A decision the unit makes for another part of the code (a gate, a permission, a validity check) is the usual kind of unit.

2. **State its purpose and invariants.** Write one paragraph on what the unit must decide or keep. Then list the invariants as numbered claims, each one a thing a violation would break: `I1: a path outside the allowed roots is never allowed`. Source each claim: a code comment or contract, a doc, a test name, a ledger item, or a reading of the code (mark that one as an inference). List the assumptions too: the input type, what a caller sets before the call, the order of the steps. Write the claims before reading the implementation in detail, so you do not shape them to fit the code.

3. **Discharge each claim from the code.** Follow every path from the input to the decision and cite `path:line` for each branch that matters. Check the precondition of every rule the unit applies: a rule applied without checking its condition (the width of a comparison, the case of a name, an empty value, the order of two checks, a separator in a prefix test) is the typical gap. A claim that holds is closed with its citations. "Looks right" is not a discharge.

4. **Turn each gap into a probe.** For each claim you cannot discharge:
   - Write a test file with the write tool into the output folder your task names (`$FOREMAN_OUT`, a literal path). It must never go into the project. Name it after the unit and the invariant. It imports the unit from the repository and asserts the invariant on one concrete input.
   - Run it with `test_run` (`tests` for node test files, or `command` in the light lane for another runner), using the literal path of the probe.
   - Check that it fails for the reason the invariant names, not for an import or syntax error. A probe that fails for another reason proves nothing; fix the probe and run it again.
   - A probe that passes closes the claim for that input. Say so, and say what input you tried.

5. **Report.** A gap whose probe fails is a `defect` finding with `file` and `line` of the unit. The finding text carries the invariant, the probe path and the concrete input, for example: `defect: src/guard.ts:41 - I1 violated: a path under a sibling directory with the same prefix is allowed; probe <output folder>/guard-roots.test.mjs, input "/work-evil/x". Test: fails`. A claim that cannot be made into a test (timing, a race, the real harness, an external service, behaviour that needs a live system) stays a normal finding: the invariant, the reasoning that it fails, and what run or check would settle it.

## Examples

Good: "I1: a write outside the worktree is refused. Discharge: the check at `guard.ts:52` compares with `startsWith(root)` and no separator, so a sibling `/work-evil` passes. Probe `<output folder>/guard-roots.test.mjs`, input `/work-evil/x`: fails with `allowed`. Defect at `guard.ts:52`."

Bad: "The guard looks correct and handles the cases I checked; no defects." No invariant was named, so nothing was checked.

## Foreman: acting on a FAIL with probes

The output folder expires after 7 days, and the builder runs in another session. So the foreman takes the probes over:

1. Copy each probe the reviewer named from `$FOREMAN_OUT` into the round's notes or scratch folder, with the finding text beside it.
2. Pass the probe to the builder with the finding and the invariant. The builder copies it into the project as its failing-first test, runs it to see it fail, fixes the code and runs it again to see it pass.
3. The reviewer does not rerun a probe from its old folder; the next review reads the builder's test in the project.
