"""RFC 6455 WebSocket bridge to `herdr terminal session` for Nixr iOS.

Standard library only. Reuses Shepr's Ed25519 authentication and Tailnet peer
checks via single-use 30-second tickets issued by POST /api/terminal/ticket,
then upgrades GET /api/ws/terminal?ticket=... on the same tailscale0 TLS socket.

Wire protocol matches Nixr's TerminalLink NDJSON packet format:
  Server -> Client: terminal.ready, terminal.frame, terminal.closed
  Client -> Server: terminal.input, terminal.resize, terminal.scroll,
                    terminal.mouse, nixr.viewport, terminal.release
"""
import base64
import contextlib
import hashlib
import json
import os
import re
import secrets
import select
import socket
import struct
import subprocess
import threading
import time

TERMINAL_RE = re.compile(r"^term_[A-Za-z0-9_-]{1,123}$")
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
WS_MAX_PAYLOAD = 1024 * 1024
WS_MAX_PENDING_TICKETS = 64
WS_SLOTS = threading.BoundedSemaphore(12)

OP_CONT = 0x0
OP_TEXT = 0x1
OP_BINARY = 0x2
OP_CLOSE = 0x8
OP_PING = 0x9
OP_PONG = 0xA


class WSProtocolError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def held_elsewhere(reason, terminal_id):
    if not reason:
        return False
    return (
        reason == "terminal attach taken over"
        or f"terminal attach failed: terminal {terminal_id} already has an attached client" in reason
        or "already has an attached client" in reason
    )


def ws_accept_key(key):
    if not isinstance(key, str):
        raise ValueError("missing Sec-WebSocket-Key")
    cleaned = key.strip()
    if not cleaned or len(cleaned) > 128:
        raise ValueError("invalid Sec-WebSocket-Key")
    digest = hashlib.sha1((cleaned + WS_GUID).encode("ascii")).digest()
    return base64.b64encode(digest).decode("ascii")


def ws_encode_frame(opcode, payload=b"", mask=False):
    if isinstance(payload, str):
        payload = payload.encode("utf-8")
    n = len(payload)
    header = bytearray([0x80 | (opcode & 0x0F)])
    mask_bit = 0x80 if mask else 0x00
    if n < 126:
        header.append(mask_bit | n)
    elif n < 65536:
        header.append(mask_bit | 126)
        header.extend(struct.pack("!H", n))
    else:
        header.append(mask_bit | 127)
        header.extend(struct.pack("!Q", n))
    if mask:
        key = os.urandom(4)
        header.extend(key)
        masked = bytes(b ^ key[i & 3] for i, b in enumerate(payload))
        return bytes(header) + masked
    return bytes(header) + payload


def _recv_exact(sock, n):
    chunks = []
    remaining = n
    while remaining > 0:
        data = sock.recv(remaining)
        if not data:
            raise EOFError("websocket closed")
        chunks.append(data)
        remaining -= len(data)
    return b"".join(chunks)


def ws_recv_message(sock, require_mask=True, max_bytes=WS_MAX_PAYLOAD):
    """Read one logical WebSocket message, handling fragmentation.
    Returns (opcode, payload_bytes). Control frames (ping/pong/close) return immediately.
    """
    frag_opcode = None
    frag_chunks = []
    frag_total = 0

    while True:
        b1, b2 = _recv_exact(sock, 2)
        fin = bool(b1 & 0x80)
        rsv = b1 & 0x70
        opcode = b1 & 0x0F
        masked = bool(b2 & 0x80)
        length = b2 & 0x7F

        if rsv:
            raise WSProtocolError(1002, "non-zero reserved bits")
        if require_mask and not masked:
            raise WSProtocolError(1002, "client frames must be masked")

        if length == 126:
            length = struct.unpack("!H", _recv_exact(sock, 2))[0]
        elif length == 127:
            length = struct.unpack("!Q", _recv_exact(sock, 8))[0]

        is_control = opcode >= 0x8
        if is_control and (not fin or length > 125):
            raise WSProtocolError(1002, "invalid control frame")
        if length > max_bytes or frag_total + length > max_bytes:
            raise WSProtocolError(1009, "message too large")

        mask_key = _recv_exact(sock, 4) if masked else None
        payload = _recv_exact(sock, length) if length else b""
        if mask_key:
            payload = bytes(b ^ mask_key[i & 3] for i, b in enumerate(payload))

        if is_control:
            return opcode, payload

        if opcode == OP_CONT:
            if frag_opcode is None:
                raise WSProtocolError(1002, "unexpected continuation frame")
            frag_chunks.append(payload)
            frag_total += len(payload)
            if fin:
                return frag_opcode, b"".join(frag_chunks)
        elif opcode in (OP_TEXT, OP_BINARY):
            if frag_opcode is not None:
                raise WSProtocolError(1002, "interleaved data frame")
            if fin:
                return opcode, payload
            frag_opcode = opcode
            frag_chunks = [payload]
            frag_total = len(payload)
        else:
            raise WSProtocolError(1002, f"unsupported opcode {opcode}")


class TicketStore:
    def __init__(self, ttl_s=30.0, max_pending=WS_MAX_PENDING_TICKETS):
        self._ttl = ttl_s
        self._max = max_pending
        self._lock = threading.Lock()
        self._items = {}

    def _prune_locked(self, now):
        expired = [k for k, v in self._items.items() if v["expires"] <= now]
        for k in expired:
            del self._items[k]

    def issue(self, *, device, host_id, machine, is_session, pane_id, terminal_id, mode, cols, rows):
        if not TERMINAL_RE.match(terminal_id):
            raise ValueError("invalid terminal_id")
        if mode not in ("auto", "control", "shared", "observe"):
            raise ValueError("invalid mode")
        cols = max(2, min(400, int(cols)))
        rows = max(2, min(200, int(rows)))
        now = time.monotonic()
        token = secrets.token_urlsafe(32)
        entry = {
            "token": token,
            "device": device,
            "host_id": host_id,
            "machine": machine,
            "is_session": bool(is_session),
            "pane_id": pane_id,
            "terminal_id": terminal_id,
            "mode": mode,
            "cols": cols,
            "rows": rows,
            "expires": now + self._ttl,
        }
        with self._lock:
            self._prune_locked(now)
            while len(self._items) >= self._max:
                oldest = min(self._items, key=lambda k: self._items[k]["expires"])
                del self._items[oldest]
            self._items[token] = entry
        return {
            "ticket": token,
            "expires_in": int(self._ttl),
            "host": host_id,
            "pane_id": pane_id,
            "terminal_id": terminal_id,
            "mode": mode,
            "cols": cols,
            "rows": rows,
        }

    def pop(self, token):
        if not isinstance(token, str) or not token:
            return None
        now = time.monotonic()
        with self._lock:
            self._prune_locked(now)
            entry = self._items.pop(token, None)
        if not entry or entry["expires"] <= now:
            return None
        return entry


def _herdr_route(machine, is_session):
    if is_session:
        return ["--session", str(machine)]
    if machine:
        return ["--machine", str(machine)]
    return []


def _spawn_session(herdr_bin, route, subcmd, terminal_id, cols, rows):
    cmd = [
        herdr_bin,
        *route,
        "terminal",
        "session",
        subcmd,
        terminal_id,
        "--cols",
        str(cols),
        "--rows",
        str(rows),
    ]
    return subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE if subcmd == "control" else subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        bufsize=0,
    )


def _read_first_line(proc, timeout_s=6.0):
    if proc.stdout is None:
        return None
    fd = proc.stdout.fileno()
    buf = bytearray()
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        wait = max(0.05, deadline - time.monotonic())
        ready, _, _ = select.select([fd], [], [], wait)
        if not ready:
            if proc.poll() is not None:
                break
            continue
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        nl = chunk.find(b"\n")
        if nl >= 0:
            buf.extend(chunk[:nl])
            return bytes(buf), chunk[nl + 1 :]
        buf.extend(chunk)
        if len(buf) > 4 * 1024 * 1024:
            raise RuntimeError("initial terminal frame too large")
    return (bytes(buf), b"") if buf else None


def _reap(proc):
    if proc is None:
        return
    with contextlib.suppress(OSError):
        if proc.stdin:
            proc.stdin.close()
    if proc.poll() is None:
        with contextlib.suppress(OSError):
            proc.terminate()
        try:
            proc.wait(timeout=1.5)
        except subprocess.TimeoutExpired:
            with contextlib.suppress(OSError):
                proc.kill()
            with contextlib.suppress(subprocess.TimeoutExpired, OSError):
                proc.wait(timeout=1.0)
    for stream in (proc.stdout, proc.stderr):
        if stream:
            with contextlib.suppress(OSError):
                stream.close()


def _send_shared_input(herdr_bin, route, pane_id, raw_bytes):
    text = raw_bytes.decode("utf-8", errors="strict")
    if text.startswith("\x1b[200~") and text.endswith("\x1b[201~"):
        text = text[6:-6]
    if not text:
        return
    cmd = [herdr_bin, *route, "pane", "send-text", pane_id, "--", text]
    subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)


def serve_websocket(sock, ticket, herdr_bin, is_device_valid):
    """Run an upgraded RFC 6455 terminal session until client or host closes."""
    if not WS_SLOTS.acquire(blocking=False):
        with contextlib.suppress(OSError):
            sock.sendall(ws_encode_frame(OP_CLOSE, struct.pack("!H", 1013) + b"too many terminals"))
        return

    send_lock = threading.Lock()
    stop_event = threading.Event()
    proc = None
    proc_lock = threading.Lock()

    def ws_send(opcode, payload=b""):
        frame = ws_encode_frame(opcode, payload, mask=False)
        with send_lock:
            sock.sendall(frame)

    def ws_send_json(obj):
        ws_send(OP_TEXT, json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))

    try:
        sock.settimeout(None)
        route = _herdr_route(ticket["machine"], ticket["is_session"])
        tid = ticket["terminal_id"]
        pane_id = ticket["pane_id"]
        cols = ticket["cols"]
        rows = ticket["rows"]
        wanted = ticket["mode"]

        initial_lines = []
        remainder = b""
        if wanted in ("auto", "control"):
            proc = _spawn_session(herdr_bin, route, "control", tid, cols, rows)
            first = _read_first_line(proc, timeout_s=6.0)
            access = "control"
            if first is not None:
                line, remainder = first
                try:
                    rec = json.loads(line.decode("utf-8"))
                except (ValueError, UnicodeDecodeError):
                    rec = {}
                if rec.get("type") == "terminal.closed" and wanted == "auto" and held_elsewhere(rec.get("reason", ""), tid):
                    _reap(proc)
                    proc = _spawn_session(herdr_bin, route, "observe", tid, cols, rows)
                    access = "shared"
                    remainder = b""
                else:
                    initial_lines.append(line)
            elif wanted == "auto":
                err_txt = ""
                if proc.stderr:
                    with contextlib.suppress(OSError):
                        err_txt = proc.stderr.read().decode("utf-8", "replace")
                if held_elsewhere(err_txt, tid):
                    _reap(proc)
                    proc = _spawn_session(herdr_bin, route, "observe", tid, cols, rows)
                    access = "shared"
                else:
                    ws_send_json({"type": "terminal.closed", "reason": (err_txt.strip() or "Failed to attach terminal.")[:240]})
                    ws_send(OP_CLOSE, struct.pack("!H", 1000))
                    return
        else:
            proc = _spawn_session(herdr_bin, route, "observe", tid, cols, rows)
            access = wanted  # "shared" or "observe"

        ws_send_json({
            "type": "terminal.ready",
            "access": access,
            "host": ticket["host_id"],
            "pane_id": pane_id,
            "terminal_id": tid,
            "cols": cols,
            "rows": rows,
        })
        for line in initial_lines:
            ws_send(OP_TEXT, line)

        def pump_stdout():
            try:
                buf = bytearray(remainder)
                fd = proc.stdout.fileno()
                while not stop_event.is_set():
                    while True:
                        nl = buf.find(b"\n")
                        if nl < 0:
                            break
                        line = bytes(buf[:nl]).strip()
                        del buf[: nl + 1]
                        if line:
                            ws_send(OP_TEXT, line)
                    ready, _, _ = select.select([fd], [], [], 0.25)
                    if not ready:
                        if proc.poll() is not None:
                            break
                        continue
                    chunk = os.read(fd, 65536)
                    if not chunk:
                        break
                    buf.extend(chunk)
                    if len(buf) > 16 * 1024 * 1024:
                        raise RuntimeError("terminal frame too large")
                if buf.strip():
                    ws_send(OP_TEXT, bytes(buf).strip())
            except OSError:
                pass
            finally:
                if not stop_event.is_set():
                    stop_event.set()
                    with contextlib.suppress(OSError):
                        ws_send_json({"type": "terminal.closed", "reason": "The host released the terminal."})
                        ws_send(OP_CLOSE, struct.pack("!H", 1000))
                    with contextlib.suppress(OSError):
                        sock.shutdown(socket.SHUT_RD)

        reader = threading.Thread(target=pump_stdout, daemon=True)
        reader.start()

        sock.settimeout(25.0)
        while not stop_event.is_set():
            if not is_device_valid(ticket["device"]):
                ws_send_json({"type": "terminal.closed", "reason": "Device authorization revoked."})
                ws_send(OP_CLOSE, struct.pack("!H", 1008))
                break
            try:
                opcode, payload = ws_recv_message(sock, require_mask=True)
            except socket.timeout:
                with contextlib.suppress(OSError):
                    ws_send(OP_PING, b"nixr")
                continue
            except EOFError:
                break
            except WSProtocolError as e:
                with contextlib.suppress(OSError):
                    ws_send(OP_CLOSE, struct.pack("!H", e.code) + e.message.encode("utf-8")[:120])
                break

            if opcode == OP_CLOSE:
                with contextlib.suppress(OSError):
                    ws_send(OP_CLOSE, struct.pack("!H", 1000))
                break
            if opcode == OP_PING:
                ws_send(OP_PONG, payload)
                continue
            if opcode == OP_PONG:
                continue
            if opcode != OP_TEXT:
                continue

            try:
                packet = json.loads(payload.decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                continue
            if not isinstance(packet, dict):
                continue
            kind = packet.get("type")

            if kind == "terminal.release":
                if access == "control":
                    with proc_lock:
                        if proc and proc.stdin:
                            with contextlib.suppress(OSError):
                                proc.stdin.write(b'{"type":"terminal.release"}\n')
                                proc.stdin.flush()
                with contextlib.suppress(OSError):
                    ws_send(OP_CLOSE, struct.pack("!H", 1000))
                break
            elif kind == "terminal.input":
                b64 = packet.get("bytes")
                if not isinstance(b64, str) or len(b64) > WS_MAX_PAYLOAD:
                    continue
                try:
                    raw = base64.b64decode(b64, validate=True)
                except ValueError:
                    continue
                if access == "control":
                    out = (json.dumps({"type": "terminal.input", "bytes": b64}, separators=(",", ":")) + "\n").encode("utf-8")
                    with proc_lock:
                        if proc and proc.stdin:
                            proc.stdin.write(out)
                            proc.stdin.flush()
                elif access == "shared":
                    with contextlib.suppress(Exception):
                        _send_shared_input(herdr_bin, route, pane_id, raw)
            elif kind == "terminal.resize" and access == "control":
                try:
                    c = max(2, min(400, int(packet.get("cols", 0))))
                    r = max(2, min(200, int(packet.get("rows", 0))))
                except (TypeError, ValueError):
                    continue
                out = (json.dumps({"type": "terminal.resize", "cols": c, "rows": r}, separators=(",", ":")) + "\n").encode("utf-8")
                with proc_lock:
                    if proc and proc.stdin:
                        proc.stdin.write(out)
                        proc.stdin.flush()
            elif kind == "terminal.scroll" and access == "control":
                direction = packet.get("direction")
                try:
                    lines = max(1, min(100, int(packet.get("lines", 1))))
                    col = max(0, int(packet.get("column", 0)))
                    row = max(0, int(packet.get("row", 0)))
                    mods = int(packet.get("modifiers", 0))
                except (TypeError, ValueError):
                    continue
                if direction not in ("up", "down"):
                    continue
                out = (json.dumps({
                    "type": "terminal.scroll",
                    "direction": direction,
                    "lines": lines,
                    "column": col,
                    "row": row,
                    "modifiers": mods,
                }, separators=(",", ":")) + "\n").encode("utf-8")
                with proc_lock:
                    if proc and proc.stdin:
                        proc.stdin.write(out)
                        proc.stdin.flush()
            elif kind == "terminal.mouse" and access == "control":
                out = (json.dumps(packet, separators=(",", ":")) + "\n").encode("utf-8")
                with proc_lock:
                    if proc and proc.stdin:
                        proc.stdin.write(out)
                        proc.stdin.flush()
            elif kind == "nixr.viewport":
                continue

        stop_event.set()
        reader.join(timeout=1.5)
    except OSError:
        pass
    finally:
        stop_event.set()
        with proc_lock:
            _reap(proc)
            proc = None
        WS_SLOTS.release()
