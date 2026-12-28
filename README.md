<p align="center"><img src="docs/img/hero.svg" alt="Shepr: herd your agents from your phone" width="100%"></p>

<p align="center"><b>An iPhone home-screen app that shows which agent sessions, on which hosts, are waiting on you.</b><br>
Tap one, read it, answer it. Sends confirm first, and it never approves anything by itself.</p>

A plain web page served over your tailnet. No Xcode, no App Store, no build step, no framework, no npm. It exists
because agents block on a question and then idle for an hour with nobody at the keyboard.

It works with [herdr](https://herdr.dev) today. Orca support is coming.

<p align="center"><img src="docs/img/screens.png" alt="Shepr screens: the queue, answering a dialog, readable text, waking sleeping sessions" width="100%"></p>

## How it fits together

<p align="center"><img src="docs/img/flow.svg" alt="iPhone to Tailscale to the host running server.py to herdr and the other machines" width="100%"></p>

The phone talks to **one** host. That host reaches the rest with `herdr --machine <label>` over the SSH keys you already
have. The host serves the app itself (`server.py 8742 --tailnet`): it listens on `127.0.0.1` and on the machine's own
tailnet address, tied to the Tailscale interface, so nothing answers on your LAN or on the internet. Before it reads a
byte from a connection it asks Tailscale whose device is on the other end (`tailscale whois`), and it goes on only for
yours. Nothing sits in front of it: no `tailscale serve`, no proxy.

It is HTTPS because it has to be: iOS refuses WebCrypto (the phone's key), the camera (the QR scan) and service
workers on plain `http://`. The certificate is the real one Tailscale issues for your tailnet name (`tailscale cert`).
The server fetches it and keeps it fresh itself.

## Use it

```bash
# once, on the machine that runs herdr (needs python3, tailscale, herdr on PATH, and qrencode for the QR):
sudo tailscale set --operator=$USER      # lets your user ask Tailscale for this machine's certificate
git clone https://github.com/nixfred/shepr && cd shepr
# ~/.local/bin or ~/bin, whichever this PATH already searches first. Otherwise ~/.local/bin.
bindir=$(printf '%s\n' "$PATH" | tr ':' '\n' | while IFS= read -r d; do
  [ "$d" = "$HOME/.local/bin" ] || [ "$d" = "$HOME/bin" ] || continue
  printf '%s\n' "$d"; break
done)
[ -n "$bindir" ] || bindir="$HOME/.local/bin"
mkdir -p ~/.config/systemd/user "$bindir" && ln -sf "$PWD/server.py" "$bindir/shepr"
case ":$PATH:" in *":$bindir:"*) ;; *) export PATH="$bindir:$PATH" ;; esac
cat > ~/.config/systemd/user/shepr.service <<EOF
[Unit]
Description=Shepr
StartLimitIntervalSec=0

[Service]
WorkingDirectory=$PWD
ExecStart=/usr/bin/python3 $PWD/server.py 8742 --tailnet
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload && systemctl --user enable --now shepr
shepr pair                                                           # shows a QR code
```

**HTTPS certificates have to be on for your tailnet** (the DNS page of the Tailscale admin console, once). `shepr status` says so when the certificate cannot be had, and what to do.

**Already running behind `tailscale serve`?** That was the install until 2026-11-15, and it still works. To move a machine over, keeping its address and every paired phone:

```bash
shepr status                                # names your unit; "shepr" below
systemctl --user stop shepr
tailscale serve --https=8742 off            # the old way in (sudo if your user is not Tailscale's operator)
mkdir -p ~/.config/systemd/user/shepr.service.d
cat > ~/.config/systemd/user/shepr.service.d/tailnet.conf <<EOF
[Service]
ExecStart=
ExecStart=/usr/bin/python3 $(readlink -f "$(command -v shepr)") 8742 --tailnet
ExecStartPre=
ExecStartPost=
ExecStopPost=
EOF
systemctl --user daemon-reload && systemctl --user start shepr && shepr status
```

`shepr status` then says `serves the tailnet itself on <address>`. If the old entry is still there it says that instead, with the command above: tailscaled takes a port it serves before any listener of yours sees the traffic. To go back, delete that one file, reload and restart: the old unit is untouched underneath.

**Staying behind `tailscale serve`, or a proxy of your own.** Start `server.py 8742` without `--tailnet` and it listens on `127.0.0.1` only and takes the caller from the `Tailscale-User-Login` header that `tailscale serve` adds (`ExecStartPost=/usr/bin/tailscale serve --bg --https=8742 http://127.0.0.1:8742` in the unit). You need this where Tailscale runs without a network interface of its own (userspace networking, some containers): there is no tailnet address on the machine to listen on. Such a unit can start before Tailscale is connected at boot, fail on `tailscale serve` and stay down, so run `shepr fix-boot` once: it adds a drop-in that waits for Tailscale and keeps retrying, and `shepr status` warns while a unit lacks it. A unit started with `--tailnet` needs neither.

**A unit that keeps failing says why.** When the server is down and systemd is still trying to start it, `shepr status` and `shepr pair`
print the unit's last real error line from its journal and how often it restarted, and the fix when they recognise the cause
(`tailscale serve` refused for a user who is not its operator: `sudo tailscale set --operator=$USER`). Before v49 they said only
"not running, start it".

**Tailscale has to be connected.** Shepr only answers over your tailnet. Started with `--tailnet` before Tailscale is up (a boot, a slow login), the server runs, waits, and opens its tailnet door when Tailscale is there; nothing has to be restarted. Until then `shepr status` and `shepr pair` say what it is waiting for, for example *Tailscale is turned off on this machine* with the fix (`tailscale up`). It follows Tailscale afterwards too: when the interface is made anew (tailscaled restarted) it binds again, and it asks for the certificate again twice a day.

The link goes in `~/.local/bin` or `~/bin`, whichever comes first on `PATH`. If neither does, this paste uses `~/.local/bin` and adds it for this shell. The unit written here is named `shepr`. A nixweb install keeps the unit name it already chose.

On the iPhone, in **Safari**: open `https://<this-host>.<your-tailnet>.ts.net:8742`, Share, **Add to Home Screen**. Open
**Shepr** from the Home Screen, tap **Scan QR**, point it at the code in your terminal, tap **Pair**.

<p align="center"><img src="docs/img/pairing.svg" alt="Pairing: host shows a QR, phone scans it, the key never leaves, every call is signed" width="100%"></p>

## Omarchy plugin

This repository is also an Omarchy shell plugin, `nixfred.shepr`. It puts a dot and the number of agent sessions waiting on you in the bar. Its panel lists them, shows the Shepr address and pairs a phone with a QR code.

<p align="center"><img src="preview.png" alt="The Shepr bar badge and panel: three sessions waiting, and a QR code that pairs a phone" width="55%"></p>

The picture is a real capture from a test VM. The agents in it are made up: a stand-in herdr supplies them.

```bash
omarchy plugin add https://github.com/nixfred/shepr.git --enable
cd ~/.config/omarchy/plugins/nixfred.shepr        # then follow "Use it" above, from this folder
```

The plugin folder is Shepr itself, so `omarchy plugin update nixfred.shepr` updates both. Run the **Use it** steps from that folder: the plugin asks the copy of `server.py` it sits next to (`status` and `pair`), and it finds your service by the unit that runs that file.

It needs `herdr` on this machine, because the badge counts herdr's sessions, and `python3`. The QR needs `qrencode`. Phones need Tailscale, as in **Use it**. It only reads, except for the two buttons you press yourself: **Pair a phone** writes a one-time code (and the QR picture that carries it, see below), and **Start Shepr** runs `systemctl --user start` on the unit you installed. It never edits your configuration, never starts anything on its own and never answers an agent.

The QR picture holds the one-time code, so it is handled like a secret: the code goes to `qrencode` over stdin (never as an argument, where `ps` could show it), and the picture is created owner-only (mode 0600) in a private directory the CLI checks first: `$XDG_RUNTIME_DIR/shepr` when that belongs to you and is closed to others, otherwise `~/.local/state/shepr/run`. It is never written to `/tmp`. Cancel, expiry or a phone pairing removes the picture and the code.

In the panel the arrow keys or Tab move between the buttons, Enter presses one and Esc closes it. Two settings: the refresh interval (3 to 60 seconds, default 8) and whether the bar shows the number.

To remove it, run `omarchy plugin remove nixfred.shepr`. That deletes the plugin folder. It leaves the Shepr service, your paired phones and `~/.local/state/shepr` alone, so removing Shepr itself is a separate step: `systemctl --user disable --now shepr`, delete the unit file, and delete the state folder.

## What is on screen

| Tab | What |
|---|---|
| **Queue** | **VIP** projects appear first. Both lists put requests for input first, then running work, new results, viewed or idle projects and finally shell or SSH prompts. The badge counts waiting projects in every section. Pull down to refresh. |
| **Radar** | Every session on every host as a radar, with the counts (waiting, finished, working, idle) and the longest wait above it (below). |
| **Subs** | Your Claude and Grok subscriptions (Codex, Google and Kimi too, if you turn them on in Settings > Subs) on one animated page: how much of each plan is used, and whether you are banked, on pace or behind (below). |
| **Hosts** | Hosts herdr can reach (turn saved ones on or off), tmux sessions on machines that have no herdr (read only), and a scan for more: your tailnet, and a LAN range if you name one. |
| **Settings** | Five sections that each fit one screen. **Display**: text size, splash screen (Full, Short or Off), animations, which tab to open on, how often to refresh, slash commands, top spacing. **Alerts**: notifications. **Subs**: which subscriptions the Subs tab tracks (Claude and Grok until you choose). **Phones**: this phone's key, the phones the host trusts (revoke), pair another, forget this one. **About**: the build, gestures, reload, clear unsent drafts. Two links sit at the very bottom: nixfred.com and this repository. |

The Queue and Radar show **every host at once**; each session carries a coloured pill naming its machine (`GUS`, `VIC`), and the chips on top (`All hosts`, `gus 3`, `vic 1`) are only a filter if you tap one. The bar lists only hosts that are answering right now: one that is down or switched off is not drawn (the Hosts tab still lists every machine, with its state), and it comes back on the bar by itself when it answers. To take a host off the bar yourself, tap its chip and then the **×** on it; the **Hosts** tab marks it hidden and has a **Show** button. That is a display choice kept on the phone: it never turns the machine off or changes what Shepr can send. `SHEPR_LOCAL_ONLY=1` makes the server ignore remote machines and other sessions (the tests use it).

**Named herdr sessions count too.** Besides herdr's default session, every *running* named session on the same machine (`herdr --session work`) is a host of its own, called `gus/work`, so its agents reach the queue, the badge and the push notifications and you can answer them like any other. It is the same machine, so Shepr treats it as local, not as a remote host. A session that is not running is not shown. `SHEPR_SESSIONS` limits it (below). Sessions on *other* machines are still the machine's default session only.

### Project order

The Queue and Go To use the same order inside **VIP** and the regular project list.

1. **Needs you** starts with the longest unanswered request.
2. **Working** lists running projects A to Z.
3. **Finished · new** starts with the oldest result you haven't opened on this phone.
4. **Viewed & idle** lists read results and idle agents together A to Z.
5. **Shell & SSH** lists shell prompts and SSH sessions together A to Z.

The highest priority tab supplies the row and opens when you tap it. If one tab is working and
another has a new result, that result stays unread. Opening one result leaves the other tabs alone.
The arrows follow project order and skip workspaces without an agent or a viewable terminal.
The waiting badge always goes to the oldest request across all hosts, including regular projects.

Pin or unpin a workspace in Herdr or Nixr. The Queue and Go To pick up changes on refresh. The VIP list
scrolls independently. Each project appears once, even when a different tab is asking for input. A pinned
project with no agent stays visible. **Wake…** opens the usual confirmation flow for that workspace.

Shepr reads the local default session's Status Lights pins by workspace ID or label. For other sessions
and remote machines it uses the pin markers or divider published by that Herdr server. The same name on
another host has its own pin state. Shepr leaves the pin settings untouched.

The workspace name appears above the session title. An unnamed workspace uses its project directory.
If two sessions on one host share a name, their pane IDs distinguish them.

### Moving around

Open a project with multiple agent tabs to see its Herdr tab names above the terminal. Tap a name to switch.
The queue keeps one row per project. Each tab offers one agent, with a status dot and its own draft.
You can slide the tab strip sideways if the names do not fit. Single-tab projects keep the space for the terminal.

In **Talk**, choosing a tab also changes the paired car screen. The Send button names the project and tab.
The project view on the phone works independently. Neither view moves desktop focus.
Talk drafts last while the app is open. Check the selected tab before sending after a reconnect.

There is no Go tab: **hold any tab**, or tap a session's title, to search every session by project, title or host.

<p align="center"><img src="docs/img/gestures.svg" alt="Tap, double-tap and hold" width="100%"></p>

None of these ever sends anything.

In a session, **swipe left** for the next open project and **swipe right** for the previous one (the same order as the arrow
buttons). The swipe has to be quick, mostly sideways and at least 70 px, and it is ignored when it starts in the message box
or the key dock, or while you are selecting text, so it cannot fight scrolling or typing.

### Reading a session

Each session refreshes its status line when opened. The header shows the reported context percentage and model
when available, falling back to the agent and session name. Tap the status badge to see the pane, directory
and available terminal status fields. Opening a session never restarts its agent.

The pane is a terminal: 100+ fixed-width columns. On a phone that wraps mid-line with no alignment, so Shepr
re-lays it out. Prose reflows in the normal font with a hanging indent (bullets and numbers stay aligned), code,
tables, paths and tool output stay fixed-width, rules become thin dividers, an empty prompt box is one divider, and the status bar under the prompt becomes a
compact strip of chips: model, context, banked / weekly subscription, 5h window, branch and permission mode, with
the rest behind one **+N** tap. **A−** / **A+** change the size (it remembers). Text only ever goes through `textContent`: whatever an
agent prints is data, never markup.

**The whole session is one scroll.** Under the live text, above a quiet "now" line, sits the entire conversation: just scroll
up and keep going, as far back as the first message. herdr only keeps about 1,000 lines, so for Claude sessions on the
host this reads the transcript file instead, a page at a time from the newest end (50 MB is fine), and adds each older
page above what you are reading without moving it. What the live text already shows is hidden from the history so nothing
appears twice, and new activity is pulled in as the session grows so there is never a gap. Tool calls show as one line,
tool results are cut to the first 700 characters, thinking is left out. Other hosts and other agents (not Claude) fall back
to passive terminal scrollback (up to 1,000 lines). Full-screen apps may expose just the current screen.
Shepr never scrolls the desktop terminal to collect more lines.

### Skills and slash commands

In a session, tap **/** next to the message box (or just type `/`): a row shows the **last 6 skills and commands you
actually used**, newest first (read from Claude Code's own prompt history on the host). Tap one and it fills the box
with `/name `; it never sends. **MORE** opens a searchable list of everything on the host (your skills, plugin skills,
built-in commands), matching names and descriptions. Typing `/be…` filters the row as you go. `/exit` and `/quit` are
never offered as a one-tap chip, and a session sitting at a dialog gets no slash row (typing goes into the dialog).
A slash command still goes through the preview-and-confirm sheet like any prompt. For a remote host only the built-in
commands are listed: its skills are not read from here.

### Start new

The big **Start new** button at the top of the Queue opens a sheet with two tabs. **New project** (the first) makes a brand-new project. It asks for a **project name** (what shows on
the herdr title bar) and a **folder** under `~/Projects` (suggested from the name, and refused unless it is one plain name: no
slash, no leading dot or dash). The confirm sheet then shows the name, whether the folder will be created or already exists,
the exact command, and, when your start command is a shell alias, what it expands to on this host, and nothing happens until you confirm. Then herdr makes
the project in the background (it does not take over your screen) and types `mkdir -p ~/Projects/<folder> && cd
~/Projects/<folder> && <agent>` into it (Claude, Codex, or Antigravity). Override the Claude command (an alias of your own works) with `SHEPR_NEW_CMD`, the default New project agent with `SHEPR_NEW_AGENT`, and the base folder with `SHEPR_PROJECTS`.

An optional **First message** gives the new project its opening task: it is appended to the command as one quoted word
(`claude 'fix the login bug'`), so quotes, `$`, backticks and `;` in it are just text and can never run anything. One line, up to
500 characters; the confirm sheet shows it.

**Existing folder** (the second tab) opens a folder you already have as a herdr project, without creating anything. The host lists the
folders directly inside `~/Projects` that herdr has no terminal in (the same plain names Start new accepts), newest conversation first,
with a `git` mark and when Claude, Codex or Antigravity last ran there. Search narrows the list. **Resume last** (the default) continues the last
conversation in that folder and is offered only where there is one; **Fresh session** starts a new one. Tap **Claude**, **Codex** or **Antigravity** on a
folder and the confirm sheet shows the project name, that the folder already exists and nothing in it will be created or changed, and the
exact command (`cd ~/Projects/<folder> && claude --continue`, `codex resume --last`, or `agy --conversation <id>`). A folder that is not there is refused: this tab never
runs `mkdir`. It works on the machine Shepr runs on, so other machines are not listed.

### Photos and files

The camera button next to the message box attaches photos, a PDF or plain text files (`txt md log json csv`) from your phone: pick up to ten at once, give each its own comment, add more, or remove one before it uploads.
You can also paste a photo you copied, in Photos, as a screenshot, or as an image in Safari: touch and hold the camera button, then touch and hold the box that appears and tap Paste, or tap Paste from clipboard (iOS asks once to allow it). It opens the same sheet. An iPhone does not always offer Paste in an ordinary text box for a picture, which is why the box is there. On an iPad with a keyboard or on a computer, pasting straight into the message box works too, and pasting text works as always.

![Touch and hold the camera button for Paste a photo, then the attach sheet with the pasted picture](docs/img/paste-sheets.png)

*Captured from the running app against an isolated test session. The picture and the agent are made up.*

A photo is shrunk to 2000 px on the phone first (a PNG screenshot under 4 MB is sent as is, so text stays sharp). It is uploaded
signed, to this host only, checked by its first bytes rather than its name or the type the phone claims (programs and scripts
are refused), stored `0600` under `~/.local/state/shepr/uploads/<date>/` with a random name, and **deleted after a week**
(the folder is also kept under 300 MB). The saved paths are then placed in the message box (each on its own line with its comment under it) for you to add a note and Send, so
uploading sends nothing to anyone and the confirm sheet shows the exact text. Claude Code reads a path like that as an
image attachment. Sessions on another host are refused, because the file would be on the wrong machine. Up to 8 MB per file.

### Notifications

**Settings > Alerts > Turn on notifications** (iPhone only offers this to an app on the Home Screen, iOS 16.4 or later). Then
an agent that blocks buzzes your phone, and the app icon shows how many are waiting. Optionally also when one finishes.
How it works: the host sends an **empty** web push ("something changed"), signed with its own VAPID key (made once, kept `0600`).
The phone's service worker then asks the host what changed, signed with the phone's key, and shows project names only, never a
conversation title, because a notification can be read on a locked screen. So nothing about your sessions passes through Apple.
A finished notice names only the sessions you have not opened yet, the same rule as the Finished list in the app (the app keeps that
record where the phone's notification worker can read it), so the lock screen never counts a session you already read.
The host only sends to the real push services (Apple, FCM, Mozilla, Windows), never to an address a phone makes up, never
follows a redirect, and sends a phone at most one push every 20 seconds. Only blocked and finished states the host watched begin
count, not what was already true when it started. Revoking a phone removes its subscription. Tapping a notification opens that session.
A Home Screen app that has notifications off says so once a week at the top of the Queue: a phone that was paired again starts with none,
and nothing used to say so.

### Lock Screen card (optional, a small native app)

A Home Screen web app cannot draw anything on the Lock Screen except a notification and a badge, so a big live status card needs a
native iPhone app. `ios/` holds one, **Shepr Live**, with a Live Activity that shows the whole board at a glance: how many sessions
are waiting on you, finished and working, each session's name with a clock that counts up while it waits, which hosts answer, and
your plan meters. It is read-only: nothing on it answers an agent, and a tap only opens the app. Apple allows a card 160 points of
height, so it names the five most urgent sessions and counts the rest.

![The card as iOS draws it: two sessions waiting, one finished, three working, with clocks that count up by themselves](docs/img/live-lock-system.png)

*A capture from the iOS 27.2 Simulator, with made-up sessions. The clocks count up on their own, with no update from anywhere.*

How it stays current depends on your Apple account. With a free Apple ID the card refreshes while the app is open. With a paid
Apple Developer Program key (`shepr live setup`) the host pushes updates through Apple, so the card stays current while the phone is
locked and starts by itself when an agent blocks. Nothing readable passes through Apple: each update is sealed with
ChaCha20-Poly1305 under a key only the host and the phone's Lock Screen extension hold. Build, pairing and the Apple key are in
[ios/README.md](ios/README.md). `shepr live status` shows whether it is set up, and `shepr live test` pushes a test card.

### Waiting ledger

A slim strip under **Start new** shows how long agents sat blocked on you today (`TODAY 4 waits · 1h 12m`, longest, and a 7-day
mini chart). It turns amber and leads with **WAITING NOW** while something is blocked. Tap it for the week and the longest waits.
Only waits the host watched from the first moment to the last are counted (a wait already going when the host started, or one that
ended while it was not watching, is left out), one per blocked state, so a multi-step dialog is one wait. Kept 30 days in
`waits.jsonl` (`0600`).

### Fleet radar

The **Radar** tab shows every session as a radar. The centre is "needs you"; the rings run outward: waiting, finished, working,
idle. Each host has its own sector. Waiting dots pulse, swell the longer they wait, and carry the project name. Tap a dot to open
that session. With the iPhone's Reduce Motion on, the sweep and the pulses stand still.


### Subscriptions

The **Subs** tab has one card per tracked subscription and answers "how much have I burned, and am I on pace?". Each
card has the plan used so far, a burn-down graph (the dashed diagonal is an even spend; above it is over, and the dotted line is
where your current rate lands at the reset) and a verdict: **BANKED 32%** when you have used less than the clock has,
**BEHIND** when you are more than 5% past an even spend, **ON PACE**, or **SPENT**. Every window of the plan (the week, the 5-hour session, Fable weekly) is listed as a bar with a marker for the clock, and the
countdown (how long the bank is, or when to come back if you stop now) ticks live. The page animates in once when you open it: the cards slide in, each curve draws itself, the bars fill and the numbers climb (Reduce Motion skips that). The numbers are measured by Shepr itself (`usage.py`), on the host, and need no other app:

**Which ones are tracked.** Claude and Grok until you choose otherwise. Settings > Subs (or the Tracking buttons at the foot of the Subs tab) turns each of Claude, Codex, Kimi, Grok and Google on or off. The host keeps the choice (`usage-tracked.json` in its state folder), so every phone agrees, and a subscription that is off is not measured at all: Kimi's key is not used unless Kimi is on.

- **Claude**: Claude Code's own login file is read, and its token is sent to Anthropic's usage endpoint (a read-only GET over HTTPS) and nowhere else. It is never refreshed by Shepr, never logged and never sent to the phone.
- **Codex**: its own session files, which record the plan limits on every turn.
- **Google** shows Gemini weekly and five-hour usage from `agy usage --json` every five minutes. Sign in to Antigravity on the host first. Separate third-party model pools are excluded.
- **Grok**: the credits line it logs when it starts.
- **Kimi**: only when `KIMI_API_KEY` is set, in Shepr's environment or as that one line in `~/.env` (nothing else in that file is read).

A provider that is not installed is not shown. One that is installed but cannot be read says why on its card (`Sign-in expired`, `Not signed in here`, rate limited). Codex and Grok write their figures only when they run, so after 20 minutes their numbers carry a `~` and the card says when they were measured. The history behind the graphs is Shepr's own (`usage-samples.jsonl`, private to you, pruned), so a new install draws its curves from the day it starts. `SHEPR_USAGE=0` turns the meter off entirely. The pace rules (even spend, banked, the burn-down, the occasional friendly reset) are ported from [Burn Bar](https://github.com/nixfred/burnbar), which does the same job in an Omarchy bar; Shepr does not read Burn Bar's or Omarchy's files.

The page opens with one line of advice (the rules Burn Bar uses, ported): **USE CODEX NEXT**, and why (`32% of its week is banked, about 3d ahead, resets in 4d`), or **USE IT NOW** when a reset is under a day away with budget unspent, or **NOTHING HAS ROOM**. Only a subscription that is ahead of an even spend is ever suggested, one whose 5-hour window is nearly full never is, a snapshot such as Grok needs a bigger margin, and with fewer than two subscriptions there is nothing to choose between, so the line is not shown. Under it, which ones are resting and for how long.

### The watch

A queue of questions tells you who is waiting on you. It says nothing about what your agents have been doing, and an agent started
with its permission prompts switched off never asks first. So the host also reads Claude Code's own session files (`watch.py`:
`~/.claude/projects` on the machine Shepr runs on, read only, nothing in them executed, nothing sent anywhere), and the phone
shows five more things.

<p align="center"><img src="docs/img/watch.png" alt="The watch: the Queue with a quiet agent and a risky command, the Activity sheet, who is burning the plan, and a project's changes" width="100%"></p>

*Captured from the running app against an isolated test session. The sessions, commands and numbers are made up.*

- **Who is burning it** (the Subs tab: **WHO ›** on the Claude card). Each session's share of this host's token use over the last hour, 5 hours
  or 24 hours, biggest first, with its model, the exact tokens written and read, the number of replies, and how much of it was its
  helpers (subagents). A share weighs Claude Code's own per-reply counts: a written token about five times a fresh one read, a
  cached one a tenth, a dearer model more (`SHEPR_BURN_WEIGHTS` changes the model factors). Nobody outside Anthropic knows how a
  plan counts them, so it is shown as a share, never as money. Tap a session that is still open to go to it.
- **Risky commands.** The commands an agent RAN that you would want to know about. Red: a force push, `git reset --hard`,
  `git clean`, `git checkout .`, rewriting history, a recursive delete of a whole tree, writing straight to a disk, a download
  piped into a shell, dropping a table, `terraform destroy` or `kubectl delete`, `tailscale serve` or `funnel`, sending email,
  shutting the machine down. Amber: a force push with a lease, a recursive delete outside a scratch folder, `--no-verify`,
  disabling a service, `chmod 777`, removing packages, publishing a package, pruning containers. Only what a shell would
  actually run is judged: a commit message, a grep pattern or a file being written that merely mentions a command is not. The
  agent's row in the Queue says what it ran in the last hour; the Activity sheet shows the command itself. If you keep permission
  prompts on, the same check runs on the dialog: the confirm sheet says what the approval would allow, and Send stays dead for 2.5
  seconds instead of 0.7.
- **Quiet, and everything stopped.** A working agent whose session has written nothing for 15 minutes (`SHEPR_QUIET_MIN`) is
  marked **quiet** in amber and keeps its place in alphabetical order. Otherwise a working
  row says how long its turn has run. And when nothing is working any more while something waits on you, the top of the Queue
  says **EVERYTHING HAS STOPPED**, since when, and how many are waiting.
- **Activity, and while you were away.** A strip in the Queue draws the last 24 hours as ticks; the sheet behind it lists what
  happened, newest first: questions asked and answered (with the wait), sessions finishing, agents going quiet, full stops, hosts
  dropping out, risky commands, and what you sent from a phone. Open Shepr after 20 minutes or more away and the Queue leads with
  **WHILE YOU WERE AWAY**: what changed since you last looked, and one tap to read it. Kept 7 days in `events.jsonl` (`0600`).
- **Changes.** In a session on the machine Shepr runs on, **±** shows what git says about its project: the branch, what is not
  pushed, the files changed with their added and deleted lines, and the latest commits. Tap a file for its diff. It only reads
  (status, log, diff), with git's optional locks off so it never collides with the agent's own git, and it shows only files git
  itself lists as changed.

Notifications can cover these too (**Settings > Alerts**): **Everything has stopped**, **An agent has gone quiet**, **An agent ran
something risky** (red ones only). A notification names the project and one of the labels above, never a command.
`SHEPR_WATCH=0` switches all of it off.

### A live screen

The toolbar says `live` while the screen is being kept up to date and turns amber (`45s ago`) once it has stopped, so a stale screen cannot pass for a current one. The text stays pinned to the bottom while things reflow under it and never pulls you down while you are scrolled up reading. A session that is not Claude Code carries a small tag (`codex`).

### Model and effort

In a Claude session that is waiting for its next prompt, the **Model** chip next to the text-size buttons (it shows what the session is running, e.g. `Opus·high`) opens a sheet: Fable, Opus, Sonnet or Haiku, and low, medium, high, xhigh or max. It sends `/model <name>` or `/effort <level>` after the usual confirm sheet. Claude Code also saves the choice as its default for new sessions on that host, and the sheet says so. Not offered for Codex, or while the agent is working or waiting on a question.

### Wake a project that is asleep

Tap **Wake…** on a shell project to choose an agent for that workspace. The **Shell & SSH** heading
also offers a searchable list with VIPs first and names sorted A to Z within each group.
Choose **Resume last** or **Fresh session**, then **Claude**, **Codex** or
**Antigravity** on each project. Tapping one shows exactly what will be typed (`claude --continue`, `codex resume --last`, or a plain
`claude` / `codex`) and the directory, and nothing runs until you confirm. It refuses unless that terminal is sitting at an
idle shell prompt, so it can never type into a build, an editor or a running program, and it checks again at the moment you
confirm. Resume is greyed out for a project with no earlier conversation on this host. The commands can be changed with
`SHEPR_CLAUDE_CMD` and `SHEPR_CODEX_CMD` (the tests set them to an echo). Once started, the agent appears in the Queue within seconds.

### Antigravity

Antigravity CLI runs in herdr like any other agent (herdr calls it `agy`; `herdr integration install
antigravity-cli` once per machine). Its sessions are in the Queue with an `AGY` tag, you read and answer them as usual, and Wake and
Existing folder can start it. Three things are its own:

- **Its questions show as waiting.** herdr 0.9.5 reports an agy pane that is showing a permission prompt ("Run this command?" with
  numbered choices) as done, not blocked. Shepr reads the screen of an idle or finished agy, and a live menu of agy's (its options
  right above its `↑/↓ Navigate` hint) makes it a blocked session with that question. Shepr never answers it by itself: you tap the
  option, and it moves there with the arrow keys and Enter, as for every agent.
- **herdr's own panel can say done while the prompt is up.** herdr 0.9.5 finds an agy prompt by looking at the bottom 2 lines of the
  screen, and an agy with a multi-line `statusLine` draws 5 lines under the prompt's hint, so herdr never matches and shows the session as
  idle or done while Shepr (reading 12 lines up) says blocked. To make both say blocked, install the override in
  `docs/herdr-agy-detection-override.toml` at `~/.config/herdr/agent-detection/agy.toml` and run `herdr server reload-agent-manifests`
  (check with `herdr agent explain --file <screen.txt> --agent agy`). It freezes agy detection at that manifest version, so re-check it
  when herdr.dev ships a newer one.
- **Its folder-trust prompt** ("Do you trust the contents of this project?") is pressed for you, once, like Claude Code's
  (`SHEPR_AUTOTRUST=0` turns that off). agy draws that dialog on the terminal's alternate screen, which keeps nothing in scrollback, so
  when a pane's scrollback is empty Shepr reads the screen as drawn.
- **Resume names the conversation.** **Resume last** types `agy --conversation <id>` with the id of the newest Antigravity conversation
  that ran in that folder, read from agy's own `conversation_summaries.db` on the machine Shepr runs on. On another machine that file is
  not read, so there only **Fresh session** (`agy`) is offered for Antigravity; resume it in its terminal with `/resume`.

### Wake

**Viewed & idle > Wake…** lists the idle sessions (all ticked) and one message (default "Continue where you left off.").
**Review** shows every target and the exact text; **Wake them** sends one prompt each, half a second apart. It only
ever touches **idle or finished** sessions: a blocked one is a question waiting on you, and is refused outright, so
this can never answer or approve a dialog. A session that moved on since you looked is skipped. It declines while
the host's load is above its core count.
**Tick-several questions** (Claude's multi-select, `[ ]` boxes): tap the numbers to tick them on your phone, then **Submit…** (or **Next…** inside a multi-question form) shows what will be ticked and which keys go, and you confirm. Each digit is sent as its own keypress, because Claude reads a burst of digits as pasted text and ticks nothing. "Type something" is not tickable from the phone yet.

## Sending

<p align="center"><img src="docs/img/confirm.svg" alt="Tap, prepare, you read it, commit, herdr; a session that moved on is refused" width="100%"></p>

A send is two requests. `prepare` returns exactly what will happen (the keys, the text, which agent, what state it
is in) plus a one-use nonce. `commit` runs it. The preview is bound to the agent's `state_change_seq`: if the agent
moved on while you looked, nothing is sent. A failed send is reported and never retried; a failed write may still
have landed, and the message says so. A dialog with several steps keeps one `state_change_seq`, so at confirm the host also reads
the screen again: keys or words planned for one question are refused if a different question is on screen now, Send now is refused
once its queue line has gone, and Skip and send is refused if another session took the pane. In each case nothing is sent.

- **Words at a numbered question are never typed into it** (a digit would pick an option). Shepr keeps your message in view and offers **Skip and send**: Esc closes the whole question without answering it (in a form with several questions that throws away the answers you already gave, and the confirm sheet says so), Shepr waits up to 20 seconds for it to close, then sends your message as an ordinary prompt. You review both steps first. If the session still shows its question after that, nothing is sent and your words stay in the box.
- Words you type that go into a question's **Type something** row are used up: the box is cleared once they are sent, and the confirm sheet names the question they answer, so a form's second question never takes words meant for its first without you seeing it.
- A blocked agent gets keys, not prompts: option buttons (it works out the ↓ presses from the screen), an
  arrow/Enter/Esc pad, or a typed line. Options that read like approvals are marked amber and the confirm sheet says so.
- An idle agent gets a normal prompt. A working agent only accepts `Esc` (interrupt) or a queued prompt.
- No ctrl-chords from a phone. `SHEPR_READONLY=1` turns every write off.
- What you type in a session's box and do not send is kept for that session on this phone, so moving to another project and back
  finds it again. It never leaves the phone until you press Send.

## Pairing and keys

The phone makes an ECDSA P-256 key with `extractable: false`; it can sign with it and nothing can read it back.
`shepr pair` writes a one-time code (60 bits, 3 minutes, single use, stored hashed) and prints a QR of
`https://<host>:8742/#shepr-pair=XXXX-XXXX-XXXX`. The app scans it, sends its **public** key with the code, and the
host files it in `~/.local/state/shepr/devices.json`, like an `authorized_keys` entry.

Every later request is signed over `time, nonce, method, path, sha256(body)`. The host refuses a replay, a changed
path or method, an old timestamp, an unknown or revoked key. Five wrong codes in a minute locks pairing for a minute.

```
shepr pair [--ttl 180] [--png [qr.png]] [--json] [--no-wait]   # --png writes the QR owner-only; with no name, into a private directory
shepr pair --cancel      # drop a code that is still waiting to be used
shepr devices            # list paired phones with SSH-style SHA256 fingerprints
shepr revoke <name|id>   # sign a phone out now
shepr status [--json]    # is the server up, how many phones, which agents are waiting (read only, needs no server)
shepr fix-boot           # make the installed unit wait for Tailscale at boot and keep retrying
```

**This is not an SSH key.** A home-screen web app cannot speak SSH or hold an OpenSSH key; WebCrypto can. The device
key authenticates the phone to Shepr. Hops from the host to other machines use ordinary SSH keys through herdr's
saved machines. On top of that, every request must come through tailscale from the node owner's login with the right
`Host` header; public funnel traffic, other tailnet users and cross-origin posts are refused.

## More hosts

**Hosts > Scan tailnet** tries `ssh` with this host's key, never prompting, to the online machines that **belong to
you** (nodes shared in from another user are never touched), and reports each as `ready` (herdr found: **Add**),
`needs key` (**Copy key** gives a one-line command that appends this host's public key to `authorized_keys`),
`first connect` (run `ssh host` once and check the fingerprint; Shepr never trusts a new host key on its own),
`no herdr` (checked on the plain PATH and in the login shell), or `unreachable`. Add and on/off go through the same
preview-and-confirm sheet and run `herdr machine add|enable|disable`.

**Automatic adding** is off until you set `SHEPR_AUTOADD=1`. Then the server runs that same scan by itself every five minutes
and saves, without a tap, each node that is running a herdr server, so a new machine shows up in Shepr within minutes of you
starting herdr on it. It is deliberately narrow. It only ever touches your own online Linux and macOS nodes. It only adds a node
whose key already works, whose host key it already knows, and whose **default** session has a server **running** (herdr is
asked with `herdr session list`, which reads and starts nothing). A node that only has herdr installed stays in the scan for the
Add button, because adding starts a server there. It adds at most five a scan, writes each add or failure to the audit log
(`sends.jsonl`, kind `host_add_auto`), and does not retry a failed add for an hour. To stay quiet, a background scan does not log
in again for an hour to a node that answered `no herdr`, `needs key` or `first connect`; the **Scan tailnet** button always asks
everyone. It never removes a machine, and a read-only server never adds one.

**Scanning a LAN as well.** A tailnet says whose a node is; a LAN does not. So the scan reaches into a LAN only when you name the range:
`SHEPR_SCAN_NETS=192.168.1.0/24` (up to four, comma-separated; each must be a private IPv4 range of at most 1024 addresses, `/22` or
smaller, and anything else is refused and said on stderr). Every address that answers on port 22 is then asked with the same strict
probe as a tailnet node: this host's key, no prompt, and a host key this host **already knows**. A machine it has never connected to is
listed as `first connect` and is never offered a key, and it is never trusted on its own. A machine is named by its DNS name when that
name leads back to the same address, otherwise `lan-192-168-1-20`; one saved already (herdr machine, tmux host, or a tailnet peer by the
same name) is not offered again, nor is this machine. A LAN device that takes the connection and never logs in is asked again after half
an hour, not every scan. With `SHEPR_AUTOADD=1` the same gates apply, and a machine known only by its address is never added without a
tap. Off, as before, when `SHEPR_SCAN_NETS` is not set.

### tmux sessions on a machine that has no herdr (read only)

```bash
shepr tmux add buildbox --session work     # ssh buildbox, show only the tmux session "work"
shepr tmux add buildbox --session work --label build      # its name on the phone
shepr tmux list
shepr tmux remove build                    # nothing is changed on that machine
```

`add` reads the machine once to prove it works (the host must already trust this host's key and be a host key it knows: Shepr never
accepts a new one, run `ssh buildbox` once yourself). It then appears in the Hosts tab and the lists: one row for each pane of the session(s)
you named (no `--session`: every session on that machine), named for its session, and **working** when its window printed anything in the
last 15 seconds (`SHEPR_TMUX_WORKING_S`, measured on that machine's own clock) and **idle** otherwise. Open one and you read its text, up to the
last 1,000 lines. That is all it does:

- **Read only, by construction.** No message box, no keys, no Send is drawn for it, and the server refuses a send at prepare. As a last wall
  `run_herdr` itself refuses a tmux host, so no path can reach it. The only commands Shepr runs there are `tmux list-panes` and
  `tmux capture-pane`.
- It is never **blocked** or **done**, so it never enters the Queue, never notifies, and is not counted by the Lock Screen card or the "everything
  has stopped" notice. A tmux pane has no agent state to read: "working" is a guess from output activity, and a quiet build is "idle".
- Only the sessions you named can be read: the pane id is checked against them before the text is fetched.
- ssh keeps one shared connection to the machine for two minutes (`ControlPersist`, a private folder in the state directory), so a poll is
  not a fresh login in that machine's auth log every 15 seconds.
- The text is shown as it is on that screen. The risky-command check of the watch does not look at it.
## Configuration

Every setting is an environment variable on the server. Nothing needs setting for a normal install.

| Variable | Default | What it does |
|---|---|---|
| `SHEPR_NEW_CMD` | `claude` | The command typed to start a Claude session in Start new and Existing folder. Point it at a shell alias of your own to add flags, for example one that runs `claude` with your preferred options. |
| `SHEPR_NEW_AGENT` | `claude` | Default agent selected in Start new -> New project (`claude`, `codex`, or `agy`). |
| `SHEPR_BOSS_ACTIVE` | `<projects>/.nixr/boss-active.json` | Optional override path for the shared Boss Active ledger used to keep dispatched projects in Active (6 h TTL, read-only). |
| `SHEPR_COMMAND_HOST` | local host | Optional host id owning the sticky Command workspace (`Command` under `SHEPR_PROJECTS`). |
| `SHEPR_CLAUDE_CMD` / `SHEPR_CODEX_CMD` / `SHEPR_AGY_CMD` | `claude` / `codex` / `agy` | The commands typed to wake a sleeping Claude, Codex or Antigravity project. |
| `SHEPR_AGY_HOME` | `~/.gemini/antigravity-cli` | Where Antigravity keeps `conversation_summaries.db`, read (read-only) to find the conversation to resume in a folder. |
| `SHEPR_PROJECTS` | `~/Projects` | The base folder Start new creates in and Existing folder lists. |
| `SHEPR_STATE` | `~/.local/state/shepr` | Where paired devices, the audit log, push keys and (with `--tailnet`) the TLS certificate and its key live. Files are mode 0600 in a 0700 folder. |
| `SHEPR_LABEL` | the hostname | The name this machine shows in the app. |
| `SHEPR_OWNER` | this machine's Tailscale login | The one login allowed in over the tailnet. |
| `SHEPR_ALLOW_HOSTS` | none | Extra DNS names (comma separated) accepted in the Host header, for a name of your own in front of the server. |
| `SHEPR_TAILNET` | off | `1` is the same as starting with `--tailnet`. |
| `SHEPR_KEEPALIVE` | on | With `--tailnet`, a phone keeps its TLS connection between requests. `0` answers one request per connection. |
| `SHEPR_TAILNET_DEV` | found | With `--tailnet`, the interface the listener is tied to. Normally the one that holds the tailnet address is found by itself. |
| `SHEPR_URL` | the tailnet name of this machine | The address `shepr pair` prints and puts in the QR. |
| `SHEPR_POLL` | `15` | Seconds between refreshes of herdr's state. |
| `SHEPR_SESSIONS` | all | Which running named herdr sessions on this machine to include: unset or `all` is every one, a comma list (`work,review`) only those, `default` none (just the plain session). The session your `HERDR_SOCKET_PATH` already points at is never listed twice. |
| `SHEPR_AUTOADD` | off | `1` scans your tailnet in the background and saves the nodes that are running herdr (see More hosts). Ignored when `SHEPR_READONLY=1`. |
| `SHEPR_SCAN_S` | `300` | Seconds between those background scans (60 at least). |
| `SHEPR_SCAN_NETS` | off | Private IPv4 ranges (`192.168.1.0/24`, comma-separated, at most four, each at most 1024 addresses) to scan for ssh machines as well as your tailnet (see More hosts). |
| `SHEPR_TMUX_WORKING_S` | `15` | A tmux pane whose window printed within this many seconds is shown as working. |
| `SHEPR_SSH` | `ssh` | The program used to reach tmux hosts. The tests put a stand-in here. |
| `SHEPR_WATCH` | on | `0` switches the watch off: no session files are read, so no burn, no risky commands and no quiet. |
| `SHEPR_WATCH_S` | `60` | Seconds between passes over Claude Code's session files (5 at least). A pass with nothing new costs one `stat` per recent file. |
| `SHEPR_QUIET_MIN` | `15` | Minutes without output after which a working agent is called quiet. |
| `SHEPR_BURN_WEIGHTS` | built in | Model factors for the burn shares, for example `opus=3,sonnet=1,haiku=0.2`. |
| `SHEPR_ALLOW_PROXY` | off | `1` accepts requests that came through a reverse proxy of your own. Without it a forwarded request is refused: one with no tailnet user on it behind `tailscale serve`, any at all with `--tailnet`. |
| `SHEPR_READONLY` | off | `1` turns every write off. |
| `SHEPR_USAGE` | on | `0` turns the subscription meter off. |
| `SHEPR_VAPID_SUB` | this repository's address | The contact the push service sees. |
| `SHEPR_AWAIT_CLEAR_S` | `20` | How many seconds Skip and send waits for a question to close after Esc before it gives up and sends nothing. Claude Code takes a few seconds to take the Esc in. The tests set it to 3. |

The tests also use `SHEPR_LOCAL_ONLY`, `SHEPR_PUSH_ALLOW`, `SHEPR_USAGE_FIXTURE` and `SHEPR_APNS_URL`. They are not for normal use.

## Honest limits

- "Blocked for" is measured: herdr gives an event counter, not a clock. The host polls herdr every 15 s and
  remembers when it first saw each blocked state; for local Claude sessions that were already blocked it uses the
  transcript's last-write time. A leading `≥` means it was already blocked when watching began.
- Tested against an isolated herdr session: the server, the signing scheme (WebCrypto signatures checked by the
  pure-Python verifier), QR generation and scanning (fake camera feed through jsQR), gestures, wake, tick-several
  questions, the text renderer, layout at iPhone 14 size, offline start, and a real tailnet scan. Paired and in use
  on one real iPhone (iOS 18.7); other devices and iOS versions are untested. `Settings > Display > Top spacing` exists because a
  real phone clipped the header.
- Tick-several questions: "Type something" is not tickable from the phone yet.
- Sending a prompt to an idle agent could not be exercised against a real agent in the isolated test session
  (herdr refuses a fake agent that is not the pane's foreground process).
- iOS may delete a Home Screen app's storage if it is removed; the key goes with it. Pair again.
- One Shepr per phone install: the app is served from one origin.
- With `--tailnet`, who may connect is what `tailscale whois` says when the connection opens: the node's owner, on a
  device that carries no tag. A tagged device, another user of your tailnet and a node shared in from somebody else's
  are closed before any TLS, with nothing sent. The answer is believed for two minutes and looked up again at every
  request, also on a connection that is kept, so a device that stops being yours stops being answered within those two
  minutes. The listener is tied to the
  Tailscale interface (Linux, `SO_BINDTODEVICE`); on a system without that it is bound by address alone. It needs
  Tailscale's own interface: with userspace networking there is no address to listen on (stay behind `tailscale serve`
  there). The HTTP server underneath is Python's standard one, which was not written to face a hostile network. Here
  only your own devices get as far as it, and a connection is kept for a second request only when the first was read to
  its last byte, so nothing a web page makes a phone send can be taken for a request of its own (`tests/tailnet_test.py`).
  A refusal that goes out before an upload was read is followed by taking in the rest of the upload (30 s, 16 MB at most), so
  the phone can read why; past those limits it sees a dropped connection instead.
- Another process on the same machine can reach the loopback port directly and is taken for local. It still cannot read
  or send anything: every `/api` call except `hello` and `pair` needs a signature from a paired phone, and pairing needs
  a one-time code from `shepr pair`. Behind `tailscale serve`, the server trusts the header it adds; a request it forwards
  with no user on it (a tagged device) is refused, where before v49 it was taken for a local process.
- `--tailnet` was tested on one Linux host (2026-11-15): `tests/tailnet_test.py` on real sockets with a stand-in `tailscale`
  (who is let in, the request-smuggling cases, deadlines, certificate renewal, rebinding, eight clients at once), and ten
  deliberate breakages of the server, each of which that file caught; the whole browser suite over a real TLS listener on
  the host's tailnet address; from a second machine on the tailnet with curl and headless Chromium, over IPv4 and IPv6;
  from a real tagged device (closed before TLS); `tests/hostile_lan.sh`, from a network namespace that is not on the
  tailnet (refused on IPv4 and IPv6); and an interface deleted and made again under a running server (a dummy one standing
  in for Tailscale's: the old socket was dead, and the listener was back on the next pass). Not tested: tailscaled itself
  restarting under a running server, macOS, and Tailscale without an interface of its own. On an iPhone this way in has
  had far less use than the old one.
- The watch reads Claude Code's session files only, and only on the machine Shepr runs on: Codex sessions and sessions
  on other machines have no burn, no risky-command log and no quiet mark. The list of risky commands is short on
  purpose and is a notice, not a guard: it tells you after the fact, it stops nothing, and a command can be written to
  slip past it. It was tuned on one day of real sessions (107 hits at first, 14 that mattered after tuning).
- Shepr polls every machine that is enabled in your herdr config. Machines you add from the Hosts tab, or that
  `SHEPR_AUTOADD` adds, are limited to your own tailnet nodes and, if you set `SHEPR_SCAN_NETS`, machines on those LAN ranges whose
  host key this host already knows and whose login already accepts its key, but one you added to herdr by hand is yours to vouch for.
  A LAN has no owner to ask, so for those machines "yours" means only that: a key you already trust there.
- The Lock Screen card is a separate native app (`ios/`). Apple ends a card after 8 hours (it leaves the Lock Screen at most 4 hours
  later), allows 160 points of height and 4 KB per update, and budgets pushes per hour, so the host spends the immediate kind only
  when an agent starts or stops waiting on you. A free Apple ID cannot receive pushes: there the card refreshes only while Shepr
  Live is open. Tested: the card in the iOS 27.2 Simulator (iOS draws the Lock Screen presentation with the whole status and
  counting clocks, and the compact and expanded Dynamic Island show the counts and three rows), its layout at both iPhone Lock
  Screen widths, the cipher against RFC 8439, the `cryptography` library and Apple's CryptoKit, the app's signed requests against
  the real server, the host's pushes against a local stand-in for Apple. Not tested: a real push through Apple's servers (it
  needs a paid account) and a real iPhone.

## Layout

```
server.py            static files, /ping, /api, and the shepr CLI (pair|devices|revoke|status). Standard library only.
manifest.json        the Omarchy plugin: Service.qml (asks the CLI), BarWidget.qml (the badge), ShepPanel.qml (the panel), preview.png
usage.py             the subscription meter: Claude, Codex, Grok and Kimi plan usage, measured on the host. Standard library only.
watch.py             the watch: reads Claude Code's own session files for token use, risky commands and last activity. Standard library only.
live.py              feeds the Lock Screen card: builds the status, seals it, pushes it to Apple (curl speaks HTTP/2). Standard library only.
ios/                 the optional native companion, Shepr Live and its Live Activity (Swift, Apple frameworks only). See ios/README.md.
index.html app.css app.js sw.js manifest.webmanifest
icons/               logo.svg, app icons, launch images (iOS shows these before any code runs)
vendor/jsQR.js       the one third-party file: Safari has no BarcodeDetector. Apache-2.0, see vendor/README.md
docs/img/            the graphics above (hand-built SVG) and real screenshots
tests/               the UI suite (ui.mjs), the Python and node suites listed under Testing, fake-session.sh, shots.mjs, hostile_lan.sh
```

State: `~/.local/state/shepr/` (`devices.json`, `seen.json`, `pairing.json`, `usage-samples.jsonl`, `sends.jsonl` audit log, `events.jsonl` activity log, `tls/` with the certificate and its key when the host serves the tailnet itself, and for the Lock Screen card `live.json`, `apns.json`, `AuthKey.p8`), mode 0600.
Logs: `journalctl --user -u shepr -f`. The app shell is fetched network-first (2.5 s, then
cache) so a change shows on the next open and the app still opens offline.
The host also announces the current build (`/api/hello`, `/api/queue`). A Home Screen app can stay alive in iOS
memory for days, so a phone running an older build reloads itself at the first safe moment (on the list, nothing
typed, no sheet open); inside a session it shows an **Update** button instead. It never reloads under your thumb.

## Testing without touching real agents

The node tests need Playwright (`npm i -g playwright`; set `PW_PATH` to its `node_modules` if it lives elsewhere).

```bash
tests/fake-session.sh up                       # isolated herdr session "hrtest" with fake agents
eval "$(tests/fake-session.sh env)"
export SHEPR_LOCAL_ONLY=1 SHEPR_URL=http://localhost:8743 SHEPR_POLL=3   # LOCAL_ONLY: a real machine on your tailnet cannot change a result
export CLAUDE_HOME=$PWD/tests/fixtures/claude-home CODEX_HOME=$PWD/tests/fixtures/codex-home   # fixture skills and conversations
export SHEPR_USAGE_FIXTURE=/tmp/claude-1000/shepr-usage.json   # the Subs page reads the fixture tests/ui.mjs writes
export SHEPR_WATCH_FIXTURE=/tmp/claude-1000/shepr-watch.json SHEPR_WATCH_S=5   # the burn and the risky commands come from the fixture tests/ui.mjs writes
export SHEPR_CLAUDE_CMD='echo STARTED' SHEPR_CODEX_CMD='echo CODEX' SHEPR_NEW_CMD='echo CCC' SHEPR_PROJECTS=/tmp/shepr-projects SHEPR_PUSH_ALLOW=127.0.0.1:9988 SHEPR_AWAIT_CLEAR_S=3
python3 server.py 8743 &
node tests/ui.mjs; node tests/small_screen.mjs; node tests/sw_offline.mjs; node tests/push_sw.mjs; node tests/format.mjs; node tests/draft_commit.mjs; python3 tests/pair_cli_test.py
node tests/tmux_ui.mjs                         # starts its own server (port 8746) with a stand-in ssh; no real machine is asked
node tests/hostbar_ui.mjs                      # starts its own server (port 8747): the top bar shows only answering, unhidden hosts; hide/show; Hosts tab lists all
node tests/agy_ui.mjs                          # starts its own server (port 8749): Antigravity in Wake and Existing folder, rows fit 390 and 375 px
for t in menu_parse server_hardening history push usage ledger status qr_secret live autoadd network_gate plan_host open_folder sessions tailscale_off watch watch_server fixes_v49 tailnet tmux lan_scan trust_confirm agy; do python3 tests/${t}_test.py; done   # pure Python, no server needed
# the host-served mode over a real tailnet listener: start the test server with --tailnet and SHEPR_URL=https://<node>.<tailnet>.ts.net:8743, then
#   SHEPR_TEST_BASE=https://<node>.<tailnet>.ts.net:8743 node tests/ui.mjs     (this machine reaches its own tailnet address)
#   tests/hostile_lan.sh 8743                                                (asks sudo: from a network namespace that is not on the tailnet, the port must be closed)
node tests/shots.mjs                           # regenerates docs/img/screens.png from the RUNNING app
(cd ios && swift test && swift run shepr-live-render /tmp/shepr-render)   # macOS with Xcode: the Lock Screen card, and a 160 pt height check
tests/fake-session.sh down
```

The screenshots are captures, never mocks. The agents and their titles in them are made up.

## Credits and licence

MIT, see `LICENSE`. Built on [herdr](https://herdr.dev) (Apache-2.0) and [jsQR](https://github.com/cozmo/jsQR)
(Apache-2.0, vendored in `vendor/`).
