/**
 * swamp-hub-claim: the first-run claim page of a fresh swamp Hub
 * (see "First-run claim" in the serve README). A stdlib-only Python 3 HTTP service, copied to the
 * Hub by `@ehazlett/swamp/serve-hub` in claim mode and run as the service
 * account on loopback, behind the Hub's HAProxy, while the serve cannot run
 * (an OAuth serve needs an admin, and an unclaimed Hub has none).
 *
 * A visitor enters the claim code and presses the button. The service runs
 * the Hub's own `swamp auth login` for that attempt under a pseudo-terminal
 * (`script`), with a config directory of its own, and shows the Swamp Club
 * code and link. The first attempt whose sign-in completes takes the claim
 * lock (an exclusive create): its sign-in becomes the Hub's, its account the
 * only admin and admitted user in serve.yaml, and `claimed.json` starts the
 * serve (a systemd path unit). The service then passes the serve's own
 * device sign-in on to the claimer's browser only, and exits once the serve
 * is ready. Nothing it records or logs holds a code, token or key.
 *
 * The text below is the script itself: no backtick or dollar-brace in it.
 */
export const claimService = String.raw`#!/usr/bin/python3
"""swamp-hub-claim: the first-run claim page of a fresh swamp Hub."""
import hashlib
import hmac
import json
import os
import re
import secrets
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CFG = json.load(open(sys.argv[1]))
ROOT = CFG["root"]
CLAIM = ROOT + "/claim"
LOCK = CLAIM + "/lock"
CLAIMED = CLAIM + "/claimed.json"
DONE = CLAIM + "/done"
ATTEMPTS = CLAIM + "/attempts"
TEMPLATE = CLAIM + "/serve.yaml.in"
SERVE_YAML = ROOT + "/repo/.swamp/serve.yaml"
PLACEHOLDER = '"__CLAIMER__"'
USER_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\r")
CODE_RE = re.compile(r"Code\s+([A-Z0-9][A-Z0-9-]{3,31})\b")
URI_RE = re.compile(r"URL\s+(https?://[^\s\x00-\x1f]{1,300})")
SERVE_RE = re.compile(r"visit (https?://\S{1,300}) and verify code: ([A-Za-z0-9-]{4,32})")
ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789"
MAX_ATTEMPTS = int(CFG.get("maxAttempts", 4))
STATE = threading.Lock()
attempts = {}  # session digest -> Attempt
failures = {}  # address -> [times]
failures_total = [0]
setup = {"state": "none", "error": None}
relay = {"serve": None, "ready": False}


def log(event, **fields):
    print(json.dumps(dict(event=event, **fields)), flush=True)


def now():
    return time.time()


def env(config_dir):
    return {
        "PATH": CFG.get("path", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": ROOT,
        "SWAMP_HOME": ROOT + "/home",
        "SWAMP_CONFIG_DIR": config_dir,
        "SWAMP_NO_TELEMETRY": "1",
        "NO_COLOR": "1",
        "BROWSER": "/bin/false",
        "TERM": "dumb",
        "LANG": "C.UTF-8",
    }


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def normal_code(code):
    return "".join(c for c in str(code).upper() if c in ALPHABET)


def read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except FileNotFoundError:
        return None


def write_atomic(path, text):
    tmp = path + ".new"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def owned():
    """An admin exists when serve.yaml names one and no claim made it."""
    if os.path.exists(CLAIMED) or os.path.exists(LOCK):
        return False
    try:
        with open(SERVE_YAML) as f:
            text = f.read()
    except FileNotFoundError:
        return False
    for line in text.splitlines():
        m = re.match(r"^\s*admins:\s*(.*)$", line)
        if m and m.group(1).strip() not in ("", "[]"):
            return True
    return False


def window_open():
    return now() < float(CFG["windowEnds"])


class Attempt:
    def __init__(self, session, address):
        self.id = secrets.token_hex(8)
        self.session = session
        self.address = address
        self.dir = ATTEMPTS + "/" + self.id
        self.state = "starting"
        self.user_code = None
        self.uri = None
        self.proc = None
        self.started = now()

    def view(self):
        return {"state": self.state, "userCode": self.user_code, "uri": self.uri}

    def start(self):
        os.makedirs(ATTEMPTS, mode=0o700, exist_ok=True)
        os.mkdir(self.dir, 0o700)
        cmd = shlex.join([CFG["binary"], "auth", "login", "--club", CFG["club"]])
        self.proc = subprocess.Popen(
            [CFG.get("script", "script"), "-qec", cmd, "/dev/null"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, env=env(self.dir), cwd=self.dir,
            start_new_session=True)
        threading.Thread(target=self.run, daemon=True).start()

    def stop(self):
        if self.proc and self.proc.poll() is None:
            try:
                os.killpg(self.proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        shutil.rmtree(self.dir, ignore_errors=True)

    def run(self):
        out = ""
        while True:
            chunk = self.proc.stdout.read1(4096)
            if not chunk:
                break
            if len(out) < 65536:
                out += ANSI_RE.sub("", chunk.decode("utf-8", "replace"))
            if self.user_code is None:
                code, uri = CODE_RE.search(out), URI_RE.search(out)
                if code and uri:
                    self.user_code, self.uri = code.group(1), uri.group(1)
                    self.state = "waiting"
        rc = self.proc.wait()
        if self.state in ("lost", "cancelled"):
            return
        if rc != 0:
            self.state = "failed"
            log("attempt-failed", attempt=self.id, exit=rc)
            self.stop()
            return
        user = whoami(self.dir)
        if user is None:
            self.state = "failed"
            log("attempt-failed", attempt=self.id, reason="whoami")
            self.stop()
            return
        commit(self, user)


def whoami(config_dir):
    try:
        out = subprocess.run(
            [CFG["binary"], "auth", "whoami", "--json"], env=env(config_dir),
            cwd=ROOT, capture_output=True, timeout=60, check=True).stdout
        user = json.loads(out).get("username")
    except (subprocess.SubprocessError, ValueError, OSError):
        return None
    return user if isinstance(user, str) and USER_RE.match(user) else None


def commit(attempt, user):
    with STATE:
        if owned():
            attempt.state = "lost"
            attempt.stop()
            return
        # The lock appears whole or not at all: written aside, then linked,
        # which fails when a lock exists (the one decision of the claim).
        record = {"attempt": attempt.id, "user": user,
                  "session": attempt.session, "address": attempt.address,
                  "at": int(now()), "windowId": CFG["windowId"]}
        tmp = LOCK + "." + attempt.id
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(json.dumps(record))
            f.flush()
            os.fsync(f.fileno())
        try:
            os.link(tmp, LOCK)
        except FileExistsError:
            attempt.state = "lost"
            attempt.stop()
            log("attempt-lost", attempt=attempt.id)
            return
        finally:
            os.unlink(tmp)
        attempt.state = "won"
        for other in list(attempts.values()):
            if other is not attempt and other.state in ("starting", "waiting"):
                other.state = "lost"
                other.stop()
    log("claimed", attempt=attempt.id, user=user, address=attempt.address)
    threading.Thread(target=finish_loop, daemon=True).start()


def finish():
    """Everything after the lock, for the lock's claimer only; repeatable."""
    lock = read_json(LOCK)
    user = lock["user"]
    if not USER_RE.match(user):
        raise RuntimeError("user")
    src = ATTEMPTS + "/" + lock["attempt"]
    config = ROOT + "/config"
    if os.path.isdir(src):
        for name in os.listdir(src):
            if os.path.isdir(config + "/" + name) and not os.path.islink(config + "/" + name):
                shutil.rmtree(config + "/" + name)
            os.replace(src + "/" + name, config + "/" + name)
        shutil.rmtree(src, ignore_errors=True)
    if not os.path.exists(config + "/auth.json"):
        raise RuntimeError("sign-in-missing")
    shutil.rmtree(ATTEMPTS, ignore_errors=True)
    if not os.path.isdir(ROOT + "/repo/.swamp"):
        r = subprocess.run(
            [CFG["binary"], "repo", "init", "repo", "--tool", "none", "--json"],
            env=env(config), cwd=ROOT, capture_output=True, timeout=300)
        if r.returncode != 0 or not os.path.isdir(ROOT + "/repo/.swamp"):
            raise RuntimeError("repo-init")
    with open(TEMPLATE) as f:
        template = f.read()
    if template.count(PLACEHOLDER) != 2:
        raise RuntimeError("template")
    write_atomic(SERVE_YAML, template.replace(PLACEHOLDER, json.dumps(user)))
    write_atomic(CLAIMED, json.dumps({
        "user": user, "attempt": lock["attempt"], "at": lock["at"],
        "address": lock["address"], "windowId": lock["windowId"]}) + "\n")


def finish_loop():
    while True:
        try:
            setup["state"] = "running"
            if not os.path.exists(CLAIMED):
                finish()
            setup["state"], setup["error"] = "done", None
            log("setup-done")
            break
        except Exception as error:  # noqa: BLE001
            code = str(error) if re.match(r"^[a-z-]{1,40}$", str(error)) else "failed"
            setup["state"], setup["error"] = "failed", code
            log("setup-failed", reason=code)
            time.sleep(float(CFG.get("retrySeconds", 30)))
    relay_loop()


def serve_ready():
    try:
        with urllib.request.urlopen(
                "http://127.0.0.1:%d/ready" % int(CFG["servePort"]), timeout=5) as r:
            return r.status == 200
    except Exception:  # noqa: BLE001
        return False


def serve_sign_in(since):
    try:
        out = subprocess.run(
            [CFG.get("journalctl", "journalctl"), "-u", CFG["serveUnit"] + ".service",
             "--since", "@%d" % since, "-o", "cat", "--no-pager"],
            capture_output=True, timeout=30).stdout.decode("utf-8", "replace")
    except (subprocess.SubprocessError, OSError):
        return None
    found = SERVE_RE.findall(out)
    return {"uri": found[-1][0], "userCode": found[-1][1]} if found else None


def relay_loop():
    lock = read_json(LOCK)
    since = int(lock["at"]) - 5
    while not serve_ready():
        relay["serve"] = serve_sign_in(since)
        time.sleep(float(CFG.get("pollSeconds", 2)))
    relay["ready"] = True
    write_atomic(DONE, "%d\n" % int(now()))
    log("serve-ready")
    # Long enough for the claimer's page to see it, then the serve takes over.
    time.sleep(float(CFG.get("lingerSeconds", 10)))
    os._exit(0)


def address_of(handler):
    forwarded = handler.headers.get("X-Forwarded-For")
    if forwarded:
        return forwarded.split(",")[-1].strip()[:64]
    return handler.client_address[0]


PAGE = """<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Claim this Hub</title><style>
body{font-family:system-ui,sans-serif;background:#0c0e0c;color:#dce6dc;display:flex;
min-height:100vh;margin:0;align-items:center;justify-content:center}
main{max-width:34rem;padding:2rem}h1{font-size:1.4rem;margin:0 0 1rem}
p{line-height:1.5;color:#aab9aa}input{font:inherit;padding:.5rem;width:100%;box-sizing:border-box;
background:#1e241e;color:inherit;border:1px solid #3a463a;border-radius:4px;letter-spacing:.1em}
button{font:inherit;margin-top:1rem;padding:.6rem 1rem;border:0;border-radius:4px;
background:#5fbf73;color:#0c0e0c;cursor:pointer}code{background:#1e241e;padding:.1rem .3rem;border-radius:3px}
.err{color:#e6a0a0}a{color:#8fd19e}
</style></head><body><main id="m"><h1>Claim this Hub</h1><p>Loading...</p></main>
<script>
const m = document.getElementById("m");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
let note = "";
function show(h) { m.innerHTML = "<h1>Claim this Hub</h1>" + h + (note ? "<p class=err>" + esc(note) + "</p>" : ""); }
async function start(ev) {
  ev.preventDefault();
  const code = document.getElementById("code").value;
  const r = await fetch("/claim/start", {method: "POST", headers: {"Content-Type": "application/json"},
    body: JSON.stringify({code})});
  const j = await r.json().catch(() => ({}));
  note = r.ok ? "" : (j.error || "refused");
  tick();
}
function link(uri, code) {
  return "<p>Open <a href='" + esc(uri) + "' target=_blank rel=noopener>" + esc(uri) +
    "</a> and approve the code <code>" + esc(code) + "</code> in Swamp Club.</p>";
}
async function tick() {
  let j;
  try {
    const r = await fetch("/claim/status", {cache: "no-store"});
    j = await r.json();
  } catch (e) { location.href = DASHBOARD; return; }
  if (j.state === "claimed" && j.you) {
    if (j.ready) { location.href = DASHBOARD; return; }
    if (j.setup === "failed") show("<p class=err>Setting up the Hub failed (" + esc(j.error) + "). It is retried; an operator can read the claim unit's log.</p>");
    else if (j.serve) show("<p>You have claimed this Hub as <code>" + esc(j.user) + "</code>.</p><p>One more approval: the Hub's own sign-in.</p>" + link(j.serve.uri, j.serve.userCode));
    else show("<p>You have claimed this Hub as <code>" + esc(j.user) + "</code>. Starting it...</p>");
  } else if (j.state === "claimed" || j.state === "owned") {
    show("<p>This Hub has been claimed.</p>");
  } else if (j.attempt && j.attempt.state === "waiting") {
    show(link(j.attempt.uri, j.attempt.userCode) + "<p>Whoever approves it owns this Hub and is its admin.</p>");
  } else if (j.attempt && j.attempt.state === "starting") {
    show("<p>Starting the Swamp Club sign-in...</p>");
  } else if (j.state === "closed") {
    show("<p>The claim window has closed. An operator opens a new one by running the Hub's install again.</p>");
  } else {
    const was = j.attempt ? "<p class=err>The last sign-in did not complete (" + esc(j.attempt.state) + ").</p>" : "";
    if (!document.getElementById("code")) {
      show(was + "<p>This Hub has no owner yet. Enter the claim code from the install, then sign in with Swamp Club: that account becomes the Hub's admin.</p>" +
        "<form id=f><input id=code autocomplete=off placeholder=XXXX-XXXX-XXXX-XXXX><button>Claim this Hub with Swamp Club</button></form>");
      document.getElementById("f").onsubmit = start;
    }
  }
  setTimeout(tick, 2000);
}
const DASHBOARD = "__DASHBOARD__";
tick();
</script></body></html>"""


class Handler(BaseHTTPRequestHandler):
    server_version = "swamp-hub-claim"
    sys_version = ""

    def log_message(self, *args):
        pass

    def session(self):
        for part in self.headers.get("Cookie", "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == "swamp_claim" and re.match(r"^[A-Za-z0-9_-]{20,64}$", v):
                return v
        return None

    def reply(self, status, body, ctype="application/json", cookie=None):
        data = body.encode() if isinstance(body, str) else body
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy",
                         "default-src 'none'; script-src 'unsafe-inline'; "
                         "style-src 'unsafe-inline'; connect-src 'self'; "
                         "form-action 'self'; frame-ancestors 'none'")
        if cookie:
            secure = "; Secure" if self.headers.get("X-Forwarded-Proto") == "https" else ""
            self.send_header("Set-Cookie", "swamp_claim=" + cookie +
                             "; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400" + secure)
        self.end_headers()
        self.wfile.write(data)

    def json(self, status, obj, cookie=None):
        self.reply(status, json.dumps(obj), cookie=cookie)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/claim/status":
            return self.json(200, self.status())
        if path.startswith("/api/") or self.headers.get("Upgrade"):
            return self.json(503, {"error": "this Hub is not claimed yet"})
        page = PAGE.replace("__DASHBOARD__", "/dashboard/" if CFG.get("dashboard") else "/")
        self.reply(200, page, "text/html; charset=utf-8")

    def status(self):
        token = self.session()
        mine = digest(token) if token else None
        lock = read_json(LOCK)
        if lock is not None:
            if mine and hmac.compare_digest(lock["session"], mine):
                return {"state": "claimed", "you": True, "user": lock["user"],
                        "setup": setup["state"], "error": setup["error"],
                        "serve": relay["serve"], "ready": relay["ready"]}
            return {"state": "claimed"}
        if owned():
            return {"state": "owned"}
        out = {"state": "open" if window_open() else "closed"}
        a = attempts.get(mine) if mine else None
        if a is not None:
            out["attempt"] = a.view()
        return out

    def do_POST(self):
        if self.path != "/claim/start":
            return self.json(404, {"error": "not found"})
        origin = self.headers.get("Origin")
        host = self.headers.get("Host", "")
        if origin and origin.split("://", 1)[-1] != host:
            return self.json(403, {"error": "origin"})
        if not self.headers.get("Content-Type", "").startswith("application/json"):
            return self.json(415, {"error": "json only"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(min(length, 4096)) or b"{}")
            code = normal_code(body.get("code", ""))
        except (ValueError, AttributeError):
            return self.json(400, {"error": "bad request"})
        address = address_of(self)
        with STATE:
            if os.path.exists(LOCK):
                return self.json(409, {"error": "this Hub has been claimed"})
            if owned():
                return self.json(409, {"error": "this Hub already has an admin"})
            if not window_open():
                return self.json(403, {"error": "the claim window has closed"})
            recent = [t for t in failures.get(address, []) if now() - t < 900]
            failures[address] = recent
            if len(recent) >= 5 or failures_total[0] >= 100:
                return self.json(429, {"error": "too many wrong codes; try later"})
            if not hmac.compare_digest(digest(code), CFG["codeSha256"]):
                recent.append(now())
                failures_total[0] += 1
                log("wrong-code", address=address)
                return self.json(403, {"error": "wrong claim code"})
            live = [a for a in attempts.values() if a.state in ("starting", "waiting")]
            token = self.session()
            mine = digest(token) if token else None
            if mine and mine in attempts and attempts[mine].state in ("starting", "waiting"):
                return self.json(200, {"attempt": attempts[mine].view()})
            if any(a.address == address for a in live):
                return self.json(429, {"error": "a sign-in from this address is in progress"})
            if len(live) >= MAX_ATTEMPTS:
                return self.json(429, {"error": "too many sign-ins in progress; try later"})
            token = secrets.token_urlsafe(32)
            mine = digest(token)
            attempt = Attempt(mine, address)
            attempts[mine] = attempt
            try:
                attempt.start()
            except OSError:
                attempt.state = "failed"
                return self.json(500, {"error": "could not start the sign-in"})
        log("attempt-started", attempt=attempt.id, address=address)
        return self.json(200, {"attempt": attempt.view()}, cookie=token)


def main():
    if os.path.exists(DONE):
        log("already-done")
        return
    if os.path.exists(LOCK):
        threading.Thread(target=finish_loop, daemon=True).start()
    else:
        shutil.rmtree(ATTEMPTS, ignore_errors=True)
    server = ThreadingHTTPServer(("127.0.0.1", int(CFG["port"])), Handler)
    server.daemon_threads = True
    log("listening", port=int(CFG["port"]), windowEnds=int(CFG["windowEnds"]),
        owned=owned())
    server.serve_forever()


if __name__ == "__main__":
    main()
`;
