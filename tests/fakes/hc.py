#!/usr/bin/env python3
"""Fake `hc` (herdr-core CLI) for the test rig. Stdlib only; runs on POSIX and Windows.

Installed by tests/fakes/hc_install.py (script on POSIX, hc.cmd + hc.py on win32). Every call appends its argv as a
JSON line to $FAKE_HC_LOG. State lives in the $FAKE_HC_STATE dir as JSON files (terminals.json, events.jsonl).

Environment:
  FAKE_HC_LOG                 argv log file (optional)
  FAKE_HC_STATE               state dir (required except for `machine ls`, `server status` and `exec`)
  FAKE_HC_MACHINES            JSON list for `machine ls --json`: each item a machine name or a full row (default: `[]`)
  FAKE_HC_CORE_DOWN           any non-empty value: `server status` exits 1 (no core answering)
  FAKE_HC_EXEC_MODE           exec failure modes: `timed_out` (hc's own timeout: the reply says timed_out), `spawn_failed`
                              (exit 1, JSON error on stderr), `garbage` (the verb's stdout is not JSON), `cp850` (the reply's
                              stderr is cp850 bytes)
  FAKE_HC_EXEC_LOG            file: every exec appends {"argv", "stdin"} as a JSON line
  FAKE_REMOTE_AGENT           the "remote" agent dir; FAKE_SCRIPTS the scripts dir holding foreman_session.py;
  FAKE_REMOTE_PATH, FAKE_CLI, FAKE_SSH_PROTOCOL (the remote's
  REMOTE_PROTOCOL) and FAKE_REMOTE_HC_DOWN (the remote's `server status` fails) configure the remote side of `exec`
  FAKE_REMOTE_VERBS           JSON list: the remote's probe reports these verbs (an older remote)
  FAKE_HC_EVENTS_FOLLOW       seconds `events` keeps following events.jsonl (default: print what is there and exit)
  FAKE_HC_FAIL                any non-empty value: every call exits 3 with `boom` on stderr
  FAKE_HC_RUN_EXIT            an integer: `run` makes a terminal that already finished (state finished, reason exited,
                              exit_code this value), the shape the real `hc get` shows for a child that died at once
  FAKE_HC_RUN_TEXT            the screen text such a terminal keeps (what `read` prints; default empty)
  FAKE_HC_PARENT              the parent `run` records when no --parent is given (the real hc takes the caller's terminal)
  FAKE_HC_WHERE               the label `where` of a terminal `run` makes, as herdr-app sets it on a terminal it shows
  FAKE_HC_GET_FAIL            any non-empty value: `get` exits 3
  FAKE_HC_GET_RAW             text `get` prints instead of the record

Subcommands:
  machine ls --json            prints {"machines": [{host, id, name, session, state, target, temporary, version, via}]}
  server status --json         prints {"state": "up", "version": "0.0.0-fake"}; exits 1 when FAKE_HC_CORE_DOWN
  exec --on M [-i] [--timeout S] [--json] -- ARGV...   never runs ARGV: finds `session remote <verb>` in it and runs
      that verb in-process against the remote agent dir, so a Windows-style argv works on POSIX. stdin is the request.
      --json prints the real reply {code, ms, signal, stderr, stdout, timed_out, truncated}: stdout and stderr base64,
      code the verb's exit code. A `pi-intercom ...` ARGV (no `session`) runs as a subprocess, stdin
      passed through, code its exit code. A failure of hc itself prints {"error": {"hint", "kind", "message"}} on stderr (exit 1).
  run [--on M] [--parent T] [--name N] [--label K=V]... [flags] -- ARGV...   prints {address, agent, cwd, name, parent, state, turn};
      the address is `tN` (`M/tN` with --on)
  ls [--json]                   prints {terminals: [...]} of the live (not finished) terminals
  get T [--json]                prints the terminal record
  read T [--json] [--lines N]   prints {complete, how, text}: the terminal's text (FAKE_HC_RUN_TEXT for a terminal made in the
                                run-exit mode, else empty; the real hc returns the screen plus N lines of history)
  label T K=V...                sets labels, appends one `labels` event per label (the real JSON-RPC shape, full label map)
  events [--json] [--label K=V] prints the snapshot line {channel, seq, terminals[]}, then the recorded events (JSON-RPC
      `event` lines) and exits; with FAKE_HC_EVENTS_FOLLOW=<seconds> it keeps printing new events and a `heartbeat`
      every second until the deadline
  wait T [--json] [--timeout S] returns at once with the current record
  file read --on M PATH [--json] PATH relative to, and confined to, $FAKE_HC_STATE; --json prints {first, last, lines, text}
  kill T / rm T
"""
from __future__ import annotations

import base64
import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path


def log_argv(argv):
    path = os.environ.get("FAKE_HC_LOG")
    if path:
        with open(path, "ab") as f:
            f.write((json.dumps(argv) + "\n").encode("utf-8"))


def state_dir():
    raw = os.environ.get("FAKE_HC_STATE")
    if not raw:
        die("FAKE_HC_STATE not set", 2)
    p = Path(raw)
    p.mkdir(parents=True, exist_ok=True)
    return p


def die(msg, code=1):
    sys.stderr.write(msg + "\n")
    sys.exit(code)


def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")


def load_terminals(sd):
    p = sd / "terminals.json"
    return json.loads(p.read_text("utf-8")) if p.exists() else {}


def save_terminals(sd, terminals):
    (sd / "terminals.json").write_text(json.dumps(terminals), "utf-8")


def append_event(sd, event):
    with open(sd / "events.jsonl", "ab") as f:
        f.write((json.dumps(event) + "\n").encode("utf-8"))


def next_seq(sd):
    p = sd / "events.jsonl"
    return 1000 + (len(p.read_bytes().splitlines()) if p.exists() else 0)


def split_dashdash(args):
    if "--" in args:
        i = args.index("--")
        return args[:i], args[i + 1:]
    return args, []


def opt(args, name):
    """Value after `name` (first occurrence), or None."""
    return args[args.index(name) + 1] if name in args and args.index(name) + 1 < len(args) else None


def machine_row(item):
    if isinstance(item, dict):
        return item
    return {"host": item + ".example.invalid", "id": "m-" + item, "name": item, "session": "s1", "state": "up",
            "target": item, "temporary": False, "version": "0.0.0-fake", "via": "ssh"}


def cmd_machine(args):
    if args[:1] != ["ls"]:
        die("unsupported: machine " + " ".join(args), 2)
    emit({"machines": [machine_row(i) for i in json.loads(os.environ.get("FAKE_HC_MACHINES", "[]"))]})


def cmd_server(args):
    if args[:1] != ["status"]:
        die("unsupported: server " + " ".join(args), 2)
    if os.environ.get("FAKE_HC_CORE_DOWN"):
        die("no herdr-core answering", 1)
    emit({"state": "up", "version": "0.0.0-fake"})


def cmd_exec(args):
    head, argv = split_dashdash(args)
    machine = opt(head, "--on")
    if not machine or not argv:
        die("usage: exec --on M [-i] [--timeout S] [--json] -- ARGV...", 2)
    data = sys.stdin.buffer.read()
    if os.environ.get("FAKE_HC_EXEC_LOG"):
        with open(os.environ["FAKE_HC_EXEC_LOG"], "ab") as f:
            f.write((json.dumps({"argv": argv, "stdin": data.decode("utf-8", "replace")}) + "\n").encode("utf-8"))
    mode = os.environ.get("FAKE_HC_EXEC_MODE", "")
    if mode == "spawn_failed":
        sys.stderr.write(json.dumps({"error": {"hint": "check the path", "kind": "spawn_failed",
                                               "message": "cannot start %s on %s" % (argv[0], machine)}}) + "\n")
        sys.exit(1)
    started = time.time()
    if mode == "timed_out":
        out, err, code, timed_out = b"", b"", None, True
    else:
        timed_out = False
        if "session" not in argv and (Path(argv[0]).stem == "pi-intercom" or argv[-2:] == ["list", "--json"]):
            out, err, code = run_program(argv, data)
        else:
            try:
                verb = argv[argv.index("remote", argv.index("session")) + 1]
            except (ValueError, IndexError):
                die("exec: no `session remote <verb>` in argv: " + " ".join(argv), 2)
            out, err, code = run_verb(verb, data)
        if mode == "garbage":
            out = b"not json at all\n"
        if mode == "cp850":
            err = "caf\u00e9 failed".encode("cp850")
    reply = {"code": code, "ms": int((time.time() - started) * 1000), "signal": None,
             "stderr": base64.b64encode(err).decode("ascii"), "stdout": base64.b64encode(out).decode("ascii"),
             "timed_out": timed_out, "truncated": False}
    if "--json" in head:
        emit(reply)
        return
    sys.stdout.buffer.write(out)
    sys.stderr.buffer.write(err)
    sys.stdout.flush()
    sys.exit(code or 0)


def run_program(argv, data):
    """Run a program that is not a `session` verb (e.g. `pi-intercom relay`, or any argv ending in `list --json`, the doctor's relay start test) as a subprocess, stdin passed through."""
    exe = shutil.which(argv[0]) or argv[0]
    try:
        r = subprocess.run([exe, *argv[1:]], input=data, capture_output=True)
    except OSError as e:
        return b"", str(e).encode("utf-8"), 127
    return r.stdout, r.stderr, r.returncode


def run_verb(verb, data):
    """Run `session remote <verb> --json` in-process against the remote agent dir; (stdout, stderr, exit code)."""
    os.environ["PI_CODING_AGENT_DIR"] = os.environ["FAKE_REMOTE_AGENT"]
    os.environ.pop("FAKE_HC_CORE_DOWN", None)
    if os.environ.get("FAKE_REMOTE_HC_DOWN"):
        os.environ["FAKE_HC_CORE_DOWN"] = "1"
    os.environ.pop("HERDR_PANE_ID", None)
    for k in ("HC_TERMINAL_ID", "HC_SCOPE", "HC_TERMINAL_SOCKET", "HC_BIN"):
        os.environ.pop(k, None)
    if os.environ.get("FAKE_REMOTE_PATH"):
        os.environ["PATH"] = os.environ["FAKE_REMOTE_PATH"]
    sys.path.insert(0, os.environ["FAKE_SCRIPTS"])
    import foreman_session as fsn
    if os.environ.get("FAKE_CLI"):
        fsn.intercom_cli = lambda: Path(os.environ["FAKE_CLI"])
    if os.environ.get("FAKE_REMOTE_VERBS"):  # the verbs an older remote probes as knowing (JSON list)
        fsn.REMOTE_VERBS = json.loads(os.environ["FAKE_REMOTE_VERBS"])
    if os.environ.get("FAKE_SSH_PROTOCOL"):
        fsn.REMOTE_PROTOCOL = int(os.environ["FAKE_SSH_PROTOCOL"])
    sys.stdin = io.TextIOWrapper(io.BytesIO(data), encoding="utf-8")
    buf, errbuf = io.StringIO(), io.StringIO()
    try:
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(errbuf):
            code = fsn.main(["remote", verb, "--json"])
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
    return buf.getvalue().encode("utf-8"), errbuf.getvalue().encode("utf-8"), code or 0


def cmd_run(args):
    head, argv = split_dashdash(args)
    machine = opt(head, "--on")
    sd = state_dir()
    terminals = load_terminals(sd)
    counter = sd / "counter"  # addresses are never reused, as in the real hc
    number = max(int(counter.read_text("utf-8")) if counter.exists() else 0, len(terminals)) + 1
    counter.write_text(str(number), "utf-8")
    address = f"t{number}"
    if machine:
        address = f"{machine}/{address}"
    name = opt(head, "--name") or address
    labels = {}
    for i, a in enumerate(head):
        if a == "--label" and i + 1 < len(head) and "=" in head[i + 1]:
            k, v = head[i + 1].split("=", 1)
            labels[k] = v
    parent = opt(head, "--parent") or os.environ.get("FAKE_HC_PARENT") or None
    if os.environ.get("FAKE_HC_WHERE"):
        labels["where"] = os.environ["FAKE_HC_WHERE"]
    terminals[address] = {"address": address, "name": name, "machine": machine, "argv": argv, "parent": parent, "head": head,
                          "labels": labels, "state": "live", "status": {"app": "pi", "state": "working"}}
    if os.environ.get("FAKE_HC_RUN_EXIT"):
        terminals[address].update(state="finished", reason="exited", exit_code=int(os.environ["FAKE_HC_RUN_EXIT"]),
                                  text=os.environ.get("FAKE_HC_RUN_TEXT", ""))
    save_terminals(sd, terminals)
    emit({"address": address, "agent": None, "cwd": opt(head, "--cwd"), "name": name, "parent": parent,
          "state": "working", "turn": 0})


def find(terminals, address):
    if address not in terminals:  # the real hc: exit 3, {"error": {"kind": "not_found"}} on stderr
        die(json.dumps({"error": {"hint": "see `hc ls --all`", "kind": "not_found", "message": f"no terminal \"{address}\""}}), 3)
    return terminals[address]


def cmd_get(args):
    if os.environ.get("FAKE_HC_GET_FAIL"):
        die("boom", 3)
    if os.environ.get("FAKE_HC_GET_RAW"):
        print(os.environ["FAKE_HC_GET_RAW"])
        return
    terminals = load_terminals(state_dir())
    emit(find(terminals, args[0]))


def cmd_ls(args):
    terminals = load_terminals(state_dir())
    emit({"terminals": [t for t in terminals.values() if t.get("state") != "finished"]})


def cmd_read(args):
    rec = find(load_terminals(state_dir()), args[0])
    emit({"complete": True, "how": "history", "text": rec.get("text", "")})


def cmd_label(args):
    sd = state_dir()
    terminals = load_terminals(sd)
    rec = find(terminals, args[0])
    for kv in args[1:]:
        if "=" not in kv:
            die("label needs K=V: " + kv, 2)
        k, v = kv.split("=", 1)
        rec["labels"][k] = v
        append_event(sd, {"jsonrpc": "2.0", "method": "event", "params": {"type": "labels", "terminal": rec["address"], "seq": next_seq(sd), "data": {"labels": dict(rec["labels"])}}})
    save_terminals(sd, terminals)
    emit({"address": rec["address"], "labels": rec["labels"]})


def cmd_events(args):
    sd = state_dir()
    want = opt(args, "--label")
    k, _, v = (want or "").partition("=")
    terminals = load_terminals(sd)
    p = sd / "events.jsonl"

    def keep(address):
        return not want or terminals.get(address, {}).get("labels", {}).get(k) == v

    emit({"channel": None, "seq": next_seq(sd), "terminals": [t for t in terminals.values() if keep(t["address"])]})
    sys.stdout.flush()
    deadline = time.time() + float(os.environ.get("FAKE_HC_EVENTS_FOLLOW") or 0)
    done = 0
    while True:
        lines = p.read_bytes().splitlines() if p.exists() else []
        for line in lines[done:]:
            if keep(json.loads(line)["params"]["terminal"]):
                sys.stdout.write(line.decode("utf-8") + "\n")
        sys.stdout.flush()
        done = len(lines)
        if time.time() >= deadline:
            return
        emit({"jsonrpc": "2.0", "method": "heartbeat", "params": {"seq": next_seq(sd)}})
        sys.stdout.flush()
        time.sleep(min(1.0, max(0.0, deadline - time.time())))


def cmd_wait(args):
    emit(find(load_terminals(state_dir()), args[0]))


def cmd_file(args):
    if args[:1] != ["read"]:
        die("unsupported: file " + " ".join(args), 2)
    rest = args[1:]
    machine = opt(rest, "--on")
    positional = [a for i, a in enumerate(rest) if not a.startswith("--") and (i == 0 or rest[i - 1] != "--on")]
    if not machine or not positional:
        die("usage: file read --on M PATH [--json]", 2)
    sd = state_dir().resolve()
    p = (sd / positional[0]).resolve()
    if sd != p and sd not in p.parents:
        die("path outside FAKE_HC_STATE", 2)
    if not p.is_file():
        die("no such file: " + positional[0], 4)
    data = p.read_bytes()
    if "--json" in rest:
        text = data.decode("utf-8", "replace")
        n = len(text.splitlines())
        emit({"first": 1 if n else 0, "last": n, "lines": n, "text": text})
        return
    sys.stdout.buffer.write(data)
    sys.stdout.flush()


def cmd_kill(args):
    sd = state_dir()
    terminals = load_terminals(sd)
    rec = find(terminals, args[0])
    rec["state"] = "finished"
    rec["status"] = {"app": "pi", "state": "done"}
    save_terminals(sd, terminals)


def cmd_rm(args):
    sd = state_dir()
    terminals = load_terminals(sd)
    find(terminals, args[0])
    del terminals[args[0]]
    save_terminals(sd, terminals)


COMMANDS = {"machine": cmd_machine, "server": cmd_server, "exec": cmd_exec, "run": cmd_run, "get": cmd_get, "ls": cmd_ls,
            "read": cmd_read, "label": cmd_label, "events": cmd_events, "wait": cmd_wait, "file": cmd_file, "kill": cmd_kill, "rm": cmd_rm}


def main(argv):
    log_argv(argv)
    if os.environ.get("FAKE_HC_FAIL"):
        die("boom", 3)
    if not argv or argv[0] not in COMMANDS:
        die("unsupported: " + " ".join(argv), 2)
    COMMANDS[argv[0]](argv[1:])


if __name__ == "__main__":
    main(sys.argv[1:])
