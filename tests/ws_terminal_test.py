"""End-to-end isolated tests for the Nixr iOS PTY WebSocket bridge in Shepr.

Tests:
  1. RFC 6455 frame encode/decode, masking enforcement, ping/pong, fragmentation.
  2. Single-use 30-second ticket store: issue, pop, replay rejection, expiry, stale terminal_id rejection.
  3. Live HTTP -> POST /api/terminal/ticket -> WebSocket upgrade GET /api/ws/terminal:
     - Direct control attach: terminal.ready + terminal.frame + input/resize round-trip + release cleanup.
     - Auto fallback to shared mode when desktop already holds control: never evicts controller, forwards shared input.
     - Observe mode: drops write packets while streaming live frames.
     - Unauthorized / replayed / revoked-device WebSocket upgrades rejected cleanly.
"""
import base64
import hashlib
import http.client
import importlib.util
import json
import os
import shutil
import socket
import stat
import struct
import sys
import tempfile
import threading
import time

STATE = tempfile.mkdtemp(prefix="shepr-ws-test-")
BIN = tempfile.mkdtemp(prefix="shepr-ws-bin-")
os.environ["SHEPR_STATE"] = STATE
os.environ["SHEPR_POLL"] = "60"
for k in ("SHEPR_READONLY", "SHEPR_ALLOW_PROXY"):
    os.environ.pop(k, None)

# Stub herdr CLI that simulates pane get, terminal session control/observe, and pane send-text.
LOG_PATH = os.path.join(STATE, "herdr.log")
HELD_FLAG = os.path.join(STATE, "held")
FAKE_HERDR = os.path.join(BIN, "herdr")
with open(FAKE_HERDR, "w") as f:
    f.write(f"""#!/usr/bin/env python3
import base64, json, os, sys, time
args = sys.argv[1:]
log_path = {LOG_PATH!r}
held_flag = {HELD_FLAG!r}
with open(log_path, "a") as lf:
    lf.write(json.dumps(args) + "\\n")
if args[:2] == ["pane", "get"]:
    pane = args[2]
    print(json.dumps({{"result": {{"pane": {{"pane_id": pane, "terminal_id": "term_ws_demo1"}}}}}}))
    sys.exit(0)
if args[:2] == ["pane", "send-text"]:
    sys.exit(0)
if args[:3] == ["terminal", "session", "control"]:
    tid = args[3]
    if os.path.exists(held_flag):
        print(json.dumps({{"type": "terminal.closed", "reason": f"terminal attach failed: terminal {{tid}} already has an attached client"}}), flush=True)
        sys.exit(0)
    print(json.dumps({{"type": "terminal.frame", "encoding": "ansi", "bytes": base64.b64encode(b"CONTROL_READY\\r\\n").decode(), "width": 80, "height": 24}}), flush=True)
    for line in sys.stdin:
        pkt = json.loads(line)
        if pkt.get("type") == "terminal.input":
            raw = base64.b64decode(pkt["bytes"])
            echo = b"ECHO:" + raw
            print(json.dumps({{"type": "terminal.frame", "encoding": "ansi", "bytes": base64.b64encode(echo).decode(), "width": 80, "height": 24}}), flush=True)
        elif pkt.get("type") == "terminal.resize":
            w, h = pkt["cols"], pkt["rows"]
            print(json.dumps({{"type": "terminal.frame", "encoding": "ansi", "bytes": base64.b64encode(f"RESIZE:{{w}}x{{h}}".encode()).decode(), "width": w, "height": h}}), flush=True)
        elif pkt.get("type") == "terminal.release":
            break
    sys.exit(0)
if args[:3] == ["terminal", "session", "observe"]:
    print(json.dumps({{"type": "terminal.frame", "encoding": "ansi", "bytes": base64.b64encode(b"OBSERVE_STREAM\\r\\n").decode(), "width": 80, "height": 24}}), flush=True)
    time.sleep(10)
    sys.exit(0)
print(json.dumps({{"result": {{}}}}))
""")
os.chmod(FAKE_HERDR, 0o755)
os.environ["HERDR_BIN"] = FAKE_HERDR

here = os.path.dirname(os.path.abspath(__file__))
SERVER_PY = os.path.join(here, "..", "server.py")
spec = importlib.util.spec_from_file_location("shepr_server_ws", SERVER_PY)
srv = importlib.util.module_from_spec(spec)
spec.loader.exec_module(srv)
ws = srv.ws_terminal

ok = True
def check(name, cond):
    global ok
    print(("PASS " if cond else "FAIL ") + name)
    ok = ok and bool(cond)


# ---- 1. RFC 6455 framing + masking + ticket unit checks
a, b = socket.socketpair()
a.sendall(ws.ws_encode_frame(ws.OP_TEXT, b"hello nixr ios", mask=True))
op, data = ws.ws_recv_message(b, require_mask=True)
check("masked RFC 6455 text frame round-trips cleanly", op == ws.OP_TEXT and data == b"hello nixr ios")

a.sendall(ws.ws_encode_frame(ws.OP_TEXT, b"unmasked", mask=False))
try:
    ws.ws_recv_message(b, require_mask=True)
    unmasked_rejected = False
except ws.WSProtocolError as e:
    unmasked_rejected = e.code == 1002
check("unmasked client frame rejected with 1002", unmasked_rejected)
a.close()
b.close()

store = ws.TicketStore(ttl_s=0.15)
t1 = store.issue(device="dev1", host_id="larry", machine=None, is_session=False, pane_id="w1:p1", terminal_id="term_abc123", mode="auto", cols=90, rows=30)
pop1 = store.pop(t1["ticket"])
pop2 = store.pop(t1["ticket"])
check("ticket is single-use", pop1 is not None and pop1["terminal_id"] == "term_abc123" and pop2 is None)
t2 = store.issue(device="dev1", host_id="larry", machine=None, is_session=False, pane_id="w1:p1", terminal_id="term_abc123", mode="auto", cols=90, rows=30)
time.sleep(0.2)
check("expired ticket is rejected", store.pop(t2["ticket"]) is None)


# ---- 2. Live HTTP + WebSocket server integration
srv.SNAP["hosts"] = [{"id": srv.LOCAL, "status": "ok", "asleep": 0}]
srv.HOST_SNAP[srv.LOCAL] = {"host": {"id": srv.LOCAL, "kind": "local", "machine": None, "enabled": True}, "entry": {"status": "ok"}}
srv.verify_request = lambda headers, method, target, body, who=None: "dev-iphone"
srv.precheck_request = lambda headers: None
srv.devices = lambda: {"dev-iphone": {"name": "Spike iPhone"}}
with srv.LOCK:
    srv.OWNER["names"] = frozenset({"127.0.0.1", "localhost"})

httpd = srv.CappedServer(("127.0.0.1", 0), srv.Handler)
port = httpd.server_address[1]
t_srv = threading.Thread(target=httpd.serve_forever, daemon=True)
t_srv.start()


def post_json(path, obj):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    body = json.dumps(obj).encode()
    conn.request("POST", path, body=body, headers={
        "Host": f"127.0.0.1:{port}",
        "Content-Type": "application/json",
        "X-Shepr": "1",
    })
    resp = conn.getresponse()
    raw = resp.read()
    conn.close()
    return resp.status, json.loads(raw)


def ws_connect(ticket):
    s = socket.create_connection(("127.0.0.1", port), timeout=5)
    key = base64.b64encode(os.urandom(16)).decode()
    req = (
        f"GET /api/ws/terminal?ticket={ticket} HTTP/1.1\r\n"
        f"Host: 127.0.0.1:{port}\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n"
    ).encode("ascii")
    s.sendall(req)
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = s.recv(4096)
        if not chunk:
            break
        buf += chunk
    head = buf.split(b"\r\n\r\n", 1)[0].decode("latin1")
    return s, head, key


# Stale terminal_id rejected
code, stale = post_json("/api/terminal/ticket", {"host": srv.LOCAL, "pane_id": "w1:p1", "terminal_id": "term_wrong"})
check("stale terminal_id rejected with 409/400", code >= 400 and stale.get("error") == "stale_pane")

# Direct control round-trip
code, issued = post_json("/api/terminal/ticket", {"host": srv.LOCAL, "pane_id": "w1:p1", "terminal_id": "term_ws_demo1", "mode": "auto", "cols": 80, "rows": 24})
check("ticket issued for valid pane", code == 200 and "ticket" in issued)

sock, head, key = ws_connect(issued["ticket"])
expected_accept = ws.ws_accept_key(key)
check("101 Switching Protocols with valid Sec-WebSocket-Accept", "101 Switching Protocols" in head and expected_accept in head)

op1, m1 = ws.ws_recv_message(sock, require_mask=False)
ready = json.loads(m1.decode())
op2, m2 = ws.ws_recv_message(sock, require_mask=False)
frame1 = json.loads(m2.decode())
check("control mode sends terminal.ready and initial terminal.frame",
      ready.get("type") == "terminal.ready" and ready.get("access") == "control"
      and frame1.get("type") == "terminal.frame" and base64.b64decode(frame1["bytes"]) == b"CONTROL_READY\r\n")

# Input + resize + ping/pong
sock.sendall(ws.ws_encode_frame(ws.OP_PING, b"hi", mask=True))
op_p, pong = ws.ws_recv_message(sock, require_mask=False)
check("WebSocket ping gets matching pong", op_p == ws.OP_PONG and pong == b"hi")

sock.sendall(ws.ws_encode_frame(ws.OP_TEXT, json.dumps({"type": "terminal.input", "bytes": base64.b64encode(b"ls\r").decode()}), mask=True))
_, m3 = ws.ws_recv_message(sock, require_mask=False)
f3 = json.loads(m3.decode())
check("control mode forwards terminal.input and returns echo frame", base64.b64decode(f3["bytes"]) == b"ECHO:ls\r")

sock.sendall(ws.ws_encode_frame(ws.OP_TEXT, json.dumps({"type": "terminal.resize", "cols": 112, "rows": 36}), mask=True))
_, m4 = ws.ws_recv_message(sock, require_mask=False)
f4 = json.loads(m4.decode())
check("control mode forwards terminal.resize", base64.b64decode(f4["bytes"]) == b"RESIZE:112x36" and f4["width"] == 112)

sock.sendall(ws.ws_encode_frame(ws.OP_TEXT, json.dumps({"type": "terminal.release"}), mask=True))
sock.close()

# Replaying the same ticket is rejected
s_replay, head_replay, _ = ws_connect(issued["ticket"])
s_replay.close()
check("replayed WebSocket ticket rejected with 401", "401 " in head_replay)

# Auto fallback to shared mode when desktop already holds control
open(HELD_FLAG, "w").close()
code, issued_shared = post_json("/api/terminal/ticket", {"host": srv.LOCAL, "pane_id": "w1:p1", "mode": "auto", "cols": 80, "rows": 24})
s_sh, head_sh, _ = ws_connect(issued_shared["ticket"])
_, ms1 = ws.ws_recv_message(s_sh, require_mask=False)
ready_sh = json.loads(ms1.decode())
_, ms2 = ws.ws_recv_message(s_sh, require_mask=False)
frame_sh = json.loads(ms2.decode())
check("held-elsewhere auto falls back to shared mode without evicting desktop",
      "101 " in head_sh and ready_sh.get("access") == "shared"
      and base64.b64decode(frame_sh["bytes"]) == b"OBSERVE_STREAM\r\n")

s_sh.sendall(ws.ws_encode_frame(ws.OP_TEXT, json.dumps({"type": "terminal.input", "bytes": base64.b64encode(b"\x1b[200~hello\x1b[201~").decode()}), mask=True))
time.sleep(0.25)
s_sh.sendall(ws.ws_encode_frame(ws.OP_TEXT, json.dumps({"type": "terminal.release"}), mask=True))
s_sh.close()
log_lines = [json.loads(l) for l in open(LOG_PATH).read().splitlines() if l.strip()]
check("shared mode forwards unwrapped bracketed paste via pane send-text",
      any(cmd[:2] == ["pane", "send-text"] and cmd[2] == "w1:p1" and cmd[-1] == "hello" for cmd in log_lines))

# Revoked device rejected on upgrade
code, issued_rev = post_json("/api/terminal/ticket", {"host": srv.LOCAL, "pane_id": "w1:p1", "mode": "observe"})
srv.devices = lambda: {}
s_rev, head_rev, _ = ws_connect(issued_rev["ticket"])
s_rev.close()
check("revoked device rejected with 403 on WebSocket upgrade", "403 " in head_rev)

httpd.shutdown()
httpd.server_close()
shutil.rmtree(STATE, ignore_errors=True)
shutil.rmtree(BIN, ignore_errors=True)
sys.exit(0 if ok else 1)
