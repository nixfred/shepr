"""End-to-end isolated tests for the Nixr iOS PTY WebSocket bridge in Shepr.

Tests:
  1. RFC 6455 frame encode/decode, masking enforcement, ping/pong, fragmentation.
  2. RFC 7692 permessage-deflate negotiation, encode/decode, fragmented deflate,
     strict RSV1/RSV2/RSV3 validation, and >= 60% ANSI compression reduction.
  3. Single-use 30-second ticket store: issue, pop, replay rejection, expiry,
     coalesce_ms clamping/defaults, stale terminal_id rejection.
  4. Live HTTP -> POST /api/terminal/ticket -> WebSocket upgrade GET /api/ws/terminal:
     - Direct control attach: terminal.ready + terminal.frame + input/resize round-trip + release cleanup.
     - Auto fallback to shared mode when desktop already holds control: never evicts controller, forwards shared input.
     - Burst terminal.frame coalescing (N -> 1 with exact byte fidelity, 32 KiB immediate flush,
       immediate flush before terminal.closed, immediate flush on terminal.input, coalesce_ms=0,
       live nixr.viewport coalesce_ms updates).
     - Live permessage-deflate upgrade negotiation and bidirectional compressed streaming.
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
SCENARIO_PATH = os.path.join(STATE, "scenario.json")
FAKE_HERDR = os.path.join(BIN, "herdr")
with open(FAKE_HERDR, "w") as f:
    f.write(f"""#!/usr/bin/env python3
import base64, json, os, sys, time
args = sys.argv[1:]
log_path = {LOG_PATH!r}
held_flag = {HELD_FLAG!r}
scenario_path = {SCENARIO_PATH!r}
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
            if w == 91 and h == 21:
                for i in range(8):
                    chunk = f"ZERO-{{i:02d}}|\\x1b[32mok\\x1b[0m\\r\\n".encode()
                    print(json.dumps({{"type": "terminal.frame", "encoding": "ansi", "bytes": base64.b64encode(chunk).decode(), "width": w, "height": h, "seq": i + 1}}), flush=True)
                    time.sleep(0.002)
            elif w == 92 and h == 22:
                for i in range(12):
                    chunk = f"COALESCE-{{i:02d}}|\\x1b[36mspin\\x1b[0m\\r\\n".encode()
                    print(json.dumps({{"type": "terminal.frame", "encoding": "ansi", "bytes": base64.b64encode(chunk).decode(), "width": w, "height": h, "seq": 100 + i}}), flush=True)
                    time.sleep(0.002)
            elif w == 93 and h == 23:
                print(json.dumps({{"type": "terminal.frame", "encoding": "ansi", "bytes": base64.b64encode(b"BUFFERED_PRE_INPUT").decode(), "width": w, "height": h}}), flush=True)
            else:
                print(json.dumps({{"type": "terminal.frame", "encoding": "ansi", "bytes": base64.b64encode(f"RESIZE:{{w}}x{{h}}".encode()).decode(), "width": w, "height": h}}), flush=True)
        elif pkt.get("type") == "terminal.release":
            break
    sys.exit(0)
if args[:3] == ["terminal", "session", "observe"]:
    sc = None
    if os.path.exists(scenario_path):
        with open(scenario_path) as sf:
            sc = json.load(sf)
    kind = (sc or {{}}).get("kind")
    if kind == "burst":
        n = sc.get("count", 20)
        for i in range(n):
            chunk = f"\\x1b[2K\\x1b[1G\\x1b[38;5;39mframe-{{i:02d}} status=running progress={{i}}/{{n}}\\x1b[0m\\r\\n".encode()
            print(json.dumps({{"type": "terminal.frame", "encoding": "ansi", "bytes": base64.b64encode(chunk).decode(), "width": 80, "height": 24, "seq": i + 1}}), flush=True)
            time.sleep(0.002)
        time.sleep(10)
    elif kind == "burst_32k":
        for i in range(10):
            chunk = (f"B{{i:02d}}:" + ("X" * 4092)).encode()
            print(json.dumps({{"type": "terminal.frame", "encoding": "ansi", "bytes": base64.b64encode(chunk).decode(), "width": 100, "height": 30, "seq": i + 1}}), flush=True)
        time.sleep(10)
    elif kind == "burst_then_close":
        for i in range(4):
            chunk = f"CLOSING-{{i}}\\r\\n".encode()
            print(json.dumps({{"type": "terminal.frame", "encoding": "ansi", "bytes": base64.b64encode(chunk).decode(), "width": 80, "height": 24, "seq": i + 1}}), flush=True)
        print(json.dumps({{"type": "terminal.closed", "reason": "clean exit"}}), flush=True)
        sys.exit(0)
    else:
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


def ws_connect(ticket, extensions=None):
    s = socket.create_connection(("127.0.0.1", port), timeout=5)
    key = base64.b64encode(os.urandom(16)).decode()
    ext_line = f"Sec-WebSocket-Extensions: {extensions}\r\n" if extensions else ""
    req = (
        f"GET /api/ws/terminal?ticket={ticket} HTTP/1.1\r\n"
        f"Host: 127.0.0.1:{port}\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\n"
        "Sec-WebSocket-Version: 13\r\n"
        f"{ext_line}\r\n"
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

# Restore valid device for v81 coalescing & RFC 7692 permessage-deflate tests
srv.devices = lambda: {"dev-iphone": {"name": "Test iPhone"}}
if os.path.exists(HELD_FLAG):
    os.remove(HELD_FLAG)


# ---- 3. RFC 7692 permessage-deflate unit checks (negotiation, framing, RSV, fragmentation, compression win)
check("ws_negotiate_extensions declines when header omitted", ws.ws_negotiate_extensions("") == (False, None))
check("ws_negotiate_extensions declines unrelated extensions", ws.ws_negotiate_extensions("x-foo; bar=1") == (False, None))
check("ws_negotiate_extensions negotiates bare permessage-deflate",
      ws.ws_negotiate_extensions("permessage-deflate") == (True, ws.WS_DEFLATE_HEADER))
check("ws_negotiate_extensions negotiates Apple URLSession offer",
      ws.ws_negotiate_extensions("permessage-deflate; client_max_window_bits") == (True, ws.WS_DEFLATE_HEADER))
check("ws_negotiate_extensions skips unsupported offer and picks valid permessage-deflate",
      ws.ws_negotiate_extensions("x-webkit-deflate-frame, permessage-deflate; client_max_window_bits=12") == (True, ws.WS_DEFLATE_HEADER))
check("ws_negotiate_extensions rejects server_max_window_bits < 15",
      ws.ws_negotiate_extensions("permessage-deflate; server_max_window_bits=10") == (False, None))
check("ws_negotiate_extensions rejects valued no_context_takeover",
      ws.ws_negotiate_extensions("permessage-deflate; server_no_context_takeover=1") == (False, None))

# Tiny frame (< 64 bytes) is NOT compressed even when compress=True
tiny_wire = ws.ws_encode_frame(ws.OP_TEXT, b"short frame", mask=False, compress=True)
check("tiny data frame (<64B) leaves RSV1 clear", (tiny_wire[0] & ws.WS_RSV1) == 0)

# Control frames are NEVER compressed even when >= 64 bytes and compress=True
ping_payload = b"P" * 100
ping_wire = ws.ws_encode_frame(ws.OP_PING, ping_payload, mask=False, compress=True)
check("control frame (>=64B) never sets RSV1", (ping_wire[0] & ws.WS_RSV1) == 0)

# Compressed data frame sets RSV1, strips 00 00 ff ff tail, round-trips via ws_recv_message
spin_chars = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
sample_ansi_lines = []
for i in range(40):
    sc = spin_chars[i % len(spin_chars)]
    sample_ansi_lines.append(
        f"\x1b[2K\x1b[1G\x1b[38;5;39m{sc}\x1b[0m \x1b[1mBuilding target_{i % 6}\x1b[0m "
        f"\x1b[38;5;244m[step {i + 1:02d}/40 | rx={1200 + i * 37}B | elapsed={i * 0.12:.2f}s]\x1b[0m\r\n"
    )
    if i % 5 == 0:
        sample_ansi_lines.append(
            f"\x1b[38;5;71m+ def handler_{i}(ctx):\x1b[0m  \x1b[38;5;245m# statusline update {i}\x1b[0m\r\n"
        )
ansi_raw = "".join(sample_ansi_lines).encode("utf-8")
ansi_frame_json = json.dumps({
    "type": "terminal.frame",
    "encoding": "ansi",
    "bytes": base64.b64encode(ansi_raw).decode("ascii"),
    "width": 100,
    "height": 32,
}, separators=(",", ":")).encode("utf-8")
plain_wire = ws.ws_encode_frame(ws.OP_TEXT, ansi_frame_json, mask=False, compress=False)
comp_wire = ws.ws_encode_frame(ws.OP_TEXT, ansi_frame_json, mask=False, compress=True)
reduction_pct = (1.0 - (len(comp_wire) / len(plain_wire))) * 100.0
print(f"INFO ANSI permessage-deflate wire size: {len(plain_wire)}B -> {len(comp_wire)}B ({reduction_pct:.1f}% reduction)")
check("compressed data frame sets RSV1 and strips trailing 00 00 ff ff",
      (comp_wire[0] & ws.WS_RSV1) == ws.WS_RSV1 and not comp_wire.endswith(ws.DEFLATE_TAIL))
check("realistic ANSI spinner/statusline achieves >= 60% size reduction", reduction_pct >= 60.0)

# Decompression bomb guard rejects oversized expansion with 1009
bomb_wire = ws.ws_encode_frame(ws.OP_TEXT, b"A" * 4096, mask=False, compress=True)
sa_b, sb_b = socket.socketpair()
sa_b.sendall(bomb_wire)
try:
    ws.ws_recv_message(sb_b, require_mask=False, max_bytes=512, allow_deflate=True)
    bomb_rejected = False
except ws.WSProtocolError as e:
    bomb_rejected = e.code == 1009
sa_b.close()
sb_b.close()
check("oversized decompressed payload rejected with 1009", bomb_rejected)

a, b = socket.socketpair()
a.sendall(comp_wire)
op_c, dec_c = ws.ws_recv_message(b, require_mask=False, allow_deflate=True)
check("compressed frame round-trips identically with allow_deflate=True", op_c == ws.OP_TEXT and dec_c == ansi_frame_json)

# Compressed fragmented frame (RSV1=1 on first frame, RSV1=0 on continuation frames)
comp_payload = ws.ws_compress_payload(ansi_frame_json)
p1, p2, p3 = comp_payload[:40], comp_payload[40:90], comp_payload[90:]
def _raw_frag(fin, rsv, opcode, data):
    b1 = (0x80 if fin else 0x00) | rsv | (opcode & 0x0F)
    n = len(data)
    if n < 126:
        hdr = bytes([b1, n])
    else:
        hdr = bytes([b1, 126]) + struct.pack("!H", n)
    return hdr + data

a.sendall(_raw_frag(False, ws.WS_RSV1, ws.OP_TEXT, p1))
a.sendall(_raw_frag(False, 0, ws.OP_CONT, p2))
a.sendall(_raw_frag(True, 0, ws.OP_CONT, p3))
op_f, dec_f = ws.ws_recv_message(b, require_mask=False, allow_deflate=True)
check("fragmented compressed message reassembles and decompresses cleanly", op_f == ws.OP_TEXT and dec_f == ansi_frame_json)

# Strict RSV bit validation
def _expect_rsv_1002(raw_bytes, allow_deflate):
    sa, sb = socket.socketpair()
    try:
        sa.sendall(raw_bytes)
        ws.ws_recv_message(sb, require_mask=False, allow_deflate=allow_deflate)
        return False
    except ws.WSProtocolError as e:
        return e.code == 1002
    finally:
        sa.close()
        sb.close()

check("RSV1 rejected with 1002 when deflate not negotiated", _expect_rsv_1002(comp_wire, allow_deflate=False))
check("RSV2 rejected with 1002 even when deflate negotiated", _expect_rsv_1002(_raw_frag(True, ws.WS_RSV2, ws.OP_TEXT, b"hi"), allow_deflate=True))
check("RSV3 rejected with 1002 even when deflate negotiated", _expect_rsv_1002(_raw_frag(True, ws.WS_RSV3, ws.OP_TEXT, b"hi"), allow_deflate=True))
check("RSV1 on control frame (PING) rejected with 1002", _expect_rsv_1002(_raw_frag(True, ws.WS_RSV1, ws.OP_PING, b"hi"), allow_deflate=True))
check("RSV1 on continuation frame rejected with 1002",
      _expect_rsv_1002(_raw_frag(False, ws.WS_RSV1, ws.OP_TEXT, p1) + _raw_frag(True, ws.WS_RSV1, ws.OP_CONT, p2), allow_deflate=True))
a.close()
b.close()


# ---- 4. Ticket coalesce_ms defaults, clamping, and validation
code, t_def = post_json("/api/terminal/ticket", {"host": srv.LOCAL, "pane_id": "w1:p1", "mode": "observe"})
check("omitted coalesce_ms defaults to 40", code == 200 and t_def.get("coalesce_ms") == 40)
ws.WS_TICKETS.pop(t_def["ticket"]) if hasattr(ws, "WS_TICKETS") else srv.WS_TICKETS.pop(t_def["ticket"])

code, t_lo = post_json("/api/terminal/ticket", {"host": srv.LOCAL, "pane_id": "w1:p1", "mode": "observe", "coalesce_ms": -25})
code2, t_hi = post_json("/api/terminal/ticket", {"host": srv.LOCAL, "pane_id": "w1:p1", "mode": "observe", "coalesce_ms": 9999})
check("coalesce_ms clamped to 0..500", code == 200 and t_lo.get("coalesce_ms") == 0 and code2 == 200 and t_hi.get("coalesce_ms") == 500)
srv.WS_TICKETS.pop(t_lo["ticket"])
srv.WS_TICKETS.pop(t_hi["ticket"])

code_bad, _ = post_json("/api/terminal/ticket", {"host": srv.LOCAL, "pane_id": "w1:p1", "mode": "observe", "coalesce_ms": True})
check("boolean coalesce_ms rejected with 400", code_bad == 400)


# ---- 5. Live server-side terminal.frame coalescing + live permessage-deflate negotiation
# 5a. Burst coalescing: 20 rapid ANSI frames -> 1 combined frame with exact byte fidelity + deflate enabled
with open(SCENARIO_PATH, "w") as sf:
    json.dump({"kind": "burst", "count": 20}, sf)
code, t_burst = post_json("/api/terminal/ticket", {"host": srv.LOCAL, "pane_id": "w1:p1", "mode": "observe", "coalesce_ms": 150})
s_b, head_b, _ = ws_connect(t_burst["ticket"], extensions="permessage-deflate; client_max_window_bits")
check("101 upgrade negotiates permessage-deflate header when offered",
      "101 Switching Protocols" in head_b
      and "Sec-WebSocket-Extensions: permessage-deflate; server_no_context_takeover; client_no_context_takeover" in head_b)
_, mb0 = ws.ws_recv_message(s_b, require_mask=False, allow_deflate=True)
ready_b = json.loads(mb0.decode())
_, mb1 = ws.ws_recv_message(s_b, require_mask=False, allow_deflate=True)
fb1 = json.loads(mb1.decode())
expected_burst = b"".join(
    f"\x1b[2K\x1b[1G\x1b[38;5;39mframe-{i:02d} status=running progress={i}/20\x1b[0m\r\n".encode()
    for i in range(20)
)
check("20 rapid ANSI frames coalesce into 1 combined frame with exact bytes and preserved NDJSON fields",
      ready_b.get("type") == "terminal.ready"
      and fb1.get("type") == "terminal.frame"
      and fb1.get("encoding") == "ansi"
      and fb1.get("width") == 80
      and fb1.get("height") == 24
      and fb1.get("seq") == 20
      and base64.b64decode(fb1["bytes"]) == expected_burst)
s_b.close()

# 5b. 32 KiB immediate flush threshold (before 500ms coalesce window expires)
with open(SCENARIO_PATH, "w") as sf:
    json.dump({"kind": "burst_32k"}, sf)
code, t_32k = post_json("/api/terminal/ticket", {"host": srv.LOCAL, "pane_id": "w1:p1", "mode": "observe", "coalesce_ms": 500})
s_32, head_32, _ = ws_connect(t_32k["ticket"])
check("upgrade without Sec-WebSocket-Extensions omits extension header",
      "101 Switching Protocols" in head_32 and "Sec-WebSocket-Extensions" not in head_32)
ws.ws_recv_message(s_32, require_mask=False)  # terminal.ready
t0 = time.monotonic()
_, m32_1 = ws.ws_recv_message(s_32, require_mask=False)
dt_32 = time.monotonic() - t0
_, m32_2 = ws.ws_recv_message(s_32, require_mask=False)
raw_32_1 = base64.b64decode(json.loads(m32_1.decode())["bytes"])
raw_32_2 = base64.b64decode(json.loads(m32_2.decode())["bytes"])
expected_32k = b"".join((f"B{i:02d}:" + ("X" * 4092)).encode() for i in range(10))
check("buffer >= 32 KiB flushes immediately before 500ms window with exact byte fidelity",
      dt_32 < 0.25 and len(raw_32_1) >= 32768 and (raw_32_1 + raw_32_2) == expected_32k)
s_32.close()

# 5c. Immediate flush before terminal.closed (does not wait 500ms)
with open(SCENARIO_PATH, "w") as sf:
    json.dump({"kind": "burst_then_close"}, sf)
code, t_cls = post_json("/api/terminal/ticket", {"host": srv.LOCAL, "pane_id": "w1:p1", "mode": "observe", "coalesce_ms": 500})
s_cls, _, _ = ws_connect(t_cls["ticket"])
ws.ws_recv_message(s_cls, require_mask=False)  # terminal.ready
t0 = time.monotonic()
_, m_cls1 = ws.ws_recv_message(s_cls, require_mask=False)
_, m_cls2 = ws.ws_recv_message(s_cls, require_mask=False)
dt_cls = time.monotonic() - t0
p_cls1 = json.loads(m_cls1.decode())
p_cls2 = json.loads(m_cls2.decode())
expected_cls = b"".join(f"CLOSING-{i}\r\n".encode() for i in range(4))
check("pending coalesced frame flushes immediately before terminal.closed",
      dt_cls < 0.25 and p_cls1.get("type") == "terminal.frame"
      and base64.b64decode(p_cls1["bytes"]) == expected_cls
      and p_cls2.get("type") == "terminal.closed" and p_cls2.get("reason") == "clean exit")
s_cls.close()
if os.path.exists(SCENARIO_PATH):
    os.remove(SCENARIO_PATH)

# 5d. coalesce_ms=0 sends immediately, live nixr.viewport updates coalesce_ms, and terminal.input flushes immediately
code, t_live = post_json("/api/terminal/ticket", {"host": srv.LOCAL, "pane_id": "w1:p1", "mode": "control", "coalesce_ms": 0})
s_lv, head_lv, _ = ws_connect(t_live["ticket"], extensions="permessage-deflate")
ws.ws_recv_message(s_lv, require_mask=False, allow_deflate=True)  # terminal.ready
ws.ws_recv_message(s_lv, require_mask=False, allow_deflate=True)  # CONTROL_READY

# With coalesce_ms=0, 8 burst frames arrive as 8 separate frames
s_lv.sendall(ws.ws_encode_frame(ws.OP_TEXT, json.dumps({"type": "terminal.resize", "cols": 91, "rows": 21}), mask=True, compress=True))
zero_frames = []
for _ in range(8):
    _, mf = ws.ws_recv_message(s_lv, require_mask=False, allow_deflate=True)
    zero_frames.append(json.loads(mf.decode()))
check("coalesce_ms=0 sends all 8 burst frames individually without coalescing",
      len(zero_frames) == 8 and all(f.get("seq") == i + 1 for i, f in enumerate(zero_frames)))

# Switch live via nixr.viewport to coalesce_ms=150 -> 12 rapid frames combine into 1 frame
s_lv.sendall(ws.ws_encode_frame(ws.OP_TEXT, json.dumps({"type": "nixr.viewport", "coalesce_ms": 150}), mask=True, compress=True))
s_lv.sendall(ws.ws_encode_frame(ws.OP_TEXT, json.dumps({"type": "terminal.resize", "cols": 92, "rows": 22}), mask=True, compress=True))
_, m_comb = ws.ws_recv_message(s_lv, require_mask=False, allow_deflate=True)
f_comb = json.loads(m_comb.decode())
expected_comb = b"".join(f"COALESCE-{i:02d}|\x1b[36mspin\x1b[0m\r\n".encode() for i in range(12))
check("live nixr.viewport coalesce_ms=150 combines 12 rapid frames into 1 exact frame",
      f_comb.get("type") == "terminal.frame" and f_comb.get("seq") == 111
      and base64.b64decode(f_comb["bytes"]) == expected_comb)

# Switch live via nixr.viewport to coalesce_ms=450, buffer a frame, then send terminal.input -> both buffered & echo flush immediately!
s_lv.sendall(ws.ws_encode_frame(ws.OP_TEXT, json.dumps({"type": "nixr.viewport", "coalesce_ms": 450}), mask=True, compress=True))
s_lv.sendall(ws.ws_encode_frame(ws.OP_TEXT, json.dumps({"type": "terminal.resize", "cols": 93, "rows": 23}), mask=True, compress=True))
time.sleep(0.03)
t0 = time.monotonic()
s_lv.sendall(ws.ws_encode_frame(ws.OP_TEXT, json.dumps({"type": "terminal.input", "bytes": base64.b64encode(b"typed").decode()}), mask=True, compress=True))
collected = b""
while b"ECHO:typed" not in collected:
    _, mi = ws.ws_recv_message(s_lv, require_mask=False, allow_deflate=True)
    collected += base64.b64decode(json.loads(mi.decode())["bytes"])
dt_inp = time.monotonic() - t0
check("terminal.input immediately flushes pending frame and interactive echo (<200ms vs 450ms window)",
      dt_inp < 0.20 and b"BUFFERED_PRE_INPUT" in collected and b"ECHO:typed" in collected)

# Compressed client terminal.input round-trip when idle under 450ms window also arrives immediately
long_input = b"echo " + (b"cellular_test_" * 8) + b"\r"
t0 = time.monotonic()
s_lv.sendall(ws.ws_encode_frame(ws.OP_TEXT, json.dumps({"type": "terminal.input", "bytes": base64.b64encode(long_input).decode()}), mask=True, compress=True))
_, mi2 = ws.ws_recv_message(s_lv, require_mask=False, allow_deflate=True)
dt_inp2 = time.monotonic() - t0
check("compressed client terminal.input round-trips immediately with zero coalesce lag",
      dt_inp2 < 0.20 and base64.b64decode(json.loads(mi2.decode())["bytes"]) == b"ECHO:" + long_input)

# Live nixr.viewport drop from 450ms to 0ms flushes an already-buffered frame immediately
s_lv.sendall(ws.ws_encode_frame(ws.OP_TEXT, json.dumps({"type": "terminal.resize", "cols": 93, "rows": 23}), mask=True, compress=True))
time.sleep(0.03)
t0 = time.monotonic()
s_lv.sendall(ws.ws_encode_frame(ws.OP_TEXT, json.dumps({"type": "nixr.viewport", "coalesce_ms": 0}), mask=True, compress=True))
_, mi3 = ws.ws_recv_message(s_lv, require_mask=False, allow_deflate=True)
dt_vp0 = time.monotonic() - t0
check("live nixr.viewport coalesce_ms=0 flushes buffered frame immediately",
      dt_vp0 < 0.20 and base64.b64decode(json.loads(mi3.decode())["bytes"]) == b"BUFFERED_PRE_INPUT")

s_lv.sendall(ws.ws_encode_frame(ws.OP_TEXT, json.dumps({"type": "terminal.release"}), mask=True, compress=True))
s_lv.close()

httpd.shutdown()
httpd.server_close()
shutil.rmtree(STATE, ignore_errors=True)
shutil.rmtree(BIN, ignore_errors=True)
sys.exit(0 if ok else 1)
