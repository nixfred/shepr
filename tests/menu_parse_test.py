"""parse_menu against REAL Claude Code screens captured on gus (2026-10-09): single choice, multi-select with the
cursor on an option, and a multi-question wizard with the cursor on the unnumbered Next row. Run: python3 tests/menu_parse_test.py"""
import importlib.util, os, sys
here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("shepr_server", os.path.join(here, "..", "server.py"))
srv = importlib.util.module_from_spec(spec); spec.loader.exec_module(srv)

SINGLE = """Do you want to proceed?
❯ 1. Yes
  2. Yes, and do not ask again
  3. No

Esc to cancel"""

MULTI_ON_OPTION = """Pick any

❯ 1. [ ] Alpha
         First option in the list.
  2. [✔] Bravo
         Second option in the list.
  3. [ ] Charlie
         Third option in the list.
  4. [ ] Delta
         Fourth option in the list.
  5. [ ] Type something
     Submit
────────────────────────────────────────────────────────────────────────────────────────
  6. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel"""

WIZARD_ON_NEXT = """←  ☒ Capture in  ☐ Lists  ☐ Picks kinds  ☐ Groceries  ✔ Submit  →

│ Capture entry points: how should you get things INTO the app? (pick all you want)

  1. [ ] Hyprland hotkey capture (Recommended)
         A key on gus records, transcribes locally.
  2. [✔] iPhone Action Button / Shortcut
         A Shortcut that posts a recording.
  3. [✔] Clipboard / URL capture
         Paste or send a link.
  4. [ ] PWA only
         Keep just the stock phone and desktop browser capture bar.
  5. [ ] Type something
❯    Next
────────────────────────────────────────────────────────────────────────────────────────
  6. Chat about this

Enter to select · Tab/Arrow keys to navigate · Esc to cancel"""

REVIEW = """Review your answers

 ● Pick any
   → Bravo

Ready to submit your answers?

❯ 1. Submit answers
  2. Cancel"""

ok = True
def check(name, cond):
    global ok
    print(("PASS " if cond else "FAIL ") + name); ok = ok and bool(cond)

m = srv.parse_menu(SINGLE)
check("single: 3 options, cursor on 1, not multi", m and len(m["options"]) == 3 and m["current"] == 1 and not m["multi"] and m["cur_idx"] == 0)
check("single: 'Yes' approves, 'No' does not", m["options"][0]["approves"] and not m["options"][2]["approves"])

m = srv.parse_menu(MULTI_ON_OPTION)
check("multi: detected, cursor on option 1", m and m["multi"] and m["current"] == 1 and m["cur_idx"] == 0)
check("multi: Bravo is the only tick", [o["n"] for o in m["options"] if o["checked"]] == [2])
check("multi: labels lose the [ ] marker", m["options"][0]["label"] == "Alpha")
check("multi: 'Type something' is flagged free", m["options"][4]["free"] and not m["options"][0]["free"])
check("multi: Submit is the row after option 5 (idx 5), Chat about this after it (idx 6)", m["action"]["label"] == "Submit" and m["action"]["idx"] == 5 and m["options"][5]["n"] == 6 and m["options"][5]["idx"] == 6)

m = srv.parse_menu(WIZARD_ON_NEXT)
check("wizard: cursor on the unnumbered Next row is still found", m and m["multi"] and m["cur_idx"] == 5 and m["current"] == 0 and m["action"]["label"] == "Next" and m["action"]["focused"])
check("wizard: options 2 and 3 are ticked", [o["n"] for o in m["options"] if o["checked"]] == [2, 3])

m = srv.parse_menu(REVIEW)
check("review screen is plain single choice", m and not m["multi"] and [o["n"] for o in m["options"]] == [1, 2])

FREE = """Pick one

❯ 1. Alpha
     Choose Alpha.
  2. Bravo
     Choose Bravo.
  3. Type something.
─────────────────────────────
  4. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel"""
check("question: a permission dialog's question is the line above its options", srv.parse_menu(SINGLE)["question"] == "Do you want to proceed?")
check("question: a multi-select's question", srv.parse_menu(MULTI_ON_OPTION)["question"] == "Pick any")
check("question: a multi-question form takes the question, not the tab bar above it", srv.parse_menu(WIZARD_ON_NEXT)["question"].startswith("Capture entry points: how should you get things INTO the app?"))
check("question: the review screen's question", srv.parse_menu(REVIEW)["question"] == "Ready to submit your answers?")
mf = srv.parse_menu(FREE)
check("a 'Type something.' row is recognised as a text row, and no other row is", [o["free"] for o in mf["options"]] == [False, False, True, False] and mf["question"] == "Pick one")
check("question: no menu means no question", srv.parse_menu("just some prose\nno options here") is None)


# A form with several questions draws a tab bar above each step, and Esc on any step cancels the WHOLE form (Shepr's Skip and send warns about it).
check("form: a step of a multi-question form is recognised by its tab bar", srv.parse_menu(WIZARD_ON_NEXT)["form"] is True)
check("form: the form's review step is recognised too", srv.parse_menu(REVIEW)["form"] is True)
check("form: a plain permission dialog is not a form", srv.parse_menu(SINGLE)["form"] is False)
check("form: a single multi-select question with no tab bar is not a form", srv.parse_menu(MULTI_ON_OPTION)["form"] is False)
check("form: a single question with a typing row is not a form", srv.parse_menu(FREE)["form"] is False)

# ---- S2-03: wrapped indented description saying "Submit" or "Next" must never inject a fake action row or shift indices
WRAP_SINGLE = """Pick one

❯ 1. Run build
     Submit
  2. Skip build
     Next

Enter to select · ↑/↓ to navigate · Esc to cancel"""
ws = srv.parse_menu(WRAP_SINGLE)
check("S2-03 single-select: indented 'Submit'/'Next' descriptions do not create action or shift indices",
      ws and not ws["multi"] and ws.get("action") is None and [o["idx"] for o in ws["options"]] == [0, 1])

WRAP_MULTI = """Pick steps

❯ 1. [ ] Build
     Next
  2. [ ] Deploy
     Submit
     Submit

Enter to select · ↑/↓ to navigate · Esc to cancel"""
wm = srv.parse_menu(WRAP_MULTI)
check("S2-03 multi-select: only the Submit row after the last checkbox counts as action, indices stay exact",
      wm and wm["multi"] and [o["idx"] for o in wm["options"]] == [0, 1] and wm["action"] and wm["action"]["idx"] == 2 and wm["action"]["label"] == "Submit")

pending = """? Which build should we use for
  the comparison?

  • Current
  • Previous
• Queued follow-up inputs
  ? 1 question
    shift+← to answer

› Ask Codex to do anything"""
focused = """  1 of 2
  Which build should we use for
  the comparison?

  › 1. Current build
       with all changes
    2. Previous
    3. Other

  enter submit   ⌃] skip   ⇧→ main prompt"""
m = srv.parse_menu(pending)
check("queued question needs a separate open step", m and m["pending"] and not m["options"] and m["question"].endswith("the comparison?"))
check("ordinary output never becomes a queued picker", not srv.parse_menu(pending.split("• Queued")[0]))
check("stale question before new output is ignored", not srv.parse_menu(pending + "\n" + "activity\n"*20))
m = srv.parse_menu(focused)
check("Codex cursor and wrapped question", m and m["question"] == "Which build should we use for the comparison?" and m["cur_idx"] == 0)
check("wrapped suggestions and custom answer", m and m["options"][0]["label"] == "Current build with all changes" and m["options"][-1]["free"])
check("partial picker never invents a choice", srv.parse_menu(focused + "\n option 1/13")["manual"])
check("multi details remain readable", srv.parse_menu(MULTI_ON_OPTION)["options"][0]["detail"] == "First option in the list.")
check("old menu below a transcript is ignored", not srv.parse_menu(SINGLE + "\noutput"*20))
typed = "  What should we call it?\n\n  Type your answer\n\n  enter submit   ⌃] skip"
check("text only picker", srv.parse_menu(typed)["options"][0]["free"])
host = {"id":"test","machine":None}
srv.read_tail = lambda *a, **kw: pending
agent = dict(pane_id="w1:p1", agent_status="working", agent="codex")
srv.apply_trust(host, agent, fresh=True)
check("working Codex is waiting without becoming a trust prompt", agent["agent_status"] == "blocked" and "_trust" not in agent)
srv.need_write_host = lambda hid: host
srv.get_agent = lambda *a, **kw: agent
srv.READONLY = False
body = dict(host="test",pane="w1:p1",kind="keys",keys=["shift+left"])
preview = srv.build_plan(body)
check("open never sends an answer", srv.PLANS[preview["nonce"]]["steps"] == [{"op":"keys","keys":["shift+left"]}])
srv.read_tail = lambda *a, **kw: focused
def rejected(body):
    try:
        srv.build_plan(body)
    except srv.HerdrError as e:
        return e.code == "moved_on"
    return False
check("no open shortcut once focused", rejected(body))
check("stale choice cannot prepare on the next question", rejected(dict(body,kind="choose",option=2,revision="old")))
preview = srv.build_plan(dict(body,kind="choose",option=2,revision=srv.menu_revision(m)))
check("focused choice plans the right row", srv.PLANS[preview["nonce"]]["steps"][0]["keys"] == ["down","enter"])

# ---- v79: Claude onboarding / /theme unnumbered nav picker (real screen captured 2026-12-28)
CLAUDE_THEME = "\n".join([
    "Welcome to Claude Code",
    "",
    " Let's get started.",
    "",
    " Choose the text style that looks best with your terminal",
    " To change this later, run /theme",
    "",
    "     Auto (match terminal)",
    " ❯ ✔ Dark mode",
    "     Light mode",
    "     Dark mode (colorblind-friendly)",
    "     Light mode (colorblind-friendly)",
    "     Dark mode (ANSI colors only)",
    "     Light mode (ANSI colors only)",
    "     Omarchy   custom",
    "",
    " ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
    "  1  function greet() {",
    '  2 -  console.log("Hello, World!");',
    '  2 +  console.log("Hello, Claude!");',
    "  3  }",
    " ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
    "",
    " ↑/↓ to navigate · enter to continue · ctrl+t to disable highlighting",
])
mt = srv.parse_menu(CLAUDE_THEME)
check("v79 theme picker: parses all 8 unnumbered options with preview box above nav footer",
      mt and len(mt["options"]) == 8 and mt["current"] == 2 and mt["cur_idx"] == 1
      and mt["options"][0]["label"] == "Auto (match terminal)"
      and mt["options"][1]["label"] == "Dark mode"
      and mt["options"][7]["label"] == "Omarchy   custom"
      and mt["question"].startswith("Choose the text style that looks best with your terminal"))
CLAUDE_THEME_MOVED = CLAUDE_THEME.replace(" ❯ ✔ Dark mode\n     Light mode", "   ✔ Dark mode\n ❯   Light mode")
mt2 = srv.parse_menu(CLAUDE_THEME_MOVED)
check("v79 theme picker: cursor moved off ✔ row keeps exact column alignment and cur_idx",
      mt2 and len(mt2["options"]) == 8 and mt2["current"] == 3 and mt2["cur_idx"] == 2
      and mt2["options"][1]["label"] == "Dark mode" and mt2["options"][2]["label"] == "Light mode")
check("v79 theme picker: NEVER matches trust_menu_in (never auto-answered)", srv.trust_menu_in(CLAUDE_THEME) is None)
check("v79 theme picker: stale scrollback with later prompt is ignored",
      srv.claude_nav_menu_in(CLAUDE_THEME + "\n\n❯ hello\n") is None)
srv.read_tail = lambda *a, **kw: CLAUDE_THEME
theme_agent = dict(pane_id="w9:p1", agent_status="idle", agent="claude", state_change_seq=12, cwd="/tmp/x")
srv.TRUST_CACHE.clear()
tm_ret = srv.apply_trust(host, theme_agent, fresh=True)
check("v79 idle Claude nav picker: marked blocked with _ask, returns None (no auto-trust), no _trust flag",
      tm_ret is None and theme_agent["agent_status"] == "blocked" and "_trust" not in theme_agent
      and theme_agent["_ask"]["n"] == 8 and theme_agent["_ask"]["menu"] is True)
srv.get_agent = lambda *a, **kw: theme_agent
p_dark = srv.build_plan(dict(host="test", pane="w9:p1", kind="choose", option=2, revision=srv.menu_revision(mt)))
p_light = srv.build_plan(dict(host="test", pane="w9:p1", kind="choose", option=3, revision=srv.menu_revision(mt)))
p_auto = srv.build_plan(dict(host="test", pane="w9:p1", kind="choose", option=1, revision=srv.menu_revision(mt)))
check("v79 theme picker choose plans exact arrow+Enter keys (current, down, up)",
      srv.PLANS[p_dark["nonce"]]["steps"][0]["keys"] == ["enter"]
      and srv.PLANS[p_light["nonce"]]["steps"][0]["keys"] == ["down", "enter"]
      and srv.PLANS[p_auto["nonce"]]["steps"][0]["keys"] == ["up", "enter"])
sys.exit(0 if ok else 1)
