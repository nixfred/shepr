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
                if cid not in state["challenges"]:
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
                self._send(200, {"ok": True, "expires": state["expires"]})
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

        # End revokes session and clears active
        ed = srv.car_end()
        check("car_end revokes active session", ed["ok"] is True and state["revokes"] == 1)
        st3 = srv.car_status_view()
        check("car_status_view shows inactive after car_end", st3["active"] is False and st3["pane"] is None)

        # Bridge down gracefully degrades car_status_view without raising
        srv.CAR_SOCK = os.path.join(tmp, "missing.sock")
        st4 = srv.car_status_view()
        check("bridge down: car_status_view degrades cleanly", st4["enabled"] is True and st4["relay_connected"] is False and st4["active"] is False)

        # Audit log contains both car_approve and car_end
        audit_path = srv.state_path("sends.jsonl")
        lines = [json.loads(x) for x in open(audit_path) if x.strip()]
        kinds = [x.get("kind") for x in lines]
        check("audit log records car_approve and car_end", "car_approve" in kinds and "car_end" in kinds)
    finally:
        bridge_srv.shutdown()
        bridge_srv.server_close()
finally:
    shutil.rmtree(tmp, ignore_errors=True)

print("\nALL PASSED" if ok else "\nFAILED")
raise SystemExit(0 if ok else 1)
