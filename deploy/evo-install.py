#!/usr/bin/env python3
"""Install the approved per-guest browser bridges on EVO. Dry-run by default."""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import ssl
import stat
import sys
import subprocess
import tempfile
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
HOST = "owenisas-NucBox-EVO-X2.local"
LAN = "192.168.128.125"
CA = Path("/etc/claude-chrome-bridge-ca")
USERS = ("mei", "patrick")
# guest -> (the Hermes dashboard's own plain port, the HTTPS front's port). The dashboards keep their plain ports for Desktop.
DASHBOARDS = {"mei": (9121, 9131), "patrick": (9122, 9132)}
# Where each front reads its certificate and key: root-owned copies, so the guest cannot change what a root-run unit sees.
FRONT_TLS = Path("/etc/claude-chrome-bridge-tls")
SESSION_TOKEN_MARKER = "__HERMES_SESSION_TOKEN__"
STAGES = ("install", "firewall", "link", "health", "skill", "dashboard", "dashboard-firewall", "dashboard-health")
GUEST_STAGES = ("health", "link", "skill", "dashboard-health")


def run(args, user=None, capture=True, input_text=None):
    command = list(map(str, args))
    if user:
        command = ["runuser", "-u", user, "--", "env", f"HOME=/home/{user}", "PATH=/opt/node/bin:/usr/local/bin:/usr/bin:/bin"] + command
    result = subprocess.run(command, cwd=f"/home/{user}" if user else ROOT,
                            text=True, capture_output=capture, timeout=180, input=input_text)
    if result.returncode:
        raise RuntimeError(f"{Path(args[0]).name} exited {result.returncode}: {(result.stderr or '')[-1600:]}")
    return result.stdout or ""


def directory(path, user="root"):
    if user != "root":
        code = """import os,sys; from pathlib import Path
p=Path(sys.argv[1]); p.mkdir(parents=True,exist_ok=True,mode=0o700)
fd=os.open(p,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
try:
    if os.fstat(fd).st_uid!=os.getuid(): raise RuntimeError('Directory has unexpected owner')
    os.fchmod(fd,0o700)
finally: os.close(fd)
"""
        run(["python3", "-I", "-c", code, path], user=user)
        return
    if path.is_symlink():
        raise RuntimeError(f"Refusing symlink directory: {path}")
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if os.fstat(fd).st_uid != 0:
            raise RuntimeError(f"Unexpected root directory owner: {path}")
        os.fchmod(fd, 0o700)
    finally:
        os.close(fd)


def new_file(path, contents, user="root", mode=0o600):
    if user != "root":
        code = """import os,sys
fd=os.open(sys.argv[1],os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,int(sys.argv[2]))
with os.fdopen(fd,'wb') as f:
    f.write(sys.stdin.buffer.read()); f.flush(); os.fchmod(f.fileno(),int(sys.argv[2])); os.fsync(f.fileno())
"""
        run(["python3", "-I", "-c", code, path, str(mode)], user=user,
            input_text=contents.decode() if isinstance(contents, bytes) else contents)
        return
    owner = pwd.getpwnam(user)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    with os.fdopen(fd, "wb") as handle:
        handle.write(contents if isinstance(contents, bytes) else contents.encode())
        handle.flush()
        os.fchown(handle.fileno(), owner.pw_uid, owner.pw_gid)
        os.fchmod(handle.fileno(), mode)
        os.fsync(handle.fileno())


def same_or_new(path, contents, user="root", mode=0o600):
    expected = contents if isinstance(contents, bytes) else contents.encode()
    if user != "root":
        code = """import os,sys,stat
p=sys.argv[1]; data=sys.stdin.buffer.read(); mode=int(sys.argv[2])
try: fd=os.open(p,os.O_RDONLY|os.O_NOFOLLOW)
except FileNotFoundError:
    fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,mode)
    with os.fdopen(fd,'wb') as f:
        f.write(data); f.flush(); os.fchmod(f.fileno(),mode); os.fsync(f.fileno())
else:
    with os.fdopen(fd,'rb') as f:
        s=os.fstat(f.fileno())
        if not stat.S_ISREG(s.st_mode) or s.st_uid!=os.getuid() or f.read()!=data:
            raise RuntimeError('Refusing to overwrite a different file')
"""
        run(["python3", "-I", "-c", code, path, str(mode)], user=user, input_text=expected.decode())
        return
    if path.exists() or path.is_symlink():
        if path.is_symlink() or path.read_bytes() != expected:
            raise RuntimeError(f"Refusing to overwrite different file: {path}")
        return
    new_file(path, expected, user, mode)


def ca_setup(user):
    directory(CA)
    authority = CA / user
    directory(authority)
    config = f"""[req]
distinguished_name = dn
x509_extensions = ca_extensions
prompt = no
[dn]
CN = EVO Hermes Browser {user.title()} CA 2026
[ca_extensions]
basicConstraints = critical,CA:true,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical,permitted;DNS:owenisas-NucBox-EVO-X2.local,permitted;IP:127.0.0.1/255.255.255.255,permitted;IP:192.168.128.125/255.255.255.255
"""
    same_or_new(authority / "ca.cnf", config)
    cert, key = authority / "ca.pem", authority / "ca.key"
    if not cert.exists() and not key.exists():
        run(["openssl", "req", "-x509", "-newkey", "rsa:3072", "-nodes", "-days", "3650",
             "-keyout", key, "-out", cert, "-config", authority / "ca.cnf"])
        key.chmod(0o600)
        cert.chmod(0o644)
    if not cert.is_file() or not key.is_file() or key.stat().st_mode & 0o077:
        raise RuntimeError("CA is incomplete or not private; refusing key rotation")
    run(["openssl", "verify", "-CAfile", cert, cert])
    print(f"{user}: private CA ready; signing key stays root-only on EVO", flush=True)


def replace_public_certificate(path, contents, user):
    if path.name not in ("ca.pem", "fullchain.pem"):
        raise RuntimeError("Only public certificate replacement is allowed")
    code = """import os,sys,tempfile; from pathlib import Path
p=Path(sys.argv[1]); fd,temp=tempfile.mkstemp(prefix='.public-cert-',dir=p.parent)
try:
    with os.fdopen(fd,'wb') as f:
        f.write(sys.stdin.buffer.read()); f.flush(); os.fchmod(f.fileno(),0o644); os.fsync(f.fileno())
    os.replace(temp,p)
finally:
    if os.path.exists(temp): os.unlink(temp)
"""
    run(["python3", "-I", "-c", code, path], user=user, input_text=contents)


def guest_setup(user, reissue=False):
    owner = pwd.getpwnam(user)
    authority = CA / user
    private = Path(owner.pw_dir) / ".config/claude-chrome-bridge"
    state = Path(owner.pw_dir) / ".local/state/claude-chrome-bridge"
    directory(private, user)
    directory(state, user)
    keys = [private / "controller.key", private / "browser.key"]
    if not any(p.exists() for p in keys):
        run(["/opt/node/bin/node", ROOT / "deploy/provision-keys.mjs", private], user=user)
    for key in keys:
        if (not key.is_file() or key.is_symlink() or key.stat().st_uid != owner.pw_uid
                or stat.S_IMODE(key.stat().st_mode) != 0o600):
            raise RuntimeError(f"Incomplete or unsafe key file for {user}; refusing rotation")
    tls = private / "tls"
    directory(tls, user)
    if not reissue:
        same_or_new(tls / "ca.pem", (authority / "ca.pem").read_bytes(), user, 0o644)
    same_or_new(ROOT / "deploy/profiles" / user / "ca.pem", (authority / "ca.pem").read_bytes(), mode=0o644)
    extensions = f"""basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:{HOST},IP:127.0.0.1,IP:{LAN}
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid,issuer
"""
    same_or_new(authority / "leaf.cnf", extensions)
    if reissue or (not (tls / "key.pem").exists() and not (tls / "fullchain.pem").exists()):
        if reissue:
            run(["openssl", "req", "-new", "-key", tls / "key.pem", "-subj", f"/CN={HOST}",
                 "-out", tls / "request.csr"], user=user)
        else:
            run(["openssl", "req", "-new", "-newkey", "rsa:3072", "-nodes", "-subj", f"/CN={HOST}",
                 "-keyout", tls / "key.pem", "-out", tls / "request.csr"], user=user)
        csr = run(["openssl", "req", "-in", tls / "request.csr", "-outform", "PEM"], user=user)
        leaf = run(["openssl", "x509", "-req", "-CA", authority / "ca.pem",
                    "-CAkey", authority / "ca.key", "-CAcreateserial", "-days", "365", "-sha256",
                    "-extfile", authority / "leaf.cnf"], input_text=csr)
        if reissue:
            replace_public_certificate(tls / "ca.pem", (authority / "ca.pem").read_text(), user)
            replace_public_certificate(tls / "fullchain.pem", leaf, user)
        else:
            new_file(tls / "fullchain.pem", leaf, user, 0o644)
    if not (tls / "key.pem").is_file() or not (tls / "fullchain.pem").is_file():
        raise RuntimeError(f"Incomplete TLS files for {user}; refusing overwrite")
    run(["openssl", "verify", "-CAfile", tls / "ca.pem", "-verify_hostname", HOST, tls / "fullchain.pem"], user=user)
    run(["openssl", "verify", "-CAfile", tls / "ca.pem", "-verify_ip", "127.0.0.1", tls / "fullchain.pem"], user=user)
    generated = ROOT / "deploy/profiles" / user
    manager_config = Path("/etc/claude-chrome-bridge")
    directory(manager_config)
    same_or_new(manager_config / f"{user}.env", (generated / "bridge.env").read_bytes())
    print(f"{user}: private credentials, TLS and state ready", flush=True)


def services():
    target = Path("/etc/systemd/system/claude-browser@.service")
    same_or_new(target, (ROOT / "deploy/claude-browser@.service").read_bytes(), mode=0o644)
    run(["systemd-analyze", "verify", target])
    run(["systemctl", "daemon-reload"])
    for user in USERS:
        run(["systemctl", "enable", "--now", f"claude-browser@{user}.service"])
        print(f"{user}: browser bridge enabled and started", flush=True)


def health(user):
    if os.geteuid() != pwd.getpwnam(user).pw_uid:
        raise RuntimeError("Guest health checks must run as that guest")
    port = 8866 if user == "mei" else 8876
    private = Path(f"/home/{user}/.config/claude-chrome-bridge")
    context = ssl.create_default_context(cafile=str(private / "tls/ca.pem"))
    fd = os.open(private / "controller.key", os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "r") as handle:
        info = os.fstat(handle.fileno())
        if info.st_uid != os.geteuid() or not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600:
            raise RuntimeError("Unsafe controller key file")
        credential = handle.read(1024).strip()
    if not re.fullmatch(r"[0-9a-f]{64}", credential):
        raise RuntimeError("Unexpected controller key format")
    request = urllib.request.Request(f"https://127.0.0.1:{port}/status", headers={"Authorization": f"Bearer {credential}"})
    with urllib.request.urlopen(request, context=context, timeout=10) as response:
        data = json.load(response)
    allow = data.get("allow", {})
    if data.get("profile") != user or allow.get("allowAll"):
        raise RuntimeError(f"Unexpected bridge identity or allow-everything mode for {user}")
    print(json.dumps({"profile": data["profile"], "https_ok": True, "browsers": len(data.get("extensions", [])),
                      "allowed_sites": len(allow.get("domains", []))}), flush=True)


def firewall():
    for user, ports in (("mei", (8865, 8866)), ("patrick", (8875, 8876))):
        for port in ports:
            run(["ufw", "allow", "in", "on", "wlp195s0", "from", "192.168.128.0/24", "to", LAN,
                 "port", str(port), "proto", "tcp", "comment", f"Hermes browser {user} (home LAN)"])
    print("Four TCP ports opened only on home Wi-Fi from the home subnet", flush=True)


def parse_env(text):
    values = {}
    for line in text.splitlines():
        if line.strip() and not line.lstrip().startswith("#"):
            key, sep, value = line.partition("=")
            if not sep or not re.fullmatch(r"[A-Z][A-Z0-9_]*", key) or key in values:
                raise RuntimeError(f"Malformed or repeated line in the dashboard front's environment file: {key!r}")
            values[key] = value
    return values


def check_dashboard_env(user, text):
    """The rendered environment must be this guest's own and must match the installer's port table, so a mix-up cannot
    start one guest's front on the other's ports or certificate."""
    env = parse_env(text)
    dashboard, front = DASHBOARDS[user]
    tls = f"{FRONT_TLS}/{user}/"
    expected = {
        "HDT_LISTEN_HOST": f"{LAN},127.0.0.1", "HDT_LISTEN_PORT": str(front),
        "HDT_UPSTREAM_HOST": "127.0.0.1", "HDT_UPSTREAM_PORT": str(dashboard),
        "HDT_TLS_CERT": f"{tls}fullchain.pem", "HDT_TLS_KEY": f"{tls}key.pem",
    }
    for key, value in expected.items():
        if env.get(key) != value:
            raise RuntimeError(f"{user}: {key} is {env.get(key)!r}, expected {value!r} (the root-owned copy in {tls}, never a file the guest can change)")
    extra = set(env) - set(expected)
    if extra:
        raise RuntimeError(f"{user}: unexpected settings in the front's environment file: {sorted(extra)}")


def read_as_guest(user, path):
    """The text of a guest-owned file, read AS that guest (never as root: a symlink the guest planted must not make root read
    something else), refusing symlinks, non-files, other owners and anything large."""
    code = """import os,stat,sys
fd=os.open(sys.argv[1],os.O_RDONLY|os.O_NOFOLLOW)
info=os.fstat(fd)
if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_size>65536: raise SystemExit('Unexpected file')
sys.stdout.write(os.read(fd,65537).decode('ascii'))
"""
    return run(["python3", "-I", "-c", code, path], user=user)


def front_directory(user, base=None):
    """/etc/claude-chrome-bridge-tls (root, 0711) and <guest>/ inside it (root:<guest group>, 0750); symlinks refused."""
    base = Path(base or FRONT_TLS)
    owner, gid = os.geteuid(), pwd.getpwnam(user).pw_gid
    for path, group, mode in ((base, None, 0o711), (base / user, gid, 0o750)):
        if path.is_symlink():
            raise RuntimeError(f"Refusing symlink directory: {path}")
        path.mkdir(exist_ok=True, mode=0o700)
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            if os.fstat(fd).st_uid != owner:
                raise RuntimeError(f"Unexpected owner of {path}")
            os.fchown(fd, owner, group if group is not None else os.fstat(fd).st_gid)
            os.fchmod(fd, mode)
        finally:
            os.close(fd)
    return base / user


def front_file(path, data, gid, mode=0o640):
    """Atomically make `path` a root-owned, group-readable file holding `data`. Returns whether anything changed."""
    owner = os.geteuid()
    if path.is_symlink():
        raise RuntimeError(f"Refusing symlink: {path}")
    if path.exists():
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            current = os.read(fd, len(data) + 1)
        finally:
            os.close(fd)
        if stat.S_ISREG(info.st_mode) and (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) == (owner, gid, mode) and current == data:
            return False
    fd, temp = tempfile.mkstemp(prefix=".tls-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            os.fchown(handle.fileno(), owner, gid)
            os.fchmod(handle.fileno(), mode)
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)
    return True


def check_front_pair(user, cert, key, ca_file):
    """The certificate chains to this guest's CA for the EVO name and the loopback address, and the key is its key."""
    with tempfile.TemporaryDirectory(prefix="front-verify-") as scratch:  # mkdtemp: private to the installer (0700); gone afterwards
        cert_file, key_file = Path(scratch) / "cert.pem", Path(scratch) / "key.pem"
        cert_file.write_bytes(cert)
        key_file.write_bytes(key)
        run(["openssl", "verify", "-CAfile", ca_file, "-verify_hostname", HOST, cert_file])
        run(["openssl", "verify", "-CAfile", ca_file, "-verify_ip", "127.0.0.1", cert_file])
        public_from_cert = run(["openssl", "x509", "-in", cert_file, "-noout", "-pubkey"])
        public_from_key = run(["openssl", "pkey", "-in", key_file, "-pubout"])
        if public_from_cert != public_from_key:
            raise RuntimeError(f"{user}: the private key is not the certificate's key; refusing to install a mismatched pair")


def install_front_certificate(user, base=None, ca_file=None, reader=None):
    """Copy the guest's leaf certificate and key into the root-owned place the front's unit reads, after checking them.
    The guest cannot change the copy (the directory is root's, group read-only), the unit follows no path into the guest's home,
    and the key stays readable by that guest only. Idempotent; replaces the copy when the guest's files changed (renewal).
    Returns whether either file changed."""
    reader = reader or read_as_guest
    ca_file = Path(ca_file or CA / user / "ca.pem")
    tls = f"/home/{user}/.config/claude-chrome-bridge/tls"
    cert, key = reader(user, f"{tls}/fullchain.pem").encode(), reader(user, f"{tls}/key.pem").encode()
    if not cert.startswith(b"-----BEGIN CERTIFICATE-----") or b"PRIVATE KEY-----" not in key:
        raise RuntimeError(f"{user}: the certificate or key is not a PEM file")
    check_front_pair(user, cert, key, ca_file)
    target = front_directory(user, base)
    gid = pwd.getpwnam(user).pw_gid
    changed = [front_file(target / "fullchain.pem", cert, gid), front_file(target / "key.pem", key, gid)]
    print(f"{user}: front certificate {'refreshed' if any(changed) else 'already current'} in {target} (root-owned copy; the key never leaves the guest's group)", flush=True)
    return any(changed)


def refresh_front_certificate(user):
    """After a certificate reissue: refresh the front's copy and restart only that guest's front, if a front is installed."""
    if not (FRONT_TLS / user).is_dir():
        return False
    if install_front_certificate(user):
        run(["systemctl", "try-restart", f"hermes-dashboard-tls@{user}.service"])
        return True
    return False


def after_reissue():
    for user in USERS:
        run(["systemctl", "restart", f"claude-browser@{user}.service"])
        refresh_front_certificate(user)


def dashboard_front():
    """Install, enable and start the HTTPS front for each guest's Hermes dashboard. The dashboards are not touched or restarted."""
    manager_config = Path("/etc/claude-chrome-bridge")
    directory(manager_config)
    for user in USERS:
        rendered = ROOT / "deploy/profiles" / user / "dashboard-tls.env"
        if not rendered.is_file():
            raise RuntimeError(f"Missing {rendered}: render it with deploy/render-profile.py and copy it here first")
        check_dashboard_env(user, rendered.read_text())
    changed = {}
    for user in USERS:
        contents = (ROOT / "deploy/profiles" / user / "dashboard-tls.env").read_bytes()
        same_or_new(manager_config / f"{user}.dashboard-tls.env", contents)
        changed[user] = install_front_certificate(user)
    target = Path("/etc/systemd/system/hermes-dashboard-tls@.service")
    same_or_new(target, (ROOT / "deploy/hermes-dashboard-tls@.service").read_bytes(), mode=0o644)
    run(["systemd-analyze", "verify", target])
    run(["systemctl", "daemon-reload"])
    for user in USERS:
        if changed[user]:
            run(["systemctl", "try-restart", f"hermes-dashboard-tls@{user}.service"])  # a running front must pick up a renewed certificate
        run(["systemctl", "enable", "--now", f"hermes-dashboard-tls@{user}.service"])
        print(f"{user}: HTTPS front enabled and started on port {DASHBOARDS[user][1]} (dashboard on {DASHBOARDS[user][0]} untouched)", flush=True)


def dashboard_firewall():
    for user, (_, front) in DASHBOARDS.items():
        run(["ufw", "allow", "in", "on", "wlp195s0", "from", "192.168.128.0/24", "to", LAN,
             "port", str(front), "proto", "tcp", "comment", f"Hermes dashboard HTTPS {user} (home LAN)"])
    print("Two TCP ports opened only on home Wi-Fi from the home subnet; the dashboards' own ports were not changed", flush=True)


def https_fetch(url, cafile):
    """(status, first 64 KiB of the body) of an anonymous GET over TLS verified against `cafile`; redirects are reported, not followed."""
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    context = ssl.create_default_context(cafile=cafile)
    opener = urllib.request.build_opener(NoRedirect, urllib.request.HTTPSHandler(context=context))
    try:
        with opener.open(url, timeout=10) as response:
            return response.status, response.read(65536).decode("latin-1")
    except urllib.error.HTTPError as error:
        try:
            return error.code, error.read(65536).decode("latin-1")
        finally:
            error.close()
    except (urllib.error.URLError, ssl.SSLError, OSError) as error:
        raise RuntimeError(f"No verified TLS answer from {url}: {getattr(error, 'reason', error)}")


def dashboard_health(user, ca=None):
    """Through the front, over TLS verified with the guest's own CA, as the guest: the dashboard answers, and it asks for a login.
    A dashboard with its login off (bound to loopback) still answers 401 on /api/* but puts the session token in GET /."""
    if os.geteuid() != pwd.getpwnam(user).pw_uid:
        raise RuntimeError("Guest health checks must run as that guest")
    port = DASHBOARDS[user][1]
    ca = ca or f"/home/{user}/.config/claude-chrome-bridge/tls/ca.pem"
    base = f"https://127.0.0.1:{port}"
    root, page = https_fetch(f"{base}/", ca)
    gate, _ = https_fetch(f"{base}/api/auth/me", ca)
    if root == 503 and "Sign-in is turned off" in page:
        raise RuntimeError(f"The front closed itself: the {user} dashboard has its sign-in turned off. Fix that on the dashboard; do not open the firewall")
    if root >= 500 or gate >= 500:
        raise RuntimeError(f"The front answered {root}/{gate}: the {user} dashboard is not reachable through it")
    if gate != 401:
        # 401 is what a gated dashboard says to a visitor with no session. Anything else means a login is not being asked for.
        raise RuntimeError(f"An anonymous request to /api/auth/me answered {gate}, not 401: refusing to call this healthy")
    if root == 200 or SESSION_TOKEN_MARKER in page:
        # A gated Hermes answers GET / with a 302 to /login. A 200, or the session token in the page, means anyone who reaches
        # this address is signed in.
        raise RuntimeError(f"An anonymous GET / answered {root}{' with the session token in the page' if SESSION_TOKEN_MARKER in page else ''}: "
                           f"sign-in is turned off on the {user} dashboard; refusing to call this healthy")
    print(json.dumps({"profile": user, "dashboard_https_ok": True, "port": port, "root_status": root, "anonymous_api_status": gate}), flush=True)


def link(user):
    import yaml
    if os.geteuid() != pwd.getpwnam(user).pw_uid:
        raise RuntimeError("Guest config merges must run as that guest")
    path = Path(f"/home/{user}/.hermes/config.yaml")
    info = path.lstat()
    if info.st_uid != os.geteuid():
        raise RuntimeError("Unexpected config owner")
    if stat.S_ISLNK(info.st_mode):
        raise RuntimeError("Refusing config symlink")
    original = path.read_text()
    before = yaml.safe_load(original)
    entry = json.loads((ROOT / "deploy/profiles" / user / "mcp-entry.json").read_text())["claude-browser"]
    current = before.get("mcp_servers")
    if not isinstance(current, dict):
        raise RuntimeError(f"Expected existing mcp_servers mapping for {user}")
    if "claude-browser" in current:
        if current["claude-browser"] != entry:
            raise RuntimeError(f"Existing claude-browser config differs for {user}; refusing overwrite")
        print(f"{user}: existing browser MCP entry already matches", flush=True)
        return
    matches = list(re.finditer(r"^mcp_servers:[ \t]*(?:#[^\n]*)?$", original, re.M))
    if len(matches) != 1:
        raise RuntimeError("Expected exactly one plain top-level mcp_servers key")
    block = yaml.safe_dump({"claude-browser": entry}, sort_keys=False, allow_unicode=True)
    inserted = "\n  # BEGIN claude-browser bridge\n" + "".join("  " + line + "\n" for line in block.splitlines()) + "  # END claude-browser bridge\n"
    point = matches[0].end()
    updated = original[:point] + inserted + original[point:]
    after = yaml.safe_load(updated)
    assert after["mcp_servers"].pop("claude-browser") == entry
    if before != after:
        raise RuntimeError("Config merge would change unrelated settings")
    if hashlib.sha256(path.read_bytes()).digest() != hashlib.sha256(original.encode()).digest():
        raise RuntimeError("Config changed while preparing the merge")
    fd, temp = tempfile.mkstemp(prefix=".config-claude-browser-", dir=path.parent)
    try:
        with os.fdopen(fd, "w") as handle:
            handle.write(updated)
            handle.flush()
            os.fchown(handle.fileno(), info.st_uid, info.st_gid)
            os.fchmod(handle.fileno(), stat.S_IMODE(info.st_mode))
            os.fsync(handle.fileno())
        os.replace(temp, path)
    finally:
        if os.path.exists(temp): os.unlink(temp)
    actual = yaml.safe_load(path.read_text())["mcp_servers"]["claude-browser"]
    assert actual == entry
    print(json.dumps({"profile": user, "mcp_entry": actual, "unrelated_settings_preserved": True}), flush=True)


SKILL_NAME = "laptop-browser"
SKILL_CATEGORY = "web"


def render_skill(user):
    template = (ROOT / "deploy/skills" / SKILL_NAME / "SKILL.md").read_text()
    if "{{NAME}}" not in template:
        raise RuntimeError("Skill template lost its name placeholder")
    text = template.replace("{{NAME}}", user.title())
    if "{{" in text:
        raise RuntimeError("Skill template has an unfilled placeholder")
    return text


def skill(user, home=None):
    """Put the agent-facing browser skill in the guest's own Hermes skills folder, as that guest."""
    if os.geteuid() != pwd.getpwnam(user).pw_uid:
        raise RuntimeError("Skill install must run as that guest")
    text = render_skill(user)
    skills = Path(home or f"/home/{user}") / ".hermes/skills"
    category = skills / SKILL_CATEGORY
    for folder in (skills, category):
        info = folder.lstat()
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
            raise RuntimeError(f"Unexpected skills folder: {folder}")
    target = category / SKILL_NAME
    target.mkdir(mode=0o755, exist_ok=True)
    info = target.lstat()
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
        raise RuntimeError(f"Unexpected skill folder: {target}")
    path = target / "SKILL.md"
    status = "created"
    if path.is_symlink():
        raise RuntimeError("Refusing skill symlink")
    if path.exists():
        previous = path.read_text()
        if previous == text:
            print(json.dumps({"profile": user, "skill": SKILL_NAME, "status": "unchanged"}), flush=True)
            return
        stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S")
        backup = target / f"SKILL.md.bak-{stamp}"
        fd = os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
        with os.fdopen(fd, "w") as handle:
            handle.write(previous)
            handle.flush()
            os.fsync(handle.fileno())
        status = "updated"
    fd, temp = tempfile.mkstemp(prefix=".SKILL-", dir=target)
    try:
        with os.fdopen(fd, "w") as handle:
            handle.write(text)
            handle.flush()
            os.fchmod(handle.fileno(), 0o644)
            os.fsync(handle.fileno())
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)
    assert path.read_text() == text
    print(json.dumps({"profile": user, "skill": SKILL_NAME, "status": status, "path": str(path)}), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--stage", choices=STAGES, default="install",
                        help="dashboard / dashboard-firewall / dashboard-health are the HTTPS front for the Hermes dashboards")
    parser.add_argument("--profile", choices=USERS, help="Internal unprivileged health/link worker")
    parser.add_argument("--reissue-certificates", action="store_true", help="Reissue public leaf certificates with existing private keys")
    args = parser.parse_args()
    if not args.apply:
        print(json.dumps({"dry_run": True, "stage": args.stage, "users": USERS,
                          "install_root": "/opt/claude-chrome-bridge", "restart_hermes": False}))
        return
    if ROOT != Path("/opt/claude-chrome-bridge") or os.uname().nodename != "owenisas-NucBox-EVO-X2":
        raise RuntimeError("Apply requires EVO and the approved install path")
    os.umask(0o077)
    if args.profile:
        if args.stage not in GUEST_STAGES or os.geteuid() != pwd.getpwnam(args.profile).pw_uid:
            raise RuntimeError("Profile worker requires the matching guest UID and a health/link/skill/dashboard-health stage")
        {"health": health, "link": link, "skill": skill, "dashboard-health": dashboard_health}[args.stage](args.profile)
        return
    if os.geteuid() != 0:
        raise RuntimeError("Administrative installation stages require root")
    if args.stage == "install":
        for user in USERS:
            ca_setup(user)
            guest_setup(user, reissue=args.reissue_certificates)
        services()
        if args.reissue_certificates:
            after_reissue()
    elif args.stage == "firewall": firewall()
    elif args.stage == "dashboard": dashboard_front()
    elif args.stage == "dashboard-firewall": dashboard_firewall()
    else:
        for user in USERS:
            result = run([sys.executable, "-I", __file__, "--apply", "--stage", args.stage, "--profile", user], user=user)
            print(result, end="", flush=True)


if __name__ == "__main__":
    main()
