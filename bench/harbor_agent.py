"""Harbor agents for the pi-foreman benchmark rig (`foreman bench`).

This is the only module in the repository that imports `harbor`. It lives under bench/, is not
installed by setup.mjs and is not imported by core/ or extensions/. It runs inside Harbor's own
interpreter (`harbor run -a bench.harbor_agent:ForemanPi`, with the repository root on
PYTHONPATH).

  ForemanPi  Pi + pi-subagents + this pi-foreman checkout, driven over RPC by
             bench/wait_session.py until the foreman session and every detached child are done.
  PlainPi    Pi alone (plus the provider package), same waiter.

Agent kwargs (`--ak key=value`): preset=<path to a bench preset JSON>, row=<row id>,
driver=rpc|print (print = Harbor's stock adapter style, `pi --print --mode json`),
setup_only=1 (install, then run the zero-model setup checks of bench/wait_session.py
--setup-check instead of the prompt; no model is called).

Rows on the replay fake provider (`foreman-fake`) load tests/replay/fake_provider.ts and
bench/fake_script.json (a row's `replay_tag` is appended to the instruction as a hidden
`[[replay:<tag>]]` marker, so a task's real instruction can be replayed unchanged); a
row that names the `claude-bridge` provider (row provider, model, a role list entry or the review model)
installs pi-claude-bridge plus the Claude Agent SDK and its native binary for the container's platform; any other
row installs none of them.

Login for other real providers: the host copies only the auth.json entries of the providers the row names
(foreman_bench.write_auth_subset; source FOREMAN_BENCH_AUTH_FILE, else the Pi agent dir's auth.json) into a 0600 temp
file and uploads it through the same secret route as /tmp/pf-secret/auth.json; the waiter moves it into the run's
agent dir (0600) and deletes the upload. Values are never printed, logged or passed on a command line.

Token for real rows: read on the host from FOREMAN_BENCH_OAUTH_TOKEN_FILE (a path outside the
repository) or FOREMAN_BENCH_OAUTH_TOKEN, uploaded as a 0600 file to /tmp/pf-secret in the
container, owned by the non-root agent user (AGENT_USER) Pi runs as, read and deleted by the
waiter and handed to Pi only as CLAUDE_CODE_OAUTH_TOKEN in its process env. It is never passed
via `--ae`, a kwarg or a command line, because Harbor persists those (see the bench
token-persistence notes).

Pi, the waiter and the bridge's Claude Code child run as AGENT_USER, not root: Claude Code
refuses --dangerously-skip-permissions as root. install() creates that user and hands it the
task's working dir (chown -R of the image WORKDIR), root's git identity and a prefilled Go build
cache; the verifier still runs as the task's own user (git marks every dir safe system-wide in
the container, so a root verifier can run git on the agent-owned repo).
"""
from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import sys
import subprocess
import tempfile
from pathlib import Path

from harbor.agents.installed.base import ApiUsageLimitError, BaseInstalledAgent
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

REPO = Path(__file__).resolve().parents[1]
PI_PACKAGE = "@earendil-works/pi-coding-agent"
PI_VERSION = "1.6.1"
SUBAGENTS = "pi-subagents@0.90.0"  # equals the pi-subagents dependency in package.json
BRIDGE = "pi-claude-bridge@0.9.2"
# Bridge 0.9.2 asks for ^0.3.293 (0.9.1 and the stage-1 model check used 0.3.288). npm picks
# the platform package (claude-agent-sdk-linux-<arch>) from the SDK's optional dependencies.
AGENT_SDK = "@anthropic-ai/claude-agent-sdk@0.3.293"
FAKE_PROVIDERS = ("foreman-fake", "foreman-fake-b")
BRIDGE_PROVIDER = "claude-bridge"
ROLES = ["foreman", "explorer", "builder", "reviewer"]

R_REPO = "/opt/pi-foreman"
R_NPM = "/opt/pf-npm"
R_WORK = "/tmp/pf-bench"
R_SECRET = "/tmp/pf-secret/token"
R_AUTH = "/tmp/pf-secret/auth.json"
CLAUDE_BIN_GLOB = R_NPM + "/node_modules/@anthropic-ai/claude-agent-sdk-linux-*/claude"
# Pi (and so the bridge's Claude Code child) runs as this non-root user: Claude Code refuses
# --dangerously-skip-permissions as root. Node lives in a shared nvm dir that user can read.
AGENT_USER = "pfbench"
AGENT_HOME = "/home/" + AGENT_USER
R_NVM = "/opt/pf-nvm"
R_PI = "/opt/pf-pi"  # prebaked pi install (bench.pi_prebaked): npm ci from bench/pi-lock
PI_LOCK_DIR = Path(__file__).resolve().parent / "pi-lock"
NVM = 'export NVM_DIR=%s; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"; ' % R_NVM
NODE_INSTALL = (
    "command -v node >/dev/null 2>&1 || { mkdir -p %s && curl -fsSL -o /tmp/nvm-install.sh "
    "https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh && env -u NODE_VERSION NVM_DIR=%s PROFILE=/dev/null "
    'bash /tmp/nvm-install.sh && export NVM_DIR=%s && . "$NVM_DIR/nvm.sh" && nvm install 22 && nvm alias default 22; }'
    % (R_NVM, R_NVM, R_NVM)
)
# Create the agent user and hand it the task's working dir (the image WORKDIR, the cwd of every
# exec), root's git identity and a prefilled Go build cache. Refuses a system dir as workdir.
AGENT_USER_SETUP = (
    "set -e; id -u {u} >/dev/null 2>&1 || useradd -m -d {h} -s /bin/bash {u} 2>/dev/null "
    "|| adduser -D -h {h} -s /bin/sh {u}; mkdir -p {h}; "
    'case "$PWD" in /|/root|/home|/usr|/usr/*|/etc|/etc/*|/bin|/sbin|/lib|/lib/*|/opt|/tmp|/var|/proc|/sys|/dev) '
    'echo "pf-bench: refusing to hand the system dir $PWD to {u}" >&2; exit 1;; esac; '
    'chown -R {u}: "$PWD"; '
    # The verifier runs as root on a repo now owned by the agent user: no "dubious ownership".
    "if command -v git >/dev/null 2>&1; then git config --system --add safe.directory '*'; fi; "
    "if [ -f /root/.gitconfig ]; then cp /root/.gitconfig {h}/.gitconfig; fi; "
    "if [ -d /root/.cache/go-build ]; then mkdir -p {h}/.cache && cp -a /root/.cache/go-build {h}/.cache/; fi; "
    "chown -R {u}: {h}"
).format(u=AGENT_USER, h=AGENT_HOME)


def load_row(preset, row_id):
    data = json.loads(Path(preset).read_text("utf-8"))
    for row in data.get("rows") or []:
        if row.get("id") == row_id:
            return dict(row)
    raise ValueError("row %r not found in preset %s" % (row_id, preset))


def locked_version(name):
    """Version of a package from packages.lock.json (the single pin list, shared with setup.mjs)."""
    lock = json.loads((REPO / "packages.lock.json").read_text("utf-8"))
    for pkg in lock.get("packages") or []:
        if pkg.get("name") == name and pkg.get("version"):
            return pkg["version"]
    raise ValueError("%s has no version in packages.lock.json" % name)


def repo_state():
    """(commit, dirty) of the pi-foreman checkout the container gets."""
    def git(*a):
        return subprocess.run(["git", "-C", str(REPO)] + list(a), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              timeout=60).stdout.decode().strip()
    return git("rev-parse", "HEAD") or None, bool(git("status", "--porcelain", "--untracked-files=no"))


def tracked_copy(dest):
    """Copy the tracked files of this checkout (working-tree content) into dest. Untracked and
    ignored files (.workflow/, local notes) never enter the container, nor do the benchmark
    tasks (their hidden tests and solutions must stay out of the agent's reach)."""
    out = subprocess.run(["git", "-C", str(REPO), "ls-files", "-z"], stdout=subprocess.PIPE, check=True, timeout=60).stdout
    for rel in out.decode("utf-8").split("\0"):
        if not rel or rel.startswith("bench/tasks/"):
            continue
        src = REPO / rel
        if not src.is_file():
            continue
        dst = Path(dest) / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(str(src), str(dst))


POST_MARKER = "bench-post-marker.json"  # state/: {"ms": epoch ms} written by the waiter before the post steps (retro, sync)


def post_marker_ms(logs):
    """Epoch ms from which usage belongs to the post steps (retro, sync), else None."""
    try:
        v = json.loads((Path(logs) / "state" / POST_MARKER).read_text("utf-8")).get("ms")
        return float(v) if v is not None else None
    except (OSError, ValueError, TypeError, AttributeError):
        return None


def _ms(value):
    """Epoch ms from a number (ms) or an ISO timestamp, else None."""
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str) and value:
        try:
            from datetime import datetime
            return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000
        except ValueError:
            return None
    return None


def after_marker(marker, *stamps):
    """True when the first parseable stamp is at or after the marker (no marker or no stamp: False)."""
    if marker is None:
        return False
    for st in stamps:
        t = _ms(st)
        if t is not None:
            return t >= marker
    return False


CHILD_SESSION = re.compile(r"^subagent-(.+?)-[0-9a-f]{8}-[0-9a-f]{4}-")


def summarize_logs(logs_dir, main_role="main"):
    """Counters only, from the synced /logs/agent: tokens over the foreman and every child
    session (per model and per role), the thinking levels the sessions ran with, tool calls,
    approvals and guard blocks from the pi-foreman traces. A child session's role comes from
    the session name pi-subagents gives it (`subagent-<role>-<run id>-<n>`); every other
    session counts as `main_role`."""
    logs = Path(logs_dir)
    tok = {"input": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0}
    cost = 0.0
    tool_calls = 0
    sessions = 0
    by_model = {}
    by_role = {}
    thinking_by_model = {}
    thinking_by_role = {}
    wait_turns = text_only_turns = codemode_turns = 0
    marker = post_marker_ms(logs)
    retro_session = {"input": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0}
    for f in sorted((logs / "sessions").rglob("*.jsonl")) if (logs / "sessions").is_dir() else []:
        if "subagent-artifacts" in f.parts:
            continue  # transcripts duplicate the child session file
        sessions += 1
        role = main_role
        levels = set()
        models = set()
        for line in f.read_text("utf-8", "replace").splitlines():
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            if rec.get("type") == "session_info":
                hit = CHILD_SESSION.match(str(rec.get("name") or ""))
                role = hit.group(1) if hit else role
            elif rec.get("type") == "thinking_level_change" and rec.get("thinkingLevel"):
                levels.add(str(rec["thinkingLevel"]))
            msg = rec.get("message") if rec.get("type") == "message" else None
            if not isinstance(msg, dict) or msg.get("role") != "assistant":
                continue
            usage = msg.get("usage") or {}
            if after_marker(marker, rec.get("timestamp"), msg.get("timestamp")):  # post steps: not the task's cost
                for k in retro_session:
                    retro_session[k] += int(usage.get(k) or 0)
                continue
            model = "%s/%s" % (msg.get("provider"), msg.get("model"))
            models.add(model)
            m = by_model.setdefault(model, {"input": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0})
            r = by_role.setdefault(role, {"input": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0})
            for k in tok:
                v = int(usage.get(k) or 0)
                tok[k] += v
                m[k] += v
                r[k] += v
            cost += float((usage.get("cost") or {}).get("total") or 0)
            calls = [c for c in msg.get("content") or [] if isinstance(c, dict) and c.get("type") == "toolCall"]
            tool_calls += len(calls)
            if role == main_role and msg.get("usage"):  # one foreman turn = one assistant message with usage
                names = [str(c.get("name")) + (":" + str((c.get("arguments") or {}).get("action")) if c.get("name") == "subagent" else "") for c in calls]
                if not calls:
                    text_only_turns += 1
                elif all(n in ("bg_wait", "subagent:list", "subagent:status") for n in names):
                    wait_turns += 1
                if any(c.get("name") == "codemode" for c in calls):
                    codemode_turns += 1
        for model in models:
            thinking_by_model.setdefault(model, set()).update(levels)
        if models:
            thinking_by_role.setdefault(role, set()).update(levels)
    approvals = guard_blocks = gate_blocks = revisions = poll_bash = ceremony_incomplete = 0
    foreman_edit_refused = pr_refused = checkpoint_auto = 0
    read_blocks = recheck_blocks = finish_refused = launch_waits = rereviews = orient_lines = 0
    roles = {}
    reviewed = {}
    tiers = {"recorded": None, "tier": None}
    ledger_calls = ledger_denies = dup_reviews = second_opinions = stop_hold = 0
    rung_up = child_read_warn = child_read_deny = review_defer_headless = child_turn_cap = launch_refused = 0
    model_picks = {}
    traces = trace_files(logs)
    for f in traces:
        recs = []
        for line in f.read_text("utf-8", "replace").splitlines():
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            if isinstance(rec, dict):
                recs.append(rec)
        # A trace file is one session (trace-<sessionId>.jsonl); its session_start carries role "foreman" or "child".
        child_file = any(r.get("event") == "session_start" and r.get("role") == "child" for r in recs)
        for rec in recs:
            ev = rec.get("event")
            if ev == "ledger_call" and not child_file:
                ledger_calls += 1
                ledger_denies += rec.get("allowed") is False
            elif ev == "review_dup_refused":
                dup_reviews += 1
            elif ev == "review_second_opinion":
                second_opinions += 1
            elif ev == "stop_hold":
                stop_hold += 1
            elif ev == "rung_up":
                rung_up += 1
            elif ev == "launch_sizing" and rec.get("role") == "builder" and rec.get("picked") in ("foreman", "harness"):
                pick = rec["picked"]
                model_picks[pick] = model_picks.get(pick, 0) + 1
            elif ev == "child_read_budget" and rec.get("action") == "warn":
                child_read_warn += 1
            elif ev == "child_read_budget" and rec.get("action") == "deny":
                child_read_deny += 1
            elif ev == "review_defer_headless":
                review_defer_headless += 1
            elif ev == "child_turn_cap":
                child_turn_cap += 1
            elif ev == "launch_refused":
                launch_refused += 1
            if isinstance(rec.get("pollBash"), int):
                poll_bash += rec["pollBash"]
            if ev == "ceremony_incomplete":
                ceremony_incomplete += 1
            elif ev == "foreman_edit_refused":
                foreman_edit_refused += 1
            elif ev == "pr_refused":
                pr_refused += 1
            elif ev == "read_budget" and rec.get("action") in ("deny", "remind"):
                read_blocks += 1
            elif ev == "recheck_budget" and rec.get("action") == "deny":
                recheck_blocks += 1
            elif ev == "finish_refused":
                finish_refused += 1
            elif ev == "rereview":
                rereviews += 1
            elif ev == "orientation" and isinstance(rec.get("lines"), int):
                orient_lines = rec["lines"]
            elif ev == "launch_wait":
                launch_waits += 1
            elif ev == "checkpoint" and rec.get("by") == "rig" and rec.get("decision") == "approve":
                checkpoint_auto += 1
            if ev == "ask":
                approvals += 1
            elif ev == "guard" and rec.get("decision") == "deny":
                guard_blocks += 1
            elif ev == "role_launch":
                roles[rec.get("role")] = roles.get(rec.get("role"), 0) + 1
            elif child_file and ev in ("triage", "tier"):
                pass  # tier comes from the foreman's own trace only
            elif ev == "triage" and rec.get("decision") == "recorded" and rec.get("tier"):
                tiers["recorded"] = str(rec["tier"])
            elif ev == "tier" and rec.get("tier"):
                tiers["tier"] = str(rec["tier"])
            elif ev == "triage_gate" and rec.get("decision") == "blocked":
                gate_blocks += 1
            elif ev == "revision" and rec.get("decision") in ("revision", "strong-relaunch"):
                revisions += 1
            elif ev == "review":
                d = str(rec.get("decision"))
                reviewed[d] = reviewed.get(d, 0) + 1
    by_rm = usage_by_role_model(logs)
    requests, retro_requests, launch_writes = usage_requests(logs)
    log_total = sum(u[k] for m in by_rm.values() for u in m.values() for k in tok)
    out = {"tokens": dict(tok, total=sum(tok.values())), "tokens_by_model": by_model,
           "tokens_by_role": {k: dict(v, total=sum(v.values())) for k, v in by_role.items()},
           "thinking_by_model": {k: sorted(v) for k, v in thinking_by_model.items()},
           "thinking_by_role": {k: sorted(v) for k, v in thinking_by_role.items()}, "cost_usd": cost,
           "tool_calls": tool_calls, "approvals": approvals, "guard_blocks": guard_blocks, "sessions": sessions,
           "role_launches": roles}
    if by_rm:
        out["usage_by_role_model"] = by_rm
        out["usage_log_delta"] = log_total - sum(tok.values())  # usage log total minus session-jsonl total
    if requests:  # per-request usage (post steps excluded) for the long-context tier in foreman_bench.cost_of
        out["usage_requests"] = requests
        out["cache_write_per_launch"] = sorted(launch_writes.values())[len(launch_writes) // 2] if launch_writes else None
    if retro_requests or any(retro_session.values()):
        out["retro"] = {"tokens": sum(sum(r[2:]) for r in retro_requests) or sum(retro_session.values()),
                        "requests": retro_requests}
    if traces:
        out["triage"] = {"tier": tiers["recorded"] or tiers["tier"] or "untriaged", "launches": roles,
                         "revisions": revisions, "gate_blocks": gate_blocks, "asks_reviewed": reviewed,
                         "pollBash": poll_bash, "ceremony_incomplete": ceremony_incomplete,
                         "foreman_edit_refused": foreman_edit_refused, "pr_refused": pr_refused,
                         "checkpoint_auto": checkpoint_auto,
                         "read_blocks": read_blocks, "recheck_blocks": recheck_blocks, "finish_refused": finish_refused,
                         "launch_waits": launch_waits, "wait_turns": wait_turns, "text_only_turns": text_only_turns,
                         "codemode_turns": codemode_turns, "rereviews": rereviews, "orient_lines": orient_lines,
                         "ledger_denies": ledger_denies, "ledger_calls": ledger_calls, "dup_reviews": dup_reviews,
                         "second_opinions": second_opinions, "stop_hold": stop_hold,
                         "rung_up": rung_up, "child_read_warn": child_read_warn, "child_read_deny": child_read_deny,
                         "review_defer_headless": review_defer_headless,
                         "child_turn_cap": child_turn_cap, "launch_refused": launch_refused}
        if model_picks:
            out["triage"]["builder_model_picks"] = model_picks
    return out


def trace_files(logs):
    """Trace files of a cell: state/trace-*.jsonl (the copied state dir) and trace/trace-*.jsonl, one per name."""
    seen = {}
    for sub in ("state", "trace"):
        d = Path(logs) / sub
        for f in sorted(d.glob("trace-*.jsonl")) if d.is_dir() else []:
            seen.setdefault(f.name, f)
    return [seen[k] for k in sorted(seen)]


def usage_by_role_model(logs):
    """state/usage/*.jsonl (one line per assistant message_end, foreman and children) as
    {role: {model: {input, cacheRead, cacheWrite, output, n[, cost][, costEstimated]}}}. Role "child" stays its own bucket.
    `cost` is the sum of the cost Pi reported (only when above 0); lines marked `costEstimated` were priced by the
    harness, never by Pi, so they add nothing to `cost` and set `costEstimated` on the bucket."""
    out = {}
    for rec in _usage_lines(logs, post=False):
        u = out.setdefault(str(rec.get("role") or "unknown"), {}).setdefault(
            str(rec.get("model") or "unknown"), {"input": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0, "n": 0})
        for k in ("input", "cacheRead", "cacheWrite", "output"):
            u[k] += int(rec.get(k) or 0)
        u["n"] += 1
        if rec.get("costEstimated"):
            u["costEstimated"] = True
        elif isinstance(rec.get("cost"), dict) and float(rec["cost"].get("total") or 0) > 0:
            u["cost"] = u.get("cost", 0.0) + float(rec["cost"]["total"])
    return out


def _usage_lines(logs, post):
    """Records of state/usage/*.jsonl before (post False) or from (post True) the post-step marker."""
    marker = post_marker_ms(logs)
    d = Path(logs) / "state" / "usage"
    for f in sorted(d.glob("*.jsonl")) if d.is_dir() else []:
        for line in f.read_text("utf-8", "replace").splitlines():
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            if isinstance(rec, dict) and rec.get("kind") not in ("retro", "tool-usage") and after_marker(marker, rec.get("ts")) == post:  # retro and tool-usage lines are not cell cost
                yield rec


def usage_requests(logs):
    """([role, bare model, input, cacheRead, cacheWrite, output] per request before the post steps, the same for
    requests from the post steps on, {launch: cacheWrite tokens}). Per-request rows let foreman_bench.cost_of apply
    the prompt-length price tier of each request."""
    def row(rec):
        return [str(rec.get("role") or "unknown"), str(rec.get("model") or "unknown").rsplit("/", 1)[-1]] + [
            int(rec.get(k) or 0) for k in ("input", "cacheRead", "cacheWrite", "output")]
    launches = {}
    main = list(_usage_lines(logs, post=False))
    for r in main:
        key = "s:%s" % r.get("foremanSession") if r.get("kind") == "foreman" else str(r.get("launchId") or "none:%s" % r.get("role"))
        launches[key] = launches.get(key, 0) + int(r.get("cacheWrite") or 0)
    return [row(r) for r in main], [row(r) for r in _usage_lines(logs, post=True)], launches


def usage_log_cost(logs):
    """Sum of cost.total over state/usage/*.jsonl (0.0 when the provider reports no cost)."""
    total = 0.0
    for rec in _usage_lines(logs, post=False):
        if isinstance(rec.get("cost"), dict):
            total += float(rec["cost"].get("total") or 0)
    return total


def settled_cost(logs, counters):
    """cost_usd for result.json: the usage log's cost.total sum (else the session files' sum); when that is 0 and
    tokens exist, the tokens priced with config/prices.json through foreman_bench.cost_of (the formatter's lookup)."""
    cost = usage_log_cost(logs) or counters.get("cost_usd") or 0.0
    if cost or not (counters.get("tokens") or {}).get("total"):
        return cost
    sys.path.insert(0, str(REPO / "scripts"))
    try:
        import foreman_bench
        usage = {}
        for model, t in (counters.get("tokens_by_model") or {}).items():
            u = usage.setdefault(str(model).rsplit("/", 1)[-1], {k: 0 for k in foreman_bench.TOKEN_KINDS})
            for k in u:
                u[k] += int(t.get(k) or 0)
        rec = {"usage_by_model": usage, "usage_requests": counters.get("usage_requests")}  # per-request tiers when logged
        return foreman_bench.cost_of(rec, foreman_bench.load_prices())["usd"] if usage else 0.0
    finally:
        sys.path.remove(str(REPO / "scripts"))


REFUSAL = re.compile(r"safeguards flagged|flagged this message", re.I)


def _assistant_messages(path):
    for line in Path(path).read_text("utf-8", "replace").splitlines():
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        msg = rec.get("message") if isinstance(rec, dict) else None
        if isinstance(msg, dict) and msg.get("role") == "assistant" and rec.get("type") in ("message", "message_end"):
            yield msg


def classify_infra(logs, status, tokens_total):
    """metadata.bench.infra: {"flag", "reason", "detail"}. Reasons known here: usage_limit and provider_refusal
    (waiter status, or a refusal text on an assistant message with stopReason error in the session or rpc files),
    no_model_turn / assistant_error (rpc.jsonl), zero_tokens. interrupted and exception are the harness's
    (foreman_bench.read_trial); a missing flag never overrides them."""
    logs = Path(logs)
    status = status or {}
    if status.get("infra_error") in ("usage_limit", "provider_refusal"):
        return {"flag": True, "reason": status["infra_error"], "detail": str(status.get("error") or "")[:300]}
    files = sorted((logs / "sessions").rglob("*.jsonl")) if (logs / "sessions").is_dir() else []
    rpc = logs / "rpc.jsonl"
    for f in files + ([rpc] if rpc.is_file() else []):
        if "subagent-artifacts" in f.parts:
            continue
        for msg in _assistant_messages(f):
            text = "%s %s" % (msg.get("errorMessage") or "", json.dumps(msg.get("content") or ""))
            if msg.get("stopReason") == "error" and REFUSAL.search(text):
                return {"flag": True, "reason": "provider_refusal", "detail": text.strip()[:300]}
    if rpc.is_file():
        first = next(_assistant_messages(rpc), None)
        if first is None:
            return {"flag": True, "reason": "no_model_turn", "detail": "no assistant message in rpc.jsonl"}
        if first.get("stopReason") == "error":
            return {"flag": True, "reason": "assistant_error", "detail": str(first.get("errorMessage") or "")[:300]}
    if tokens_total is not None and int(tokens_total) == 0:
        return {"flag": True, "reason": "zero_tokens", "detail": "the run used zero model tokens"}
    return {"flag": False, "reason": None, "detail": ""}


def retry_sh(cmd, tries=3, pause=20):
    """A POSIX sh loop running `cmd` up to `tries` times with `pause` seconds between; exits 1 after the last failure (safe under `set -e`)."""
    return ("for i in %s; do { %s; } && break; [ \"$i\" = %d ] && exit 1; sleep %d; done"
            % (" ".join(str(n) for n in range(1, tries + 1)), cmd, tries, pause))


def pi_prebaked(row):
    """Row-level `bench.pi_prebaked` (default on; `false` opts out): install pi from the committed bench/pi-lock lockfile."""
    bench = row.get("bench") if isinstance(row.get("bench"), dict) else {}
    return bench.get("pi_prebaked") is not False


def pi_install_command(prebaked=False):
    """The root shell command that installs Node and pi (retrying the npm step) and ends with `pi --version`."""
    head = "set -e; " + NODE_INSTALL + "; " + NVM
    if prebaked:
        npm = "npm ci --ignore-scripts --no-audit --no-fund --prefix %s" % R_PI
        return head + retry_sh(npm) + "; ln -sf %s/node_modules/.bin/pi /usr/local/bin/pi; pi --version" % R_PI
    npm = "npm install -g --no-audit --no-fund --ignore-scripts %s@%s" % (PI_PACKAGE, PI_VERSION)
    return head + retry_sh(npm) + "; pi --version"


def _bench_helpers():
    """scripts/foreman_bench.py (the row/auth helpers shared with the host side of the bench), imported the way
    settled_cost does, with sys.path left as it was."""
    sys.path.insert(0, str(REPO / "scripts"))
    try:
        import foreman_bench
        return foreman_bench
    finally:
        sys.path.remove(str(REPO / "scripts"))


def bridge_row(row):
    """True when the row names the claude-bridge provider anywhere (provider, model, ordered role models, review model):
    it then needs pi-claude-bridge, the Agent SDK and the native binary. Callers check `not self.fake` first."""
    return _bench_helpers().uses_bridge(row)


class _BenchPi(BaseInstalledAgent):
    KIND = "foreman"

    def __init__(self, *args, preset=None, row=None, driver=None, setup_only=None, cap_seconds=None, **kwargs):
        super().__init__(*args, **kwargs)
        if not preset or not row:
            raise ValueError("bench agents need --ak preset=<file> --ak row=<id>")
        self.row = load_row(str(preset), str(row))
        self.row["agent"] = self.KIND
        if cap_seconds not in (None, ""):
            cap = int(float(cap_seconds))
            if cap > 0:
                self.row["cap_seconds"] = cap
        self.driver = str(driver or self.row.get("driver") or "rpc")
        if self.driver not in ("rpc", "print"):
            raise ValueError("driver must be rpc or print")
        provider = self.row.setdefault("provider", "foreman-fake")
        self.fake = provider in FAKE_PROVIDERS
        self.row.setdefault("model", "%s/foreman" % provider)
        if self.KIND == "foreman":
            self.row.setdefault("roles", {r: {"model": "%s/%s" % (provider, r)} for r in ROLES})
        self.setup_only = str(setup_only or "").lower() in ("1", "true", "yes")
        self.commit, self.dirty = repo_state()

    def version(self):
        return PI_VERSION

    def get_version_command(self):
        return NVM + "pi --version"

    def packages(self):
        pkgs = []
        if self.KIND == "foreman":
            # R_REPO has node_modules (npm ci in install): without the filter its bundled pi-subagents and
            # pi-intercom load next to the R_NPM pi-subagents (duplicate tools, a broker nobody asked for), and its
            # bundled pi-background-tasks adds bg_run to a run that never had it.
            pkgs += [R_NPM + "/node_modules/pi-subagents",
                     {"source": R_REPO, "extensions": ["!node_modules/pi-subagents/**", "!node_modules/pi-intercom/**", "!node_modules/pi-background-tasks/**"]}]
        if not self.fake and bridge_row(self.row):
            pkgs.append(R_NPM + "/node_modules/pi-claude-bridge")
        return pkgs

    def npm_packages(self):
        """The npm install list of install(): pi-subagents for foreman rows, the bridge and the SDK for bridge rows."""
        return ([SUBAGENTS] if self.KIND == "foreman" else []) + ([BRIDGE, AGENT_SDK] if not self.fake and bridge_row(self.row) else [])

    def bridge_binary_check(self):
        """Shell command that fails the install when the SDK's native binary is missing; None for rows without the bridge."""
        if self.fake or not bridge_row(self.row):
            return None
        return "set -e; b=$(ls %s 2>/dev/null | head -n 1); test -x \"$b\"; \"$b\" --version" % CLAUDE_BIN_GLOB

    async def install(self, environment: BaseEnvironment) -> None:
        await self.ensure_system_dependencies(environment, ("curl", "git", "python3", "ca_certificates"))
        prebaked = pi_prebaked(self.row)
        if prebaked:
            await self.exec_as_root(environment, command="mkdir -p " + R_PI)
            for name in ("package.json", "package-lock.json"):
                await environment.upload_file(PI_LOCK_DIR / name, R_PI + "/" + name)
        await self.exec_as_root(environment, command=pi_install_command(prebaked))
        # Python 3.13+ (PI_FOREMAN_PYTHON when the image sets it) runs the core, the guards and the waiter; fail the install, not the cell.
        await self.exec_as_root(environment, command="\"${PI_FOREMAN_PYTHON:-python3}\" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 13) else 1)'")
        npm = self.npm_packages()
        if npm:
            await self.exec_as_root(environment, command="set -e; " + NVM + "mkdir -p %s; " % R_NPM + retry_sh(
                "npm install --ignore-scripts --no-audit --no-fund --prefix %s %s" % (R_NPM, " ".join(npm))))
        check = self.bridge_binary_check()
        if check:  # fail the install, not the cell, when the native binary is missing
            await self.exec_as_root(environment, command=check)
        with tempfile.TemporaryDirectory(prefix="pf-bench-repo-") as tmp:
            tracked_copy(tmp)
            await environment.upload_dir(tmp, R_REPO)
        # The adapter imports unbash (shellast.ts) from the repo's own node_modules; the tracked copy has none.
        await self.exec_as_root(environment, command="set -e; " + NVM + retry_sh(
            "npm ci --omit=dev --ignore-scripts --no-audit --no-fund --prefix %s" % R_REPO))
        await self.exec_as_root(environment, command=AGENT_USER_SETUP)
        logs = shlex.quote(str(self.environment_logs_dir))
        await self.exec_as_root(environment, command="chmod -R a+rX %s; for d in %s %s; do [ ! -d $d ] || chmod -R a+rX $d; done; "
                                "mkdir -p %s && chmod 777 %s; mkdir -p %s && chown %s: %s"
                                % (R_REPO, R_NPM, R_NVM, R_WORK, R_WORK, logs, AGENT_USER, logs))

    def _token(self):
        path = os.environ.get("FOREMAN_BENCH_OAUTH_TOKEN_FILE")
        if path:
            return Path(path).expanduser().read_text("utf-8").strip() or None
        return os.environ.get("FOREMAN_BENCH_OAUTH_TOKEN") or None

    async def _upload_json(self, environment, data, remote):
        with tempfile.TemporaryDirectory(prefix="pf-bench-") as tmp:
            p = Path(tmp) / "f"
            fd = os.open(str(p), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
            # The host umask strips group/other bits from the create mode (0077 gives 0600) and the copy keeps it,
            # so the agent user could not read the upload: set the mode explicitly.
            if hasattr(os, "fchmod"):
                os.fchmod(fd, 0o644)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(data if isinstance(data, str) else json.dumps(data, indent=1))
            if not hasattr(os, "fchmod"):
                os.chmod(p, 0o644)
            await environment.upload_file(p, remote)

    def task_id(self):
        """The Harbor trial dir name (the logs dir's parent when it is `agent`), sanitised; names the bench cell."""
        p = Path(self.logs_dir)
        name = p.parent.name if p.name == "agent" and p.parent.name else p.name
        return re.sub(r"[^A-Za-z0-9._-]", "_", name).strip(".") or "trial"

    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        row = dict(self.row)
        row["_packages"] = self.packages()
        row["_fake"] = self.fake
        row["_task_id"] = self.task_id()
        row["_permission_system"] = self.KIND == "foreman"
        if not self.fake and bridge_row(self.row):
            row["_version_packages"] = [R_NPM + "/node_modules/@anthropic-ai/claude-agent-sdk"]
            row["_claude_bin_glob"] = CLAUDE_BIN_GLOB
        fake_ext = R_REPO + "/tests/replay/fake_provider.ts"
        row["_extensions"] = [fake_ext] if self.fake else []
        row["_required_child_extensions"] = [fake_ext] if self.fake and self.KIND == "foreman" else []
        await self._upload_json(environment, row, R_WORK + "/row.json")
        text = self.render_instruction(instruction)
        if self.fake and row.get("replay_tag"):
            text += "\n\n<!-- [[replay:%s]] -->\n" % row["replay_tag"]
        await self._upload_json(environment, text, R_WORK + "/instruction.md")
        secret_arg = ""
        token = self._token() if not self.fake and bridge_row(self.row) else None  # only a bridge row gets the bridge token
        if token:
            with tempfile.TemporaryDirectory(prefix="pf-bench-s-") as tmp:
                p = Path(tmp) / "token"
                fd = os.open(str(p), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "w") as fh:
                    fh.write(token)
                await self.exec_as_root(environment, command="mkdir -p /tmp/pf-secret")
                await environment.upload_file(p, R_SECRET)
            # Owned by the agent user, 0600, in a 0700 dir: only the waiter (run as that user) can read it.
            await self.exec_as_root(environment, command="chown -R %s: /tmp/pf-secret && chmod 700 /tmp/pf-secret && chmod 600 %s"
                                    % (AGENT_USER, R_SECRET))
            secret_arg = " --secret-file " + R_SECRET
        auth_arg = ""
        fb = _bench_helpers()
        providers = fb.auth_providers(fb.row_providers(self.row))
        if providers:
            with tempfile.TemporaryDirectory(prefix="pf-bench-a-") as tmp:
                p = Path(tmp) / "auth.json"
                copied, missing = fb.write_auth_subset(None, p, providers, allow_command_keys=False)
                if missing:
                    raise RuntimeError("bench: provider %s has no entry in %s" % (", ".join(missing), fb.auth_source()))
                await self.exec_as_root(environment, command="mkdir -p /tmp/pf-secret")
                await environment.upload_file(p, R_AUTH)
            await self.exec_as_root(environment, command="chown -R %s: /tmp/pf-secret && chmod 700 /tmp/pf-secret && chmod 600 %s"
                                    % (AGENT_USER, R_AUTH))
            auth_arg = " --auth-file " + R_AUTH
        cap = float(row.get("cap_seconds") or 1800)
        quiet = float(row.get("quiet_seconds") or (3 if self.fake else 10))
        out = str(self.environment_logs_dir)
        cmd = ("export HOME=%s USER=%s LOGNAME=%s; " % (AGENT_HOME, AGENT_USER, AGENT_USER) + NVM +
               "\"${PI_FOREMAN_PYTHON:-python3}\" %s/bench/wait_session.py --row %s/row.json --instruction-file %s/instruction.md "
               '--cwd "$PWD" --work %s/w --out %s --driver %s --cap-seconds %s --quiet-seconds %s%s%s%s%s'
               % (R_REPO, R_WORK, R_WORK, R_WORK, shlex.quote(out), self.driver, cap, quiet,
                  " --fake-script %s/bench/fake_script.json" % R_REPO if self.fake else "", secret_arg, auth_arg,
                  " --setup-check" if self.setup_only else ""))
        await self._exec(environment, cmd, user=AGENT_USER, timeout_sec=int(cap + 300))
        status = self._status()
        if status.get("infra_error") == "usage_limit":
            raise ApiUsageLimitError("provider usage limit reached: %s" % status.get("error", "")[:300])

    def _status(self):
        f = Path(self.logs_dir) / "bench-run.json"
        try:
            return json.loads(f.read_text("utf-8"))
        except (OSError, ValueError):
            return {}

    def populate_context_post_run(self, context: AgentContext) -> None:
        status = self._status()
        c = summarize_logs(self.logs_dir, "foreman" if self.KIND == "foreman" else "main")
        t = c["tokens"]
        context.n_input_tokens = t["input"] + t["cacheRead"] + t["cacheWrite"]
        context.n_cache_tokens = t["cacheRead"]
        context.n_output_tokens = t["output"]
        context.cost_usd = settled_cost(self.logs_dir, c) or None
        # Configured levels; None = unset, i.e. the shipped role default (no level, so Pi's
        # default applies). The levels the sessions actually ran with are in counters.
        thinking = {"main": self.row.get("thinking")}
        thinking.update({r: v.get("thinking") for r, v in (self.row.get("roles") or {}).items()})
        context.metadata = dict(context.metadata or {}, bench={
            "row": self.row.get("id"), "agent": self.KIND, "driver": self.driver,
            "status": status.get("status"), "infra_error": status.get("infra_error"),
            "counters": c,
            "pi_foreman_commit": self.commit, "pi_foreman_dirty": self.dirty,
            "versions": status.get("versions"),
            "model_main": self.row.get("model"),
            "models_by_role": {r: v.get("model") for r, v in (self.row.get("roles") or {}).items()},
            "thinking": thinking,
            "claude_config_dir": status.get("claude_config_dir"),
            "oauth_token_present": status.get("oauth_token_present"),
            "auth_providers": status.get("auth_providers"),
            "pi_seconds": status.get("pi_seconds"),
            "waiter_start_ms": status.get("waiter_start_ms"), "waiter_end_ms": status.get("waiter_end_ms"),
            "async_runs_at_end": status.get("async_runs_at_end"),
            "setup_check": status.get("setup_check"),
            "asks_denied": status.get("asks_denied") or [],
            "infra": classify_infra(self.logs_dir, status, t["total"]),
        })


class ForemanPi(_BenchPi):
    KIND = "foreman"

    @staticmethod
    def name() -> str:
        return "foreman-pi"


class PlainPi(_BenchPi):
    KIND = "plain"

    @staticmethod
    def name() -> str:
        return "plain-pi"
