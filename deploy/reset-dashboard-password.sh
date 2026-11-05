#!/usr/bin/env bash
# Reset a guest's Hermes dashboard password. The new password is created on the EVO and goes to standard
# output ONLY, so send it straight to the clipboard and never to a screen or a log:
#
#   bash deploy/reset-dashboard-password.sh mei | pbcopy
#
# Progress and errors go to standard error. What it does, on the EVO, as root:
#   1. refuses unless the guest's agent is idle (no active agents or sessions),
#   2. makes a root-only backup of /etc/hermes-serve/<guest>.env beside it,
#   3. makes a random 20-character password, hashes it with the same scrypt settings as the stored hash,
#      and replaces ONLY the HERMES_DASHBOARD_BASIC_AUTH_PASSWORD_HASH line (username and signing secret stay,
#      so sessions that are already signed in keep working),
#   4. restarts hermes-serve-<guest>.service and waits for the dashboard,
#   5. signs in once with the new password to prove it works,
#   6. prints the password; if any step after the backup fails it restores the backup, restarts again and
#      prints nothing.
# The password is never placed on a command line. EVO_HOST overrides the address (default: Tailscale).
set -euo pipefail

guest="${1:-}"
case "$guest" in mei | patrick) ;; *) echo "usage: bash $0 mei|patrick | pbcopy" >&2; exit 2 ;; esac
[ -t 1 ] && { echo "Send the output to the clipboard so it is never shown: bash $0 $guest | pbcopy" >&2; exit 2; }

read -r -d '' PROGRAM <<'PY' || true
import base64, hashlib, json, os, re, secrets, subprocess, sys, tempfile, time
import urllib.error, urllib.request

guest = sys.argv[1]
PORTS = {"mei": 9121, "patrick": 9122}
if guest not in PORTS:
    sys.exit("bad profile name")
# The three overrides exist only so the program can be tested against a fake dashboard; on the EVO none is set.
port = int(os.environ.get("RESET_TEST_PORT", PORTS[guest]))
env_path = f"{os.environ.get('RESET_TEST_ENV_DIR', '/etc/hermes-serve')}/{guest}.env"
unit = f"hermes-serve-{guest}.service"
systemctl = os.environ.get("RESET_TEST_SYSTEMCTL", "systemctl")
base = f"http://127.0.0.1:{port}"


def say(message):
    print(message, file=sys.stderr, flush=True)


def get(path, timeout=5):
    with urllib.request.urlopen(base + path, timeout=timeout) as response:
        return json.load(response)


def http_status(path):
    try:
        urllib.request.urlopen(base + path, timeout=3).close()
        return 200
    except urllib.error.HTTPError as error:
        return error.code
    except Exception:
        return None


# 1. idle only
status = get("/api/status")
if status.get("active_agents") or status.get("active_sessions") or status.get("gateway_busy"):
    sys.exit("The agent is busy right now. Nothing was changed. Try again when it is idle.")
providers = status.get("auth_providers") or []
if providers != ["basic"]:
    sys.exit(f"Unexpected sign-in providers {providers}; nothing was changed.")

# 2. read the env file and back it up
original = open(env_path, encoding="utf-8").read()
mode = os.stat(env_path).st_mode & 0o777
lines = original.split("\n")
hash_rows = [i for i, line in enumerate(lines) if line.startswith("HERMES_DASHBOARD_BASIC_AUTH_PASSWORD_HASH=")]
user_rows = [line for line in lines if line.startswith("HERMES_DASHBOARD_BASIC_AUTH_USERNAME=")]
if len(hash_rows) != 1 or len(user_rows) != 1:
    sys.exit("The env file does not have exactly one username and one password hash; nothing was changed.")
username = user_rows[0].split("=", 1)[1].strip().strip("'\"")
old_hash = lines[hash_rows[0]].split("=", 1)[1].strip().strip("'\"")
scheme, n, r, p, _salt, _dk = old_hash.split("$")
if scheme != "scrypt":
    sys.exit("Unexpected hash format; nothing was changed.")
stamp = time.strftime("%Y%m%d-%H%M%S")
backup = f"{env_path}.bak-pre-pwreset-{stamp}"
fd = os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as handle:
    handle.write(original)
say(f"Backed up the settings to {backup} (root only).")

# 3. new password and its hash, same scrypt settings as before
alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"
password = "".join(secrets.choice(alphabet) for _ in range(20))
salt = secrets.token_bytes(16)
digest = hashlib.scrypt(password.encode(), salt=salt, n=int(n), r=int(r), p=int(p), dklen=32, maxmem=0)
new_hash = f"scrypt${n}${r}${p}${base64.b64encode(salt).decode()}${base64.b64encode(digest).decode()}"
lines[hash_rows[0]] = f"HERMES_DASHBOARD_BASIC_AUTH_PASSWORD_HASH={new_hash}"


def write_env(content):
    handle, temp = tempfile.mkstemp(prefix=".mei-env-", dir=os.path.dirname(env_path))
    with os.fdopen(handle, "w", encoding="utf-8") as out:
        out.write(content)
        out.flush()
        os.fchmod(out.fileno(), mode)
        if os.geteuid() == 0:
            os.fchown(out.fileno(), 0, 0)
        os.fsync(out.fileno())
    os.replace(temp, env_path)


def restart_and_wait():
    subprocess.run([systemctl, "restart", unit], check=True)
    deadline = time.time() + 150
    while time.time() < deadline:
        time.sleep(2)
        if http_status("/api/auth/me") in (200, 401):
            return True
    return False


def roll_back(reason):
    say(f"Putting the old settings back ({reason}).")
    write_env(original)
    ok = restart_and_wait()
    sys.exit("The password was NOT changed." + ("" if ok else " The dashboard did not come back by itself: check the service."))


write_env("\n".join(lines))
say("Wrote the new password hash. Restarting the dashboard…")
if not restart_and_wait():
    roll_back("the dashboard did not come back")

# 5. prove the new password works (and the old hash is gone)
body = json.dumps({"provider": "basic", "username": username, "password": password, "next": ""}).encode()
request = urllib.request.Request(base + "/auth/password-login", data=body, headers={"content-type": "application/json"}, method="POST")
try:
    with urllib.request.urlopen(request, timeout=15) as response:
        ok = response.status == 200 and json.load(response).get("ok") is True
except Exception:
    ok = False
if not ok:
    roll_back("the new password did not sign in")
say("Signed in once with the new password: it works. Existing sessions were left alone.")
sys.stdout.write(password)
sys.stdout.flush()
PY

encoded="$(printf '%s' "$PROGRAM" | base64 | tr -d '\n')"
ssh -o HostName="${EVO_HOST:-100.78.145.83}" evo-x2 \
  "sudo -n python3 -I -c \"import base64;exec(base64.b64decode('$encoded').decode())\" $guest"
