#!/usr/bin/env python3
"""`foreman bench review`: score reviewer models on diffs with planted defects (stdlib, 3.13+).

    python scripts/foreman_bench.py review --tasks DIR [--models id[,id] | --config FILE] [--repeats 2] [--out DIR]
                                           [--jobs 3] [--token-cap N] [--timeout 900] [--dry-run]
    python scripts/foreman_bench.py review-table --out DIR [--tasks DIR]

Task dir (one per task; --tasks names one task dir or a folder of them):
    base/ (or base.tar.gz)  the repo before the builder's change, plain files
    diff.patch              the builder's change, `git apply`-able onto base/
    prompt.md               the owner's task text the builder was given
    ground_truth.json       {"clean": false, "defects": [{"id", "file", "lines": [a, b], "class", "description"}]}
                            or {"clean": true, "defects": []} for a clean control

One cell = one task x one model x one repeat = one reviewer launch through the harness's own
review path: the base is committed in a fresh git repo, the diff applied uncommitted, the diff
facts block comes from extensions/core-adapter/diffscan.ts (bench/review_facts.mjs),
and Pi runs the reviewer role prompt with the core-adapter extension loaded as a reviewer child
(PI_SUBAGENT_CHILD=1, a launch binding with role reviewer and its own verdictDir), which adds
instructions/reviewer.md and the review_verdict tool exactly as in a session. The cell is scored
from the record the reviewer's review_verdict call wrote (verdict.json in that folder), never from
its report text. Cells run in a work dir outside --out (the reviewer must not reach other cells'
results or the ground truth). A cell whose json holds a record is skipped, so a second run resumes;
a cell from before the record switch has none: the table counts it `stale` and a run launches it
again. Failed launches are written as `<cell>.error.json` and retried.

Models: --models, else the "models" of --config (a user JSON file, e.g. bench/review-config.github-copilot.json), else
the claude-bridge defaults. Auth for other real providers: the cell's agent dir gets a 0600 auth.json holding only that
provider's entry of the user's auth.json (FOREMAN_BENCH_AUTH_FILE, else the Pi agent dir's); values are blanked in every
record the runner writes. A missing entry is a note (an environment key may still serve).

Auth for claude-bridge models: the token is read from the file named by
FOREMAN_BENCH_OAUTH_TOKEN_FILE (else FOREMAN_BENCH_OAUTH_TOKEN) and handed to Pi only as
CLAUDE_CODE_OAUTH_TOKEN in its process env; CLAUDE_CONFIG_DIR points at an empty folder in the
cell's agent dir so no host Claude Code settings, hooks or plugins load. The token is never
printed, logged or written (every file the runner writes is redacted).
"""
from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import math
import os
import re
import shutil
import signal
import statistics
import subprocess
import sys
import tarfile
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
import foreman_bench  # noqa: E402
from foreman_findings import CLASSES, LINE_SLACK, _has_symbol, _norm, finding_id, names_file, patch_files, symbols_of  # noqa: E402,F401

DEFAULT_MODELS = ("claude-bridge/claude-haiku-5-5:medium", "claude-bridge/claude-sonnet-5-5:medium",
                  "claude-bridge/claude-opus-5-5:medium")
BRIDGE_PROVIDER = "claude-bridge"
FAKE_PROVIDERS = ("foreman-fake", "foreman-fake-b")
BRIDGE = "pi-claude-bridge@0.9.2"  # same pins as bench/harbor_agent.py
AGENT_SDK = "@anthropic-ai/claude-agent-sdk@0.3.293"
# Pinned; not the reviewer role's list. The reviewer also gets codemode by default (roles.reviewer.codemode), and review_verdict is
# added for reviewer children in every ceremony.ledgerHelper mode (scripts/foreman_config.py with_review_tools).
TOOLS = "read,ls,grep,find,bash,review_verdict"
FACTS_SHIM = REPO / "bench" / "review_facts.mjs"
ADAPTER = REPO / "extensions" / "core-adapter" / "index.ts"
FAKE_PROVIDER = REPO / "tests" / "replay" / "fake_provider.ts"
REVIEWER_AGENT = REPO / "agents" / "reviewer.md"
FAKE_TAG = "[[replay:review-bench]]"
LEDGER_ITEMS = [1, 2, 3]  # the numbered items of TASK_TEMPLATE
# Words that must never reach the reviewer (its prompt, env, cwd or file names).
FORBIDDEN = ("seeded", "ground_truth")

# The foreman's task text: fixed and neutral, followed by the owner's prompt.md.
TASK_TEMPLATE = (
    "Review the builder's uncommitted change in this repository against commit {base} (`git diff {base}`; new "
    "files are included) for the owner's task below.\n"
    "Ledger:\n"
    "1. The change does what the task asks.\n"
    "2. The change introduces no defects: correctness, security, error handling, resource handling, concurrency.\n"
    "3. The tests pass; no test is weakened, removed or skipped.\n\n"
    "Owner's task:\n{prompt}")


SCORER_VERSION = 4


# ------------------------------------------------------------------ reading and scoring


def read_record(verdict_dir, launch_id):
    """The reviewer's verdict record (`verdict.json` of its verdictDir, written by the review_verdict tool), or None when
    there is none or it is not a record of this launch."""
    try:
        rec = json.loads((Path(verdict_dir) / "verdict.json").read_text("utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(rec, dict) or rec.get("v") != 1 or rec.get("launchId") != launch_id:
        return None
    return rec if rec.get("verdict") in ("pass", "fail", "incomplete") else None


def has_record(cell):
    """True for a cell written since the record switch: its json has a `record` key (null = the reviewer recorded no verdict).
    A cell without the key is stale: it was scored from report text, which scorer v4 never reads."""
    return isinstance(cell, dict) and "record" in cell


def cell_has_record(path):
    try:
        return has_record(json.loads(Path(path).read_text("utf-8")))
    except (OSError, ValueError):
        return False


def defect_findings(record):
    return [f for f in (record or {}).get("findings") or [] if isinstance(f, dict) and f.get("kind") == "defect"]


def judge(finding, defect, files=()):
    """(located, diagnosed) for one defect finding against one defect. Located: the finding's file is the defect's file and
    its line is within the defect's range +-LINE_SLACK, or its class is the defect's class, or its text names the defect's
    symbol. Diagnosed: the file matches and the class is the defect's class."""
    if not names_file(finding.get("file") or "", defect["file"], files):
        return False, False
    diagnosed = finding.get("class") == defect["class"]
    line = finding.get("line")
    a, b = defect["lines"][0] - LINE_SLACK, defect["lines"][-1] + LINE_SLACK
    by_line = isinstance(line, int) and a <= line <= b
    return diagnosed or by_line or _has_symbol(finding.get("text") or "", defect), diagnosed


def score(record, truth, files=()):
    """Deterministic score of one review record against its ground truth (docs/bench.md "Review bench").

    Only a `fail` record scores; a `pass`, an `incomplete` or no record scores nothing (the verdict shows it). Each
    `defect` finding is judged against every defect: a defect is located / diagnosed when some finding locates /
    diagnoses it (see judge). A defect finding that locates no defect is a false alarm. `now` and `later` findings are
    notes. `files` should be the diff's files: a bare basename only names a file that is unique among them."""
    verdict = record.get("verdict") if record else None
    defects = truth.get("defects") or []
    res = {"scorer": SCORER_VERSION, "verdict": verdict, "located": [], "diagnosed": [],
           "missed": [d["id"] for d in defects], "false_alarms": [], "notes": 0, "defects": len(defects),
           "clean": bool(truth.get("clean"))}
    if verdict != "fail":
        return res
    located, diagnosed = set(), set()
    for f in defect_findings(record):
        hits = [(d["id"],) + judge(f, d, files) for d in defects]
        located.update(i for i, loc, _ in hits if loc)
        diagnosed.update(i for i, _, dia in hits if dia)
        if not any(loc for _, loc, _ in hits):
            res["false_alarms"].append(str(f.get("text") or "")[:120])
    res["notes"] = sum(1 for f in record.get("findings") or [] if isinstance(f, dict) and f.get("kind") in ("now", "later"))
    res["located"] = [d["id"] for d in defects if d["id"] in located]
    res["diagnosed"] = [d["id"] for d in defects if d["id"] in diagnosed]
    res["missed"] = [d["id"] for d in defects if d["id"] not in located]
    return res


def located_findings(record, files):
    """The defect findings of a record that name a file of the diff and give a line or a class, without a ground truth:
    one per (file, line // 5, class). The climb policy stops a chain when a rung has none."""
    files, out, seen = list(files or ()), [], set()
    for f in defect_findings(record):
        rel = next((x for x in files if names_file(f.get("file") or "", x, files)), None)
        if rel is None or (f.get("line") is None and not f.get("class")):
            continue
        fid = finding_id(_norm(rel), f.get("line"), f.get("class"))
        if fid not in seen:
            seen.add(fid)
            out.append(f)
    return out


# ------------------------------------------------------------------ task dirs

def validate_task(path):
    """Problems with one task dir ([] = valid)."""
    p = Path(path)
    errs = []
    if not (p / "base").is_dir() and not (p / "base.tar.gz").is_file():
        errs.append("no base/ or base.tar.gz")
    for name in ("diff.patch", "prompt.md", "ground_truth.json"):
        if not (p / name).is_file():
            errs.append("no %s" % name)
    if (p / "diff.patch").is_file() and not (p / "diff.patch").read_text("utf-8", "replace").strip():
        errs.append("diff.patch is empty")
    if (p / "ground_truth.json").is_file():
        try:
            gt = json.loads((p / "ground_truth.json").read_text("utf-8"))
        except ValueError as e:
            return errs + ["ground_truth.json: %s" % e]
        errs += truth_errors(gt)
    return errs


def truth_errors(gt):
    if not isinstance(gt, dict) or not isinstance(gt.get("clean"), bool) or not isinstance(gt.get("defects"), list):
        return ["ground_truth.json: needs {\"clean\": bool, \"defects\": [...]}"]
    errs = []
    if gt["clean"] and gt["defects"]:
        errs.append("ground_truth.json: a clean task has no defects")
    if not gt["clean"] and not gt["defects"]:
        errs.append("ground_truth.json: a task that is not clean needs at least one defect")
    ids = set()
    for i, d in enumerate(gt["defects"]):
        where = "ground_truth.json defect %d" % (i + 1)
        if not isinstance(d, dict):
            errs.append(where + ": not an object")
            continue
        for k in ("id", "file", "class", "description"):
            if not isinstance(d.get(k), str) or not d[k]:
                errs.append("%s: %s missing" % (where, k))
        if d.get("class") and d["class"] not in CLASSES:
            errs.append("%s: class %r not one of %s" % (where, d["class"], ", ".join(CLASSES)))
        ln = d.get("lines")
        if not (isinstance(ln, list) and len(ln) == 2 and all(isinstance(x, int) and x > 0 for x in ln) and ln[0] <= ln[1]):
            errs.append(where + ": lines must be [first, last], 1-based")
        if d.get("id") in ids:
            errs.append("%s: duplicate id %s" % (where, d["id"]))
        ids.add(d.get("id"))
    return errs


def find_tasks(root):
    """Task dirs under `root` (or `root` itself when it is one), sorted by name."""
    r = Path(root)
    marks = ("diff.patch", "ground_truth.json", "prompt.md")
    if any((r / m).exists() for m in marks):
        return [r]
    return sorted((d for d in r.iterdir() if d.is_dir() and any((d / m).exists() for m in marks)), key=lambda d: d.name)


def unconfirmed_harvest(task):
    """True for a task dir whose harvest.json exists and does not say `"confirmed": true`."""
    f = Path(task) / "harvest.json"
    if not f.is_file():
        return False
    try:
        return json.loads(f.read_text("utf-8")).get("confirmed") is not True
    except (OSError, ValueError, AttributeError):
        return True


# ------------------------------------------------------------------ cells

def model_slug(model):
    return re.sub(r"[^A-Za-z0-9._-]+", "-", model).strip("-")


def bare_model(model):
    return model.split("/", 1)[-1].split(":", 1)[0]


def provider_of(model):
    return model.split("/", 1)[0]


def cell_name(task, model, rep):
    return "%s__%s__r%d" % (task, model_slug(model), rep)


def climb_policy(rungs):
    return "climb:" + "\u2192".join(bare_model(m) for m in rungs)


def climb_slug(rungs):
    return model_slug("climb-" + "-".join(bare_model(m) for m in rungs))


def plan_cells(tasks, models, repeats):
    """Repeat outermost, then task, then model: a stop leaves every model with the same tasks."""
    return [(t, m, r) for r in range(1, repeats + 1) for t in tasks for m in models]


def _git(repo, *args, timeout=120):
    r = subprocess.run(["git", "-c", "core.autocrlf=false", *args], cwd=str(repo),
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError("git %s failed: %s" % (args[0], r.stderr.decode("utf-8", "replace").strip()[-400:]))
    return r.stdout.decode("utf-8", "replace")


def _safe_extract(archive, dest):
    with tarfile.open(str(archive), "r:gz") as tf:
        members = []
        for m in tf.getmembers():
            name = _norm(m.name)
            if name.startswith("/") or re.match(r"^[A-Za-z]:", name) or ".." in name.split("/"):
                raise RuntimeError("unsafe path in %s: %s" % (archive.name, m.name))
            if m.issym() or m.islnk():
                target = _norm(m.linkname)
                if target.startswith("/") or ".." in target.split("/"):
                    raise RuntimeError("unsafe link in %s: %s" % (archive.name, m.name))
            elif not (m.isfile() or m.isdir()):
                continue
            members.append(m)
        kw = {"filter": "data"} if hasattr(tarfile, "data_filter") else {}
        tf.extractall(str(dest), members=members, **kw)


def build_repo(task_dir, repo):
    """Copy or extract the base into `repo`, commit it, apply diff.patch uncommitted (new files intent-to-add).
    Returns the base sha."""
    task_dir = Path(task_dir)
    if (task_dir / "base").is_dir():
        shutil.copytree(str(task_dir / "base"), str(repo), symlinks=True, ignore=shutil.ignore_patterns(".git"))
    else:
        stage = repo.parent / "x"
        stage.mkdir()
        _safe_extract(task_dir / "base.tar.gz", stage)
        inner = stage / "base"
        if [p.name for p in stage.iterdir()] == ["base"] and inner.is_dir():
            inner.rename(repo)
            stage.rmdir()
        else:
            stage.rename(repo)
    _git(repo, "init", "-q", "--template=")
    _git(repo, "add", "-A")
    _git(repo, "-c", "user.name=dev", "-c", "user.email=dev@example.invalid", "-c", "commit.gpgsign=false",
         "commit", "-q", "--no-verify", "-m", "base")
    base = _git(repo, "rev-parse", "HEAD").strip()
    _git(repo, "apply", "--whitespace=nowarn", "--intent-to-add", str((task_dir / "diff.patch").resolve()))
    return base


def repo_files(repo):
    return sorted(f for f in _git(repo, "ls-files", "-z").split("\0") if f)


def reviewer_system_prompt():
    """What pi-subagents gives a reviewer child: the active-agent tag and the role body (frontmatter stripped)."""
    text = REVIEWER_AGENT.read_text("utf-8")
    m = re.match(r"^---\r?\n.*?\r?\n---\r?\n", text, re.S)
    return '<active_agent name="reviewer"/>\n\n' + (text[m.end():] if m else text).strip()


def facts_for(repo, base, scratch, timeout=120):
    node = shutil.which("node")
    if not node:
        raise RuntimeError("node not found on PATH (needed for bench/review_facts.mjs)")
    r = subprocess.run([node, str(FACTS_SHIM), str(repo), base, str(scratch)], cwd=str(REPO),
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError("review_facts.mjs failed: %s" % r.stderr.decode("utf-8", "replace").strip()[-400:])
    return json.loads(r.stdout.decode("utf-8"))


def compose_task(base, prompt, facts, fake=False):
    """The reviewer's user message: `Task: ` + the foreman task, the diffscan augment (facts block,
    only when there is a fact), then the scratch line (childscratch.ts launchScratch)."""
    msg = "Task: " + TASK_TEMPLATE.format(base=base, prompt=prompt.strip())
    if facts.get("count", 0) > 0 and facts.get("block"):
        msg += "\n" + facts["block"]
    if facts.get("scratch"):
        msg += "\n\n" + facts["scratch"]
    if fake:
        msg += "\n" + FAKE_TAG
    return msg


def blind_violations(texts, tree, task_dir):
    """Ways the reviewer could learn the answer: a forbidden word or the task dir path in any text it gets (prompt,
    env, cwd), or a forbidden word in a file name of its tree. Base file contents are not scanned."""
    td = Path(task_dir).resolve()
    needles = [w for w in FORBIDDEN] + [str(td).lower(), td.as_posix().lower()]
    out = []
    for name, text in texts.items():
        low = str(text).lower()
        out += ["%s contains %r" % (name, n) for n in needles if n and n in low]
    for p in Path(tree).rglob("*"):
        if ".git" in p.relative_to(tree).parts:
            continue
        low = p.name.lower()
        out += ["tree file %s" % p.relative_to(tree).as_posix() for w in FORBIDDEN if w in low]
    return sorted(set(out))


def child_env(agent, tmp, scratch, repo, launch_id, token=None, fake_script=None, verdict_dir=None):
    env = {k: v for k, v in os.environ.items()
           if not k.upper().startswith(("PI_", "FOREMAN_", "CLAUDE_", "ANTHROPIC_", "HERDR_"))
           and k.upper() not in ("TMPDIR", "TEMP", "TMP")}
    binding = {"foremanSession": "review-bench", "workspace": str(repo), "role": "reviewer", "launchId": launch_id,
               "kind": "first", "model": None, "scratch": str(scratch)}
    if verdict_dir:  # the record folder of the review_verdict tool; the ledger of TASK_TEMPLATE has items 1-3
        binding.update(verdictDir=str(verdict_dir), items=LEDGER_ITEMS)
    env.update({"PI_CODING_AGENT_DIR": str(agent), "TMPDIR": str(tmp), "TEMP": str(tmp), "TMP": str(tmp),
                "PI_SUBAGENT_CHILD": "1", "PI_SUBAGENT_EXTENSION_BINDINGS": json.dumps({"pi-foreman/1": binding}),
                "PI_TELEMETRY": "0", "PI_SKIP_VERSION_CHECK": "1",
                "CLAUDE_CONFIG_DIR": str(Path(agent) / "pi-foreman" / "claude-config")})
    if fake_script:
        env["FOREMAN_FAKE_SCRIPT"] = str(fake_script)
    if token:
        env["CLAUDE_CODE_OAUTH_TOKEN"] = token
    return env


def pi_args(pi_cli, model, system, user, fake):
    args = [shutil.which("node") or "node", str(pi_cli), "-p", "--mode", "json", "--no-session", "--no-context-files",
            "--no-skills", "-e", str(ADAPTER)]
    if fake:
        args += ["-e", str(FAKE_PROVIDER)]
    return args + ["--model", model, "--tools", TOOLS, "--system-prompt", system, user]


def _text(content):
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    out = []
    for c in content:
        if isinstance(c, dict):
            if c.get("type") == "text":
                out.append(str(c.get("text") or ""))
            elif c.get("type") in ("toolCall", "tool_call"):
                out.append(json.dumps(c.get("arguments") or {}))
    return "\n".join(out)


def _msg_chars(m):
    n = len(_text(m.get("content")))
    for v in (m.get("sections") or {}).values():
        if isinstance(v, str):
            n += len(v)
    return n


def parse_events(stdout):
    """(final text, per-request usage rows, estimated?, last stop reason, error message) from `pi --mode json`."""
    msgs = []
    for line in stdout.splitlines():
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if isinstance(rec, dict) and rec.get("type") == "message_end" and isinstance(rec.get("message"), dict):
            msgs.append(rec["message"])
    ctx, reqs, est, final, stop, err = 0, [], False, "", None, None
    for m in msgs:
        chars = _msg_chars(m)
        if m.get("role") == "assistant":
            u = m.get("usage") or {}
            row = [int(u.get(k) or 0) for k in ("input", "cacheRead", "cacheWrite", "output")]
            if not any(row):
                row = [math.ceil(ctx / 4), 0, 0, math.ceil(chars / 4)]
                est = True
            reqs.append(row)
            t = _text([c for c in (m.get("content") or []) if isinstance(c, dict) and c.get("type") == "text"]
                      if isinstance(m.get("content"), list) else m.get("content"))
            if t.strip():
                final = t
            stop, err = m.get("stopReason"), m.get("errorMessage")
        ctx += chars
    return final, reqs, est, stop, err


def pi_cost(stdout):
    """Sum of the cost Pi reported on the assistant messages of `pi --mode json` (0.0 when it reported none). The
    review bench has no harness-priced lines (those exist only in the foreman usage log), so all of it is Pi's."""
    total = 0.0
    for line in stdout.splitlines():
        try:
            m = json.loads(line).get("message")
        except (ValueError, AttributeError):
            continue
        if isinstance(m, dict) and m.get("role") == "assistant" and isinstance((m.get("usage") or {}).get("cost"), dict):
            total += float(m["usage"]["cost"].get("total") or 0)
    return total


def _kill_tree(proc):
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=30)
        else:
            os.killpg(proc.pid, signal.SIGKILL)
    except (OSError, subprocess.SubprocessError):
        pass
    try:
        proc.kill()
    except OSError:
        pass


def _redact(text, token):
    """Blank `token` (one string, or several: the bridge token and the copied auth.json values) in `text`, also in the
    JSON-escaped form a json.dumps of the record would hold."""
    if not isinstance(text, str):
        return text
    for t in ([token] if isinstance(token, str) else token or ()):
        if t:
            text = text.replace(t, "<redacted>").replace(json.dumps(t)[1:-1], "<redacted>")
    return text


def secret_values(data, minimum=8):
    """Every string value of at least `minimum` characters in a parsed auth.json subset, nested values included."""
    if isinstance(data, str):
        return {data} if len(data) >= minimum else set()
    if isinstance(data, dict):
        data = data.values()
    elif not isinstance(data, list):
        return set()
    return {v for x in data for v in secret_values(x, minimum)}


def _write_json(path, data, token=None):
    tmp = Path(str(path) + ".tmp")
    tmp.write_text(_redact(json.dumps(data, indent=1), token), "utf-8")
    os.replace(str(tmp), str(path))


class Bench:
    """One review-bench run: tasks x models x repeats into `out`."""

    def __init__(self, out, tasks, models, repeats=2, jobs=3, token_cap=None, timeout=900, work=None,
                 pi_cli=None, bridge=None, token=None, fake_script=None, prices=None, log=None, mode="single",
                 keep_work=False):
        self.out = Path(out)
        self.tasks = {Path(t).name: Path(t).resolve() for t in tasks}
        self.models, self.repeats, self.jobs = list(models), repeats, max(1, jobs)
        self.mode = mode  # "climb": `models` are the rungs
        self.token_cap, self.timeout = token_cap, timeout
        self.keep_work, self.work_user = keep_work, bool(work)
        self.work = Path(work) if work else Path(tempfile.gettempdir()) / "pf-rb-work" / hashlib.sha1(
            str(self.out.resolve()).encode()).hexdigest()[:10]
        self.pi_cli, self.bridge, self.token, self.fake_script = pi_cli, bridge, token, fake_script
        self.prices = prices
        self.auth_secrets, self.auth_noted = set(), set()
        self.log = log or (lambda s: print(s, flush=True))
        self.procs = set()

    @property
    def redact(self):
        """Strings blanked in every record the runner writes: the bridge token and the copied auth.json values."""
        return [self.token] + sorted(self.auth_secrets, key=len, reverse=True)

    @property
    def cells_dir(self):
        return self.out / "cells"

    def cell_path(self, task, model, rep):
        return self.cells_dir / (cell_name(task, model, rep) + ".json")

    def truth(self, task):
        return json.loads((self.tasks[task] / "ground_truth.json").read_text("utf-8"))

    def prepare(self, task, model, rep):
        """Workspace and composed launch for one cell (no launch): dict with paths, prompts and env."""
        uniq = hashlib.sha1(("%s|%s|%d|%d" % (task, model, rep, time.time_ns())).encode()).hexdigest()[:12]
        root = self.work / uniq
        repo, agent, tmp = root / "repo", root / "agent", root / "tmp"
        root.mkdir(parents=True)
        tmp.mkdir()
        (agent / "pi-foreman" / "claude-config").mkdir(parents=True)
        scratch = tmp / "pi-foreman-scratch" / "review-bench" / uniq
        scratch.mkdir(parents=True)
        verdict_dir = root / "verdict"  # next to the clone, never under --out: the reviewer cannot reach other cells' records
        verdict_dir.mkdir(mode=0o700)
        fake = provider_of(model) in FAKE_PROVIDERS
        bridged = provider_of(model) == BRIDGE_PROVIDER and not fake
        pkgs = [str(self.bridge)] if self.bridge and bridged else []
        (agent / "settings.json").write_text(json.dumps({"packages": pkgs}, indent=1), "utf-8")
        need = foreman_bench.auth_providers([provider_of(model)])
        if need:  # only this cell's provider entry, 0600; a missing entry is a note (an environment key may still serve)
            copied, missing = foreman_bench.write_auth_subset(None, agent / "auth.json", need, allow_command_keys=True)
            if copied:
                self.auth_secrets |= secret_values(json.loads((agent / "auth.json").read_text("utf-8")))
            for p in missing:
                if p not in self.auth_noted:
                    self.auth_noted.add(p)
                    self.log("review bench: note: provider %s has no entry in %s; the cell relies on environment keys" % (
                        p, foreman_bench.auth_source()))
        tdir = self.tasks[task]
        base = build_repo(tdir, repo)
        facts = facts_for(repo, base, scratch)
        system = reviewer_system_prompt()
        user = compose_task(base, (tdir / "prompt.md").read_text("utf-8"), facts, fake=fake)
        launch_id = "rb-" + uniq
        env = child_env(agent, tmp, scratch, repo, launch_id, fake_script=self.fake_script if fake else None, verdict_dir=verdict_dir)
        added = {k: v for k, v in env.items() if os.environ.get(k) != v}
        texts = {"system prompt": system, "task": user, "cwd": str(repo)}
        texts.update({"env " + k: v for k, v in added.items()})
        bad = blind_violations(texts, repo, tdir)
        diff_text = (tdir / "diff.patch").read_text("utf-8", "replace").lower()
        bad += ["diff.patch contains %r" % w for w in FORBIDDEN if w in diff_text]
        return {"root": root, "repo": repo, "base": base, "facts": facts, "system": system, "user": user,
                "verdict_dir": verdict_dir, "launch_id": launch_id, "env": env, "env_set": added, "fake": fake, "bridged": bridged, "blind": bad, "files": repo_files(repo),
                "diff_files": patch_files((tdir / "diff.patch").read_text("utf-8", "replace"))}

    def run_cell(self, task, model, rep):
        """Launch one cell; writes cells/<cell>.json (or .error.json) and returns its record."""
        name = cell_name(task, model, rep)
        rec = {"task": task, "model": model, "repeat": rep, "run": self.out.name}
        t0 = time.time()
        try:
            prep = self.prepare(task, model, rep)
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as e:
            rec.update(status="error", error="prepare: %s" % e)
            _write_json(self.cells_dir / (name + ".error.json"), rec, self.redact)
            return rec
        if prep["blind"]:
            rec.update(status="error", error="blindness check failed: " + "; ".join(prep["blind"]))
            _write_json(self.cells_dir / (name + ".error.json"), rec, self.redact)
            return rec
        env = dict(prep["env"])
        if prep["bridged"] and self.token:
            env["CLAUDE_CODE_OAUTH_TOKEN"] = self.token
        args = pi_args(self.pi_cli, model, prep["system"], prep["user"], prep["fake"])
        kw = {"creationflags": getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)} if os.name == "nt" else {"start_new_session": True}
        proc = subprocess.Popen(args, cwd=str(prep["repo"]), env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, **kw)
        self.procs.add(proc)
        timed_out = False
        try:
            out, err = proc.communicate(timeout=self.timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            _kill_tree(proc)
            out, err = proc.communicate()
        finally:
            self.procs.discard(proc)
        secs = round(time.time() - t0, 1)
        stdout = out.decode("utf-8", "replace")
        (prep["root"] / "events.jsonl").write_text(_redact(stdout, self.redact), "utf-8")
        final, reqs, est, stop, perr = parse_events(stdout)
        bare = bare_model(model)
        usage = {k: sum(r[i] for r in reqs) for i, k in enumerate(("input", "cacheRead", "cacheWrite", "output"))}
        usage["total"] = sum(usage.values())
        usage["requests"] = len(reqs)
        usage["estimated"] = est
        pi_usd = pi_cost(stdout)
        cost = foreman_bench.cost_of({"usage_requests": [["reviewer", bare] + r for r in reqs],
                                      "usage_by_role_model": {"reviewer": {bare: {"cost": pi_usd}}} if pi_usd > 0 else {}}, self.prices) \
            if self.prices and reqs else None
        truth = self.truth(task)
        record = read_record(prep["verdict_dir"], prep["launch_id"])
        rec.update({"secs": secs, "exit_code": proc.returncode, "timed_out": timed_out, "stop_reason": stop,
                    "record": record, "score": score(record, truth, prep["diff_files"]), "ground_truth": truth, "usage": usage,
                    "usd": None if cost is None or cost["unpriced"] else round(cost["usd"], 6),
                    "unpriced": cost["unpriced"] if cost else [], "cost_source": cost["cost_source"] if cost else None, "base": prep["base"],
                    "facts_count": prep["facts"].get("count", 0), "files": prep["files"],
                    "diff_files": prep["diff_files"],
                    "work": str(prep["root"]), "final_text": final,
                    "prompt": {"system": prep["system"], "task": prep["user"]},
                    "env_set": sorted(prep["env_set"]) + (["CLAUDE_CODE_OAUTH_TOKEN"] if prep["bridged"] and self.token else []),
                    "stderr_tail": _redact(err.decode("utf-8", "replace")[-2000:], self.redact)})
        problem = "timeout after %ss" % self.timeout if timed_out else (
            "provider error: %s" % (perr or "")[:300] if stop == "error" else (
                "no model answer (exit %s)" % proc.returncode if not reqs else None))
        if problem or not final.strip():
            rec.update(status="error", error=problem or "empty final text")
            _write_json(self.cells_dir / (name + ".error.json"), rec, self.redact)
            return rec
        rec["status"] = "ok"
        _write_json(self.cells_dir / (name + ".json"), rec, self.redact)
        err_file = self.cells_dir / (name + ".error.json")
        if err_file.exists():
            os.replace(str(err_file), str(self.cells_dir / (name + ".error.prev.json")))
        if not self.keep_work and not self.work_user:  # the record is on disk; resume reads `out`, never the clone
            try:
                _prune_work(prep["root"])
            except OSError as e:
                self.log("%s: work dir not removed: %s" % (name, e))
        return rec

    def finish_work(self, code):
        """End of a run: drop the work dir unless interrupted (code 6, resumable), --keep-work or a user --work path."""
        if code == 6:
            self.log("work dir kept (interrupted, rerun resumes): %s" % self.work)
        elif self.keep_work or self.work_user:
            self.log("work dir kept: %s" % self.work)
        elif self.work.exists():
            try:
                gb = _tree_gb(self.work)
                if _prune_work(self.work):
                    self.log("work dir removed: %s (%s)" % (self.work, "%.1f GB" % gb if gb is not None else "size skipped"))
            except OSError as e:
                self.log("work dir not removed: %s (%s)" % (self.work, e))

    def used_tokens(self):
        n = 0
        for p in self.cells_dir.glob("*.json"):  # failed launches spent tokens too
            try:
                n += int((json.loads(p.read_text("utf-8")).get("usage") or {}).get("total") or 0)
            except (OSError, ValueError):
                pass
        return n

    def run(self):
        """Run every missing cell. Exit codes: 0 done, 4 token cap reached, 6 interrupted."""
        self.cells_dir.mkdir(parents=True, exist_ok=True)
        _write_json(self.out / "run.json", {"run": self.out.name, "tasks": sorted(self.tasks), "models": self.models,
                                            "repeats": self.repeats, "timeout": self.timeout, "work": str(self.work),
                                            "mode": self.mode})
        if self.mode == "climb":
            return self.run_climb()
        todo = [c for c in plan_cells(sorted(self.tasks), self.models, self.repeats) if not cell_has_record(self.cell_path(*c))]
        self.log("review bench: %d cells to run, %d done; work dir %s" % (
            len(todo), len(self.tasks) * len(self.models) * self.repeats - len(todo), self.work))
        code = 0
        pool = concurrent.futures.ThreadPoolExecutor(max_workers=self.jobs)
        running = {}
        try:
            while todo or running:
                while todo and len(running) < self.jobs:
                    if self.token_cap and self.used_tokens() >= self.token_cap:
                        self.log("review bench: token cap %d reached; stopping (rerun to resume)" % self.token_cap)
                        todo, code = [], 4
                        break
                    c = todo.pop(0)
                    running[pool.submit(self.run_cell, *c)] = c
                if not running:
                    break
                done, _ = concurrent.futures.wait(list(running), return_when=concurrent.futures.FIRST_COMPLETED)
                for f in done:
                    c = running.pop(f)
                    try:
                        r = f.result()
                    except Exception as e:  # noqa: BLE001 - one broken cell must not stop the run
                        r = {"status": "error", "error": "%s: %s" % (type(e).__name__, e)}
                        _write_json(self.cells_dir / (cell_name(*c) + ".error.json"),
                                    dict(task=c[0], model=c[1], repeat=c[2], **r), self.redact)
                    s = r.get("score") or {}
                    self.log("%s %s%s" % (cell_name(*c), r.get("status"), " %s located %d diagnosed %d/%d fa %d %.0fs" % (
                        s.get("verdict"), len(s.get("located", [])), len(s.get("diagnosed", [])), s.get("defects", 0), len(s.get("false_alarms", [])),
                        r.get("secs", 0)) if r.get("status") == "ok" else ": " + _redact(str(r.get("error")), self.redact)))
        except KeyboardInterrupt:
            for p in list(self.procs):
                _kill_tree(p)
            code = 6
            self.log("review bench: interrupted; rerun to resume")
        finally:
            pool.shutdown(wait=code != 6, cancel_futures=True)
        text = render_table(self.out, self.prices)
        (self.out / ("review-bench-%s.md" % self.out.name)).write_text(text, "utf-8")
        self.log(text)
        self.finish_work(code)
        return code

    # ---- climb policy: rung cells are ordinary single cells; a policy record composes them

    @property
    def policy(self):
        return climb_policy(self.models)

    def policy_path(self, task, rep):
        return self.out / "policies" / climb_slug(self.models) / ("%s__r%d.json" % (task, rep))

    def policy_current(self, task, rep):
        """A policy record whose rung cells all still have a record (a chain over a stale cell is not done)."""
        try:
            rungs = json.loads(self.policy_path(task, rep).read_text("utf-8"))["rungs"]
            return all(cell_has_record(self.cells_dir / (r["cell"] + ".json")) for r in rungs)
        except (OSError, ValueError, KeyError, TypeError):
            return False

    def run_chain(self, task, rep):
        """One task x repeat: rung 1, and the next rung on the same diff while a rung has a located finding. Returns
        "done", "cap" (token cap reached) or "error" (a rung failed to launch); writes the policy record when done."""
        rungs, stop = [], "exhausted"
        for i, model in enumerate(self.models, 1):
            path = self.cell_path(task, model, rep)
            if not cell_has_record(path):  # a stale cell (no record) runs again
                if self.token_cap and self.used_tokens() >= self.token_cap:
                    self.log("review bench: token cap %d reached; stopping (rerun to resume)" % self.token_cap)
                    return "cap"
                r = self.run_cell(task, model, rep)
                s = r.get("score") or {}
                self.log("%s %s%s" % (cell_name(task, model, rep), r.get("status"), " %s located %d diagnosed %d/%d fa %d %.0fs" % (
                    s.get("verdict"), len(s.get("located", [])), len(s.get("diagnosed", [])), s.get("defects", 0),
                    len(s.get("false_alarms", [])), r.get("secs", 0)) if r.get("status") == "ok"
                    else ": " + _redact(str(r.get("error")), self.redact)))
                if r.get("status") != "ok":
                    return "error"
            cell = json.loads(path.read_text("utf-8"))
            n = len(located_findings(cell.get("record"), cell_diff_files(cell)))
            rungs.append({"model": model, "cell": cell_name(task, model, rep), "usd": cell.get("usd"),
                          "secs": cell.get("secs"), "located_count": n})
            if not n:
                stop = i
                break
        usds = [r["usd"] for r in rungs if r["usd"] is not None]
        secs = [r["secs"] or 0 for r in rungs]
        self.policy_path(task, rep).parent.mkdir(parents=True, exist_ok=True)
        _write_json(self.policy_path(task, rep), {
            "policy": self.policy, "task": task, "repeat": rep, "rungs": rungs, "stop_rung": stop,
            "usd": round(sum(usds), 6) if usds else None, "secs": round(sum(secs), 1), "rung_secs": secs}, self.redact)
        return "done"

    def run_climb(self):
        chains = [(t, r) for r in range(1, self.repeats + 1) for t in sorted(self.tasks)
                  if not self.policy_current(t, r)]
        self.log("review bench: climb %s, %d chain(s) to run, %d done; work dir %s" % (
            self.policy, len(chains), len(self.tasks) * self.repeats - len(chains), self.work))
        code = 0
        pool = concurrent.futures.ThreadPoolExecutor(max_workers=self.jobs)
        try:
            futs = {pool.submit(self.run_chain, *c): c for c in chains}
            for f in concurrent.futures.as_completed(futs):
                try:
                    res = f.result()
                except Exception as e:  # noqa: BLE001 - one broken chain must not stop the run
                    self.log("%s r%d: %s: %s" % (futs[f][0], futs[f][1], type(e).__name__, e))
                    continue
                code = 4 if res == "cap" else code
        except KeyboardInterrupt:
            for p in list(self.procs):
                _kill_tree(p)
            code = 6
            self.log("review bench: interrupted; rerun to resume")
        finally:
            pool.shutdown(wait=code != 6, cancel_futures=True)
        text = render_table(self.out, self.prices)
        (self.out / ("review-bench-%s.md" % self.out.name)).write_text(text, "utf-8")
        self.log(text)
        self.finish_work(code)
        return code

    def dry_run(self):
        """Validate, prepare one workspace per task (no launch) and print the plan; writes nothing under --out."""
        keep = self.work
        self.work = Path(tempfile.mkdtemp(prefix="pf-rb-dry-"))
        problems = 0
        try:
            for task in sorted(self.tasks):
                try:
                    prep = self.prepare(task, self.models[0], 1)
                except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as e:
                    self.log("%s: prepare failed: %s" % (task, e))
                    problems += 1
                    continue
                gt = self.truth(task)
                self.log("%s: %s, %d defect(s), %d file(s), facts %d, task %d chars, blind %s" % (
                    task, "clean" if gt["clean"] else "planted", len(gt["defects"]), len(prep["files"]),
                    prep["facts"].get("count", 0), len(prep["user"]), "ok" if not prep["blind"] else "FAIL: " + "; ".join(prep["blind"])))
                problems += bool(prep["blind"])
        finally:
            _remove_tree(self.work)
            self.work = keep
        if self.mode == "climb":
            self.log("policy %s: a later rung runs on the same diff only when the previous rung has a located finding" % self.policy)
            for r in range(1, self.repeats + 1):
                for t in sorted(self.tasks):
                    self.log("%s r%d: %s" % (t, r, " -> ".join("%s (%s)" % (bare_model(m), "done" if cell_has_record(self.cell_path(
                        t, m, r)) else "run") for m in self.models)))
        else:
            for c in plan_cells(sorted(self.tasks), self.models, self.repeats):
                self.log("%-60s %s" % (cell_name(*c), "done" if cell_has_record(self.cell_path(*c)) else "run"))
        self.log("launch: node <pi cli> -p --mode json --no-session --no-context-files --no-skills -e %s --model <model> "
                 "--tools %s --system-prompt <reviewer> <task>" % (Path(ADAPTER).relative_to(REPO).as_posix(), TOOLS))
        return 1 if problems else 0


def _tree_gb(path, budget=1.0):
    """Size of a tree in GB via an os.scandir walk; None when the walk takes longer than `budget` seconds."""
    t0, total, stack = time.time(), 0, [str(path)]
    while stack:
        if time.time() - t0 > budget:
            return None
        try:
            with os.scandir(stack.pop()) as it:
                for e in it:
                    if e.is_dir(follow_symlinks=False):
                        stack.append(e.path)
                    else:
                        total += e.stat(follow_symlinks=False).st_size
        except OSError:
            pass
    return total / 1e9


def _prune_work(path):
    """Remove `path` only when its realpath lies under <tempdir>/pf-rb-work/ (never a user path); True when removed."""
    base = Path(os.path.realpath(Path(tempfile.gettempdir()) / "pf-rb-work"))
    real = Path(os.path.realpath(path))
    if real == base or base not in real.parents:
        return False
    def onerror(func, p, _exc):  # read-only git objects (Windows)
        os.chmod(p, 0o700)
        func(p)
    shutil.rmtree(str(real), onerror=onerror)
    return True


def _remove_tree(path):
    """Remove a dir this module created (dry run); read-only git objects are made writable first (Windows)."""
    def onerror(func, p, _exc):
        os.chmod(p, 0o700)
        func(p)
    if Path(path).name.startswith("pf-rb-dry-"):
        shutil.rmtree(str(path), onerror=onerror)


# ------------------------------------------------------------------ table

def load_cells(out):
    ok, errors = [], []
    cdir = Path(out) / "cells"
    for p in sorted(cdir.glob("*.json")) if cdir.is_dir() else []:
        if p.name.endswith(".error.prev.json"):
            continue
        try:
            rec = json.loads(p.read_text("utf-8"))
        except (OSError, ValueError):
            continue
        if p.name.endswith(".error.json"):
            if not (cdir / p.name.replace(".error.json", ".json")).exists():
                errors.append(rec)
        else:
            ok.append(rec)
    return ok, errors


def _fmt_usd(x):
    return "-" if x is None else "%.2f" % x if x >= 1 else "%.3f" % x


def cell_diff_files(cell, tasks_root=None):
    """The diff's files for a cell: its `diff_files`, else from <tasks_root>/<task>/diff.patch, else its repo files."""
    if cell.get("diff_files"):
        return cell["diff_files"]
    patch = Path(tasks_root) / cell.get("task", "") / "diff.patch" if tasks_root else None
    if patch is not None and patch.is_file():
        return patch_files(patch.read_text("utf-8", "replace"))
    return cell.get("files") or ()


def nearest_rank(values, pct):
    """Nearest-rank percentile of a list (stdlib only); None for an empty list."""
    v = sorted(values)
    return v[max(0, math.ceil(pct / 100.0 * len(v)) - 1)] if v else None


def policy_stats(units):
    """Aggregate policy units. A unit is {"cells": [scored cells of the rungs run, in order], "stop": rung index,
    "exhausted" or None (single model)}. Located / diagnosed are unions over the rungs run; false alarms count every
    FAIL unit of every rung run that locates no plant."""
    seeded = [u for u in units if not u["cells"][0]["score"]["clean"]]
    clean = [u for u in units if u["cells"][0]["score"]["clean"]]
    union = lambda u, k: set().union(*(set(c["score"][k]) for c in u["cells"]))  # noqa: E731
    fa = lambda us: sum(len(c["score"]["false_alarms"]) for u in us for c in u["cells"])  # noqa: E731
    usds = [c["usd"] for u in units for c in u["cells"] if c.get("usd") is not None]
    secs = [sum(c.get("secs") or 0 for c in u["cells"]) for u in units]
    hist = {}
    for u in units:
        if u["stop"] is not None:
            k = "ex" if u["stop"] == "exhausted" else "r%d" % u["stop"]
            hist[k] = hist.get(k, 0) + 1
    total = sum(u["cells"][0]["score"]["defects"] for u in seeded)
    return {"cells": len(units), "located": sum(len(union(u, "located")) for u in seeded),
            "diagnosed": sum(len(union(u, "diagnosed")) for u in seeded), "total": total,
            "fa_seeded": fa(seeded), "seeded": len(seeded), "fa_clean": fa(clean), "clean": len(clean),
            "usd": sum(usds) if usds else None, "median": statistics.median(secs) if secs else None,
            "p90": nearest_rank(secs, 90), "hist": hist}


def load_policy_units(out, cells):
    """{policy: [unit]} from `<out>/policies/*/*.json`, composed from the cached rung cells in `cells` (rescored)."""
    by_name = {cell_name(c["task"], c["model"], c["repeat"]): c for c in cells}
    found = {}
    pdir = Path(out) / "policies"
    for p in sorted(pdir.glob("*/*.json")) if pdir.is_dir() else []:
        try:
            rec = json.loads(p.read_text("utf-8"))
            rungs = [by_name[r["cell"]] for r in rec["rungs"]]
        except (OSError, ValueError, KeyError):
            continue
        if rungs:
            found.setdefault(rec["policy"], []).append({"cells": rungs, "stop": rec.get("stop_rung")})
    return found


def expected_units(out, cells, errors):
    """(units per policy row, single rows comparable): tasks x repeats from run.json, else from the cells seen."""
    try:
        run = json.loads((Path(out) / "run.json").read_text("utf-8"))
        return len(run["tasks"]) * int(run["repeats"]), run.get("mode") != "climb"
    except (OSError, ValueError, KeyError, TypeError):
        seen = [*cells, *errors]
        return len({c.get("task") for c in seen}) * max([c.get("repeat") or 0 for c in seen] or [0]), True


def render_policies(out, cells, errors=()):
    """The Policies section: one row per single model and per climb policy found under `<out>/policies/`. A row whose
    cells are missing or errored (against run.json's tasks x repeats) is marked `(partial: k/n cells)`."""
    want, singles = expected_units(out, cells, errors)
    composed = load_policy_units(out, cells)
    if composed and not (Path(out) / "run.json").is_file():
        singles = False  # rungs of a climb legitimately run on fewer cells
    mark = lambda n, k: " (partial: %d/%d cells)" % (k, n) if n and k < n else ""  # noqa: E731
    rows = [("single:" + m + (mark(want, sum(1 for c in cells if c["model"] == m)) if singles else ""), "run",
             [{"cells": [c], "stop": None} for c in cells if c["model"] == m])
            for m in sorted({c["model"] for c in cells})]
    rows += [(name + mark(want, len(units)), "composed from cached rungs", units) for name, units in sorted(composed.items())]
    pct = lambda n, tot: " (%.0f%%)" % (100.0 * n / tot) if tot else ""  # noqa: E731
    secs = lambda x: "-" if x is None else "%.0f" % x  # noqa: E731
    lines = ["", "## Policies", "",
             "| policy | source | cells | located | diagnosed | misses | FA seeded | FA clean | USD | $/diagnosed "
             "| median s | p90 s | stop rungs |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for name, src, units in rows:
        s = policy_stats(units)
        usd = s["usd"]
        lines.append("| %s | %s | %d | %d/%d%s | %d/%d%s | %d | %d/%d | %d/%d | %s | %s | %s | %s | %s |" % (
            name, src, s["cells"], s["located"], s["total"], pct(s["located"], s["total"]), s["diagnosed"], s["total"],
            pct(s["diagnosed"], s["total"]), s["total"] - s["diagnosed"], s["fa_seeded"], s["seeded"], s["fa_clean"],
            s["clean"], _fmt_usd(usd), _fmt_usd(usd / s["diagnosed"]) if usd is not None and s["diagnosed"] else "-",
            secs(s["median"]), secs(s["p90"]),
            " ".join("%s:%d" % kv for kv in sorted(s["hist"].items(), key=lambda kv: (kv[0] == "ex", kv[0]))) or "-"))
    lines += ["", "cells: task x repeat units (a climb unit is one chain). Located / diagnosed are unions over the rungs "
              "run; misses are planted defects not diagnosed; FA counts every rung run; USD and seconds sum the rungs "
              "run; p90 is nearest-rank. stop rungs: where the climb stopped (`r2` = the second rung had no located "
              "finding, `ex` = exhausted). Climb rows are composed from cached single-model rung cells, not a separate "
              "run."]
    return lines


def render_table(out, prices=None, tasks_root=None):
    """The markdown result: one row per model, the per-class matrix and the per-task detail. Scores are recomputed
    with the current scorer from each cell's verdict record and ground truth (never the stored score), so a scorer
    change applies to cached cells without a launch. A cell without a record (written before scorer v4) is stale: it is
    named in the report and left out of every score. `tasks_root` supplies diff.patch for cells without `diff_files`."""
    cells, errors = load_cells(out)
    stale = [c for c in cells if not has_record(c)]
    cells = [c for c in cells if has_record(c)]
    for c in cells:
        c["score"] = score(c["record"], c.get("ground_truth") or {"clean": True, "defects": []},
                           cell_diff_files(c, tasks_root))
    models = sorted({c["model"] for c in cells} | {e.get("model") for e in errors if e.get("model")})
    tasks = sorted({c["task"] for c in cells})
    lines = ["# Review bench %s" % Path(out).name, "",
             "Scorer v%d. Cells: %d scored, %d stale, %d failed launches. USD is the %s; `~est` marks chars/4 token estimates." % (
                 SCORER_VERSION, len(cells), len(stale), len(errors), foreman_bench.COST_LABEL), "",
             "| model | cells | located | diagnosed | FA seeded | FA clean | clean PASS | USD | $/diagnosed "
             "| $/located | median s | errors |",
             "|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for m in models:
        mc = [c for c in cells if c["model"] == m]
        seeded = [c for c in mc if not c["score"]["clean"]]
        clean = [c for c in mc if c["score"]["clean"]]
        loc = sum(len(c["score"]["located"]) for c in seeded)
        dia = sum(len(c["score"]["diagnosed"]) for c in seeded)
        total = sum(c["score"]["defects"] for c in seeded)
        usd_cells = [c["usd"] for c in mc if c.get("usd") is not None]
        usd = sum(usd_cells) if usd_cells else None
        est = any((c.get("usage") or {}).get("estimated") for c in mc)
        secs = [c["secs"] for c in mc if c.get("secs") is not None]
        pct = lambda n, total=total: " (%.0f%%)" % (100.0 * n / total) if total else ""  # noqa: E731
        lines.append("| %s | %d | %d/%d%s | %d/%d%s | %d/%d | %d/%d | %d/%d | %s%s | %s | %s | %s | %d |" % (
            m, len(mc), loc, total, pct(loc), dia, total, pct(dia),
            sum(len(c["score"]["false_alarms"]) for c in seeded), len(seeded),
            sum(len(c["score"]["false_alarms"]) for c in clean), len(clean),
            sum(1 for c in clean if c["score"]["verdict"] == "pass"), len(clean),
            _fmt_usd(usd), " ~est" if est and usd is not None else "",
            _fmt_usd(usd / dia) if usd is not None and dia else "-",
            _fmt_usd(usd / loc) if usd is not None and loc else "-",
            "%.0f" % statistics.median(secs) if secs else "-", sum(1 for e in errors if e.get("model") == m)))
    lines += ["", "located / diagnosed: planted defects a defect finding of a `fail` record locates / diagnoses (docs/bench.md). "
              "FA seeded / FA clean: defect findings that locate no plant, over seeded / clean cells. clean PASS: clean "
              "cells with a `pass` record.", "",
              "## Diagnosed by class (located in brackets)", ""]
    classes = [k for k in CLASSES if any(d["class"] == k for c in cells for d in (c.get("ground_truth") or {}).get("defects", []))]
    lines += ["| model | " + " | ".join(classes) + " |", "|---|" + "---|" * len(classes)]
    for m in models:
        row = []
        for k in classes:
            hit = loc = tot = 0
            for c in cells:
                if c["model"] != m:
                    continue
                for d in c["ground_truth"].get("defects", []):
                    if d["class"] == k:
                        tot += 1
                        hit += d["id"] in c["score"]["diagnosed"]
                        loc += d["id"] in c["score"]["located"]
            row.append("%d/%d (%d)" % (hit, tot, loc))
        lines.append("| %s | %s |" % (m, " | ".join(row)))
    lines += ["", "## Per task", "", "| task | model | cells (verdict located diagnosed/defects fa) |", "|---|---|---|"]
    for t in tasks:
        for m in models:
            tc = sorted((c for c in cells if c["task"] == t and c["model"] == m), key=lambda c: c["repeat"])
            if tc:
                lines.append("| %s | %s | %s |" % (t, m, ", ".join("r%d %s L%d D%d/%d fa%d" % (
                    c["repeat"], c["score"]["verdict"] or "none", len(c["score"]["located"]),
                    len(c["score"]["diagnosed"]), c["score"]["defects"], len(c["score"]["false_alarms"])) for c in tc)))
    if cells:
        lines += render_policies(out, cells, errors)
    if stale:
        lines += ["", "## Stale cells", "", "No verdict record (scored from report text before scorer v4): left out of every score, "
                  "launched again by the next run.", ""] + ["- %s" % cell_name(c.get("task"), c.get("model"), c.get("repeat") or 0) for c in stale]
    if errors:
        lines += ["", "## Failed launches", ""] + ["- %s %s r%s: %s" % (e.get("task"), e.get("model"), e.get("repeat"),
                                                                       str(e.get("error"))[:200]) for e in errors]
    return "\n".join(lines) + "\n"


# ------------------------------------------------------------------ entry

def read_token():
    """The benchmark token, or None. Never printed or logged."""
    path = os.environ.get("FOREMAN_BENCH_OAUTH_TOKEN_FILE")
    if path:
        return Path(path).expanduser().read_text("utf-8").strip() or None
    return os.environ.get("FOREMAN_BENCH_OAUTH_TOKEN") or None


def pi_cli_path():
    env = os.environ.get("FOREMAN_PI_CLI")
    if env:
        return Path(env)
    npm = shutil.which("npm")
    if not npm:
        raise RuntimeError("npm not found on PATH (or set FOREMAN_PI_CLI to Pi's cli.js)")
    root = subprocess.run([npm, "root", "-g"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60).stdout.decode().strip()
    return Path(root) / "@earendil-works" / "pi-coding-agent" / "dist" / "bundle" / "cli.js"


def bridge_dir():
    """An installed pi-claude-bridge: FOREMAN_REVIEW_BENCH_BRIDGE, else installed once into a cache prefix
    (FOREMAN_REVIEW_BENCH_CACHE, default <tempdir>/pi-foreman-review-bench-cache). Never the user's Pi agent dir."""
    env = os.environ.get("FOREMAN_REVIEW_BENCH_BRIDGE")
    if env:
        return Path(env).resolve()
    cache = Path(os.environ.get("FOREMAN_REVIEW_BENCH_CACHE") or Path(tempfile.gettempdir()) / "pi-foreman-review-bench-cache")
    pkg = cache / "node_modules" / "pi-claude-bridge"
    want = BRIDGE.rsplit("@", 1)[1]
    manifest = pkg / "package.json"
    if not manifest.is_file() or json.loads(manifest.read_text("utf-8")).get("version") != want:
        npm = shutil.which("npm")
        if not npm:
            raise RuntimeError("npm not found on PATH (needed to install %s)" % BRIDGE)
        cache.mkdir(parents=True, exist_ok=True)
        r = subprocess.run([npm, "install", "--no-audit", "--no-fund", "--prefix", str(cache), BRIDGE, AGENT_SDK],
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=900)
        if r.returncode != 0:
            raise RuntimeError("npm install %s failed: %s" % (BRIDGE, r.stderr.decode("utf-8", "replace")[-500:]))
    return pkg.resolve()


def load_config(path):
    """(models, prices path or None) of a user config file {"models": [...], "prices": "<file>"}; a relative prices path
    is relative to the config file."""
    path = Path(path).expanduser()
    try:
        data = json.loads(path.read_text("utf-8"))
    except (OSError, ValueError) as e:
        raise ValueError("cannot read config %s (%s)" % (path, type(e).__name__)) from None
    models = data.get("models") if isinstance(data, dict) else None
    if not isinstance(models, list) or not models or not all(isinstance(m, str) and "/" in m for m in models):
        raise ValueError('config %s needs "models": a list of provider/id[:thinking] strings' % path)
    prices = data.get("prices")
    if prices is not None and not isinstance(prices, str):
        raise ValueError('config %s: "prices" must be a file path' % path)
    return [m.strip() for m in models], (str((path.parent / Path(prices).expanduser())) if prices else None)


def add_arguments(p):
    p.add_argument("--tasks", required=True, help="a task dir or a folder of task dirs")
    p.add_argument("--models", default=None, help="comma-separated provider/model[:thinking] (default: the config's models, "
                   "else the claude-bridge Haiku, Sonnet and Opus rungs)")
    p.add_argument("--config", default=None, help='your JSON file {"models": ["provider/id[:thinking]", ...], "prices": "<file>"}; '
                   "--models and --prices on the command line win over it")
    p.add_argument("--mode", choices=("single", "climb"), default="single",
                   help="single: every --models entry per cell; climb: --rungs in order, the next only while a rung has a located finding")
    p.add_argument("--rungs", default=None, help="comma-separated provider/model[:thinking] ladder (required with --mode climb)")
    p.add_argument("--repeats", type=int, default=2)
    p.add_argument("--out", default=None, help="run dir (default ~/.pi-foreman/review-bench/<timestamp>)")
    p.add_argument("--jobs", type=int, default=3, help="parallel launches")
    p.add_argument("--token-cap", type=int, default=None, help="stop before the next cell once finished cells used N tokens")
    p.add_argument("--timeout", type=int, default=900, help="seconds per launch")
    p.add_argument("--keep-work", action="store_true", help="keep the per-cell work dirs (repo clones) after the run")
    p.add_argument("--dry-run", action="store_true", help="validate tasks, prepare one workspace each, launch nothing")
    p.add_argument("--prices", default=None, help="your price file (config/prices.json format, only `models` needed), merged over config/prices.json")


def add_table_arguments(p):
    p.add_argument("--out", required=True, help="the run dir of a review run")
    p.add_argument("--prices", default=None, help="your price file, merged over config/prices.json")
    p.add_argument("--tasks", default=None, help="task folder: diff.patch file lists for cells recorded without them")


def _safe_stdout():
    try:
        sys.stdout.reconfigure(errors="replace")  # policy names use an arrow; a legacy console codepage lacks it
    except (AttributeError, ValueError):
        pass


def run_args(args):
    _safe_stdout()
    tasks = find_tasks(args.tasks)
    skipped = [t for t in tasks if unconfirmed_harvest(t)]
    if skipped:
        tasks = [t for t in tasks if t not in skipped]
        print("skipped %d unconfirmed harvested task(s)" % len(skipped))
    if not tasks:
        print("review bench: no task dirs under %s" % args.tasks, file=sys.stderr)
        return 2
    bad = [(t.name, e) for t in tasks for e in validate_task(t)]
    if bad:
        for name, e in bad:
            print("review bench: %s: %s" % (name, e), file=sys.stderr)
        return 1
    config_prices = None
    if getattr(args, "config", None):
        try:
            config_models, config_prices = load_config(args.config)
        except ValueError as e:
            print("review bench: %s" % e, file=sys.stderr)
            return 2
    else:
        config_models = None
    models = [m.strip() for m in args.models.split(",") if m.strip()] if args.models else (config_models or list(DEFAULT_MODELS))
    if args.mode == "climb":
        models = [m.strip() for m in (args.rungs or "").split(",") if m.strip()]
        if len(models) < 2:
            print("review bench: --mode climb needs --rungs m1,m2[,...] (at least two models)", file=sys.stderr)
            return 2
    elif args.rungs:
        print("review bench: --rungs needs --mode climb", file=sys.stderr)
        return 2
    out = Path(args.out).expanduser() if args.out else Path.home() / ".pi-foreman" / "review-bench" / time.strftime("%Y%m%d-%H%M%S")
    if any(w in str(out.resolve()).lower() for w in FORBIDDEN):
        print("review bench: --out must not contain %s" % " or ".join(FORBIDDEN), file=sys.stderr)
        return 2
    prices = foreman_bench.load_prices(args.prices or config_prices)
    need = foreman_bench.auth_providers(foreman_bench.providers_of(models))
    if need:  # a refused entry (rotating OAuth login, unsupported type) stops the run; a missing one is a note per cell
        try:
            foreman_bench.pick_auth(None, need, allow_command_keys=True)
        except foreman_bench.AuthError as e:
            print("review bench: %s" % e, file=sys.stderr)
            return 2
    bench = Bench(out, tasks, models, repeats=args.repeats, jobs=args.jobs, token_cap=args.token_cap,
                  timeout=args.timeout, prices=prices, mode=args.mode, keep_work=args.keep_work, fake_script=os.environ.get("FOREMAN_REVIEW_BENCH_FAKE_SCRIPT"))
    bridged = any(provider_of(m) == BRIDGE_PROVIDER for m in models)
    if args.dry_run:
        print("review bench (dry run): %d task(s), %s %s, %d repeat(s), out %s; token source: %s" % (
            len(tasks), "rungs" if args.mode == "climb" else "models", ", ".join(models), args.repeats, out, "FOREMAN_BENCH_OAUTH_TOKEN_FILE" if os.environ.get(
                "FOREMAN_BENCH_OAUTH_TOKEN_FILE") else "FOREMAN_BENCH_OAUTH_TOKEN" if os.environ.get(
                "FOREMAN_BENCH_OAUTH_TOKEN") else "none" if bridged else "not needed"))
        return bench.dry_run()
    bench.token = read_token()
    if bridged and not bench.token:
        print("review bench: claude-bridge models need FOREMAN_BENCH_OAUTH_TOKEN_FILE (or FOREMAN_BENCH_OAUTH_TOKEN)",
              file=sys.stderr)
        return 2
    bench.pi_cli = pi_cli_path()
    if not bench.pi_cli.is_file():
        print("review bench: Pi CLI not found at %s (set FOREMAN_PI_CLI)" % bench.pi_cli, file=sys.stderr)
        return 2
    if bridged:
        bench.bridge = bridge_dir()
    return bench.run()


def table_args(args):
    _safe_stdout()
    text = render_table(args.out, foreman_bench.load_prices(args.prices), args.tasks)
    out = Path(args.out)
    if (out / "cells").is_dir():
        (out / ("review-bench-%s.md" % out.name)).write_text(text, "utf-8")
    print(text, end="")
    return 0


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv[:1] == ["table"]:
        p = argparse.ArgumentParser(prog="foreman bench review-table")
        add_table_arguments(p)
        return table_args(p.parse_args(argv[1:]))
    p = argparse.ArgumentParser(prog="foreman bench review")
    add_arguments(p)
    return run_args(p.parse_args(argv))


if __name__ == "__main__":
    sys.exit(main())
