#!/usr/bin/env python3
"""Build one guest's extension package (patched extension + their CA certificate + instructions).

Runs on the Mac. Never touches EVO. Output goes to a new folder; nothing is overwritten.

    python3 deploy/build-extension-package.py --out tmp/remote-hermes/build1 \
        --build-label "1.0.102 Hermes build 1" --previous tmp/remote-hermes/current
"""
import argparse
import datetime
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import zipfile

ROOT = Path(__file__).resolve().parent.parent
HOST = "owenisas-NucBox-EVO-X2.local"
EXTENSION_ID = "ioohpagdjalmcbkcmmbnbdjfokmjaodl"
# bridge websocket, bridge http, the dashboard's HTTPS front (bridge/dashboard-tls.mjs), the dashboard's own plain port
GUESTS = {
    "mei": (8865, 8866, 9131, 9121),
    "patrick": (8875, 8876, 9132, 9122),
}
INSTALL = """Your profile: {profile}
Gateway: https://{host}:{api}
Hermes chat: {scheme}://{host}:{dash}
Certificate file: EVO-Hermes-Browser-{name}-CA.crt
CA SHA-256 fingerprint: {fingerprint}
Build: {label}

Hermes browser on EVO
Last updated: {today}

Use the package named for your own Hermes profile. The extension connects straight to EVO; nothing else needs to run on your laptop.

1. Keep the extracted package in a permanent folder.

2. Verify the included profile-specific CA certificate against the filename and fingerprint printed at the top of these instructions. Trust only your own profile's CA, not the other guest's CA or an obsolete shared certificate. It carries name constraints for EVO's hostname and addresses. Never install an unexpected certificate, and never bypass a browser certificate warning.

   Windows (Chrome or Edge): double-click the certificate, choose Install Certificate > Current User > Place all certificates in the following store > Trusted Root Certification Authorities. Confirm the displayed issuer and fingerprint before accepting.

   macOS (Chrome or Edge): open Keychain Access, select the login keychain, import the certificate, open its Trust section, and set Secure Sockets Layer (SSL) to Always Trust. Approve the local authentication dialog yourself. Quit and reopen your browser after changing certificate trust.

3. Open chrome://extensions or edge://extensions, enable Developer mode, click Load unpacked and select the package's extension folder containing manifest.json. Leave that folder in place.

4. Open the extension panel. It has two tabs.
   - Browser: enter only your browser pairing key, delivered privately by the operator, into the masked field. Do not paste any key into a chat. The controller key stays on EVO and must never be sent to your laptop.
   - Chat: click Sign in to Hermes. A normal Hermes login page opens in a tab; sign in there as you do in the Hermes app. The extension never sees your password.

5. Chat with your Hermes agent in the Chat tab or in the Hermes app. Site access stays blocked until you click Allow, in the Chat tab's request card, the Browser tab, or the notification that appears when your agent is waiting. If the agent has not picked up the browser tools yet, use /reload-mcp now in Hermes only when that agent is idle.

6. To share an existing browser tab: ask the agent to identify/create its tab group, drag the existing tab into that exact group, then ask the agent to refresh its tab list. Other tabs stay outside the agent's group.

7. Use Disconnect browser, disable the extension, or close the browser to stop this browser connection. The agent on EVO keeps running.

Troubleshooting
- Stay on the home Wi-Fi. EVO's ports are not exposed to the internet.
- If a VPN or proxy app is on, the extension may not reach EVO. Turn it off or tell the operator.
- On macOS, allow Chrome/Edge under Privacy & Security > Local Network if prompted.
- Managed laptops may block developer-mode extensions or user-installed CAs.
- A certificate warning means trust/name setup is incomplete. Do not click through it.
- With both Chrome and Edge connected, tell the agent which browser to select.

Full operator runbook: docs/HERMES-BROWSERS.md in the claude-chrome-bridge project.
"""


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def permissions(manifest):
    return sorted(manifest.get("permissions", [])), sorted(manifest.get("host_permissions", []))


def build(profile, args, work, certificates, previous_manifest):
    ws, api, secure_port, plain_port = GUESTS[profile]
    scheme, dashboard = ("http", plain_port) if args.plain_dashboard else ("https", secure_port)
    name = profile.title()
    extension = work / profile / "extension"
    command = [sys.executable, "-I", str(ROOT / "tools/apply-patches.py"), "--src", str(ROOT / "extension-clean"),
               "--out", str(extension), "--fork-id", "--fork-name", f"Hermes browser ({name})",
               "--bridge-ws", f"wss://{HOST}:{ws}", "--bridge-http", f"https://{HOST}:{api}",
               "--hermes-profile", profile, "--hermes-dashboard", f"{scheme}://{HOST}:{dashboard}",
               "--build-label", args.build_label]
    done = subprocess.run(command, cwd=ROOT, capture_output=True, text=True)
    if done.returncode:
        sys.exit(f"apply-patches failed for {profile}:\n{done.stdout[-1500:]}\n{done.stderr[-1500:]}")
    manifest = json.loads((extension / "manifest.json").read_text())
    config = json.loads((extension / "remote-config.json").read_text())
    csp = manifest["content_security_policy"]["extension_pages"]
    problems = []
    if manifest["name"] != f"Hermes browser ({name})":
        problems.append("unexpected extension name")
    if manifest.get("version_name") != args.build_label:
        problems.append("build label missing from the manifest")
    if manifest.get("key") != previous_manifest.get("key"):
        problems.append("manifest key differs from the installed package, so the browser would treat it as a different extension")
    if permissions(manifest) != permissions(previous_manifest):
        problems.append("permissions changed from the package already installed (an update would prompt or disable it)")
    socket = "wss" if scheme == "https" else "ws"
    for origin in (f"wss://{HOST}:{ws}", f"https://{HOST}:{api}", f"{scheme}://{HOST}:{dashboard}", f"{socket}://{HOST}:{dashboard}"):
        if origin not in csp:
            problems.append(f"CSP is missing {origin}")
    if config != {"api": f"https://{HOST}:{api}", "profile": profile, "dashboard": f"{scheme}://{HOST}:{dashboard}"}:
        problems.append("remote-config.json is not what this guest needs")
    for required in ("approvals.js", "sw-notifier.js", "panel-tabs.js", "chat/chat.js", "chat/hermes-client.js", "local-panel.html"):
        if not (extension / required).is_file():
            problems.append(f"missing {required}")
    for forbidden in ("chat/CONTRACT.md", "chat-dev", "hermes-mock", "package.json"):
        if (extension / forbidden).exists():
            problems.append(f"{forbidden} must not ship")
    if problems:
        sys.exit(f"{profile}: " + "; ".join(problems))

    certificate = certificates[profile]
    install = INSTALL.format(profile=profile, host=HOST, api=api, dash=dashboard, scheme=scheme, name=name,
                             fingerprint=certificate["sha256_fingerprint"], label=args.build_label,
                             today=datetime.date.today().isoformat())
    archive = args.out / f"{profile}-hermes-browser-EVO-{datetime.date.today():%Y%m%d}-build{re.search(r'(\d+)$', args.build_label).group(1)}.zip"
    with zipfile.ZipFile(archive, "x", zipfile.ZIP_DEFLATED) as bundle:
        for path in sorted(p for p in extension.rglob("*") if p.is_file()):
            info = zipfile.ZipInfo(f"extension/{path.relative_to(extension).as_posix()}", (2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            bundle.writestr(info, path.read_bytes())
        bundle.write(args.previous / certificate["certificate"], certificate["certificate"])
        bundle.writestr("INSTALL.txt", install)
    return {"profile": profile, "archive": archive.name, "bytes": archive.stat().st_size, "sha256": sha256(archive),
            "ca_fingerprint": certificate["sha256_fingerprint"], "build_label": args.build_label,
            "extension_id": EXTENSION_ID}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path, help="new folder for the packages")
    parser.add_argument("--build-label", required=True, help='for example "1.0.102 Hermes build 1"')
    parser.add_argument("--previous", required=True, type=Path, help="folder holding the CA certificates and certificates.json")
    parser.add_argument("--profile", choices=sorted(GUESTS), action="append", help="default: both guests")
    parser.add_argument("--plain-dashboard", action="store_true", help="point chat at the dashboard's own plain-HTTP port instead of the HTTPS front (not recommended)")
    args = parser.parse_args()
    args.out = args.out.resolve()
    args.previous = args.previous.resolve()
    if args.out.exists():
        sys.exit("Output folder already exists; choose a new one")
    certificates = {c["profile"]: c for c in json.loads((args.previous / "certificates.json").read_text())}
    installed = {}
    for profile in GUESTS:
        old = sorted(args.previous.glob(f"{profile}-hermes-browser-*.zip"))
        if len(old) != 1:
            sys.exit(f"Expected exactly one previous {profile} package in {args.previous}")
        with zipfile.ZipFile(old[0]) as bundle:
            installed[profile] = json.loads(bundle.read("extension/manifest.json"))
    args.out.mkdir(parents=True)
    work = args.out / ".work"
    work.mkdir()
    packages = [build(p, args, work, certificates, installed[p]) for p in (args.profile or sorted(GUESTS))]
    import shutil
    shutil.rmtree(work)
    (args.out / "certificates.json").write_text(json.dumps([certificates[p["profile"]] for p in packages], indent=2) + "\n")
    for p in packages:
        shutil.copy2(args.previous / certificates[p["profile"]]["certificate"], args.out / certificates[p["profile"]]["certificate"])
    (args.out / "deployment.json").write_text(json.dumps({"built": datetime.date.today().isoformat(), "host": HOST,
                                                          "build_label": args.build_label, "packages": packages}, indent=2) + "\n")
    for p in packages:
        print(json.dumps({k: p[k] for k in ("profile", "archive", "bytes", "sha256")}))


if __name__ == "__main__":
    main()
