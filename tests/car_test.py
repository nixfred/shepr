"""Tests for opt-in car screen bridge support (SHEPR_CAR_SOCK) in server.py.
Pure Python; uses a local Unix socket stub and isolated SHEPR_STATE. Run: python3 tests/car_test.py"""
import http.server, importlib.util, json, os, shutil, socketserver, tempfile, threading, urllib.parse

here = os.path.dirname(os.path.abspath(__file__))
tmp = tempfile.mkdtemp(prefix="shepr-car-test-")
os.environ["SHEPR_STATE"] = os.path.join(tmp, "state")
os.makedirs(os.environ["SHEPR_STATE"], mode=0o700, exist_ok=True)
os.environ.pop("SHEPR_CAR_SOCK", None)
os.environ.pop("SHEPR_READONLY", None)
os.environ["SHEPR_POLL"] = "60"

spec = importlib.util.spec_from_file_location("shepr_server_car", os.path.join(here, "..", "server.py"))
srv = importlib.util.module_from_spec(spec)
spec.loader.exec_module(srv)

ok = True
def check(name, cond):
    global ok
    print(("PASS " if cond else "FAIL ") + name)
    ok = ok and bool(cond)

try:
    agents = [{"workspace_id": "w1", "pane_id": f"w1:p{i}", "tab_id": tid, "agent_status": status}
              for i, tid, status in [(3, "t1", "idle"), (1, "t1", "blocked"), (2, "t2", "working")]]
    tabs = [{"workspace_id": "w1", "tab_id": tid, "label": label} for tid, label in [("t1", "agy"), ("t2", "cod")]]
    selected = srv.select_main_agents(agents, {"w1": "t2"}, tabs)
    check("one project with selected tab first in queue", len(selected) == 1 and selected[0]["pane_id"] == "w1:p2")
    check("Herdr tab order with one target per tab", selected[0]["_tabs"] == [
        {"pane": "w1:p1", "label": "agy", "status": "blocked"},
        {"pane": "w1:p2", "label": "cod", "status": "working"}])
    check("no stale tabs on next poll", "_tabs" not in srv.select_main_agents(agents[2:], {}, tabs)[0])

    # 1. Default (SHEPR_CAR_SOCK unset): car disabled, car_status_view() is None
    check("default: CAR_SOCK is empty", srv.CAR_SOCK == "")
    check("default: car_status_view returns None", srv.car_status_view() is None)
    try:
        srv._car_call("GET", "/status")
        raised = False
    except srv.HerdrError as e:
        raised = e.code == "not_configured"
    check("default: _car_call raises not_configured when unset", raised)

    # 2. Start fake Unix-socket car bridge HTTP server
    sock_path = os.path.join(tmp, "car-bridge.sock")
    state = {
        "relay_connected": True,
        "active": False,
        "car_online": False,
        "expires": None,
        "active_pane": None,
        "active_label": None,
        "active_project": None,
        "active_status": None,
        "host": "hub",
        "challenges": {"0123456789abcdef0123456789abcdef": {"ok": True, "id": "0123456789abcdef0123456789abcdef", "code": "K7QM", "expires": 9999999999000}},
        "approved_by": None,
        "revokes": 0,
    }

    class FakeBridgeHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass
        def _send(self, code, obj):
            raw = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        def do_GET(self):
            u = urllib.parse.urlsplit(self.path)
            if u.path == "/status":
                self._send(200, state)
                return
            if u.path == "/challenge":
                cid = urllib.parse.parse_qs(u.query).get("id", [""])[0]
                ch = state["challenges"].get(cid)
                if not ch:
                    self._send(404, {"error": "expired", "message": "Login code expired"})
                else:
                    self._send(200, ch)
                return
            self._send(404, {"error": "not_found"})
        def do_POST(self):
            ln = int(self.headers.get("Content-Length") or "0")
            body = json.loads(self.rfile.read(ln).decode("utf-8") or "{}") if ln else {}
            if self.path == "/approve":
                cid = body.get("id", "")
                code = (body.get("code") or "").upper()
                matched = cid in state["challenges"] or any(v["code"] == code for v in state["challenges"].values())
                if not matched:
                    self._send(404, {"error": "expired", "message": "Login code expired"})
                    return
                state["active"] = True
                state["car_online"] = True
                state["expires"] = 9999999999000
                state["active_pane"] = "w1:p1"
                state["active_label"] = "Shepr"
                state["active_project"] = "shepr"
                state["active_status"] = "idle"
                state["approved_by"] = body.get("approved_by")
                state["last_approve_body"] = body
                self._send(200, {"ok": True, "expires": state["expires"]})
                return
            if self.path == "/select":
                if body.get("dir") == 1:
                    state["active_pane"] = "w2:p1"
                    state["active_label"] = "NextProj"
                elif body.get("dir") == -1:
                    state["active_pane"] = "w1:p1"
                    state["active_label"] = "Shepr"
                elif body.get("pane"):
                    state["active_pane"] = body["pane"]
                    state["active_label"] = body["pane"]
                self._send(200, state)
                return
            if self.path == "/core/command":
                state["last_core_command"] = body
                self._send(202, {"ok": True, "accepted": True, "status": "thinking", "echo": body.get("text")})
                return
            if self.path == "/screen":
                sc = body.get("screen")
                if sc not in ("panes", "core"):
                    self._send(400, {"error": "bad_screen"})
                    return
                state["screen"] = sc
                state["screen_label"] = "CoreDash" if sc == "core" else "Herdr"
                self._send(200, state)
                return
            if self.path == "/revoke":
                state["revokes"] += 1
                state["active"] = False
                state["car_online"] = False
                state["expires"] = None
                state["active_pane"] = None
                state["active_label"] = None
                self._send(200, {"ok": True, "status": state})
                return
            self._send(404, {"error": "not_found"})

    class UnixHTTPServer(socketserver.UnixStreamServer):
        allow_reuse_address = True

    bridge_srv = UnixHTTPServer(sock_path, FakeBridgeHandler)
    t = threading.Thread(target=bridge_srv.serve_forever, daemon=True)
    t.start()

    try:
        srv.CAR_SOCK = sock_path
        st = srv.car_status_view()
        check("bridge up: car_status_view returns enabled=True active=False", st["enabled"] is True and st["relay_connected"] is True and st["active"] is False)

        # Reject invalid challenge IDs before touching socket
        for bad in ("", "short", "ZZZZ" * 8, "0123456789abcdef0123456789abcdef/../../status"):
            try:
                srv.car_challenge_view(bad)
                rejected = False
            except srv.HerdrError as e:
                rejected = e.code == "bad_request"
            check(f"challenge rejects bad id {bad!r}", rejected)

        ch = srv.car_challenge_view("0123456789abcdef0123456789abcdef")
        check("challenge returns exact 4-letter code", ch["code"] == "K7QM")

        # READONLY blocks approve and end
        srv.READONLY = True
        try:
            srv.car_approve("0123456789abcdef0123456789abcdef", "Test iPhone")
            ro_a = False
        except srv.HerdrError as e:
            ro_a = e.code == "read_only"
        try:
            srv.car_end()
            ro_e = False
        except srv.HerdrError as e:
            ro_e = e.code == "read_only"
        srv.READONLY = False
        check("READONLY refuses car_approve", ro_a)
        check("READONLY refuses car_end", ro_e)

        # Approve transitions state and writes audit entry
        ap = srv.car_approve("0123456789abcdef0123456789abcdef", "Test iPhone")
        check("car_approve returns ok=True", ap["ok"] is True)
        check("car_approve forwards approved_by", state["approved_by"] == "Test iPhone")
        st2 = srv.car_status_view()
        check("car_status_view reflects active pane after approve", st2["active"] is True and st2["pane"] == "w1:p1" and st2["label"] == "Shepr")

        # Approve by 4-letter code directly
        ap_code = srv.car_approve("", "Test iPhone", code="k7qm")
        check("car_approve by 4-letter code succeeds", ap_code["ok"] is True and state["last_approve_body"].get("code") == "K7QM")
        try:
            srv.car_approve("", "Test iPhone", code="12")
            bad_code_rej = False
        except srv.HerdrError as e:
            bad_code_rej = e.code == "bad_request"
        check("car_approve rejects malformed 4-letter code", bad_code_rej)

        # Switch active pane from phone swipe (car_select dir=1 / dir=-1)
        st_next = srv.car_select(direction=1)
        check("car_select dir=1 advances active car pane", st_next["pane"] == "w2:p1" and st_next["label"] == "NextProj")
        from unittest.mock import patch
        with patch.object(srv, "get_agent", return_value={}):
            try:
                srv._commit_pane_plan({}, {"from_talk": True, "pane": "w1:p1", "host": "hub"})
                rejected = False
            except srv.HerdrError as e:
                rejected = e.code == "moved_on"
            check("Talk refuses a prepared send after switching tabs", rejected)
        st_prev = srv.car_select(direction=-1)
        check("car_select dir=-1 steps back to previous car pane", st_prev["pane"] == "w1:p1" and st_prev["label"] == "Shepr")

        # End revokes session and clears active
        ed = srv.car_end()
        check("car_end revokes active session", ed["ok"] is True and state["revokes"] == 1)
        st3 = srv.car_status_view()
        check("car_status_view shows inactive after car_end", st3["active"] is False and st3["pane"] is None)

        # Tailscale-node same-device auto-rebind security & cap tests
        import hashlib, time
        srv.OWNER["login"] = "owner@example.com"
        def mk_jwk(k):
            x, y = srv._mul(k, srv._G)
            return {"kty": "EC", "crv": "P-256", "x": srv.b64u(x.to_bytes(32, "big")), "y": srv.b64u(y.to_bytes(32, "big"))}
        phone_who = {"login": "owner@example.com", "node": "iphone", "stable_id": "nodeIPHONE123", "tagged": False}
        other_who = {"login": "owner@example.com", "node": "ipad", "stable_id": "nodeIPAD999", "tagged": False}
        stranger_who = {"login": "evil@example.com", "node": "iphone", "stable_id": "nodeIPHONE123", "tagged": False}
        tagged_who = {"login": "owner@example.com", "node": "iphone", "stable_id": "nodeIPHONE123", "tagged": True}

        check("rebind: refused before node has ever paired", not srv.can_rebind_who(phone_who))
        try:
            srv.do_rebind({"jwk": mk_jwk(101), "name": "Safari"}, "ua", phone_who)
            refused_unpaired = False
        except srv.HerdrError as e:
            refused_unpaired = e.code == "rebind_refused"
        check("rebind: do_rebind raises rebind_refused for unpaired node", refused_unpaired)

        # Pair primary key on phone_who -> stamps ts_node
        pcode = "ABCD-EFGH-JKLM"
        srv.write_pairing({"hash": hashlib.sha256(srv.norm_code(pcode).encode()).hexdigest(), "expires": time.time() + 60, "used_by": None})
        primary = srv.do_pair({"code": pcode, "jwk": mk_jwk(102), "name": "Spike"}, "ua", who=phone_who)
        primary_id = primary["device"]
        check("pair: stamps ts_node on primary device", srv.devices()[primary_id].get("ts_node") == "nodeIPHONE123")
        check("rebind: allowed for same owner physical node", srv.can_rebind_who(phone_who))
        check("rebind: refused for different physical node", not srv.can_rebind_who(other_who))
        check("rebind: refused for non-owner login", not srv.can_rebind_who(stranger_who))
        check("rebind: refused for tagged node", not srv.can_rebind_who(tagged_who))
        check("rebind: refused for loopback (who=None)", not srv.can_rebind_who(None))

        # 5 consecutive auto-rebinds stay capped at REBIND_KEEP_PER_NODE=3 and never evict primary
        for k in (103, 104, 105, 106, 107):
            srv.do_rebind({"jwk": mk_jwk(k), "name": f"Safari-{k}"}, "ua", phone_who)
        devs_now = srv.devices()
        rebounds = [d for d in devs_now.values() if d.get("ts_node") == "nodeIPHONE123" and d.get("rebound")]
        check("rebind: caps rebound keys per node to 3 and preserves primary key",
              primary_id in devs_now and len(rebounds) == srv.REBIND_KEEP_PER_NODE)

        # Revoking all entries for nodeIPHONE123 immediately disables rebind
        srv.mutate_devices(lambda ds: [ds.pop(k) for k in list(ds) if ds[k].get("ts_node") == "nodeIPHONE123"])
        check("rebind: immediately disabled after node devices are revoked", not srv.can_rebind_who(phone_who))

        # AUQ keys safety: Enter on approving risky dialog flags approves+risk; arrows and non-approving AUQ Enter stay 1-tap safe
        orig_need = srv.need_host
        orig_get = srv.get_agent
        orig_tail = srv.read_tail
        try:
            srv.need_host = lambda h: {"id": "hub", "machine": None, "kind": "local", "enabled": True}
            srv.get_agent = lambda host, pane: {"agent_status": "blocked", "state_change_seq": 42, "agent_session": {"value": "s1"}, "cwd": "/tmp/demo"}
            srv.read_tail = lambda host, pane, n=80: "Do you want to proceed?\n  rm -rf /srv/prod\n\n\u276f 1. Yes\n  2. No\n"
            p_down = srv.build_plan({"host": "hub", "pane": "w1:p1", "kind": "keys", "keys": ["down"]})
            check("AUQ keys: Down arrow on risky dialog is safe (approves=False, risk=None)", not p_down["approves"] and not p_down.get("risk"))
            p_enter_risk = srv.build_plan({"host": "hub", "pane": "w1:p1", "kind": "keys", "keys": ["enter"]})
            check("AUQ keys: Enter on highlighted Yes+rm-rf flags approves=True and risk", p_enter_risk["approves"] is True and bool(p_enter_risk.get("risk")))

            srv.read_tail = lambda host, pane, n=80: "Which host should run the relay?\n\u276f 1. Cloudflare Worker\n  2. Self-hosted VPS\n"
            p_enter_auq = srv.build_plan({"host": "hub", "pane": "w1:p1", "kind": "keys", "keys": ["enter"]})
            check("AUQ keys: Enter on non-approving AUQ choice stays 1-tap safe (approves=False)", not p_enter_auq["approves"] and not p_enter_auq.get("risk"))
        finally:
            srv.need_host, srv.get_agent, srv.read_tail = orig_need, orig_get, orig_tail

        # select_main_agents strictly keeps ONE main pane per workspace (active_tab_id > focused > oldest pane_id):
        # never lets blocked or working sub-agents duplicate or steal the project's main session.
        collapsed = srv.select_main_agents(
            [
                {"pane_id": "wAN:p1", "workspace_id": "wAN", "tab_id": "wAN:t1", "agent_status": "done", "state_change_seq": 143},
                {"pane_id": "wAN:p2", "workspace_id": "wAN", "tab_id": "wAN:t2", "agent_status": "idle", "state_change_seq": 15},
                {"pane_id": "wAN:p3", "workspace_id": "wAN", "tab_id": "wAN:t3", "agent_status": "idle", "state_change_seq": 863},
                {"pane_id": "wAZ:p1", "workspace_id": "wAZ", "tab_id": "wAZ:t1", "agent_status": "idle", "state_change_seq": 28},
                {"pane_id": "wAZ:p3", "workspace_id": "wAZ", "tab_id": "wAZ:t3", "agent_status": "blocked", "state_change_seq": 29},
            ],
            {"wAN": "wAN:t3", "wAZ": "wAZ:t1"},
        )
        check("select_main_agents keeps active main tab per workspace even when a sub-tab is blocked",
              [a["pane_id"] for a in collapsed] == ["wAN:p3", "wAZ:p1"] and collapsed[1].get("_hidden_blocked") == 1)

        multi_blocked = srv.select_main_agents(
            [
                {"pane_id": "wB:p1", "workspace_id": "wB", "tab_id": "wB:t1", "agent_status": "blocked", "state_change_seq": 10},
                {"pane_id": "wB:p2", "workspace_id": "wB", "tab_id": "wB:t2", "agent_status": "blocked", "state_change_seq": 20},
                {"pane_id": "wB:p3", "workspace_id": "wB", "tab_id": "wB:t3", "agent_status": "idle", "state_change_seq": 30},
            ],
            {"wB": "wB:t3"},
        )
        check("select_main_agents strictly keeps only the active main tab even with two blocked sub-tabs",
              [a["pane_id"] for a in multi_blocked] == ["wB:p3"] and multi_blocked[0].get("_hidden_blocked") == 2)

        # Core dashboard screen detection, core_pulse, car_switch_screen, & car_core_command
        state["active"] = True
        state["car_online"] = True
        state["screen"] = "core"
        state["screen_label"] = "CoreDash"
        state["core_view"] = "Status"
        state["blocked_count"] = 2
        state["core_pulse"] = {"score": 95, "red": 1, "amber": 0, "openFixes": 1}
        st_core = srv.car_status_view()
        rev0 = st_core.get("rev")
        check("car_status_view surfaces screen=core, screen_label, core_view, core_pulse, blocked_count, and rev",
              st_core["screen"] == "core" and st_core["screen_label"] == "CoreDash" and st_core["core_view"] == "Status"
              and st_core["blocked_count"] == 2 and (st_core["core_pulse"] or {}).get("score") == 95
              and isinstance(rev0, int))
        sw_panes = srv.car_switch_screen("panes")
        check("car_switch_screen switches car to panes and increments rev", sw_panes["screen"] == "panes" and sw_panes["rev"] > rev0)
        sw_core = srv.car_switch_screen("core")
        check("car_switch_screen switches car back to core and increments rev", sw_core["screen"] == "core" and sw_core["rev"] > sw_panes["rev"])
        try:
            srv.car_switch_screen("bogus")
            bad_sc_rej = False
        except srv.HerdrError as e:
            bad_sc_rej = e.code == "bad_request"
        check("car_switch_screen rejects invalid screen name", bad_sc_rej)
        srv.READONLY = True
        try:
            srv.car_select(direction=1)
            ro_sel = False
        except srv.HerdrError as e:
            ro_sel = e.code == "read_only"
        try:
            srv.car_switch_screen("panes")
            ro_sw = False
        except srv.HerdrError as e:
            ro_sw = e.code == "read_only"
        try:
            srv.car_core_command("check status", "Status", "iPhone")
            ro_core = False
        except srv.HerdrError as e:
            ro_core = e.code == "read_only"
        srv.READONLY = False
        check("READONLY refuses car_select", ro_sel)
        check("READONLY refuses car_switch_screen", ro_sw)
        check("READONLY refuses car_core_command", ro_core)
        cc_res = srv.car_core_command("why is storage yellow?", "Proxmox", "iPhone")
        check("car_core_command proxies text + active_panel + approved_by to /core/command",
              cc_res.get("ok") is True and state["last_core_command"]["text"] == "why is storage yellow?"
              and state["last_core_command"]["active_panel"] == "Proxmox"
              and state["last_core_command"]["approved_by"] == "iPhone")
        state["screen"] = "panes"
        state["active"] = False

        # HTTPException (e.g. BadStatusLine) from car bridge degrades cleanly instead of raising 500
        orig_unix_http = srv._UnixHTTP
        try:
            class _BadHttp:
                def __init__(self, *a, **kw): pass
                def request(self, *a, **kw): pass
                def getresponse(self): raise srv.http.client.BadStatusLine("truncated")
                def close(self): pass
            srv._UnixHTTP = _BadHttp
            st_bad = srv.car_status_view()
            check("HTTPException on car bridge degrades cleanly without raising",
                  st_bad["enabled"] is True and st_bad["relay_connected"] is False and st_bad["active"] is False)
        finally:
            srv._UnixHTTP = orig_unix_http

        # Corrupt devices.json preserves last known devices in memory (never silently wipes on ValueError)
        srv.DEVICES.clear()
        srv.DEVICES["keepme"] = {"name": "Phone", "x": "AA", "y": "BB"}
        srv._dev_stamp[0] = None
        with open(srv.state_path("devices.json"), "w") as f:
            f.write("{corrupt truncated")
        kept = srv.devices()
        check("corrupt devices.json keeps previous in-memory DEVICES instead of wiping", "keepme" in kept)
        os.remove(srv.state_path("devices.json"))
        srv.DEVICES.clear()
        srv._dev_stamp[0] = None

        # Herdr remote-tmux pane support: detects tmux title, builds send-text + enter plan (not agent prompt)
        check("_is_herdr_tmux_pane matches tmux title and ignores bare shell",
              srv._is_herdr_tmux_pane({"pane_id": "wT:p1", "terminal_title_stripped": "work:[tmux]"})
              and not srv._is_herdr_tmux_pane({"pane_id": "wT:p2", "terminal_title_stripped": "bash"}))
        orig_need2, orig_get2 = srv.need_host, srv.get_agent
        try:
            srv.need_host = lambda h: {"id": "hub", "machine": None, "kind": "local", "enabled": True}
            srv.get_agent = lambda host, pane: srv._pane_to_tmux_agent({"pane_id": pane, "workspace_id": "wT", "terminal_title_stripped": "work:[tmux]"})
            p_tmux = srv.build_plan({"host": "hub", "pane": "wT:p1", "kind": "text", "text": "status check"})
            stored_steps = srv.PLANS[p_tmux["nonce"]]["steps"]
            check("build_plan for herdr tmux pane uses text + enter steps instead of agent prompt",
                  stored_steps == [{"op": "text", "text": "status check"}, {"op": "keys", "keys": ["enter"]}])
        finally:
            srv.need_host, srv.get_agent = orig_need2, orig_get2

        # _strip_tmux_splits crops right-hand sub-agent splits (including emoji lines), drops roster drawer, and reflows main prose
        split_sample = "\n".join([
            '──1 "Main Agent"───────────────────────┬── Sub Agent 1 ──────────────',
            "                                [2/100]│─────────────────────────────",
            "● Main update                          │  sub-agent status 92%",
            "  📝 This is a long main sentence split│  sub-agent line two",
            " across narrow columns cleanly.        ├── Sub Agent 2 ──────────────",
            "  🗣️  Say 1 or 2 to proceed now.        │  sub-agent line three",
            "───────────────────────────────────────│  sub-agent line four",
            "❯                                      │  sub-agent line five",
            "───────────────────────────────────────│  sub-agent line six",
            "  status │ main-box │ 42%              │  sub-agent line seven",
            "  ● main                               │  sub-agent line eight",
            "  ◯ worker-1    Background task        │  sub-agent line nine",
            " work  1:[tmux]*                         host 17:00",
        ])
        cropped = srv._strip_tmux_splits(split_sample)
        check("_strip_tmux_splits removes all right-hand sub-agents and tmux chrome",
              "sub-agent" not in cropped and "Sub Agent" not in cropped and "[tmux]*" not in cropped and "[2/100]" not in cropped)
        check("_strip_tmux_splits drops trailing sub-agent roster drawer and keeps clean emoji lines + reflow",
              "worker-1" not in cropped and "● main" not in cropped
              and "Main update" in cropped and "sentence split across narrow columns cleanly." in cropped
              and "Say 1 or 2 to proceed now." in cropped and "│" not in cropped.split("status")[0])

        # Bridge down gracefully degrades car_status_view without raising
        srv.CAR_SOCK = os.path.join(tmp, "missing.sock")
        st4 = srv.car_status_view()
        check("bridge down: car_status_view degrades cleanly", st4["enabled"] is True and st4["relay_connected"] is False and st4["active"] is False)

        # Audit log contains both car_approve and car_end
        audit_path = srv.state_path("sends.jsonl")
        lines = [json.loads(x) for x in open(audit_path) if x.strip()]
        kinds = [x.get("kind") for x in lines]
        check("audit log records car_approve, car_end, and car_core_command",
              "car_approve" in kinds and "car_end" in kinds and "car_core_command" in kinds)
    finally:
        bridge_srv.shutdown()
        bridge_srv.server_close()
finally:
    shutil.rmtree(tmp, ignore_errors=True)

print("\nALL PASSED" if ok else "\nFAILED")
raise SystemExit(0 if ok else 1)
