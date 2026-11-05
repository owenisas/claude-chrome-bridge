#!/usr/bin/env bash
# Check a guest's Hermes dashboard password against the stored hash, without anyone reading it.
#
#   pbpaste | bash deploy/check-dashboard-password.sh mei
#
# The password comes in on standard input and goes over ssh to a short Python program on the EVO that
# runs the same scrypt check Hermes does against HERMES_DASHBOARD_BASIC_AUTH_PASSWORD_HASH in
# /etc/hermes-serve/<guest>.env. It prints MATCH or NO MATCH and the username to type. It never prints the
# password or the hash, and the password is never put on a command line.
#
# EVO_HOST overrides the address (default: EVO's Tailscale address, reached with the evo-x2 key settings).
set -euo pipefail

guest="${1:-}"
case "$guest" in mei | patrick) ;; *) echo "usage: pbpaste | bash $0 mei|patrick" >&2; exit 2 ;; esac
[ -t 0 ] && { echo "Pipe the password in, for example: pbpaste | bash $0 $guest" >&2; exit 2; }

read -r -d '' PROGRAM <<'PY' || true
import base64, hashlib, hmac, os, re, sys

guest = sys.argv[1]
if not re.fullmatch(r"[a-z]{1,16}", guest):
    sys.exit("bad profile name")
raw = sys.stdin.buffer.read(4096).decode("utf-8", "replace")
tries = {"exactly as pasted": raw.rstrip("\r\n")}
trimmed = raw.strip()
if trimmed != tries["exactly as pasted"]:
    tries["with spaces around it removed"] = trimmed

stored = username = None
folder = os.environ.get("HERMES_ENV_DIR", "/etc/hermes-serve")
with open(f"{folder}/{guest}.env", encoding="utf-8") as handle:
    for line in handle:
        key, _, value = line.rstrip("\n").partition("=")
        value = value.strip().strip("'\"")
        if key == "HERMES_DASHBOARD_BASIC_AUTH_PASSWORD_HASH":
            stored = value
        elif key == "HERMES_DASHBOARD_BASIC_AUTH_USERNAME":
            username = value
if not stored:
    sys.exit("no password hash is stored for this profile")

scheme, n, r, p, salt_b64, dk_b64 = stored.split("$")
if scheme != "scrypt":
    sys.exit("unexpected hash format")
salt, expected = base64.b64decode(salt_b64), base64.b64decode(dk_b64)


def matches(candidate):
    actual = hashlib.scrypt(candidate.encode("utf-8"), salt=salt, n=int(n), r=int(r), p=int(p), dklen=len(expected), maxmem=0)
    return hmac.compare_digest(actual, expected)


hits = [label for label, candidate in tries.items() if matches(candidate)]
print(f"Username to type (exactly, lower case if shown so): {username}")
if hits:
    print("MATCH: this is the password (" + hits[0] + ").")
    if hits[0] != "exactly as pasted":
        print("Careful: the pasted text has extra spaces or a line break around it. Type or paste it without them.")
else:
    print("NO MATCH: this is not the stored password.")
print(f"(length checked: {len(tries['exactly as pasted'])} characters)")
PY

encoded="$(printf '%s' "$PROGRAM" | base64 | tr -d '\n')"
ssh -o HostName="${EVO_HOST:-100.78.145.83}" evo-x2 \
  "sudo -n python3 -I -c \"import base64;exec(base64.b64decode('$encoded').decode())\" $guest"
