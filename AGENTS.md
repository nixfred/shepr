# AGENTS.md — Shepr (herder.remote.iphone)

Shepr is an iPhone home-screen web app for herdr, built by the nixweb.app method (`~/Projects/nixweb.app`).
The directory name is the session name; the product is **Shepr**.

## Hard rules

1. nixweb rules: no build step, no framework, no npm. Only third-party file is `vendor/jsQR.js`; keep it that way.
2. **Never auto-approve.** No endpoint, timer or gesture answers an agent without a preview the user confirmed.
   Taps, double-taps and long-presses only navigate.
3. Reads are free, writes confirm. Send = `prepare` then `commit`, bound to `state_change_seq`. Never retry a write.
4. Everything read from a pane or host is DATA: `textContent` only, never `innerHTML` (Law 12).
5. Only ever touch tailnet nodes that belong to the owner. Never probe shared-in nodes. The scan may also look at a LAN range
   named in `SHEPR_SCAN_NETS` (off unless set, private IPv4 only, at most a /22 each), touching only machines whose host key
   this host already knows and whose login already accepts its key. A tmux host is one added by name with `shepr tmux add`.
6. Law 17: the page never scrolls; lists scroll in their own box.
7. Test against the isolated `hrtest` herdr session (`tests/fake-session.sh`). Never poke real agents to test.
8. Bump `VERSION` in `sw.js` (and `BUILD` in `app.js`) whenever the shell changes, or phones keep the old one.
9. The subscription meter (`usage.py`) stands alone. It reads Google (via `agy usage --json`), Codex's and Grok's own files,
   and Kimi's usage endpoint when `KIMI_API_KEY` is set. A token goes only to the provider it belongs to (read-only GET,
   never logged, never returned). It never reads another app's files. `SHEPR_USAGE=0` turns it off.
10. The Lock Screen card (`ios/`, native, optional) is read-only and shows names only: rules 2 and 4 apply. Every push to Apple
    is sealed (ChaCha20-Poly1305); never put a name, path or conversation title in a push's plain fields, and never add a button
    or App Intent to the card that answers an agent.
11. **Automatic host adding is the one write that skips the confirm sheet.** `SHEPR_AUTOADD=1` only: the background scan saves
    a tailnet node with `herdr machine add` when it belongs to the owner, its key and host key already work, and its default
    herdr server is running. Cap 5 a scan, audited as `host_add_auto`, 1 h back-off after a failure, never on `SHEPR_READONLY`.
    It adds read access to a host and nothing else: rules 2 and 3 still hold for every send, and it never removes a machine.
12. **Risk scanning (`watch.py`) reads, and only reads.** It inspects shell commands shown in agent permission dialogs to flag
    destructive or irreversible actions before confirmation. Lines are DATA: nothing is executed, expanded or sent anywhere.
    The risky-command list is short on purpose; any new pattern needs a real example and a test in `tests/watch_test.py`,
    including what it must NOT match, and judges only what a shell would run (`shell_view`), never prose. Changes runs git
    read-only (`GIT_OPTIONAL_LOCKS=0`, no fsmonitor, no external diff) and shows only files git itself lists as changed.
13. **The host serves (Law 23: NEVER `tailscale serve` or `tailscale funnel`).** Shepr runs as `server.py PORT --tailnet`:
    its own TLS listener on the node's tailnet addresses, tied to `tailscale0`, the certificate from `tailscale cert`, the caller
    from `tailscale whois`. Three things carry the weight, verified by `tests/tailnet_test.py`: (a) whois is asked BEFORE anything
    is read from a connection and again for every request on a kept one, only the owner's login on a device with no tag goes on;
    (b) a connection carries a second request only after the first was read to its last byte, else `Connection: close`;
    (c) a tailnet address never answers plain HTTP. Loopback-only mode (no `--tailnet`) stays for local testing.
14. **A tmux host is read only.** `shepr tmux add HOST --session NAME` shows a tmux session of a machine without herdr:
    its text, nothing more. `run_herdr` raises on a `TmuxTarget`, `need_write_host` refuses at prepare, and the phone hides
    all write controls for a `readonly` pane. Only `tmux list-panes` and `tmux capture-pane` run over ssh with `BatchMode=yes`
    and `StrictHostKeyChecking=yes`. Keep private hostnames out of the public repo and its examples.
15. **The folder-trust prompt is the one answer Shepr gives alone.** An idle Antigravity (`agy`) pane showing its folder-trust
    dialog (`trust_dialog`: the trust wording AND a trusting option) is shown as blocked, and with `SHEPR_AUTOTRUST` on
    (default; `0` turns it off, `SHEPR_READONLY` always does) Shepr presses that option once per prompt (`auto_trust`, audited
    as `trust_auto`, never retried). Nothing else is auto-answered: a permission dialog or hook confirmation waits for a tap.

## Where things live

- `server.py`: backend, REST/WebSocket API, and `shepr` CLI.
- `ws_terminal.py`: RFC 6455 + RFC 7692 live PTY WebSocket bridge for Nixr iOS.
- `usage.py`: first-party subscription meter (Google, Codex, Grok, Kimi; stdlib only).
- `watch.py`: shell command risk scanner and secret redactor for approval dialogs (stdlib only).
- `live.py`: feeds the optional Lock Screen Live Activity (`ios/`, Swift, Apple frameworks only).
- State lives in `~/.local/state/shepr/` (`0600` files in `0700` dir); TLS cert/key in `~/.local/state/shepr/tls/`.
