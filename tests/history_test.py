"""/api/history passive pane scrollback test. Pure Python. Run: python3 tests/history_test.py"""
import importlib.util, os, sys, tempfile
os.environ["SHEPR_STATE"] = tempfile.mkdtemp()
for _k in ("SHEPR_NEW_CMD", "SHEPR_CODEX_CMD", "SHEPR_AGY_CMD", "SHEPR_PROJECTS", "SHEPR_PUSH_ALLOW", "SHEPR_READONLY"):
    os.environ.pop(_k, None)
os.environ["SHEPR_POLL"] = "15"
here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("shepr_server", os.path.join(here, "..", "server.py"))
srv = importlib.util.module_from_spec(spec); spec.loader.exec_module(srv)
ok = True
def check(name, cond):
    global ok
    print(("PASS " if cond else "FAIL ") + name); ok = ok and bool(cond)

calls = []
def fake_herdr(machine, args, **kw):
    calls.append(list(args))
    if args[:3] == ["pane", "wait-output", "w1:p1"]:
        return {"result": {"read": {"text": "line 1\nline 2\nline 3\n"}}}
    raise AssertionError(args)

srv.run_herdr = fake_herdr
host = {"id": "box", "kind": "local", "machine": None, "enabled": True}
got = srv.read_tail(host, "w1:p1", 1000, max_bytes=600 * 1024)
check("passive scrollback read returns pane text cleanly", got == "line 1\nline 2\nline 3")
check("passive scrollback uses wait-output without moving terminal", calls and calls[0][:3] == ["pane", "wait-output", "w1:p1"])
check("server has no legacy transcript reader attributes", not hasattr(srv, "transcript_file") and not hasattr(srv, "history_page"))

sys.exit(0 if ok else 1)
