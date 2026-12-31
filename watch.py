"""Shepr's shell command risk scanner and secret redactor for approval dialogs.

Inspects commands shown in agent permission prompts to warn before destructive or
irreversible actions (force pushes, recursive deletes, table drops, credential leaks).
Lines are treated strictly as data: nothing is executed or expanded. Standard library only.
"""
import re

# ---------------------------------------------------------------------------------------------------------------- risk
# (level, what a person would call it, pattern). "danger" is hard or impossible to undo, or reaches outside the machine in a way that
# cannot be taken back; "note" is worth knowing. Danger is looked for before note; the first match is the answer. Deliberately a
# short list of things that matter, tuned on real sessions: a scanner that cries at every `rm` or `sudo` is one nobody reads.
_SEP = r"(?:^|[;&|(`\n]|\$\(|\bthen\b|\bdo\b|\bsudo\b(?:[ \t]+-\w+)*|\bxargs\b(?:[ \t]+-\w+)*)[ \t]*(?:[A-Za-z_]\w*=\S*[ \t]+)*"   # where a command can start inside a shell line (after any VAR=value in front of it)
_WIDE = r"(?:/|~|~/|\$HOME/?|\$\{HOME\}/?|/\*|\*|\.|\.\./?|/home/?|/etc/?|/usr/?|/var/?|/opt/?|/boot/?)"   # a target that is a whole tree
_REAL = r"(?:/(?!tmp/|var/tmp/|dev/shm/|run/user/|home/[^/\s]+/\.cache/)|(?:~|\$HOME|\$\{HOME\})/(?!\.cache/))\S"                             # a path that is plainly not a scratch folder
RISK = [
    ("danger", "force push", re.compile(_SEP + r"git\b[^;&|\n]*\bpush\b[^;&|\n]*(?:\s--force(?![\w-])|\s-[a-zA-Z]*f[a-zA-Z]*\b|\s\+[\w./-]+)")),
    ("danger", "discarded local changes (git reset --hard)", re.compile(_SEP + r"git\b[^;&|\n]*\breset\b[^;&|\n]*--hard\b")),
    ("danger", "deleted untracked files (git clean)", re.compile(_SEP + r"git\b[^;&|\n]*\bclean\b[^;&|\n]*\s-[a-zA-Z]*f")),
    ("danger", "discarded working changes (git checkout or restore .)", re.compile(_SEP + r"git\b[^;&|\n]*\b(?:checkout\s+(?:--\s+)?\.|restore\s+(?:(?:--worktree|-W|--source=\S+)\s+)*\.)(?:\s|$)")),
    ("danger", "rewrote git history", re.compile(_SEP + r"git\b[^;&|\n]*\b(?:filter-branch|filter-repo)\b")),
    ("danger", "recursive delete of a whole tree", re.compile(_SEP + r"rm\b(?=[^;&|\n]*\s-[a-zA-Z]*[rR])[^;&|\n]*\s" + _WIDE + r"(?:\s|$|[;&|])")),
    ("danger", "wrote straight to a disk", re.compile(_SEP + r"(?:mkfs(?:\.\w+)?|wipefs|shred)\s|" + _SEP + r"dd\b[^;&|\n]*\bof=/dev/(?!null\b|zero\b|stdout\b|stderr\b)")),
    ("danger", "piped a download into a shell", re.compile(_SEP + r"(?:curl|wget)\b[^;&\n]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b")),
    ("danger", "destroyed infrastructure", re.compile(_SEP + r"(?:terraform\b[^;&|\n]*\bdestroy\b|kubectl\s+(?:-\S+\s+)*delete\b|gh\s+repo\s+delete\b)")),
    ("danger", "published a port (tailscale serve or funnel)", re.compile(_SEP + r"(?:\S*/)?tailscale\s+(?:--?\S+\s+)*(?:serve|funnel)\b(?![^;&|\n]*(?:^|\s)(?:status|off|reset|get-config)(?:\s|$|[;&|]))")),
    ("danger", "sent email", re.compile(_SEP + r"(?:msmtp\s|sendmail\s|himalaya\b[^;&|\n]*\bsend\b|mail\s+-s\s|hey\s+(?:compose|reply|forward|bulk-reply)\b)")),
    ("danger", "shut the machine down", re.compile(_SEP + r"(?:(?:reboot|poweroff|halt)\s*(?:$|[;&|)\n]|-\w)|shutdown\s+(?:-[hrP]\b|now\b|\+\d)|systemctl\s+(?:-\S+\s+)*(?:reboot|poweroff|halt)\b)")),
    ("note", "force push (with lease)", re.compile(_SEP + r"git\b[^;&|\n]*\bpush\b[^;&|\n]*--force-with-lease\b")),
    ("note", "recursive delete outside a scratch folder", re.compile(_SEP + r"rm\b(?=[^;&|\n]*\s-[a-zA-Z]*[rR])[^;&|\n]*?\s" + _REAL)),
    ("note", "skipped git hooks (--no-verify)", re.compile(_SEP + r"git\b[^;&|\n]*\b(?:commit|push)\b[^;&|\n]*--no-verify\b")),
    ("note", "disabled a service", re.compile(_SEP + r"systemctl\s+(?:-\S+\s+)*(?:disable|mask)\s")),   # a plain stop is deploy routine; these two outlive a reboot
    ("note", "made files world-writable", re.compile(_SEP + r"chmod\s+(?:-\S+\s+)*(?:[0-7]?777|a\+rwx|o\+w)\s")),
    ("note", "removed packages", re.compile(_SEP + r"(?:pacman\s+-R\w*|yay\s+-R\w*|apt(?:-get)?\s+(?:remove|purge)|dnf\s+remove|brew\s+uninstall)\s")),
    ("note", "published a package or release", re.compile(_SEP + r"(?:npm\s+publish|cargo\s+publish|twine\s+upload|gem\s+push|gh\s+release\s+create)\b")),
    ("note", "pruned containers or volumes", re.compile(_SEP + r"docker\s+(?:system\s+prune|volume\s+(?:rm|prune)|rm\s+-[a-zA-Z]*f)\b")),
]
_LEVELS = ("danger", "note")
# Judged on the command as written, quotes and here-documents included: SQL reaches a database client AS a quoted string or a
# here-document, so that is exactly where it has to be looked for. It must follow a database client on the same command.
RISK_RAW = [
    ("danger", "dropped a table or database", re.compile(r"\b(?:psql|sqlite3?|mysql|mariadb|duckdb|clickhouse-client|wrangler\s+d1)\b[\s\S]{0,600}?\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\s+\S", re.I)),
]
HEREDOC = re.compile(r"<<-?\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1")
HEREDOC_TO_SHELL = re.compile(r"(?:^|[;&|(]\s*|\s)(?:bash|sh|zsh|dash|ssh)\b[^|;&]*<<|<<[^;&\n]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b")
HEREDOC_TO_DB = re.compile(r"(?:^|[;&|(]\s*|\s)(?:psql|sqlite3?|mysql|mariadb|duckdb|clickhouse-client)\b[^|;&]*<<")
# A quoted string is run as code only when what it is handed to is a shell (or it is the target of an rm). Anywhere else it is
# something being TALKED about: a commit message, a grep pattern, an echo, a line of Python.
SHELLISH = re.compile(r"(?:^|[\s;&|(])(?:ssh|bash|sh|zsh|dash|fish|eval|su|watch|parallel)\b")
RM_CMD = re.compile(r"(?:^|[\s;&|(])rm\b")


def strip_heredocs(cmd, also=None):
    """The command without here-documents that are only DATA (a file being written, a script for Python). One fed to a shell
    stays, and so does one fed to whatever `also` matches."""
    lines, out, i = cmd.split("\n"), [], 0
    while i < len(lines):
        out.append(lines[i])
        m = HEREDOC.search(lines[i])
        if not m:
            i += 1
            continue
        delim = m.group(2)
        end = next((k for k in range(i + 1, len(lines)) if lines[k].strip() == delim), None)
        if end is None:   # e.g. `1 << n` in arithmetic or quotes: no matching terminator line, so do not swallow the rest of the command
            i += 1
            continue
        keep = bool(HEREDOC_TO_SHELL.search(lines[i]) or (also and also.search(lines[i])))
        if keep:
            out.extend(lines[i + 1:end])
        i = end + 1
    return "\n".join(out)


def shell_view(cmd):
    """What a shell would actually RUN: here-documents that are data are gone, and so is the inside of every quoted string that is
    not handed to a shell. A commit message or a grep pattern that merely mentions a command then says nothing; the same words
    handed to ssh or `bash -c` still do."""
    cmd = strip_heredocs(cmd).replace("\\\n", " ")
    out, seg, size, i, n = [], 0, 0, 0, len(cmd)
    while i < n:
        c = cmd[i]
        if c == "\\" and i + 1 < n:
            piece = cmd[i:i + 2]
            out.append(piece)
            size += 2
            i += 2
            continue
        if c in "'\"":
            j = i + 1
            while j < n and cmd[j] != c:
                if c == '"' and cmd[j] == "\\":
                    j += 1
                j += 1
            seg_text = "".join(out)[seg:]
            # kept words handed to a shell start a command of their own (a newline in front), so `ssh box 'x'` is judged as `x` would be;
            # a quoted argument to `rm` stays inline on the same command line so subsequent flags/targets remain visible to the rm rules.
            if SHELLISH.search(seg_text):
                piece = "\n" + cmd[i + 1:j] + "\n"
            elif RM_CMD.search(seg_text):
                piece = " " + cmd[i + 1:j] + " "
            else:
                piece = "_"
            out.append(piece)
            size += len(piece)
            i = j + 1
            continue
        out.append(c)
        size += 1
        if c in ";&|\n":
            seg = size
        i += 1
    return re.sub(r"\n+", "\n", "".join(out))


def risk_scan(cmd):
    """The one thing most worth knowing about a shell command, as (level, label), or None. Never executes or expands anything."""
    if not isinstance(cmd, str) or not cmd.strip():
        return None
    cmd = cmd[:12000]
    text = shell_view(cmd)
    raw = strip_heredocs(cmd, also=HEREDOC_TO_DB)   # quotes kept, and a here-document only when it feeds a shell or a database client
    for want in _LEVELS:
        for level, label, rx in RISK:
            if level == want and rx.search(text):
                return level, label
        for level, label, rx in RISK_RAW:
            if level == want and rx.search(raw):
                return level, label
    return None


SENSITIVE_PATH = re.compile(r"(?:^|/)(?:\.ssh/|\.aws/|\.gnupg/|\.env(?:\.[\w.-]+)?$|credentials(?:\.json)?$|id_(?:rsa|ed25519|ecdsa)\b)|^/etc/(?:sudoers|passwd|shadow|ssh/)")


# A command line can carry a credential (a token in a header, a password in a URL). The command is kept so a person can see what
# ran, but what looks like a secret is cut out before it is stored or sent to a phone. Deliberately greedy: a false cut costs
# nothing, a kept token would sit in a log.
SECRET_AFTER = re.compile(r"(?i)(bearer\s+|authorization:\s*(?:\w+\s+)?|(?:^|[?&\s\"';|(])(?:[A-Za-z0-9_]*?(?:token|secret|password|passwd|api_key|apikey|access_key)|(?:[A-Za-z0-9_]*_)?key)=|://[^/\s:@]+:)([^\s&\"'@]{4,})")
SECRET_TOKEN = re.compile(r"(?i:\b(?:sk|pk|rk|ghp|gho|ghu|ghs|github_pat|glpat|xox[abprs]|tskey|hf|npm)[-_][A-Za-z0-9_\-]{10,})|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b[A-Fa-f0-9]{40,}\b|\b[A-Za-z0-9+/]{48,}={0,2}")


def redact(s):
    return SECRET_TOKEN.sub("[cut]", SECRET_AFTER.sub(lambda m: m.group(1) + "[cut]", s))


def one_line(s, n):
    s = re.sub(r"[\x00-\x1f\x7f]+", " ", s).strip()
    return s if len(s) <= n else s[: n - 1].rstrip() + "…"
