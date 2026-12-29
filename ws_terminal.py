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
import zlib

TERMINAL_RE = re.compile(r"^term_[A-Za-z0-9_-]{1,123}$")
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
WS_MAX_PAYLOAD = 1024 * 1024
WS_MAX_PENDING_TICKETS = 64
WS_SLOTS = threading.BoundedSemaphore(12)

DEFAULT_COALESCE_MS = 40
MAX_COALESCE_MS = 500
COALESCE_MAX_BYTES = 32 * 1024

WS_RSV1 = 0x40
WS_RSV2 = 0x20
WS_RSV3 = 0x10
DEFLATE_TAIL = b"\x00\x00\xff\xff"
DEFLATE_MIN_BYTES = 64
WS_DEFLATE_HEADER = "permessage-deflate; server_no_context_takeover; client_no_context_takeover"

OP_CONT = 0x0
OP_TEXT = 0x1
OP_BINARY = 0x2
OP_CLOSE = 0x8
OP_PING = 0x9
OP_PONG = 0xA


def clamp_coalesce_ms(value, default=DEFAULT_COALESCE_MS):
    if value is None:
        return default
    if isinstance(value, bool):
        raise ValueError("coalesce_ms must be a number")
    try:
        n = int(value)
    except (TypeError, ValueError, OverflowError) as e:
        raise ValueError("coalesce_ms must be a number") from e
    return max(0, min(MAX_COALESCE_MS, n))


def ws_negotiate_extensions(header_value):
    """Negotiate RFC 7692 permessage-deflate from Sec-WebSocket-Extensions header.
    Returns (enabled, response_header_value_or_None).
    """
    if not isinstance(header_value, str) or not header_value.strip():
        return False, None
    for raw_offer in header_value.split(","):
        parts = [p.strip() for p in raw_offer.split(";") if p.strip()]
        if not parts or parts[0] != "permessage-deflate":
            continue
        seen = set()
        valid = True
        for param in parts[1:]:
            if "=" in param:
                k, v = param.split("=", 1)
                k = k.strip()
                v = v.strip().strip('"')
            else:
                k, v = param.strip(), None
            if not k or k in seen:
                valid = False
                break
            seen.add(k)
            if k in ("server_no_context_takeover", "client_no_context_takeover"):
                if v is not None:
                    valid = False
                    break
            elif k == "client_max_window_bits":
                if v is not None and (not v.isdigit() or not (8 <= int(v) <= 15)):
                    valid = False
                    break
            elif k == "server_max_window_bits":
                if v is None or not v.isdigit() or int(v) != 15:
                    valid = False
                    break
            else:
                valid = False
                break
        if valid:
            return True, WS_DEFLATE_HEADER
    return False, None


def ws_compress_payload(data):
    comp = zlib.compressobj(zlib.Z_DEFAULT_COMPRESSION, zlib.DEFLATED, -zlib.MAX_WBITS)
    out = comp.compress(data) + comp.flush(zlib.Z_SYNC_FLUSH)
    if out.endswith(DEFLATE_TAIL):
        out = out[:-4]
    return out


def ws_decompress_payload(data, max_bytes=WS_MAX_PAYLOAD):
    decomp = zlib.decompressobj(-zlib.MAX_WBITS)
    try:
        out = decomp.decompress(data + DEFLATE_TAIL, max_bytes + 1)
        if decomp.unconsumed_tail or len(out) > max_bytes:
            raise WSProtocolError(1009, "decompressed message too large")
        tail = decomp.flush()
        if len(out) + len(tail) > max_bytes:
            raise WSProtocolError(1009, "decompressed message too large")
        return out + tail
    except zlib.error as e:
        raise WSProtocolError(1007, f"invalid compressed payload: {e}") from e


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


def ws_encode_frame(opcode, payload=b"", mask=False, compress=False, compress_min_bytes=DEFLATE_MIN_BYTES):
    if isinstance(payload, str):
        payload = payload.encode("utf-8")
    rsv1 = 0x00
    if compress and opcode in (OP_TEXT, OP_BINARY) and len(payload) >= compress_min_bytes:
        payload = ws_compress_payload(payload)
        rsv1 = WS_RSV1
    n = len(payload)
    header = bytearray([0x80 | rsv1 | (opcode & 0x0F)])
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


def ws_recv_message(sock, require_mask=True, max_bytes=WS_MAX_PAYLOAD, allow_deflate=False):
    """Read one logical WebSocket message, handling fragmentation and optional RFC 7692 deflate.
    Returns (opcode, payload_bytes). Control frames (ping/pong/close) return immediately.
    """
    frag_opcode = None
    frag_compressed = False
    frag_chunks = []
    frag_total = 0

    while True:
        b1, b2 = _recv_exact(sock, 2)
        fin = bool(b1 & 0x80)
        rsv1 = bool(b1 & WS_RSV1)
        rsv23 = bool(b1 & (WS_RSV2 | WS_RSV3))
        opcode = b1 & 0x0F
        masked = bool(b2 & 0x80)
        length = b2 & 0x7F

        is_control = opcode >= 0x8
        if rsv23:
            raise WSProtocolError(1002, "non-zero reserved bits")
        if rsv1:
            if not allow_deflate:
                raise WSProtocolError(1002, "non-zero reserved bits")
            if is_control:
                raise WSProtocolError(1002, "RSV1 set on control frame")
            if opcode == OP_CONT:
                raise WSProtocolError(1002, "RSV1 set on continuation frame")
        if require_mask and not masked:
            raise WSProtocolError(1002, "client frames must be masked")

        if length == 126:
            length = struct.unpack("!H", _recv_exact(sock, 2))[0]
        elif length == 127:
            length = struct.unpack("!Q", _recv_exact(sock, 8))[0]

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
                assembled = b"".join(frag_chunks)
                if frag_compressed:
                    assembled = ws_decompress_payload(assembled, max_bytes=max_bytes)
                return frag_opcode, assembled
        elif opcode in (OP_TEXT, OP_BINARY):
            if frag_opcode is not None:
                raise WSProtocolError(1002, "interleaved data frame")
            if fin:
                if rsv1:
                    payload = ws_decompress_payload(payload, max_bytes=max_bytes)
                return opcode, payload
            frag_opcode = opcode
            frag_compressed = rsv1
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

    def issue(self, *, device, host_id, machine, is_session, pane_id, terminal_id, mode, cols, rows, coalesce_ms=DEFAULT_COALESCE_MS):
        if not TERMINAL_RE.match(terminal_id):
            raise ValueError("invalid terminal_id")
        if mode not in ("auto", "control", "shared", "observe"):
            raise ValueError("invalid mode")
        cols = max(2, min(400, int(cols)))
        rows = max(2, min(200, int(rows)))
        coalesce_ms = clamp_coalesce_ms(coalesce_ms)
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
            "coalesce_ms": coalesce_ms,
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
            "coalesce_ms": coalesce_ms,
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


def serve_websocket(sock, ticket, herdr_bin, is_device_valid, deflate=False):
    """Run an upgraded RFC 6455 terminal session until client or host closes."""
    if not WS_SLOTS.acquire(blocking=False):
        with contextlib.suppress(OSError):
            sock.sendall(ws_encode_frame(OP_CLOSE, struct.pack("!H", 1013) + b"too many terminals"))
        return

    send_lock = threading.Lock()
    stop_event = threading.Event()
    proc = None
    proc_lock = threading.Lock()
    reader = None

    coalesce_lock = threading.Lock()
    coalesce_ms_box = [clamp_coalesce_ms(ticket.get("coalesce_ms"), DEFAULT_COALESCE_MS)]
    flush_requested = [False]
    echo_deadline = [0.0]
    wake_r, wake_w = os.pipe()
    os.set_blocking(wake_r, False)
    os.set_blocking(wake_w, False)

    def signal_pump(flush=False, echo_window_s=0.0):
        with coalesce_lock:
            if flush:
                flush_requested[0] = True
            if echo_window_s > 0.0:
                echo_deadline[0] = max(echo_deadline[0], time.monotonic() + echo_window_s)
        with contextlib.suppress(OSError):
            os.write(wake_w, b"1")

    def ws_send(opcode, payload=b""):
        frame = ws_encode_frame(opcode, payload, mask=False, compress=deflate)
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
            pending_raw = bytearray()
            pending_meta = None
            pending_first_line = None
            pending_start = 0.0

            def flush_pending():
                nonlocal pending_meta, pending_first_line, pending_start
                if pending_meta is None:
                    return
                if pending_first_line is not None:
                    out_line = pending_first_line
                else:
                    merged = dict(pending_meta)
                    merged["bytes"] = base64.b64encode(bytes(pending_raw)).decode("ascii")
                    out_line = json.dumps(merged, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
                pending_raw.clear()
                pending_meta = None
                pending_first_line = None
                pending_start = 0.0
                ws_send(OP_TEXT, out_line)

            def handle_line(line):
                nonlocal pending_meta, pending_first_line, pending_start
                with coalesce_lock:
                    cms = coalesce_ms_box[0]
                if cms <= 0:
                    flush_pending()
                    ws_send(OP_TEXT, line)
                    return False
                try:
                    pkt = json.loads(line.decode("utf-8"))
                except (ValueError, UnicodeDecodeError):
                    flush_pending()
                    ws_send(OP_TEXT, line)
                    return False
                if not isinstance(pkt, dict) or pkt.get("type") != "terminal.frame" or not isinstance(pkt.get("bytes"), str):
                    flush_pending()
                    ws_send(OP_TEXT, line)
                    return False
                try:
                    raw = base64.b64decode(pkt["bytes"], validate=True)
                except ValueError:
                    flush_pending()
                    ws_send(OP_TEXT, line)
                    return False

                if pending_meta is not None and (
                    pending_meta.get("encoding") != pkt.get("encoding")
                    or pending_meta.get("width") != pkt.get("width")
                    or pending_meta.get("height") != pkt.get("height")
                ):
                    flush_pending()

                if pending_meta is None:
                    pending_meta = dict(pkt)
                    pending_first_line = line
                    pending_raw.extend(raw)
                    pending_start = time.monotonic()
                else:
                    pending_meta.update(pkt)
                    pending_first_line = None
                    pending_raw.extend(raw)

                if len(pending_raw) >= COALESCE_MAX_BYTES:
                    flush_pending()
                return True

            try:
                buf = bytearray(remainder)
                fd = proc.stdout.fileno()
                while not stop_event.is_set():
                    got_new_frame = False
                    while True:
                        nl = buf.find(b"\n")
                        if nl < 0:
                            break
                        line = bytes(buf[:nl]).strip()
                        del buf[: nl + 1]
                        if line and handle_line(line):
                            got_new_frame = True

                    now = time.monotonic()
                    with coalesce_lock:
                        cms = coalesce_ms_box[0]
                        do_flush = flush_requested[0]
                        flush_requested[0] = False
                        in_echo = echo_deadline[0] > now
                        if got_new_frame and in_echo:
                            echo_deadline[0] = 0.0

                    if pending_meta is not None:
                        if do_flush or (got_new_frame and in_echo) or cms <= 0:
                            flush_pending()
                        elif (now - pending_start) >= (cms / 1000.0):
                            flush_pending()

                    if pending_meta is not None:
                        with coalesce_lock:
                            win = coalesce_ms_box[0] / 1000.0
                        wait = max(0.0, (pending_start + win) - time.monotonic())
                    else:
                        wait = 0.25

                    ready, _, _ = select.select([fd, wake_r], [], [], wait)
                    if wake_r in ready:
                        with contextlib.suppress(OSError):
                            while os.read(wake_r, 4096):
                                pass
                    if fd in ready:
                        chunk = os.read(fd, 65536)
                        if not chunk:
                            break
                        buf.extend(chunk)
                        if len(buf) > 16 * 1024 * 1024:
                            raise RuntimeError("terminal frame too large")
                    elif not ready:
                        if pending_meta is not None:
                            flush_pending()
                        elif proc.poll() is not None:
                            break

                if buf.strip():
                    handle_line(bytes(buf).strip())
                flush_pending()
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
                opcode, payload = ws_recv_message(sock, require_mask=True, allow_deflate=deflate)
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
                    signal_pump(flush=True, echo_window_s=0.15)
                elif access == "shared":
                    with contextlib.suppress(Exception):
                        _send_shared_input(herdr_bin, route, pane_id, raw)
                    signal_pump(flush=True, echo_window_s=0.15)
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
                if "coalesce_ms" in packet and packet["coalesce_ms"] is not None:
                    try:
                        new_ms = clamp_coalesce_ms(packet["coalesce_ms"])
                    except (TypeError, ValueError):
                        continue
                    with coalesce_lock:
                        coalesce_ms_box[0] = new_ms
                    signal_pump(flush=(new_ms == 0))
                continue

        stop_event.set()
        signal_pump()
        reader.join(timeout=1.5)
    except OSError:
        pass
    finally:
        stop_event.set()
        signal_pump()
        if reader is not None:
            reader.join(timeout=1.5)
        with proc_lock:
            _reap(proc)
            proc = None
        for fd_close in (wake_r, wake_w):
            with contextlib.suppress(OSError):
                os.close(fd_close)
        WS_SLOTS.release()
