"""Shepr's own subscription meter (usage.py): Google, Codex, Grok, and Kimi parsed and probed against stand-ins,
never the network or real credentials. Pure Python. Run: python3 tests/usage_test.py"""
import http.server, json, os, shutil, ssl, stat, subprocess, sys, tempfile, threading
from unittest.mock import patch

here = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(here, ".."))
import usage

ok = True
def check(name, cond):
    global ok
    print(("PASS " if cond else "FAIL ") + name); ok = ok and bool(cond)

NOW = usage.iso_ms("2026-10-10T12:00:00Z")
SECRET = "sk-test-SECRET-TOKEN-DO-NOT-LEAK"
H = 3600_000

def tmp():
    return tempfile.mkdtemp()

KIMI = {"limits": [{"window": {"duration": 300, "timeUnit": "TIME_UNIT_MINUTE"}, "detail": {"limit": "100", "used": "8", "resetTime": "2026-10-10T13:43:48Z"}}],
        "usages": {"limit_5h": {"used_ratio": 0.5, "reset_time": "2026-10-10T13:43:48Z"}, "limit_month_total": {"used_ratio": 0.1042, "reset_time": "2026-10-19T00:00:00Z"}, "limit_month_code": {"used_ratio": 0.1042, "reset_time": "2026-10-19T00:00:00Z"}}}

class Fake:
    """An http_get stand-in that records every call and can be told what to answer."""
    def __init__(self, status=200, payload=None, headers=None, boom=False, routes=None):
        self.calls, self.status, self.payload, self.headers, self.boom = [], status, KIMI if payload is None else payload, headers or {}, boom
        self.routes = routes or {}
    def __call__(self, url, headers, timeout):
        self.calls.append((url, dict(headers)))
        if self.boom:
            raise OSError("no route to host")
        payload = next((p for k, p in self.routes.items() if k in url), self.payload)
        return self.status, json.dumps(payload).encode(), self.headers

# ---- HTTPS security: never follows redirects, refuses plain http
if shutil.which("openssl"):
    cd = tmp(); seen = []
    subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
                    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", cd + "/k.pem", "-out", cd + "/c.pem"],
                   check=True, capture_output=True)
    class Hop(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def do_GET(self):
            seen.append((self.server.server_port, self.path, self.headers.get("Authorization")))
            if self.path == "/first":
                self.send_response(302); self.send_header("Location", "https://127.0.0.1:%d/second" % srv2.server_port)
            else:
                self.send_response(200)
            self.send_header("Content-Length", "0"); self.end_headers()
    sctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); sctx.load_cert_chain(cd + "/c.pem", cd + "/k.pem")
    srv1, srv2 = (http.server.ThreadingHTTPServer(("127.0.0.1", 0), Hop) for _ in range(2))
    for s_ in (srv1, srv2):
        s_.socket = sctx.wrap_socket(s_.socket, server_side=True); threading.Thread(target=s_.serve_forever, daemon=True).start()
    old_ca = os.environ.get("SSL_CERT_FILE"); os.environ["SSL_CERT_FILE"] = cd + "/c.pem"
    try:
        st_, _, _ = usage.https_get("https://127.0.0.1:%d/first" % srv1.server_port, {"Authorization": "Bearer " + SECRET}, 5)
    finally:
        os.environ.pop("SSL_CERT_FILE") if old_ca is None else os.environ.__setitem__("SSL_CERT_FILE", old_ca)
        srv1.shutdown(); srv2.shutdown()
    check("https_get: token never follows a redirect (302 comes back, second server sees nothing)",
          st_ == 302 and [p_ for p_, _, _ in seen] == [srv1.server_port] and seen[0][2] == "Bearer " + SECRET)
else:
    print("SKIP https_get: redirect check needs openssl")
try:
    usage.https_get("http://api.kimi.com/coding/v1/usages", {}, 1); check("https_get refuses plain http", False)
except ValueError:
    check("https_get refuses plain http", True)

# ---- Codex: read from its own session files
def codex_home(lines_by_file):
    h = tmp()
    for rel, (lines, mtime) in lines_by_file.items():
        p = os.path.join(h, "sessions", *rel.split("/")); os.makedirs(os.path.dirname(p), exist_ok=True)
        open(p, "w").write("\n".join(json.dumps(x) if not isinstance(x, str) else x for x in lines) + "\n"); os.utime(p, (mtime, mtime))
    return h
def tc(ts, used, resets_s, mins=10080, limit_id="codex", plan="pro", primary=True):
    w = {"used_percent": used, "window_minutes": mins, "resets_at": resets_s}
    return {"timestamp": ts, "type": "event_msg", "payload": {"type": "token_count", "info": None, "rate_limits": {"limit_id": limit_id, "primary": w if primary else None, "secondary": None, "plan_type": plan}}}
RESET = usage.iso_ms("2026-10-14T03:29:30Z") // 1000
h = codex_home({"2026/10/10/rollout-a.jsonl": ([tc("2026-10-10T08:00:00.000Z", 10.0, RESET), tc("2026-10-10T10:35:47.282Z", 17.0, RESET), "not json at all"], 2000),
                "2026/10/09/rollout-old.jsonl": ([tc("2026-10-09T08:00:00.000Z", 50.0, RESET)], 1000)})
r = usage.read_codex(h, NOW)
check("codex: the newest rate_limits event wins (17%), the plan and a 7-day window come from it, resets are exact", len(r["limits"]) == 1 and abs(r["limits"][0]["used"] - 0.17) < 1e-9 and r["limits"][0]["window_ms"] == 168 * H and r["limits"][0]["resets_ms"] == RESET * 1000 and r["tier"] == "pro")
check("codex: it was measured when the event was written, not now", r["measured_ms"] == usage.iso_ms("2026-10-10T10:35:47.282Z"))
h = codex_home({"2026/10/10/rollout-new.jsonl": ([tc("2026-10-10T09:00:00.000Z", 5.0, RESET)], 3000), "2026/10/10/rollout-long.jsonl": ([tc("2026-10-10T11:50:00.000Z", 18.0, RESET)], 2000)})
check("codex: a long-running session whose latest event is newer beats a newer-named file with an older event", abs(usage.read_codex(h, NOW)["limits"][0]["used"] - 0.18) < 1e-9)
h = codex_home({"2026/10/10/rollout-a.jsonl": ([tc("2026-10-10T10:00:00.000Z", 99.0, RESET, limit_id="codex_other"), tc("2026-10-10T09:00:00.000Z", 12.0, RESET)], 2000)})
check("codex: limits for another limit id are ignored", abs(usage.read_codex(h, NOW)["limits"][0]["used"] - 0.12) < 1e-9)
h = codex_home({"2026/10/10/rollout-a.jsonl": ([tc("2026-10-10T10:00:00.000Z", 40.0, usage.iso_ms("2026-10-10T11:00:00Z") // 1000)], 2000)})
r = usage.read_codex(h, NOW)
check("codex: a window that has already reset is never shown as current: no row, and it says it updates when Codex next runs", r["limits"] == [] and "reset" in r["status"] and "next time Codex runs" in r["help"])
r = usage.read_codex(codex_home({"2026/10/10/rollout-a.jsonl": (["{}"], 1)}), NOW)
check("codex: sessions but no limits recorded yet says so", r["limits"] == [] and "No Codex usage" in r["status"])
check("codex: not installed means not shown", usage.read_codex(os.path.join(tmp(), "nope"), NOW) is None)
pad = {"timestamp": "2026-10-10T09:00:00Z", "type": "x", "payload": {"pad": "y" * 900}}
big = codex_home({"2026/10/10/rollout-a.jsonl": ([pad] * 1500 + [tc("2026-10-10T10:00:00.000Z", 21.0, RESET)], 2000)})
r = usage.read_codex(big, NOW)
check("codex: a session file of over a megabyte is read from its end (400 KB), and the newest event there is found", len(r["limits"]) == 1 and abs(r["limits"][0]["used"] - 0.21) < 1e-9)
early = codex_home({"2026/10/10/rollout-a.jsonl": ([tc("2026-10-10T10:00:00.000Z", 21.0, RESET)] + [pad] * 1500, 2000)})
r = usage.read_codex(early, NOW)
check("codex: an event buried far from the end of a huge file is not dug out (and nothing crashes): it says no usage is recorded yet", r["limits"] == [] and "No Codex usage" in r["status"])

# ---- Grok: its credits line
def grok_home(lines):
    h = tmp(); os.makedirs(os.path.join(h, "logs")); open(os.path.join(h, "logs", "unified.jsonl"), "w").write("\n".join(json.dumps(x) if not isinstance(x, str) else x for x in lines) + "\n"); return h
def gl(ts, pct, end="2026-10-15T03:10:03.312033+00:00", start="2026-10-08T03:10:03.312033+00:00"):
    return {"ts": ts, "msg": "billing: fetched credits config", "ctx": {"config": {"creditUsagePercent": pct, "currentPeriod": {"type": "USAGE_PERIOD_TYPE_WEEKLY", "start": start, "end": end}}, "subscriptionTier": "SuperGrok Plus"}}
r = usage.read_grok(grok_home([gl("2026-10-09T01:00:00.000Z", 1.0), {"ts": "x", "msg": "other"}, gl("2026-10-10T04:21:58.499Z", 2.0), "garbage"]), NOW)
check("grok: the newest credits line wins; 2.0 is 2%; the window is exactly the billing period (7 days)", len(r["limits"]) == 1 and abs(r["limits"][0]["used"] - 0.02) < 1e-9 and r["limits"][0]["window_ms"] == 168 * H and r["tier"] == "SuperGrok Plus")
check("grok: it is a snapshot from when Grok started", r["measured_ms"] == usage.iso_ms("2026-10-10T04:21:58.499Z"))
r = usage.read_grok(grok_home([gl("2026-10-01T04:00:00.000Z", 9.0, end="2026-10-08T03:00:00Z", start="2026-10-01T03:00:00Z")]), NOW)
check("grok: a window that has ended is not shown as current", r["limits"] == [] and "reset" in r["status"])
check("grok: a log with no credits line says so", "No Grok billing" in usage.read_grok(grok_home(["x"]), NOW)["status"])
check("grok: not installed means not shown", usage.read_grok(os.path.join(tmp(), "nope"), NOW) is None)

# ---- Kimi: only with a key, one named line out of ~/.env, https only
home = tmp(); open(os.path.join(home, ".env"), "w").write('OTHER_SECRET=do-not-read\nexport KIMI_API_KEY="kimi-key-1"\nANOTHER=also-not\n')
f = Fake(payload=KIMI)
r = usage.read_kimi(NOW, f, {}, home)
check("kimi: the key comes from the one named line in ~/.env, is sent only to Kimi, and nothing else in that file is read or sent", len(f.calls) == 1 and f.calls[0][0] == "https://api.kimi.com/coding/v1/usages" and f.calls[0][1]["Authorization"] == "Bearer kimi-key-1" and "do-not-read" not in json.dumps(f.calls))
home = tmp(); open(os.path.join(home, ".env"), "w").write('OTHER_SECRET=do-not-read\nexport KIMI_API_KEY="kimi-key-1" # OTHER=secret\nANOTHER=also-not\n')
f = Fake(payload=KIMI)
usage.read_kimi(NOW, f, {}, home)
check("kimi: a shell comment on the key's line is not part of the token sent to Kimi", f.calls[0][1]["Authorization"] == "Bearer kimi-key-1" and "OTHER" not in f.calls[0][1]["Authorization"] and "secret" not in json.dumps(f.calls) and "do-not-read" not in json.dumps(f.calls))
home = tmp(); open(os.path.join(home, ".env"), "w").write('KIMI_API_KEY=kimi-key-1 # comment\n')
f = Fake(payload=KIMI)
usage.read_kimi(NOW, f, {}, home)
check("kimi: an unquoted key with a trailing comment sends only the key", f.calls[0][1]["Authorization"] == "Bearer kimi-key-1" and "#" not in f.calls[0][1]["Authorization"])
home = tmp(); open(os.path.join(home, ".env"), "w").write('export KIMI_API_KEY="kimi#key"\n')
f = Fake(payload=KIMI)
usage.read_kimi(NOW, f, {}, home)
check("kimi: a hash inside the quotes stays in the key", f.calls[0][1]["Authorization"] == "Bearer kimi#key")
labels = {l["label"]: l for l in r["limits"]}
check("kimi: the request window that cuts you off wins the 5-hour row (8%), its duplicate credit ratio is dropped, the month follows", abs(labels["Session (5-hour)"]["used"] - 0.08) < 1e-9 and "Monthly (total)" in labels and sum(1 for l in r["limits"] if l["label"].startswith("Session")) == 1)
check("kimi: the month is a real calendar month long (October reset on the 19th: back to September 19th is 30 days)", labels["Monthly (total)"]["window_ms"] == 30 * 86400_000)
def _kimi_row(minutes):
    raw = {"limits": [{"window": {"duration": minutes, "timeUnit": "TIME_UNIT_MINUTE"}, "detail": {"limit": "100", "used": "8", "resetTime": "2026-10-10T13:43:48Z"}}]}
    return usage.parse_kimi_usages(raw)[0]
check("kimi: a 30 and a 90 minute window are 30 and 90 minutes long, not the 5-hour fallback every session label gets",
      _kimi_row(30)["window_ms"] == 30 * 60_000 and _kimi_row(90)["window_ms"] == 90 * 60_000)
check("kimi: 300 minutes is still the 5-hour window", _kimi_row(300)["label"] == "Session (5-hour)" and _kimi_row(300)["window_ms"] == 5 * H)
check("kimi: no key means not shown, and no request", usage.read_kimi(NOW, Fake(), {}, tmp()) is None)
f = Fake(); r = usage.read_kimi(NOW, f, {"KIMI_API_KEY": "k", "KIMI_BASE_URL": "http://insecure.example"}, tmp())
check("kimi: a plain-http base URL is refused so the key is never sent in the clear", f.calls == [] and "https" in r["help"])
check("kimi: a bad key is reported with the status", "401" in usage.read_kimi(NOW, Fake(status=401), {"KIMI_API_KEY": "k"}, tmp())["help"])

# ---- Google (Antigravity Gemini quotas)
google = {"status": "SUCCESS", "command": {"data": {"groups": [{"buckets": [
    {"id": "gemini-weekly", "remaining_fraction": 0.75, "reset_time": "2026-10-15T06:00:00Z"},
    {"id": "gemini-5h", "remaining_fraction": 0.9, "reset_time": "2026-10-10T16:00:00Z"},
    {"id": "3p-weekly", "remaining_fraction": 0.1},
    {"id": "gemini-5h", "remaining_fraction": False},
    {"id": "gemini-weekly", "remaining_fraction": -1},
    {"id": "gemini-5h", "remaining_fraction": 1, "disabled": True}]}]}}}
limits = usage.parse_google_usage(google)
check("google: only Gemini, weekly and five-hour remaining converted to used",
      [(round(x["used"], 2), x["window_ms"]) for x in limits] == [(0.25, 168 * H), (0.10, 5 * H)])
check("google: real resets preserved", [x["resets_ms"] for x in limits] == [usage.iso_ms("2026-10-15T06:00:00Z"), usage.iso_ms("2026-10-10T16:00:00Z")])
check("google: error or malformed response never becomes an unused plan",
      all(not usage.parse_google_usage(x) for x in [None, {}, dict(google, status="ERROR"), {"status": "SUCCESS", "command": None}]))
with patch.object(usage.shutil, "which", return_value="/opt/agy"), patch.object(usage.subprocess, "run") as run:
    run.return_value.stdout = json.dumps(dict(google, response=SECRET)).encode()
    account = usage.read_google(tmp(), NOW)
    check("google: only quota data returned", account["limits"] == limits and SECRET not in json.dumps(account))
    run.side_effect = usage.subprocess.TimeoutExpired("agy", 12)
    check("google: timeout is a no-data reading", usage.read_google(tmp(), NOW)["error"])

# ---- the meter: probing, sample history, tracked providers, gift reset, restart
def make_google_payload(used_frac, reset_iso="2026-10-15T06:00:00Z"):
    return {"status": "SUCCESS", "command": {"data": {"groups": [{"buckets": [
        {"id": "gemini-weekly", "remaining_fraction": max(0.0, 1.0 - used_frac), "reset_time": reset_iso},
        {"id": "gemini-5h", "remaining_fraction": 0.9, "reset_time": "2026-10-10T16:00:00Z"},
    ]}]}}}

def meter(clock, http=None, **kw):
    d = kw.pop("state", None) or tmp()
    return usage.Meter(d, codex_home=kw.pop("codex", None) or os.path.join(tmp(), "none"),
                       grok_home=kw.pop("grok", None) or os.path.join(tmp(), "none"),
                       env=kw.pop("env", {}), http_get=http or Fake(),
                       clock=lambda: clock[0] / 1000.0, home=tmp()), d

with patch.object(usage.shutil, "which", return_value="/opt/agy"), patch.object(usage.subprocess, "run") as run_g:
    run_g.return_value.stdout = json.dumps(google).encode()
    clock = [NOW]
    h = codex_home({"2026/10/10/rollout-a.jsonl": ([tc("2026-10-10T10:35:47.282Z", 17.0, RESET)], 2000)})
    gh = grok_home([gl("2026-10-10T04:21:58.499Z", 2.0)])
    f = Fake(routes={"kimi": KIMI})
    m, sd = meter(clock, f, codex=h, grok=gh, env={"KIMI_API_KEY": "kimi-key-1"})
    check("tracked: default tracked providers are google, codex, grok", m.tracked == ["google", "codex", "grok"])
    m.set_tracked(["google", "codex", "grok", "kimi"])
    v0 = m.view()
    check("meter: before first reading it says measuring and makes no network request", v0["available"] is False and v0["measuring"] is True and f.calls == [])
    m.refresh(); v = m.view()
    check("meter: Google, Codex, Grok, Kimi in provider order", [a["id"] for a in v["agents"]] == ["google", "codex", "grok", "kimi"])
    a = {x["id"]: x for x in v["agents"]}
    check("meter: Google and Kimi are live; Codex and Grok are snapshots", a["google"]["live"] and a["kimi"]["live"] and not a["codex"]["live"] and not a["grok"]["live"])
    check("meter: Kimi's duplicated month meter is shown once", sorted(r["label"] for r in a["kimi"]["rows"]) == ["Monthly (total)", "Session (5-hour)"])
    check("meter: no secret appears anywhere in the view", SECRET not in json.dumps(v) and "kimi-key-1" not in json.dumps(v))
    sp = os.path.join(sd, "usage-samples.jsonl")
    check("meter: sample history is private (0600) and holds no secret", os.path.exists(sp) and stat.S_IMODE(os.stat(sp).st_mode) == 0o600 and SECRET not in open(sp).read())
    n = len(f.calls); m.refresh()
    check("meter: asking again inside interval makes no new requests", len(f.calls) == n)
    clock[0] += 6 * 60_000; m.refresh()
    check("meter: after interval it probes again", len(f.calls) > n)
    check("meter: network calls only go to Kimi (local providers do not hit network)", all("kimi" in c[0] for c in f.calls))

    # history, rate, projection, restart
    clock = [NOW]; m, sd = meter(clock, Fake())
    for used in (0.10, 0.11, 0.12, 0.13):
        run_g.return_value.stdout = json.dumps(make_google_payload(used)).encode()
        m.refresh(force=True); clock[0] += 10 * 60_000
    clock[0] -= 10 * 60_000
    row = {r["label"]: r for r in m.view()["agents"][0]["rows"]}["Weekly (7-day)"]
    check("history: samples draw burn-down oldest first ending at current figure", len(row["series"]) >= 4 and row["series"] == sorted(row["series"]) and abs(row["series"][-1][1] - 0.13) < 1e-6)
    check("history: rising figure projects above current usage", row["projected"] > 0.13)
    m2, _ = meter(clock, Fake(), state=sd)
    check("history: survives restart from usage-samples.jsonl", len(m2.samples.get("google|Weekly (7-day)", [])) >= 4)

    # gift reset
    clock = [NOW]; m, sd = meter(clock, Fake())
    for used in (0.50, 0.52, 0.02):
        run_g.return_value.stdout = json.dumps(make_google_payload(used)).encode()
        m.refresh(force=True); clock[0] += 10 * 60_000
    row = {r["label"]: r for r in m.view()["agents"][0]["rows"]}["Weekly (7-day)"]
    check("gift reset: drop in usage with unchanged reset shortens effective window", row["gift_at"] > 0 and row["window_ms"] < 168 * H)

    # minute-boundary jitter
    clk_j = [NOW]; m_j, _ = meter(clk_j, Fake())
    for used, rts in ((0.10, "2026-10-15T05:59:59.950Z"), (0.20, "2026-10-15T05:59:59.960Z"), (0.30, "2026-10-15T06:00:00.050Z"), (0.40, "2026-10-15T06:00:00.080Z")):
        run_g.return_value.stdout = json.dumps(make_google_payload(used, rts)).encode()
        m_j.refresh(force=True); clk_j[0] += 10 * 60_000
    clk_j[0] -= 10 * 60_000
    row_j = {r["label"]: r for r in m_j.view()["agents"][0]["rows"]}["Weekly (7-day)"]
    check("minute-boundary jitter: samples across :59.9/:00.1 stay in one window with projection", len(row_j["series"]) >= 4 and row_j["projected"] > 0.4)

    # tracked provider choices & invalid id rejection
    clock = [NOW]; h2 = codex_home({"2026/10/10/rollout-a.jsonl": ([tc("2026-10-10T10:35:47.282Z", 17.0, RESET)], 2000)}); gh2 = grok_home([gl("2026-10-10T04:21:58.499Z", 2.0)])
    run_g.return_value.stdout = json.dumps(google).encode()
    f = Fake(routes={"kimi": KIMI}); m, sd = meter(clock, f, codex=h2, grok=gh2, env={"KIMI_API_KEY": "kimi-key-1"}); m.refresh(); v = m.view()
    check("tracked: untracked Kimi is never probed", not any("kimi" in str(c).lower() for c in f.calls) and m.state["kimi"]["reading"] is None)
    check("tracked: providers list matches active roster", [(p["id"], p["tracked"]) for p in v["providers"]] == [("google", True), ("codex", True), ("grok", True), ("kimi", False)])
    saved = m.set_tracked(["kimi", "google"])
    check("tracked: saved in canonical order", saved == ["google", "kimi"] and json.load(open(os.path.join(sd, "usage-tracked.json"))) == ["google", "kimi"])
    check("tracked: restart preserves saved list", usage.Meter(sd, env={}, http_get=Fake(), clock=lambda: NOW / 1000.0, home=tmp()).tracked == ["google", "kimi"])
    m.refresh(); v = m.view()
    check("tracked: newly enabled Kimi probed on next refresh", [a["id"] for a in v["agents"]] == ["google", "kimi"] and any("kimi" in str(c).lower() for c in f.calls))
    for bad in (["nope"], ["legacy"], "google", [1], None, ["google", "google;rm"]):
        try:
            m.set_tracked(bad); worse = True
        except ValueError:
            worse = False
        check("tracked: %r is refused, nothing saved" % (bad,), not worse and m.tracked == ["google", "kimi"])
    m.set_tracked([]); v = m.view()
    check("tracked: empty selection prompts Settings", v["available"] is False and v["measuring"] is False and "Choose which ones in Settings" in v["reason"])

    # SHEPR_USAGE=0 switch
    clock = [NOW]; f = Fake(); m, sd = meter(clock, f, env={"SHEPR_USAGE": "0"}); m.refresh(); v = m.view()
    check("switch: SHEPR_USAGE=0 makes no request and says switched off", f.calls == [] and v["available"] is False and "switched off" in v["reason"])

with patch.object(usage.shutil, "which", return_value=None):
    m, sd = meter([NOW], Fake()); m.refresh(); v = m.view()
    check("nothing installed: says nothing to meter instead of blank", v["available"] is False and v["measuring"] is False and "nothing to meter" in v["reason"])

# Kimi failure / rate limit / exception isolation
class Boom(Fake):
    def __call__(self, *a, **k): raise RuntimeError("provider exploded")
with patch.object(usage.shutil, "which", return_value=None):
    m, sd = meter([NOW], Boom(), env={"KIMI_API_KEY": "k"}); m.set_tracked(["kimi"]); m.refresh()
    check("a provider that raises never takes the meter down", m.view()["agents"][0]["rows"] == [] and "unavailable" in m.view()["agents"][0]["status"])

# v57 timestamp & parser regressions
check("iso_ms/month_ms: Go zero-time and huge timestamps return 0 / 30d without hanging",
      usage.iso_ms("0001-01-01T00:00:00Z") == 0 and usage.iso_ms(9e18) == 0 and usage.month_ms(-62135596800000) == 30 * 86400_000 and usage.month_ms(9e18) == 30 * 86400_000
      and usage.parse_kimi_usages({"usages": {"limit_month_total": {"used_ratio": 0.1, "reset_time": "0001-01-01T00:00:00Z"}}})[0]["window_ms"] == 30 * 86400_000)
check("_env_unquote unescapes double-quoted escapes; parse_kimi_usages tolerates non-list limits",
      usage._env_unquote('"abc\\"def\\\\g"') == 'abc"def\\g' and usage.parse_kimi_usages({"limits": 123}) == [])

# independence check
src = open(os.path.join(here, "..", "usage.py")).read()
code = "\n".join(l for l in src.split("\n") if not l.lstrip().startswith("#"))
check("independence: usage.py names no Burn Bar or Omarchy state file or path", ".local/state/omarchy" not in src and "history.json" not in src and "agents/usage" not in src and "burnbar" not in code.lower().replace("github.com/nixfred/burnbar", ""))
sys.exit(0 if ok else 1)
