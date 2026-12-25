#!/usr/bin/env python3
"""v69 regression tests: "Load failed" recovery, Tailnet keep-alive/whois/surrogates, multi-tab workspace
cache, single-read pane_view, error status codes, tmux guards, watch/live/usage fixes, and JS/SW checks.
Pure Python + Node: no real herdr, no real network.  Run: python3 tests/v69_hardening_test.py"""
import importlib.util
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time

here = os.path.dirname(os.path.abspath(__file__))
root = os.path.dirname(here)
tmp_state = tempfile.mkdtemp(prefix="shepr-v69-")
os.environ["SHEPR_STATE"] = tmp_state
for _k in ("SHEPR_READONLY", "SHEPR_AUTOTRUST", "SHEPR_LOCAL_ONLY", "SHEPR_CAR_SOCK"):
    os.environ.pop(_k, None)

spec = importlib.util.spec_from_file_location("shepr_server_v69", os.path.join(root, "server.py"))
srv = importlib.util.module_from_spec(spec)
spec.loader.exec_module(srv)

ok = True
def check(name, cond, extra=""):
    global ok
    print(("PASS " if cond else "FAIL ") + name + (f" :: {extra}" if extra and not cond else ""))
    ok = ok and bool(cond)


try:
    # 1. HTTP status mappings for missing panes, readonly tmux, busy, and upstream codes
    check("http_status: no_pane and not_found map to 404", srv.http_status("no_pane") == 404 and srv.http_status("not_found") == 404)
    check("http_status: tmux_read_only maps to 403 and busy to 503", srv.http_status("tmux_read_only") == 403 and srv.http_status("busy") == 503)
    check("http_status: tmux/no_ssh/bad_response/car_offline/too_big/no_git map to 502",
          all(srv.http_status(c) == 502 for c in ("tmux", "no_ssh", "bad_response", "car_offline", "too_big", "no_git")))

    # 2. run_herdr parses multi-line stderr JSON (e.g. SSH banner before JSON error)
    orig_bounded = srv.bounded_run
    try:
        srv.bounded_run = lambda cmd, timeout: (1, "", "Warning: Permanently added host\n{\"error\":{\"code\":\"agent_not_found\",\"message\":\"no agent\"}}\n")
        try:
            srv.run_herdr("box", ["agent", "get", "w1:p1"])
            got_code = None
        except srv.HerdrError as e:
            got_code = e.code
        check("run_herdr: extracts JSON error code after multi-line SSH banner", got_code == "agent_not_found", got_code)
    finally:
        srv.bounded_run = orig_bounded

    # 3. _strip_tmux_splits does NOT crop a closed single-pane Unicode table/box
    box_lines = ["┌" + "─" * 30 + "┐"] + ["│ " + f"row {i:<26}" + " │" for i in range(12)] + ["└" + "─" * 30 + "┘"]
    box_text = "\n".join(box_lines)
    check("_strip_tmux_splits: leaves single-pane Unicode box untouched", srv._strip_tmux_splits(box_text) == box_text)

    # 4. _strip_tmux_splits handles divider shifted by +1 col (previously unreachable branch)
    shifted = "\n".join([
        "012345678901234567890123456789│ right 1",
        "012345678901234567890123456789│ right 2",
        "012345678901234567890123456789│ right 3",
        "012345678901234567890123456789│ right 4",
        "012345678901234567890123456789│ right 5",
        "012345678901234567890123456789X│ right shifted",
        "012345678901234567890123456789│ right 7",
    ])
    stripped_s = srv._strip_tmux_splits(shifted)
    check("_strip_tmux_splits: cuts cleanly at split_col+1 divider without leaving right pane", "right shifted" not in stripped_s and "0123456789X" in stripped_s, stripped_s)

    # 5. pane_view does ONE read_tail on idle/done Claude/agy AND populates wlabel from HOST_WS_CACHE
    orig_run, orig_tail = srv.run_herdr, srv.read_tail
    try:
        reads = []
        srv.run_herdr = lambda m, args, **k: {"result": {"agent": {"pane_id": "w1:p1", "workspace_id": "w1", "agent": "agy", "agent_status": "done", "state_change_seq": 5, "cwd": "/tmp/app"}}}
        srv.read_tail = lambda h, p, n, **k: (reads.append(n), "hello from agy\n> ")[1]
        srv.HOST_WS_CACHE["h1"] = srv.WorkspaceInfo({"w1": "MyProject"}, {"w1": "w1:t1"}, {"w1"}, set())
        pv = srv.pane_view({"id": "h1", "machine": None, "kind": "local", "enabled": True}, "w1:p1", 40)
        check("pane_view: reads idle/done agy pane ONCE and populates wlabel",
              len(reads) == 1 and pv["agent"]["wlabel"] == "MyProject" and pv["agent"].get("pinned"), (reads, pv["agent"]))
    finally:
        srv.run_herdr, srv.read_tail = orig_run, orig_tail

    # 6. _poll_host caches workspace map across transient workspace list failure (multi-tab doesn't explode)
    orig_run, orig_tail, orig_note, orig_watch = srv.run_herdr, srv.read_tail, srv.note_seen, srv.watch_local
    try:
        ws_fail = {"on": False}
        config = os.path.join(tmp_state, "pinned.json")
        prev_dir = os.environ.get("HERDR_PLUGIN_CONFIG_DIR")
        prev_socket = os.environ.pop("HERDR_SOCKET_PATH", None)
        os.environ["HERDR_PLUGIN_CONFIG_DIR"] = tmp_state
        with open(config, "w") as f:
            json.dump({"pinned": [" pRoJ ", "W2", "closed", " ", None]}, f)
        spaces = [{"workspace_id": "w1", "label": "Proj", "active_tab_id": "w1:t1", "agent_status": "idle"},
                  {"workspace_id": "w2", "label": None, "agent_status": "unknown"},
                  {"workspace_id": "w3", "label": "Regular", "agent_status": "unknown"}]
        watch_seen = []
        def fake_poll_herdr(m, args, **k):
            if args[:2] == ["agent", "list"]:
                return {"result": {"agents": [
                    {"pane_id": "w1:p1", "workspace_id": "w1", "tab_id": "w1:t1", "agent": "claude", "agent_status": "idle", "state_change_seq": 10},
                    {"pane_id": "w1:p2", "workspace_id": "w1", "tab_id": "w1:t2", "agent": "claude", "agent_status": "idle", "state_change_seq": 2},
                ]}}
            if args[:2] == ["workspace", "list"]:
                if ws_fail["on"]:
                    raise srv.HerdrError("timeout", "blip")
                return {"result": {"workspaces": spaces}}
            if args[:2] == ["pane", "list"]:
                return {"result": {"panes": [{"workspace_id": "w2", "pane_id": "w2:p1", "cwd": "/work/Shell"}]}}
            if args[:2] == ["tab", "list"]:
                return {"result": {"tabs": []}}
            raise AssertionError(args)
        srv.run_herdr = fake_poll_herdr
        srv.read_tail = lambda h, p, n, **k: "idle\n> "
        srv.note_seen = lambda *a, **k: None
        srv.watch_local = lambda host, ags, ws, now, **k: watch_seen.append(len(ags))
        h = {"id": "hub", "machine": None, "kind": "local", "enabled": True}
        _, ag1, ws1, _ = srv._poll_host(h)
        check("VIP matches trimmed label and workspace id, ignores missing projects",
              srv.HOST_WS_CACHE["hub"].pinned == {"w1", "w2"})
        ws_fail["on"] = True
        _, ag2, ws2, _ = srv._poll_host(h)
        check("_poll_host: preserves cached workspace map & tab collapse on transient workspace list failure",
              len(ag1) == 1 and len(ag2) == 1 and ws2.get("w1") == "Proj" and watch_seen == [2, 2], (ag1, ag2, ws2, watch_seen))
        srv._poll_and_publish(h)
        sample = srv.HOST_SNAP["hub"]
        check("VIP survives transient failure once per project, asleep VIP is not an agent",
              len(sample["agents"]) == 1 and sample["agents"][0].get("pinned") and
              sample["entry"]["counts"] == {"idle": 1} and sample["entry"]["asleep"] == 2 and
              sample["entry"]["asleep_vips"] == [{"workspace_id": "w2", "label": "Shell"}] and
              sample["entry"]["asleep_projects"] == [{"workspace_id": "w3", "label": "Regular"}])
        check("other hosts and named sessions cannot inherit local VIPs",
              not srv.workspace_pins("remote", spaces) and not srv.workspace_pins(srv.Session("test"), spaces))
        ws_fail["on"] = False
        spaces[0]["tokens"] = {"pin": "1"}
        spaces[1]["tokens"] = {"pin": " ", "pin_break": "line"}
        check("remote markers beat the divider", srv.workspace_pins("remote", spaces) == {"w1"})
        with open(config, "w") as f:
            json.dump(["regular"], f)
        srv._poll_and_publish(h)
        sample = srv.HOST_SNAP["hub"]
        check("next poll reads bare list and removes stale VIPs even before token refresh",
              not sample["agents"][0].get("pinned") and sample["entry"]["asleep_vips"] ==
              [{"workspace_id": "w3", "label": "Regular"}])
        with open(config, "w") as f:
            json.dump({"pinned": []}, f)
        check("unpinning the last VIP clears the list", not srv.workspace_pins(None, spaces))
        with open(config, "w") as f:
            f.write("{")
        check("malformed file falls back to live pins", srv.workspace_pins(None, spaces) == {"w1"})
        spaces[0]["tokens"] = None
        check("markerless Herdr divider ends the VIP block", srv.workspace_pins("remote", spaces) == {"w1", "w2"})

        # One workspace with an idle main tab, a result and a request. Each
        # eligible tab keeps its own sequence and clock, even between polls.
        inputs = [{"workspace_id": "w1", "pane_id": f"w1:p{i}", "tab_id": f"t{i}",
                   "agent_status": state, "state_change_seq": i, "completion_seq": 15 if i == 2 else None}
                  for i, state in enumerate(("idle", "done", "blocked"), 1)]
        base = srv.select_main_agents(inputs, {"w1": "t1"})[0]
        initial = srv.SNAP["agents"]
        try:
            srv.SNAP["agents"] = [srv.shape_agent(h, base, ws1)]
            for i, state in [(2, "done"), (3, "blocked")]:
                srv.STATE["seen"][f"hub|w1:p{i}|{i}|{state}"] = {"t": 100 + i, "exact": True, "basis": "observed"}
            row = srv.build_queue()["agents"][0]
            tabs = row["tabs"]
            check("background tabs retain state, completion and first-seen time independently",
                  row["status"] == "idle" and row["workspace_id"] == "w1" and
                  tabs[1]["seq"] == 2 and tabs[1]["completion_seq"] == 15 and
                  tabs[1]["since"] == 102 and tabs[2]["since"] == 103 and
                  "since" not in base["_tabs"][1])
        finally:
            srv.SNAP["agents"] = initial
            for i, state in [(2, "done"), (3, "blocked")]:
                srv.STATE["seen"].pop(f"hub|w1:p{i}|{i}|{state}", None)

        probes = []
        def process_info(machine, args, **kw):
            probes.append(args)
            return {"result": {"process_info": {"foreground_processes": [{"name": "/usr/bin/ssh"}]}}}
        srv.run_herdr = process_info
        panes = [{"pane_id": "w1:p4", "workspace_id": "w1", "terminal_id": "term", "revision": 2},
                 {"pane_id": "w2:p1", "workspace_id": "w2"}]
        check("busy projects and shell-only workspaces require no SSH probe",
              not srv._ssh_workspaces(h, inputs, panes) and not probes)
        check("SSH in another tab marks a mixed workspace once per revision",
              srv._ssh_workspaces(h, inputs[:1], panes) == {"w1"} and
              srv._ssh_workspaces(h, inputs[:1], panes) == {"w1"} and
              probes == [["pane", "process-info", "--pane", "w1:p4"]])
        panes[0]["revision"] += 1
        srv.run_herdr = lambda *args, **kwargs: {"result": {"process_info": {"foreground_processes": [{"name": "bash"}]}}}
        check("leaving SSH clears the prompt priority on the next revision",
              not srv._ssh_workspaces(h, inputs[:1], panes))
    finally:
        if prev_socket is not None:
            os.environ["HERDR_SOCKET_PATH"] = prev_socket
        if prev_dir is None:
            os.environ.pop("HERDR_PLUGIN_CONFIG_DIR", None)
        else:
            os.environ["HERDR_PLUGIN_CONFIG_DIR"] = prev_dir
        srv.run_herdr, srv.read_tail, srv.note_seen, srv.watch_local = orig_run, orig_tail, orig_note, orig_watch

    # 7. _asleep_host skips remote tmux workspaces and prefers active_tab_id; plan_wake & _agent_dir reject _pane_only
    orig_run, orig_need, orig_get = srv.run_herdr, srv.need_host, srv.get_agent
    try:
        def fake_asleep(m, args, **k):
            if args[:2] == ["workspace", "list"]:
                return {"result": {"workspaces": [
                    {"workspace_id": "w1", "label": "TmuxBox", "active_tab_id": "w1:t1", "agent_status": "unknown"},
                    {"workspace_id": "w2", "label": "Sleepy", "active_tab_id": "w2:t2", "agent_status": "unknown"},
                ]}}
            if args[:2] == ["pane", "list"]:
                return {"result": {"panes": [
                    {"pane_id": "w1:p1", "workspace_id": "w1", "tab_id": "w1:t1", "agent_status": "unknown", "terminal_title_stripped": "box:[tmux]", "cwd": "/tmp"},
                    {"pane_id": "w2:p1", "workspace_id": "w2", "tab_id": "w2:t1", "agent_status": "unknown", "terminal_title_stripped": "bash", "cwd": "/tmp"},
                    {"pane_id": "w2:p2", "workspace_id": "w2", "tab_id": "w2:t2", "agent_status": "unknown", "terminal_title_stripped": "bash", "cwd": "/tmp"},
                ]}}
            return {}
        srv.run_herdr = fake_asleep
        items = srv._asleep_host({"id": "hub", "machine": None, "kind": "local", "enabled": True})
        check("_asleep_host: skips remote tmux workspace and picks active_tab_id pane",
              len(items) == 1 and items[0]["pane"] == "w2:p2" and items[0]["workspace_id"] == "w2", items)

        srv.need_host = lambda h: {"id": "hub", "machine": None, "kind": "local", "enabled": True}
        srv.get_agent = lambda h, p, **k: srv._pane_to_tmux_agent({"pane_id": p, "workspace_id": "w1", "terminal_title_stripped": "box:[tmux]", "cwd": "/tmp"})
        try:
            srv.plan_wake({"text": "hi", "targets": [{"host": "hub", "pane": "w1:p1"}]})
            wake_rej = False
        except srv.HerdrError as e:
            wake_rej = e.code == "not_sleeping"
        try:
            srv._agent_dir({"id": "hub", "machine": None, "kind": "local", "enabled": True}, "w1:p1")
            chg_rej = False
        except srv.HerdrError as e:
            chg_rej = e.code == "local_only"
        try:
            srv.build_plan({"host": "hub", "pane": "w1:p1", "kind": "text", "text": "ls\nrm -rf /"})
            ml_rej = False
        except srv.HerdrError as e:
            ml_rej = e.code == "bad_text"
        check("remote tmux pane: refused by plan_wake, changes_view, and multi-line text",
              wake_rej and chg_rej and ml_rej, (wake_rej, chg_rej, ml_rej))
    finally:
        srv.run_herdr, srv.need_host, srv.get_agent = orig_run, orig_need, orig_get

    # 8. whois_cached transient error grace for previously valid owner vs fail-closed for new peers
    orig_whois = srv.ts_whois
    try:
        srv.OWNER["login"] = "owner@example.com"
        srv.WHO.clear()
        good = {"login": "owner@example.com", "node": "phone", "tagged": False}
        srv.WHO["100.64.0.1"] = (time.monotonic() - 1.0, good)   # just expired
        srv.ts_whois = lambda ip: (_ for _ in ()).throw(subprocess.TimeoutExpired(["tailscale"], 4))
        check("whois_cached: preserves recently valid owner on transient timeout", srv.whois_cached("100.64.0.1") == good)
        check("whois_cached: still fails closed for unknown/new IP on timeout", srv.whois_cached("100.64.0.99") is None)
    finally:
        srv.ts_whois = orig_whois
        srv.WHO.clear()

    # 9. json_out survives unpaired UTF-16 surrogates without raising UnicodeEncodeError
    class DummyHandler(srv.Handler):
        def __init__(self):
            self.wfile = io.BytesIO()
            self._headers_buffer = []
            self.protocol_version = "HTTP/1.1"
            self.request_version = "HTTP/1.1"
            self.close_connection = False
        def send_response(self, code, message=None):
            self._headers_buffer.append(f"HTTP/1.1 {code} OK\r\n".encode())
        def send_header(self, k, v):
            self._headers_buffer.append(f"{k}: {v}\r\n".encode())
        def end_headers(self):
            self._headers_buffer.append(b"\r\n")
            self.flush_headers()
    dh = DummyHandler()
    dh.json_out(200, {"text": "bad surrogate \ud83d here"})
    raw_out = dh.wfile.getvalue()
    check("json_out: encodes unpaired UTF-16 surrogates cleanly via utf-8 replace", b"200 OK" in raw_out and b"bad surrogate" in raw_out)

    # 10. Keep-alive timeouts exceed Safari/NSURLSession pool window
    check("keep-alive: IDLE_SECS >= 120, FIRST_SECS >= 20, KEEP_HINT_S < IDLE_SECS",
          srv.IDLE_SECS >= 120 and srv.FIRST_SECS >= 20 and srv.KEEP_HINT_S < srv.IDLE_SECS)

    # 11. watch.py streaming chunk dedup keeps final/largest output_tokens
    spec_w = importlib.util.spec_from_file_location("shepr_watch_v69", os.path.join(root, "watch.py"))
    wmod = importlib.util.module_from_spec(spec_w)
    spec_w.loader.exec_module(wmod)
    wdir = tempfile.mkdtemp(prefix="shepr-w69-")
    try:
        pdir = os.path.join(wdir, "projects", "-tmp-x")
        os.makedirs(pdir, exist_ok=True)
        now = 1_900_000_000.0
        iso = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(now - 60))
        fp = os.path.join(pdir, "sess1.jsonl")
        with open(fp, "w") as f:
            for out_tok in (1, 12, 450):
                f.write(json.dumps({
                    "type": "assistant", "timestamp": iso, "cwd": "/tmp/x",
                    "message": {"id": "msg_stream_1", "model": "claude-sonnet-5-5",
                                "usage": {"output_tokens": out_tok, "input_tokens": 100}, "content": []}
                }) + "\n")
        os.utime(fp, (now, now))
        wt = wmod.Watch(wdir, clock=lambda: now)
        wt.refresh()
        check("watch.py: streaming chunks with same message.id keep max output_tokens (450, counted once)",
              len(wt.msgs) == 1 and wt.msgs[0][3] == 450, wt.msgs)
    finally:
        shutil.rmtree(wdir, ignore_errors=True)

    # 12. live.py preserves in-memory tokens on corrupt live.json
    spec_l = importlib.util.spec_from_file_location("shepr_live_v69", os.path.join(root, "live.py"))
    lmod = importlib.util.module_from_spec(spec_l)
    spec_l.loader.exec_module(lmod)
    ldir = tempfile.mkdtemp(prefix="shepr-l69-")
    try:
        lv = lmod.Live(ldir, srv.ecdsa_sign, "box")
        lv._devs = {"dev1": {"acts": {"a1": {"token": "aa"}}}}
        lv._stamp = "old"
        with open(os.path.join(ldir, "live.json"), "w") as f:
            f.write("{truncated")
        check("live.py: corrupt live.json keeps last known devices instead of wiping", "dev1" in lv._load())
    finally:
        shutil.rmtree(ldir, ignore_errors=True)

    # 13. Frontend & SW static checks + BUILD == sw.js VERSION
    app_js = open(os.path.join(root, "app.js"), encoding="utf-8").read()
    sw_js = open(os.path.join(root, "sw.js"), encoding="utf-8").read()
    m_b = re.search(r"const BUILD = '([^']+)';", app_js)
    m_v = re.search(r"const VERSION = 'shepr-([^']+)';", sw_js)
    check("version sync: BUILD in app.js matches sw.js VERSION",
          bool(m_b and m_v and m_b.group(1) == m_v.group(1)), (m_b and m_b.group(1), m_v and m_v.group(1)))
    m_sp = re.search(r"function showPlan\(plan\)\s*\{(.*?)\n\}", app_js, re.S)
    sp_body = m_sp.group(1) if m_sp else ""
    check("app.js: showPlan arms sheetTimer AFTER openSheet so confirm Send button is never stuck disabled",
          "openSheet(box);" in sp_body and "sheetTimer = setTimeout(" in sp_body
          and sp_body.index("openSheet(box);") < sp_body.index("sheetTimer = setTimeout("))
    check("app.js: loadTail keeps rendered content on transient errors and resets S.tailText on initial error",
          "const hasLive = S.tailText !== null" in app_js and "const missingDom = !$('live')" in app_js)
    check("app.js: api() retries GET once on transient network drop and never retries POST",
          "if (method === 'GET' && !opts.netRetried)" in app_js)
    check("app.js: sessionMissing handles no_pane and not_found",
          "e.code === 'no_pane' || e.code === 'not_found'" in app_js)
    check("sw.js: /api/queue uses timeout fallback and waitUntil for cache writes",
          "e.waitUntil(caches.open(VERSION).then((c) => c.put(qKey, copy))" in sw_js)
    r_chk = subprocess.run(["node", "--check", os.path.join(root, "app.js")], capture_output=True, text=True)
    r_sw = subprocess.run(["node", "--check", os.path.join(root, "sw.js")], capture_output=True, text=True)
    check("node --check passes on app.js and sw.js", r_chk.returncode == 0 and r_sw.returncode == 0, r_chk.stderr + r_sw.stderr)

    # 14. Execute sw.js in Node vm: verify swDescribe + /api/queue cache fallback + waitUntil
    sw_probe = r"""
const fs = require('fs'), vm = require('vm');
const listeners = {};
let waitPromises = [];
const putCalls = [];
const fakeCache = {
  async put(k, v) { putCalls.push(k); },
  async match(k) { return k === '/api/queue' ? new Response(JSON.stringify({ now: Math.floor(Date.now()/1000) - 30, agents: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }) : null; }
};
const ctx = {
  self: { addEventListener(t, fn) { listeners[t] = fn; }, skipWaiting: async () => {}, clients: { claim: async () => {} } },
  caches: { open: async () => fakeCache, match: (k) => fakeCache.match(k), keys: async () => [] },
  clients: { matchAll: async () => [], openWindow: async () => {} },
  indexedDB: {}, crypto: {}, location: { origin: 'https://box.tailnet.ts.net' },
  fetch: () => Promise.reject(new TypeError('Load failed')),
  btoa, TextEncoder, URL, Response, setTimeout, clearTimeout,
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(process.argv[1], 'utf8'), ctx);
const d = ctx.swDescribe({ agents: [{ host: 'h', pane: 'w1:p1', status: 'blocked', seq: 1, wlabel: 'Alpha', project: 'alpha' }] }, {});
if (d.title !== 'Alpha is waiting on you' || d.count !== 1) process.exit(2);
let responded = null;
listeners.fetch({
  request: { method: 'GET', url: 'https://box.tailnet.ts.net/api/queue?fresh=1', mode: 'cors' },
  waitUntil(p) { waitPromises.push(p); },
  respondWith(p) { responded = p; },
});
Promise.resolve(responded).then(async (res) => {
  const j = await res.json();
  if (!j.cached || typeof j.age_s !== 'number') process.exit(3);
  await Promise.allSettled(waitPromises);
  console.log('SW_VM_OK');
}).catch((e) => { console.error(e); process.exit(4); });
"""
    r_sw_vm = subprocess.run(["node", "-e", sw_probe, os.path.join(root, "sw.js")], capture_output=True, text=True)
    check("sw.js vm: swDescribe + /api/queue offline fallback work cleanly", r_sw_vm.returncode == 0 and "SW_VM_OK" in r_sw_vm.stdout, r_sw_vm.stdout + r_sw_vm.stderr)

    # 15. v71 Grok Build hunt regressions (S1-S16 + Talk)
    # S1/S2/S3: strict 1-main-session-per-project even with bare-bash active_tab, missing tab_id, or empty ws_active_tab
    bare_active = srv.select_main_agents([
        {"pane_id": "wX:p1", "workspace_id": "wX", "tab_id": "wX:t1", "agent_status": "idle", "state_change_seq": 1},
        {"pane_id": "wX:p2", "workspace_id": "wX", "tab_id": "wX:t2", "agent_status": "working", "state_change_seq": 99},
        {"pane_id": "wX:p10", "workspace_id": "wX", "agent_status": "blocked", "state_change_seq": 100},
    ], {"wX": "wX:t9"})   # t9 is bare bash (no agent): oldest main p1 must win, not working p2 or blocked p10 without tab_id
    check("S1/S2/S3: bare-bash active_tab + missing tab_id still collapses strictly to oldest main pane p1",
          [a["pane_id"] for a in bare_active] == ["wX:p1"] and bare_active[0].get("_hidden_blocked") == 1, bare_active)
    no_tabs_map = srv.select_main_agents([
        {"pane_id": "wY:p10", "workspace_id": "wY", "agent_status": "blocked"},
        {"pane_id": "wY:p2", "workspace_id": "wY", "agent_status": "idle"},
    ], {})
    check("S3: empty ws_active_tab still collapses per workspace by natural pane_id (p2 < p10)",
          [a["pane_id"] for a in no_tabs_map] == ["wY:p2"], no_tabs_map)

    # S5/S6/S8: note_seen + watch_local do not re-arm quiet push for hidden panes or false-answer on seq-only bump
    srv.STATE["seen"].clear(); srv.STATE["hosts"].clear(); srv.WORKING.clear(); srv.QUIET_TOLD.clear(); srv.PUSH_EVENTS.clear()
    lh = {"id": "loc", "kind": "local", "machine": None}
    t_now = 1_900_000_000.0
    srv.STATE["hosts"]["loc"] = {"watching_since": t_now - 60, "last_ok": t_now - 10}
    pub_a = {"pane_id": "w1:p1", "workspace_id": "w1", "agent_status": "blocked", "state_change_seq": 10,
             "_ask": {"q": "Deploy?", "n": 2, "menu": True}}
    hid_w = {"pane_id": "w1:p2", "workspace_id": "w1", "agent_status": "working", "state_change_seq": 5}
    srv.note_seen(lh, [pub_a, hid_w], t_now, {"w1": "Proj"}, published=[pub_a])
    check("S8: initial blocked sighting pushes once", srv.PUSH_EVENTS.count("blocked") == 1)
    srv.PUSH_EVENTS.clear()
    pub_a_bump = dict(pub_a, state_change_seq=11)
    srv.note_seen(lh, [pub_a_bump, hid_w], t_now + 5, {"w1": "Proj"}, published=[pub_a_bump])
    check("S8: seq-only bump on unchanged blocked dialog migrates sighting with zero duplicate push",
          srv.PUSH_EVENTS == [] and "loc|w1:p1|11|blocked" in srv.STATE["seen"] and "loc|w1:p1|10|blocked" not in srv.STATE["seen"],
          (srv.PUSH_EVENTS, list(srv.STATE["seen"])))
    check("S5: hidden working pane stays in WORKING so quiet state is not repeatedly wiped",
          "loc|w1:p2|5" in srv.WORKING)

    # S9: whois_cached grace_until is fixed and fails closed once expired
    orig_whois2 = srv.ts_whois
    try:
        srv.OWNER["login"] = "owner@example.com"
        srv.WHO.clear()
        good2 = {"login": "owner@example.com", "node": "phone", "tagged": False}
        now_m = time.monotonic()
        srv.WHO["100.64.0.2"] = (now_m - 1.0, good2, now_m - 0.1)   # grace_until already expired
        srv.ts_whois = lambda ip: (_ for _ in ()).throw(subprocess.TimeoutExpired(["tailscale"], 4))
        check("S9: whois_cached fails closed once fixed grace_until expires", srv.whois_cached("100.64.0.2") is None)
        srv.WHO["100.64.0.3"] = (now_m - 1.0, good2, now_m + 30.0)   # inside grace
        check("S9: whois_cached admits inside grace without extending grace_until",
              srv.whois_cached("100.64.0.3") == good2 and abs(srv.WHO["100.64.0.3"][2] - (now_m + 30.0)) < 0.01)
    finally:
        srv.ts_whois = orig_whois2
        srv.WHO.clear()

    # S10: _GIT_NO_ALIAS disables alias.status/diff/log/rev-parse/config
    check("S10: _GIT_NO_ALIAS blocks all read-path git aliases",
          all(f"alias.{k}=" in srv._GIT_NO_ALIAS for k in ("status", "diff", "log", "rev-parse", "config")))

    # S11/S12: watch.py rebuilds _msg_idx across _prune and detects same-size inode replacement
    wdir2 = tempfile.mkdtemp(prefix="shepr-w71-")
    try:
        pdir2 = os.path.join(wdir2, "projects", "-tmp-y")
        os.makedirs(pdir2, exist_ok=True)
        now2 = 1_900_000_000.0
        iso2 = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(now2 - 30))
        fp2 = os.path.join(pdir2, "sess2.jsonl")
        with open(fp2, "w") as f:
            f.write(json.dumps({"type": "assistant", "timestamp": iso2, "cwd": "/tmp/y",
                                "message": {"id": "msg_cross_pass", "model": "claude-sonnet-5-5",
                                            "usage": {"output_tokens": 10, "input_tokens": 50}, "content": []}}) + "\n")
        os.utime(fp2, (now2, now2))
        wt2 = wmod.Watch(wdir2, clock=lambda: now2)
        wt2.refresh()   # calls _prune()
        with open(fp2, "a") as f:
            f.write(json.dumps({"type": "assistant", "timestamp": iso2, "cwd": "/tmp/y",
                                "message": {"id": "msg_cross_pass", "model": "claude-sonnet-5-5",
                                            "usage": {"output_tokens": 999, "input_tokens": 50}, "content": []}}) + "\n")
        os.utime(fp2, (now2 + 1, now2 + 1))
        wt2.refresh()
        check("S11: watch.py streaming reply crossing _prune() pass updates to 999 tokens",
              len(wt2.msgs) == 1 and wt2.msgs[0][3] == 999, wt2.msgs)
        # Atomic same-size inode replacement
        fp2_tmp = fp2 + ".new"
        with open(fp2_tmp, "w") as f:
            f.write(json.dumps({"type": "assistant", "timestamp": iso2, "cwd": "/tmp/y",
                                "message": {"id": "msg_new_inode", "model": "claude-sonnet-5-5",
                                            "usage": {"output_tokens": 777, "input_tokens": 50}, "content": []}}) + "\n" * 400)
        os.replace(fp2_tmp, fp2)
        os.utime(fp2, (now2 + 2, now2 + 2))
        wt2.refresh()
        check("S12: watch.py detects larger/same-size inode replacement and parses new message",
              any(m[3] == 777 for m in wt2.msgs), wt2.msgs)
    finally:
        shutil.rmtree(wdir2, ignore_errors=True)

    # S14/S15/S16 + Talk checks
    check("S15: app.js has publishedPane workspace resolver", "function publishedPane(host, pane)" in app_js)
    check("S16: paintMulti keys on question+options rather than seq", "const sig = JSON.stringify([m.question || ''" in app_js)
    check("Talk: End car uses confirmEndCarSession sheet and visibilitychange polls car status",
          "function confirmEndCarSession()" in app_js and "if (S.tab === 'talk') pollCarStatus();" in app_js)
    check("S14: sw.js quiet push without visible match returns generic notice instead of wrong target",
          "An agent has gone quiet" in sw_js)

finally:
    shutil.rmtree(tmp_state, ignore_errors=True)

print("ALL V69 TESTS PASSED" if ok else "V69 TESTS FAILED")
sys.exit(0 if ok else 1)
