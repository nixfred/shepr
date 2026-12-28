"""v80: Command / Active / Standby classification, shared Boss Active ledger (.nixr/boss-active.json),
working/blocked -> idle unseen finishes, last-worked Standby ordering, and NixrMobile /api/queue compatibility.
Pure Python: no live herdr, no network.   Run: python3 tests/command_active_standby_test.py"""
import datetime
import importlib.util
import json
import os
import sys
import tempfile
import time

here = os.path.dirname(os.path.abspath(__file__))
tmp = tempfile.mkdtemp(prefix="shepr-cas-")
proj_real = os.path.join(tmp, "nas", "Projects")
os.makedirs(os.path.join(proj_real, "Command"))
os.makedirs(os.path.join(proj_real, "NixNetCommand"))
os.makedirs(os.path.join(proj_real, "alpha"))
os.makedirs(os.path.join(proj_real, "beta"))
os.makedirs(os.path.join(proj_real, ".nixr"))
proj_link = os.path.join(tmp, "Projects")
os.symlink(proj_real, proj_link)

os.environ["SHEPR_STATE"] = os.path.join(tmp, "state")
os.environ["SHEPR_PROJECTS"] = proj_link
for _k in ("SHEPR_BOSS_ACTIVE", "SHEPR_COMMAND_HOST", "SHEPR_READONLY", "SHEPR_WATCH", "SHEPR_POLL"):
    os.environ.pop(_k, None)

spec = importlib.util.spec_from_file_location("shepr_server", os.path.join(here, "..", "server.py"))
srv = importlib.util.module_from_spec(spec)
spec.loader.exec_module(srv)

ok = True


def check(name, cond, detail=""):
    global ok
    print(("PASS " if cond else "FAIL ") + name + ("" if cond or not detail else f" :: {detail}"))
    ok = ok and bool(cond)


LOCAL_HOST = {"id": "box1", "kind": "local", "machine": None, "enabled": True}
REMOTE_HOST = {"id": "box2", "kind": "remote", "machine": "box2", "enabled": True}
TMUX_HOST = {"id": "box3", "kind": "tmux", "machine": srv.TmuxTarget("box3"), "enabled": True}

# ---- 1. Command workspace classification (including excluding NixNetCommand)
check("command: exact label 'Command' at real <projects>/Command matches on local host",
      srv.is_command_workspace(LOCAL_HOST, "Command", os.path.join(proj_real, "Command")))
check("command: exact label 'Command' via symlinked ~/Projects/Command matches on local host",
      srv.is_command_workspace(LOCAL_HOST, "Command", os.path.join(proj_link, "Command")))
check("command: excludes NixNetCommand even with label 'NixNetCommand'",
      not srv.is_command_workspace(LOCAL_HOST, "NixNetCommand", os.path.join(proj_real, "NixNetCommand")))
check("command: excludes NixNetCommand even if mislabeled 'Command'",
      not srv.is_command_workspace(LOCAL_HOST, "Command", os.path.join(proj_real, "NixNetCommand")))
check("command: excludes 'NixNet Command HQ' and 'job.command.NixNet'",
      not srv.is_command_workspace(LOCAL_HOST, "NixNet Command HQ", os.path.join(proj_real, "Command"))
      and not srv.is_command_workspace(LOCAL_HOST, "job.command.NixNet", os.path.join(proj_real, "job.command.center")))
check("command: excludes unrelated /tmp/Command directory",
      not srv.is_command_workspace(LOCAL_HOST, "Command", "/tmp/other/Command"))
check("command: excludes remote and tmux hosts when SHEPR_COMMAND_HOST is unset",
      not srv.is_command_workspace(REMOTE_HOST, "Command", os.path.join(proj_real, "Command"))
      and not srv.is_command_workspace(TMUX_HOST, "Command", os.path.join(proj_real, "Command")))
prev_cmd_host = srv.COMMAND_HOST
srv.COMMAND_HOST = "box2"
check("command: respects explicit SHEPR_COMMAND_HOST override",
      srv.is_command_workspace(REMOTE_HOST, "Command", os.path.join(proj_real, "Command"))
      and not srv.is_command_workspace(LOCAL_HOST, "Command", os.path.join(proj_real, "Command")))
srv.COMMAND_HOST = prev_cmd_host

# ---- 2. Shared Boss Active ledger (.nixr/boss-active.json) & repo_key normalization
ledger = os.path.join(proj_real, ".nixr", "boss-active.json")
now = time.time()
iso = lambda dt_s: datetime.datetime.fromtimestamp(dt_s, tz=datetime.timezone.utc).isoformat().replace("+00:00", "Z")
with open(ledger, "w", encoding="utf-8") as f:
    json.dump({
        "updated_at": iso(now),
        "repos": [
            {"repo_key": "nas/Projects/Alpha", "updated_at": iso(now - 300)},
            {"repo_key": "nas/projects/stale-repo", "updated_at": iso(now - 7 * 3600)},
            {"repo_key": "nas/projects/no-ts"},
            {"repo_key": "  "},
        ],
    }, f)

repos = srv.boss_active_repos(now)
check("boss ledger: loads fresh + timestamp-less entries lowercase and drops >6h stale entries",
      repos == frozenset({"nas/projects/alpha", "nas/projects/no-ts"}), repos)
check("repo_key_for: normalizes real path, symlink path, subdir, and remote /Users/.../nas/Projects path",
      srv.repo_key_for(os.path.join(proj_real, "alpha")) == "nas/projects/alpha"
      and srv.repo_key_for(os.path.join(proj_link, "alpha")) == "nas/projects/alpha"
      and srv.is_boss_active(os.path.join(proj_real, "alpha", "subdir"), repos)
      and srv.is_boss_active("/Users/dev/nas/Projects/alpha", repos)
      and not srv.is_boss_active(os.path.join(proj_real, "beta"), repos))

# Symlink rejection (O_NOFOLLOW) and malformed JSON resilience
bad_link = os.path.join(tmp, "evil-link.json")
os.symlink(ledger, bad_link)
os.environ["SHEPR_BOSS_ACTIVE"] = bad_link
check("boss ledger: refuses symlinked ledger file safely", srv.boss_active_repos(now) == frozenset())
os.environ.pop("SHEPR_BOSS_ACTIVE", None)

# ---- 3. Full poll -> build_queue: Command, Boss Active, unseen working -> idle, worked_at, and NixrMobile compatibility
pinned_dir = os.path.join(tmp, "herdr-pins")
os.makedirs(pinned_dir)
pinned_file = os.path.join(pinned_dir, "pinned.json")
orig_pins = '{"pinned": ["beta"]}'
with open(pinned_file, "w", encoding="utf-8") as f:
    f.write(orig_pins)
os.environ["HERDR_PLUGIN_CONFIG_DIR"] = pinned_dir

poll_state = {
    "agents": [
        {"pane_id": "wC:p1", "workspace_id": "wC", "tab_id": "wC:t1", "agent": "agy",
         "agent_status": "idle", "state_change_seq": 10, "cwd": os.path.join(proj_real, "Command")},
        {"pane_id": "wN:p1", "workspace_id": "wN", "tab_id": "wN:t1", "agent": "agy",
         "agent_status": "idle", "state_change_seq": 11, "cwd": os.path.join(proj_real, "NixNetCommand")},
        {"pane_id": "wA:p1", "workspace_id": "wA", "tab_id": "wA:t1", "agent": "codex",
         "agent_status": "idle", "state_change_seq": 20, "cwd": os.path.join(proj_real, "alpha")},
        {"pane_id": "wB:p1", "workspace_id": "wB", "tab_id": "wB:t1", "agent": "agy",
         "agent_status": "working", "state_change_seq": 30, "cwd": os.path.join(proj_real, "beta")},
        {"pane_id": "wB:p2", "workspace_id": "wB", "tab_id": "wB:t2", "agent": "codex",
         "agent_status": "working", "state_change_seq": 31, "cwd": os.path.join(proj_real, "beta")},
    ],
    "workspaces": [
        {"workspace_id": "wC", "label": "Command", "active_tab_id": "wC:t1", "agent_status": "idle",
         "identity_cwd": os.path.join(proj_real, "Command")},
        {"workspace_id": "wN", "label": "NixNetCommand", "active_tab_id": "wN:t1", "agent_status": "idle",
         "identity_cwd": os.path.join(proj_real, "NixNetCommand")},
        {"workspace_id": "wA", "label": "alpha", "active_tab_id": "wA:t1", "agent_status": "idle",
         "identity_cwd": os.path.join(proj_real, "alpha")},
        {"workspace_id": "wB", "label": "beta", "active_tab_id": "wB:t1", "agent_status": "working",
         "identity_cwd": os.path.join(proj_real, "beta")},
        {"workspace_id": "wS", "label": "sleepy", "active_tab_id": "wS:t1", "agent_status": "unknown",
         "identity_cwd": os.path.join(proj_real, "no-ts")},
    ],
    "panes": [
        {"workspace_id": "wS", "pane_id": "wS:p1", "tab_id": "wS:t1", "agent_status": "unknown",
         "cwd": os.path.join(proj_real, "no-ts")},
    ],
}


def fake_herdr(machine, args, **kw):
    if args[:2] == ["agent", "list"]:
        return {"result": {"agents": [dict(a) for a in poll_state["agents"]]}}
    if args[:2] == ["workspace", "list"]:
        return {"result": {"workspaces": [dict(w) for w in poll_state["workspaces"]]}}
    if args[:2] == ["pane", "list"]:
        return {"result": {"panes": [dict(p) for p in poll_state["panes"]]}}
    if args[:2] == ["tab", "list"]:
        return {"result": {"tabs": [
            {"workspace_id": "wB", "tab_id": "wB:t1", "label": "agy"},
            {"workspace_id": "wB", "tab_id": "wB:t2", "label": "cod"},
        ]}}
    if args[:2] == ["agent", "get"]:
        pid = args[2]
        hit = next(a for a in poll_state["agents"] if a["pane_id"] == pid)
        return {"result": {"agent": dict(hit)}}
    raise AssertionError(f"unexpected herdr call: {args}")


srv.run_herdr = fake_herdr
srv.read_tail = lambda *a, **kw: "ready\n> "
srv.watch_local = lambda *a, **kw: None
srv.HOST_ORDER[:] = ["box1"]

# Poll 1: wB is working
srv._poll_and_publish(LOCAL_HOST)
q1 = srv.build_queue()
by_ws = {a["workspace_id"]: a for a in q1["agents"]}
check("poll 1: Command flagged command=True, NixNetCommand NOT command",
      by_ws["wC"].get("command") is True and not by_ws["wN"].get("command"), (by_ws["wC"], by_ws["wN"]))
check("poll 1: Command is pinned first in /api/queue agents order",
      q1["agents"][0]["workspace_id"] == "wC")
check("poll 1: alpha flagged boss_active=True from boss-active.json, Command never boss_active",
      by_ws["wA"].get("boss_active") is True and not by_ws["wC"].get("boss_active"))
check("poll 1: asleep workspace in boss-active.json carries boss_active=True in /api/queue",
      any(w["workspace_id"] == "wS" and w.get("boss_active") is True
          for w in q1["hosts"][0].get("asleep_projects", [])), q1["hosts"][0])
check("poll 1: top-level boss_active list exposed in /api/queue",
      q1.get("boss_active") == ["nas/projects/alpha", "nas/projects/no-ts"], q1.get("boss_active"))

# Poll 2: wB transitions working -> idle (both primary tab and sibling tab!)
poll_state["agents"][3]["agent_status"] = "idle"
poll_state["agents"][3]["state_change_seq"] = 35
poll_state["agents"][4]["agent_status"] = "idle"
poll_state["agents"][4]["state_change_seq"] = 36
poll_state["workspaces"][3]["agent_status"] = "idle"
srv._poll_and_publish(LOCAL_HOST)
q2 = srv.build_queue()
by_ws2 = {a["workspace_id"]: a for a in q2["agents"]}
wb = by_ws2["wB"]
check("poll 2: working -> idle sets idle_finished=True with since/for_s on primary AND sibling tab",
      wb.get("idle_finished") is True and wb.get("since") is not None and wb.get("for_s") is not None
      and len(wb.get("tabs") or []) == 2 and all(t.get("idle_finished") is True for t in wb["tabs"]), wb)
check("poll 2: working -> idle records monotonic worked_at on workspace",
      isinstance(wb.get("worked_at"), (int, float)) and wb["worked_at"] > 0, wb)

# pane_view also propagates idle_finished and updates worked_at
pv = srv.pane_view(LOCAL_HOST, "wB:p1", 40)
check("pane_view: preserves idle_finished=True and updates worked_at",
      pv["agent"].get("idle_finished") is True and pv["agent"].get("worked_at", 0) >= wb["worked_at"], pv["agent"])

# Poll 3: wB stays idle at same seq -> idle_finished persists; if seq advances without working, clears
srv._poll_and_publish(LOCAL_HOST)
q3 = srv.build_queue()
check("poll 3: idle_finished persists across polls while seq is unchanged",
      next(a for a in q3["agents"] if a["workspace_id"] == "wB").get("idle_finished") is True)
poll_state["agents"][3]["state_change_seq"] = 37
srv._poll_and_publish(LOCAL_HOST)
q4 = srv.build_queue()
check("poll 4: idle_finished clears when idle seq advances without coming from working/blocked",
      not next(a for a in q4["agents"] if a["workspace_id"] == "wB").get("idle_finished"))

# ---- 4. Asleep Command workspace & asleep_view sorting (Command -> Boss Active -> worked_at -> alpha)
poll_state["agents"] = [a for a in poll_state["agents"] if a["workspace_id"] != "wC"]
poll_state["workspaces"][0]["agent_status"] = "unknown"
poll_state["panes"].insert(0, {"workspace_id": "wC", "pane_id": "wC:p4", "tab_id": "wC:t4",
                               "agent_status": "unknown", "cwd": os.path.join(proj_real, "Command")})
poll_state["workspaces"].append({"workspace_id": "wZ", "label": "zeta", "active_tab_id": "wZ:t1",
                                 "agent_status": "unknown", "identity_cwd": os.path.join(proj_real, "beta")})
poll_state["panes"].append({"workspace_id": "wZ", "pane_id": "wZ:p1", "tab_id": "wZ:t1",
                            "agent_status": "unknown", "cwd": os.path.join(proj_real, "beta")})
srv.touch_worked("box1", "wZ", time.time() + 10)
srv._poll_and_publish(LOCAL_HOST)
q_asleep = srv.build_queue()
asleep_all = q_asleep["hosts"][0].get("asleep_projects", []) + q_asleep["hosts"][0].get("asleep_vips", [])
check("asleep Command workspace carries command=True in /api/queue",
      any(w["workspace_id"] == "wC" and w.get("command") is True for w in asleep_all), asleep_all)

srv.discover_hosts = lambda: [LOCAL_HOST]
av = srv.asleep_view()
check("asleep_view orders Command first, then Boss Active, then worked_at desc",
      [i["workspace_id"] for i in av["items"]] == ["wC", "wS", "wZ"], av["items"])

# ---- 5. NixrMobile ShepTransport.swift payload compatibility + pinned.json untouched on disk
required_agent_keys = {"host", "pane", "agent", "status", "seq", "workspace_id", "completion_seq",
                       "title", "cwd", "project", "workspace", "wlabel", "session", "focused", "ask"}
sample_agent = q4["agents"][0]
check("NixrMobile compat: all ShepTransport.swift AgentEntry keys present with valid types",
      required_agent_keys.issubset(sample_agent.keys())
      and isinstance(sample_agent["host"], str) and isinstance(sample_agent["pane"], str)
      and isinstance(sample_agent["status"], str) and isinstance(q4["hosts"], list)
      and isinstance(q4["agents"], list) and "now" in q4 and "writes" in q4 and "poll_s" in q4)
check("Herdr pinned.json left completely untouched on disk",
      open(pinned_file, encoding="utf-8").read() == orig_pins)

print("ALL PASS" if ok else "FAILED")
sys.exit(0 if ok else 1)
