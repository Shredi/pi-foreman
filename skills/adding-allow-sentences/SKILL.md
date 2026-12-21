---
name: adding-allow-sentences
description: Gets an allow sentence added to the owner's permission file, so the permission judge stops sending the same kind of call to the owner. Use when the judge answers `owner` for the same kind of call again and again, when the owner says a kind of call is fine on this machine, or when asked to 'add an allow sentence', 'stop asking me about this', 'let the judge allow this'. Also handles 'add a deny sentence' for the protected-target check. Covers wording and how to propose the change as an owner script. Not for a call the judge refused, changing floors or protected targets, or editing permission files directly (agents cannot).
metadata:
  visibility: search
---

# Adding allow sentences

An allow sentence is one short line of the owner's, in their own permission file. The judge reads every sentence with each call it looks at. When it would send a call to the owner (`owner`) and one sentence plainly covers that exact call, it answers `clear` and the call runs. Agents cannot write the file, so the owner approves a small script that does.

The facts live in [docs/permissions.md, "Your allow sentences"](../../docs/permissions.md#your-allow-sentences). Read that section before wording a sentence; this page does not copy it.

## When it helps, and when it does not

- A call that came back `owner` once is a question for the owner: ask it. Come here when the same kind of call comes back again and again, or the owner says it is fine on this machine.
- A sentence turns `owner` into `clear`. It does not lift a `refuse`: the judge is told never to clear with a sentence what it would refuse or is unsure about. Rewrite a refused call, or bring the task line closer to it. A refusal that came from missing context can still clear once a sentence names the task, so retry the call after the sentence exists and report what happened.
- A sentence never covers secrets, the default branch, git settings, permission files, the harness config or a delete with an unknown target. Do not draft one that names those.

## Steps

1. **Draft.** One kind of task, named targets, at most 300 characters, one line. Good: `Running herdr-app do and node scripts/herdr_live.mjs against the local Herdr window is fine when the task is a sidebar check.` Bad: `Anything with the app is fine.` A vague sentence covers too much and the owner will not approve it.
2. **Pick the file.** The user file `<agentDir>/pi-foreman/permissions.json` (`TARGET=user`, the default; the agent dir is `PI_CODING_AGENT_DIR` or `~/.pi/agent`) for a machine-wide sentence. A trusted project file `<main checkout>/.workflow/permissions.json` (an absolute path in `TARGET`) for one repository. Never the tracked `.pi/permissions.json`: sentences there are not read.
3. **Copy the template** `scripts/add-allow-sentences.sh` of this skill into your scratch dir. In the copy replace the placeholder line in the `sentences` block with your sentences (one per line) and set `TARGET` when it is not the user file. Leave the rest. The harness runs the approved bytes from a temp file with `--dry-run`, with no argument, or with `undo`, and nothing else; the copy has to stand alone.
4. **Propose** with `foreman_script`: `action: "propose"` and the copy's path. The owner's dialog shows only the description (at most 600 characters), the risk and the undo (at most 300 each), the path, the line count and a hash, never the script. So the description quotes the exact sentences and the target file, for example `Adds 2 allow sentences to the user permissions.json: "..." and "...".` Keep each sentence short enough for that. Risk: `The judge may then run these calls without asking you.` Undo: `Run undo to remove only the sentences this run added.`
5. **Read the dry run.** On approval the harness runs the dry run and wakes you with its output. It lists the permission key, what would be added or skipped as a duplicate, and whether the file would be created. Compare it with the description; when it differs, stop and propose again with a corrected description.
6. **Run** (`foreman_script` `action: "run"`), then check the sentences with `/foreman perms list` (user sentences are numbered `A1`.. first, then project). Retry the call that was blocked and say whether it ran.
7. **Undo** with `action: "undo"` within 60 minutes when the owner asks. To preserve later edits, undo removes only sentences this run added to its list and that are still present. It can remove a file this run created if only empty permission sentence lists remain. If it finds no record for the change, it reports that and leaves the file alone.

## Deny sentences

For an owner-requested deny sentence, use the same steps with `KIND=deny` and say which denial the owner would add in the proposal. Set `TARGET` to the user file or an absolute project permission file as above. Deny sentences are read only by the protected-target check; a deny sentence is not a standing approval or an instruction to the judge. See [the protected-target check](../../docs/permissions.md#the-judge). Check the new `D` entry with `/foreman perms list` after the run.

## What the template checks

It refuses a sentence over 300 characters or with a control, invisible or direction-changing character, skips duplicates, keeps the file's other keys, and refuses a file that is not a JSON object. It keeps an undo record beside the file for the change, not a backup of the whole file. A refused run changes nothing.

## Later

A proposal dialog like `foreman_protect` may replace the script. Until then the script is the way.
