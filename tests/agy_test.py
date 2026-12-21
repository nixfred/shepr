"""v56, Antigravity (herdr calls it "agy") inside herdr. Screens are real ones read from a herdr pane on 2026-11-28, with the
status line under them replaced by a neutral one. (1) agy's folder-trust dialog is seen and pressed once, like Claude Code's
(Fred's standing yes). (2) agy's own permission menu, which herdr 0.9.5 reports as done, is shown as blocked and NEVER answered
by Shepr. (3) A screen with nothing in scrollback (agy draws the trust dialog on the alternate screen) is read as drawn.
(4) Starting and resuming Antigravity: resume names the conversation by id from agy's own conversation_summaries.db.
Pure Python: no herdr, no network.   Run: python3 tests/agy_test.py"""
import importlib.util, json, os, shlex, sqlite3, sys, tempfile
here = os.path.dirname(os.path.abspath(__file__))
tmp = tempfile.mkdtemp()
os.environ["SHEPR_STATE"] = os.path.join(tmp, "state")
os.environ["CLAUDE_HOME"] = os.path.join(tmp, "claude")
os.environ["CODEX_HOME"] = os.path.join(tmp, "codex")
os.environ["SHEPR_AGY_HOME"] = os.path.join(tmp, "agy")
proj = os.path.join(tmp, "my proj")
os.makedirs(os.path.join(proj, "alpha")); os.makedirs(os.path.join(proj, "beta"))
os.environ["SHEPR_PROJECTS"] = proj
for _k in ("SHEPR_READONLY", "SHEPR_AUTOTRUST", "SHEPR_AGY_CMD", "SHEPR_NEW_CMD", "SHEPR_CLAUDE_CMD", "SHEPR_CODEX_CMD"):
    os.environ.pop(_k, None)
spec = importlib.util.spec_from_file_location("shepr_server", os.path.join(here, "..", "server.py"))
srv = importlib.util.module_from_spec(spec); spec.loader.exec_module(srv)
ok = True
def check(name, cond):
    global ok
    print(("PASS " if cond else "FAIL ") + name); ok = ok and bool(cond)
def code_of(fn):
    try: fn(); return None
    except srv.HerdrError as e: return e.code
read = lambda n: open(os.path.join(here, n)).read()
TRUST, PERM, IDLE = read("sample-agy-trust.txt"), read("sample-agy-perm.txt"), read("sample-agy-idle.txt")

# ---------------------------------------------------------------- screens
screen = {"t": TRUST}
host = {"id": "h1", "machine": "m", "kind": "local", "enabled": True}
pressed = []
real_read_tail = srv.read_tail
srv.read_tail = lambda h, pane, n, **k: screen["t"]
def fake_run(machine, args, **k):
    pressed.append(list(args)); return {}
srv.run_herdr = fake_run
srv.log_event = lambda *a, **k: None
def agent(kind="agy", status="done"):
    return {"pane_id": "w1:p1", "agent": kind, "agent_status": status, "state_change_seq": 5, "cwd": "/srv/work/newthing"}
def reset():
    srv.TRUST_CACHE.clear(); srv.TRUST_SENT.clear(); pressed.clear()

m = srv.trust_menu_in(TRUST)
check("trust: agy's dialog is read as a 2-option menu, cursor on Yes, the question named",
      m and [o["label"] for o in m["options"]] == ["Yes, I trust this folder", "No, exit"] and m["cur_idx"] == 0
      and m["question"] == "Do you trust the contents of this project?")
check("trust: the key hint and agy's status line under it are not options", m and len(m["options"]) == 2)
reset(); screen["t"] = TRUST; srv.AUTOTRUST = True; a = agent(status="idle"); mm = srv.apply_trust(host, a)
check("trust: an idle agy showing it becomes blocked, marked trust", mm and a["agent_status"] == "blocked" and a.get("_trust"))
srv.auto_trust(host, a, mm, "x")
check("trust: Shepr presses Enter on Yes (the cursor is already there), once", pressed == [["pane", "send-keys", "w1:p1", "enter"]])
srv.auto_trust(host, a, mm, "x")
check("trust: and never a second time", len(pressed) == 1)
reset(); screen["t"] = TRUST.replace("> Yes, I trust this folder\n  No, exit", "  Yes, I trust this folder\n> No, exit")
a = agent(); mm = srv.apply_trust(host, a); srv.auto_trust(host, a, mm, "x")
check("trust: with the cursor on No it arrows up to Yes, then Enter", pressed == [["pane", "send-keys", "w1:p1", "up", "enter"]])
reset(); screen["t"] = TRUST; a = agent(kind="codex")
check("trust: the same screen in a pane herdr calls codex is left alone", srv.apply_trust(host, a) is None and a["agent_status"] == "done")
reset(); screen["t"] = "\n".join(TRUST.split("\n")[:6]) + "\n" + "\n".join(f"line {i}" for i in range(14)) + "\n  ↑/↓ Navigate · enter Confirm"
a = agent(); check("trust: the wording far up in scrollback, under a later hint, is not the dialog", srv.apply_trust(host, a) is None)
reset(); screen["t"] = TRUST.replace("  ↑/↓ Navigate · enter Confirm\n", ""); a = agent()
check("trust: without agy's key hint it is not taken for the dialog", srv.apply_trust(host, a) is None)

# agy's own permission menu: blocked, never answered
reset(); screen["t"] = PERM; srv.AUTOTRUST = True; a = agent(status="done"); r = srv.apply_trust(host, a)
check("ask: a done agy showing its permission menu is shown as BLOCKED, with its question and 4 options",
      a["agent_status"] == "blocked" and a["_ask"] == {"q": "Run this command?", "n": 4, "menu": True})
check("ask: it is not a trust dialog, so nothing is returned to press and nothing is pressed", r is None and not a.get("_trust") and pressed == [])
pm = srv.parse_menu(PERM)
check("ask: the phone gets the 4 rows; the 3 yeses approve, No, cancel does not",
      pm and [o["approves"] for o in pm["options"]] == [True, True, True, False] and pm["options"][3]["label"] == "No, cancel")
check("ask: option 4 is reached with arrows, then Enter",
      pm and srv._nav(pm["cur_idx"], pm["options"][3]["idx"]) + ["enter"] == ["down", "down", "down", "enter"])
reset(); screen["t"] = PERM; a = agent(kind="claude", status="idle")
check("ask: the same screen under Claude is not read as an agy menu", srv.apply_trust(host, a) is None and a["agent_status"] == "idle")
reset(); screen["t"] = PERM; a = agent(status="working")
check("ask: a working agy's screen is not read at all", srv.apply_trust(host, a) is None and a["agent_status"] == "working")
reset(); screen["t"] = IDLE; a = agent(status="idle")
check("ask: an idle agy with an old numbered list in scrollback and no hint stays idle", srv.apply_trust(host, a) is None and a["agent_status"] == "idle")
reset(); screen["t"] = PERM.replace("  4. No, cancel\n", "  4. No, cancel\n\nsome later output\nmore\n")
check("ask: a menu with other lines between it and the hint is not live", srv.agy_menu_in(screen["t"]) is None)

# read_tail: an empty scrollback falls back to the screen as drawn
srv.read_tail = real_read_tail
calls = []
def run_src(machine, args, **k):
    calls.append(args[args.index("--source") + 1]); return "" if args[args.index("--source") + 1] == "detection" else TRUST
srv.run_herdr = run_src
check("read_tail: empty scrollback (alternate screen) reads --source visible", "Do you trust the contents" in srv.read_tail(host, "w1:p1", 40) and calls == ["detection", "visible"])
calls.clear(); srv.run_herdr = lambda machine, args, **k: (calls.append(1), PERM)[1]
check("read_tail: a scrollback with text is read once", "Run this command?" in srv.read_tail(host, "w1:p1", 40) and calls == [1])

# No session state should cause a scroll, even when asking for more rows than fit.
def busy_read(machine, args, **kw):
    assert machine == host["machine"] and args[2] == "w1:p2"
    if args[:2] == ["agent", "get"]:
        return {"result": {"agent": dict(agent("codex", current_status), pane_id=args[2])}}
    assert args[:2] == ["agent", "read"] and kw["want_json"] is False
    source = args[args.index("--source") + 1]
    calls.append((source, args[args.index("--lines") + 1]))
    assert source == "detection"
    if visible_error:
        raise srv.HerdrError(visible_error, "screen unavailable")
    return "Choose a color\n❯ 1. Red\n  2. Blue\n"

srv.run_herdr = busy_read
visible_error = None
for current_status, n, expected in [("idle", 40, "80"), ("blocked", 40, "80"), ("working", 200, "200")]:
    calls.clear()
    view = srv.pane_view(host, "w1:p2", n)
    check(current_status + " session opens on the same agent's visible screen",
          view["agent"]["pane"] == "w1:p2" and "Choose a color" in view["text"]
          and calls == [("detection", expected)])
    check(current_status + " session retains its menu rules",
          (view["menu"] is not None) == (current_status == "blocked"))
calls.clear()
visible_error = "timeout"
check("read_tail: a failed visible read propagates without retrying",
      code_of(lambda: srv.read_tail(host, "w1:p2", 80)) == "timeout" and len(calls) == 1)
calls.clear()
visible_error = "permission_denied"
check("read_tail: unrelated errors never trigger a visible read",
      code_of(lambda: srv.read_tail(host, "w1:p2", 80)) == "permission_denied" and len(calls) == 1)

def history_read(machine, args, **kw):
    assert args[:3] == ["pane", "wait-output", "w1:p2"]
    assert args[args.index("--regex")+1] == "^"
    return {"result": {"read": {"text": "saved screen"}}}

srv.run_herdr = history_read
check("history: only a passive snapshot can request scrollback", srv.read_tail(host, "w1:p2", 1000) == "saved screen")
def legacy_read(machine, args, **kw):
    if args[1] == "wait-output" or "detection" in args:
        raise srv.HerdrError("error", "unsupported")
    assert args[1] == "read" and "visible" in args
    return "current screen"

srv.run_herdr = legacy_read
check("legacy: missing passive history falls back to screen only", srv.read_tail(host, "w1:p2", 1000) == "current screen")

# ---------------------------------------------------------------- start / resume
os.makedirs(srv.AGY_HOME)
db = sqlite3.connect(os.path.join(srv.AGY_HOME, "conversation_summaries.db"))
db.execute("CREATE TABLE conversation_summaries (conversation_id text, workspace_uris text NOT NULL, last_modified_time datetime NOT NULL,"
           " parent_conversation_id text NOT NULL DEFAULT '', killed numeric NOT NULL DEFAULT false, PRIMARY KEY (conversation_id))")
A = os.path.join(proj, "alpha")
uri = "file://" + A.replace(" ", "%20")
OLD, NEW, SUB, DEAD = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"
rows = [(OLD, json.dumps([uri]), "2026-11-28 10:00:00.123456789+00:00", "", 0),
        (NEW, json.dumps([uri]), "2026-11-28 12:00:00.5+00:00", "", 0),
        (SUB, json.dumps([uri]), "2026-11-28 13:00:00+00:00", NEW, 0),           # a subagent of NEW: never resumed on its own
        (DEAD, json.dumps([uri]), "2026-11-28 14:00:00+00:00", "", 1),           # killed
        ("x; rm -rf ~", json.dumps([uri]), "2026-11-28 15:00:00+00:00", "", 0)]   # not an id agy would write: never typed
db.executemany("INSERT INTO conversation_summaries VALUES (?,?,?,?,?)", rows); db.commit(); db.close()
hit = srv.agy_last(A)
check("index: the newest top-level, live, well-formed conversation in the folder (spaces %20-encoded in the URI)", hit and hit[1] == NEW)
check("index: nanosecond timestamps are read", hit and abs(hit[0] - 1795867200.5) < 1e-3)
check("index: a folder with none has none", srv.agy_last(os.path.join(proj, "beta")) is None)

HOST = {"id": "gus", "kind": "local", "machine": None, "enabled": True}
REMOTE = {"id": "vic", "kind": "remote", "machine": "vic", "enabled": True}
srv.need_write_host = srv.need_host = lambda hid: {"gus": HOST, "vic": REMOTE}[hid]
def run_ws(machine, args, **k):
    if args[:2] == ["workspace", "list"]: return {"result": {"workspaces": []}}
    if args[:2] == ["pane", "list"]: return {"result": {"panes": []}}
    raise srv.HerdrError("herdr_failed", "unexpected " + " ".join(args))
srv.run_herdr = run_ws
cwd = {"v": A}
srv.pane_idle_shell = lambda h, pane: ({"cwd": cwd["v"], "workspace_id": "w1"}, {"shell_pid": 42})
start = lambda **k: srv.plan_start(dict({"host": "gus", "pane": "w1:p1", "agent": "agy", "mode": "fresh"}, **k))
p = start()
check("start: fresh types `agy`", srv.PLANS[p["nonce"]]["steps"] == [{"op": "run", "cmd": "agy"}])
check("start: the plan names Antigravity", any("Antigravity: agy" in l["v"] for l in p["lines"]))
p = start(mode="continue")
check("start: resume types `agy --conversation <the newest id there>`", srv.PLANS[p["nonce"]]["steps"][0]["cmd"] == f"agy --conversation {NEW}")
cwd["v"] = os.path.join(proj, "beta")
check("start: resume with no conversation there is refused", code_of(lambda: start(mode="continue")) == "nothing_to_resume")
check("start: fresh works there", srv.PLANS[start()["nonce"]]["steps"][0]["cmd"] == "agy")
check("start: resume on another host is refused, not guessed", code_of(lambda: start(host="vic", mode="continue")) == "agy_remote_resume")
check("start: fresh on another host is fine", srv.PLANS[start(host="vic")["nonce"]]["steps"][0]["cmd"] == "agy")
check("start: an unknown agent is refused, and the message names agy", code_of(lambda: start(agent="gemini")) == "bad_agent")
check("start: claude and codex are as before", srv.PLANS[start(agent="claude")["nonce"]]["steps"][0]["cmd"] == "claude"
      and srv.PLANS[start(agent="codex")["nonce"]]["steps"][0]["cmd"] == "codex")

of = lambda **k: srv.plan_open_folder(dict({"host": "gus", "dir": "alpha", "agent": "agy", "mode": "fresh"}, **k))
w = shlex.split(srv.PLANS[of(mode="continue")["nonce"]]["steps"][0]["cmd"])
check("open folder: resume is `cd <folder> && agy --conversation <id>`, the folder one word", w == ["cd", A, "&&", "agy", "--conversation", NEW])
check("open folder: fresh is `cd <folder> && agy`", shlex.split(srv.PLANS[of()["nonce"]]["steps"][0]["cmd"])[-1] == "agy")
check("open folder: resume where agy never ran is refused", code_of(lambda: of(dir="beta", mode="continue")) == "nothing_to_resume")
v = srv.folders_view(HOST)
it = {i["dir"]: i for i in v["items"]}
check("folders: each folder says when Antigravity last ran there, and it counts for the sort",
      it["alpha"]["agy"] == hit[0] and it["alpha"]["last"] == hit[0] and it["beta"]["agy"] is None and v["items"][0]["dir"] == "alpha")

# S2-13: symlinked project folder resumes agy conversation recorded under the symlink path
sym_dir = os.path.join(proj, "alpha-link")
os.symlink(A, sym_dir)
sym_uri = "file://" + sym_dir.replace(" ", "%20")
SYM_ID = "55555555-5555-4555-8555-555555555555"
db = sqlite3.connect(os.path.join(srv.AGY_HOME, "conversation_summaries.db"))
db.execute("INSERT INTO conversation_summaries VALUES (?,?,?,?,?)", (SYM_ID, json.dumps([sym_uri]), "2026-11-29 12:00:00+00:00", "", 0))
db.commit(); db.close()
srv._agy_idx["t"] = 0
p_sym = srv.plan_open_folder({"host": "gus", "dir": "alpha-link", "agent": "agy", "mode": "continue"})
check("S2-13: symlinked folder plan_open_folder resumes agy conversation recorded under symlink path",
      shlex.split(srv.PLANS[p_sym["nonce"]]["steps"][0]["cmd"])[-2:] == ["--conversation", SYM_ID])

print("ALL PASS" if ok else "SOME FAILED")
sys.exit(0 if ok else 1)
