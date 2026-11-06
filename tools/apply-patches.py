#!/usr/bin/env python3
"""
apply-patches.py — turn a stock *Claude in Chrome* extension into one that talks
to a local bridge instead of Anthropic's relay.

This script ships **no Anthropic code**. It operates on a copy you obtain
yourself (the CRX from the Chrome Web Store, or a directory you already
unpacked) and rewrites four things:

  1. manifest.json            — allow the loopback bridge in the MV3 CSP
  2. SavedPromptsService-*.js — flip `localBridge` to true
  3. mcpPermissions-*.js      — stop the URL-safety check failing closed offline
  4. service-worker.ts-*.js   — dial the bridge on worker boot, not only onStartup
  5. local-panel.html         — serve our own side panel, not the login wall
  6. service-worker.ts-*.js   — clear the uninstall survey URL

Guest builds (--hermes-profile and friends) add, also without redistributing any
Anthropic code: a remote wss:// bridge with a browser pairing key, the paired-browser
side panel (Browser and Chat tabs, tools/panel/), a CSP entry for the guest's Hermes
dashboard (--hermes-dashboard), a toolbar badge and notification for waiting site
requests (patch_notifier), no first-install claude.ai sign-in tab, reuse of the
session's existing tab group after a restart (patch_session_group_reuse), and a
manifest version_name (--build-label). See docs/HERMES-BROWSERS.md.

Everything else in the bundle is left exactly as shipped.

Usage
-----
    # from a CRX you downloaded yourself
    python3 tools/apply-patches.py --crx ~/Downloads/claude-chrome.crx

    # or from an already-unpacked directory
    python3 tools/apply-patches.py --src extension-clean --out extension-patched

    # give it its own extension id so it installs ALONGSIDE the store build
    python3 tools/apply-patches.py --crx ~/Downloads/claude-chrome.crx --fork-id

Both produce `extension-patched/`, which is what `bridge/launch.mjs` loads.

`--fork-id` replaces the manifest `key`, which is the sole input to the
extension id. The store build and a forked build then coexist in one profile
under different ids — useful for running the two side by side. The keypair is
kept at `.fork-key.pem` (gitignored) purely so the id stays stable across
rebuilds; an unpacked load needs only the public half.

Why patch 3 and 4 exist is documented in RECON.md; they are not cosmetic.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zipfile
from io import BytesIO
from pathlib import Path
from urllib.parse import urlsplit

# The store extension's stable id. Present because the manifest carries a `key`,
# so an unpacked copy keeps the same id as the store build.
EXT_ID = "fcoeoabgfenejglbffodgkkbkcdhcgfn"

PATCHES = [
    ("manifest.json", "1/6 CSP: allow the loopback bridge"),
    ("assets/SavedPromptsService-N06kd8Mw.js", "2/6 localBridge: true"),
    ("assets/mcpPermissions-BAI1woDG.js", "3/6 URL-safety check: skip when signed out"),
    ("assets/service-worker.ts-jNvObEJy.js", "4/6 boot hook: dial on worker start"),
    ("local-panel.html", "5/6 side panel: serve it locally instead of the login wall"),
]

PANEL_DIR = Path(__file__).resolve().parent / "panel"
PANEL_FILES = ["local-panel.html", "local-panel.js"]

BOOT_HOOK = """
// --- local bridge patch (4/4) -------------------------------------------------
// The extension only dials the relay from chrome.runtime.onStartup. That event
// never fires for an extension installed through the DevTools Extensions domain
// (session-only install), so dial on worker boot as well, retrying briefly
// while the posture state initialises.
;(function ccbBoot() {
    let n = 0;
    const t = setInterval(() => {
        try { $t(); } catch (e) {}
        if (++n > 40) clearInterval(t);
    }, 750);
})();
"""


def extract_crx(crx: Path, out: Path) -> None:
    """Unpack a CRX3 into `out`. CRX3 is a 12-byte preamble + protobuf header + zip."""
    raw = crx.read_bytes()
    if raw[:4] != b"Cr24":
        sys.exit(f"not a CRX file (magic={raw[:4]!r}): {crx}")
    version, = struct.unpack("<I", raw[4:8])
    if version != 3:
        sys.exit(f"unsupported CRX version {version} (only CRX3 is handled)")
    header_len, = struct.unpack("<I", raw[8:12])
    zip_start = 12 + header_len
    if raw[zip_start:zip_start + 4] != b"PK\x03\x04":
        sys.exit("CRX payload is not a zip archive")
    out.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(BytesIO(raw[zip_start:])) as zf:
        zf.extractall(out)
    print(f"extracted CRX -> {out}")


def one(pattern: str, text: str, what: str) -> re.Match:
    """Match exactly once, or explain precisely why not."""
    hits = list(re.finditer(pattern, text))
    if len(hits) != 1:
        sys.exit(f"{what}: expected exactly 1 match, found {len(hits)}. "
                 f"Bundle layout changed — re-check against RECON.md.")
    return hits[0]


def patch_csp(m: dict, bridge_ws: str, bridge_http: str) -> None:
    """Allow the bridge in the MV3 CSP: the WebSocket the worker dials, and the
    HTTP API the local side panel fetches. Loopback origins are always allowed
    (the panel falls back to them, and other builds share the CSP line shape)."""
    # connect-src sources are scheme://host[:port] only; a token carried in the
    # dial URL's path is not part of the origin and must not leak in here.
    def origin(u: str) -> str:
        sp = urlsplit(u)
        if not sp.scheme or not sp.netloc:
            sys.exit(f"--bridge url {u!r} needs a scheme and host")
        return f"{sp.scheme}://{sp.netloc}"
    origins = [bridge_ws, bridge_http, "ws://localhost:8765", "ws://127.0.0.1:8765",
               "http://localhost:8766", "http://127.0.0.1:8766"]
    want = list(dict.fromkeys(origin(o) for o in origins))
    csp = m["content_security_policy"]["extension_pages"]
    missing = [w for w in want if w not in csp]
    if not missing:
        print("  csp already allows the bridge; skipping")
        return
    i = csp.index("connect-src")
    j = csp.index(";", i) if ";" in csp[i:] else len(csp)
    m["content_security_policy"]["extension_pages"] = csp[:j] + " " + " ".join(missing) + csp[j:]


def patch_uninstall_url(out: Path) -> None:
    """Clear the post-uninstall survey.

    The stock build hands Chrome a Google Form as its uninstall URL, so removing
    the extension pops a survey tab (and tells Anthropic you removed it).
    `setUninstallURL("")` clears it.
    """
    sw = out / PATCHES[3][0]
    s = sw.read_text()
    if 'setUninstallURL("")' in s:
        print("  uninstall url already cleared; skipping")
        return
    m = one(r'setUninstallURL\("[^"]*"\)', s, "setUninstallURL")
    s = s[:m.start()] + 'setUninstallURL("")' + s[m.end():]
    sw.write_text(s)
    print("  uninstall survey cleared")


SESSION_GROUP_REUSE = (
    # Inserted at the start of the "no usable group" path of getOrCreateSessionTabContext, guest
    # builds only. Which group belongs to a session is kept in chrome.storage.session
    # ("mcpSessionTabGroups"), which the browser clears on every browser restart and extension
    # reload (pairing, Disconnect, an update). The old group stays open with its tabs, so the stock
    # code then made a second group, and a third after the next restart. Instead, look for an open
    # group with this session's name and use it. The stock code puts a status mark in front of a
    # group's title while it works (/^(⌛|🔔|✅)/, no space), so that mark is ignored when names
    # are compared and the plain name is put back on the group that is kept. A group another
    # session already uses is never taken. Among several, prefer the last-focused window, then most
    # real pages (not empty new-tab pages), then most tabs, then the one with the oldest tab.
    # Copies in that same window are folded in: all their tabs are moved into the kept group and
    # none is closed, because after a browser restart Chrome brings an agent tab back as a new-tab
    # page with the real page one step back in its history, so a tab that looks blank may not be.
    # Groups in other windows are left alone. Any error falls back to the stock behaviour.
    r'if(r.displayName)try{const ccbBlank=u=>!u||/^(chrome|edge):\/\/newtab\/?$|^about:blank$/.test(u),'
    r'ccbName=g=>(g.title||"").replace(/^(\u231B|\uD83D\uDD14|\u2705)/,"").trim(),'
    r'ccbUsed=Object.values((await chrome.storage.session.get("mcpSessionTabGroups")).mcpSessionTabGroups||{}),'
    r'ccbAll=(await chrome.tabGroups.query({})).filter(g=>ccbName(g)===r.displayName&&!ccbUsed.includes(g.id));'
    r'if(ccbAll.length){let ccbWin;try{ccbWin=(await chrome.windows.getLastFocused({windowTypes:["normal"]})).id}catch{}'
    r'const ccbFound=[];for(const g of ccbAll){const m=(await chrome.tabs.query({groupId:g.id})).filter(x=>void 0!==x.id);m.length&&ccbFound.push({g,m})}'
    r'const ccbPages=m=>m.filter(x=>!ccbBlank(x.url)).length,ccbOldest=m=>Math.min(...m.map(x=>x.id));'
    r'ccbFound.sort((a,b)=>(b.g.windowId===ccbWin)-(a.g.windowId===ccbWin)||ccbPages(b.m)-ccbPages(a.m)||b.m.length-a.m.length||ccbOldest(a.m)-ccbOldest(b.m));'
    r'if(ccbFound.length){const ccbKeep=ccbFound[0].g;'
    r'for(const{g,m}of ccbFound.slice(1)){if(g.windowId!==ccbKeep.windowId)continue;'
    r'try{await chrome.tabs.group({groupId:ccbKeep.id,tabIds:m.map(x=>x.id)})}catch{}}'
    r'try{await chrome.tabGroups.update(ccbKeep.id,{title:r.displayName})}catch{}'
    r'const ccbTabs=(await chrome.tabs.query({groupId:ccbKeep.id})).filter(x=>void 0!==x.id).map(x=>({id:x.id,title:x.title||"",url:x.url||""}));'
    r'if(ccbTabs.length)return{currentTabId:ccbTabs[0].id,availableTabs:ccbTabs,tabCount:ccbTabs.length,tabGroupId:ccbKeep.id}}}}catch{}'
)


def patch_session_group_reuse(out: Path) -> None:
    """Find the session's existing tab group by name instead of opening another one."""
    path = out / PATCHES[2][0]
    s = path.read_text()
    if "ccbKeep" in s:
        print("  session group reuse already present; skipping")
        return
    anchor = "if(!r.createIfEmpty)return;"
    head = one(r"async getOrCreateSessionTabContext\(t,r\)\{", s, "session group lookup")
    at = s.find(anchor, head.end())
    if at == -1 or at - head.end() > 600 or s.count(anchor) != 1:
        sys.exit("session group lookup: the create-if-empty check moved — bundle changed shape")
    path.write_text(s[:at] + SESSION_GROUP_REUSE + s[at:])
    print("  session tab group: reuse an open group with the same name before creating one")


DETACH_OLD = "chrome.debugger.detach({tabId:e},()=>{t()})"
DETACH_NEW = "chrome.debugger.detach({tabId:e},()=>{chrome.runtime.lastError;t()})"


def patch_detach_last_error(out: Path) -> None:
    """Read chrome.runtime.lastError in detachDebugger's callback. Detaching from a tab that
    is already detached or closed sets it, and an unread one is logged on chrome://extensions
    as "Unchecked runtime.lastError: Debugger is not attached to the tab with id". Cosmetic:
    the promise resolved either way, so behaviour does not change."""
    path = out / PATCHES[2][0]
    s = path.read_text()
    if DETACH_NEW in s:
        print("  detach lastError already read; skipping")
        return
    m = one(re.escape(DETACH_OLD), s, "detachDebugger callback")
    path.write_text(s[:m.start()] + DETACH_NEW + s[m.end():])
    print("  detachDebugger: read lastError so a closed or detached tab stops logging errors")


def patch_install_signin(out: Path) -> None:
    """Do not open Anthropic's OAuth sign-in tab on first install.

    The stock install handler calls `x()` when the reason is INSTALL, which opens a
    claude.ai authorize page. This build has no Anthropic account, so that tab only
    confuses the person (and sends a request to claude.ai).
    """
    sw = out / PATCHES[3][0]
    s = sw.read_text()
    if "OnInstalledReason.INSTALL&&void 0," in s:
        print("  install sign-in tab already removed; skipping")
        return
    m = one(r"e\.reason===chrome\.runtime\.OnInstalledReason\.INSTALL&&\w+\(\),", s, "install sign-in call")
    sw.write_text(s[:m.start()] + "e.reason===chrome.runtime.OnInstalledReason.INSTALL&&void 0," + s[m.end():])
    print("  install sign-in tab removed")


def patch_panel(out: Path, bridge_http: str) -> None:
    """Replace the side panel with a local one.

    The stock panel is Anthropic's chat client: it needs an access token *and* a
    live profile fetch, and its conversation is served from claude.ai. There is
    no local branch to flip, so this swaps the surface instead — the worker's two
    `sidePanel.setOptions` call sites point at our page, which talks to the
    bridge over loopback and runs turns through chat.mjs.

    Our page reuses the bundle's own stylesheets and theme attributes, so the
    palette, the Anthropic Sans/Mono faces and the serif response face are the
    extension's rather than an approximation. The URLs carry content hashes, so
    they are discovered here rather than hardcoded.
    """
    css = [p for p in sorted((out / "assets").glob("*.css")) if not p.name.startswith("katex")]
    # tokens + utilities first, then the component sheets
    css.sort(key=lambda p: (0 if p.name.startswith("i18n") else 1, p.name))
    links = "\n".join(f'<link rel="stylesheet" href="assets/{p.name}">' for p in css)
    if not any(p.name.startswith("i18n") for p in css):
        sys.exit("no i18n-*.css found — the panel would render unstyled")

    for name in PANEL_FILES:
        src = PANEL_DIR / name
        if not src.exists():
            sys.exit(f"missing {src} — tools/panel/ should hold the local panel")
        text = src.read_text()
        if name.endswith(".html"):
            if "<!--CCB_STYLES-->" not in text:
                sys.exit(f"{name} has no <!--CCB_STYLES--> placeholder")
            text = text.replace("<!--CCB_STYLES-->", links)
        if name.endswith(".js") and bridge_http != "http://127.0.0.1:8766":
            text = text.replace("const API = 'http://127.0.0.1:8766';",
                                f"const API = {json.dumps(bridge_http)};")
        (out / name).write_text(text)
    print(f"  panel stylesheets linked ({len(css)})")

    sw = out / PATCHES[3][0]
    s = sw.read_text()
    if "local-panel.html?tabId=" in s:
        print("  side panel already points at the local page; skipping")
        return
    n = s.count("path:`sidepanel.html?tabId=")
    if n != 2:
        sys.exit(f"expected 2 sidePanel.setOptions call sites, found {n} — bundle changed shape")
    sw.write_text(s.replace("path:`sidepanel.html?tabId=", "path:`local-panel.html?tabId="))
    print(f"  side panel -> local-panel.html ({n} call sites)")


REMOTE_PANEL_FILES = ("remote-panel.html", "remote-panel.js", "remote-panel.css", "panel-tabs.js")


def validate_dashboard_url(value: str) -> str:
    """Origin of a Hermes dashboard (http(s)://host:port, no path or credentials)."""
    sp = urlsplit(value)
    if sp.scheme not in ("http", "https") or not sp.hostname or sp.username or sp.password \
            or sp.path not in ("", "/") or sp.query or sp.fragment:
        sys.exit(f"--hermes-dashboard needs an origin like http://host:9121, got {value!r}")
    return f"{sp.scheme}://{sp.netloc}"


def patch_dashboard_csp(m: dict, dashboard: str) -> None:
    """The chat view fetches the dashboard and opens its WebSocket from the panel page."""
    sp = urlsplit(dashboard)
    want = [dashboard, f"{'wss' if sp.scheme == 'https' else 'ws'}://{sp.netloc}"]
    csp = m["content_security_policy"]["extension_pages"]
    missing = [w for w in want if w not in csp]
    if not missing:
        return
    i = csp.index("connect-src")
    j = csp.index(";", i) if ";" in csp[i:] else len(csp)
    m["content_security_policy"]["extension_pages"] = csp[:j] + " " + " ".join(missing) + csp[j:]


def patch_remote_panel(out: Path, bridge_http: str, profile: str, dashboard: str | None = None) -> None:
    links = "\n".join(re.findall(r'<link rel="stylesheet" href="assets/[^\"]+">',
                                 (out / "local-panel.html").read_text()))
    for name in REMOTE_PANEL_FILES:
        text = (PANEL_DIR / name).read_text().replace("<!--CCB_STYLES-->", links)
        target = "local-panel.html" if name.endswith(".html") else name
        (out / target).write_text(text)
    chat = PANEL_DIR / "chat"
    if chat.is_dir():
        for source in sorted(p for p in chat.rglob("*") if p.is_file() and p.suffix in (".js", ".css")):
            target = out / "chat" / source.relative_to(chat)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(source.read_text())
    (out / "remote-config.json").write_text(json.dumps({
        "api": bridge_http, "profile": profile, "dashboard": dashboard,
    }, indent=2) + "\n")
    for script in [out / n for n in REMOTE_PANEL_FILES if n.endswith(".js")] + sorted((out / "chat").rglob("*.js")):
        check_js(script)


NOTIFIER_FILES = ("sw-notifier.js", "approvals.js")
NOTIFIER_PERMISSIONS = ("notifications", "alarms", "storage")
WORKER_IMPORT = re.compile(r"""import\s*(['"])\./assets/service-worker\.ts-[A-Za-z0-9_-]+\.js\1;?""")


def patch_notifier(out: Path, bridge_http: str) -> None:
    """Toolbar badge and notification for site requests while the side panel is closed.

    tools/panel/sw-notifier.js polls the bridge from the extension's service worker. A
    worker cannot use dynamic import(), so it is added as a static import to the worker's
    loader (service-worker-loader.js, which is one `import` of the real bundle). The
    notifier shares tools/panel/approvals.js with the panel, so both files are copied.

    It uses permissions the stock manifest already has (notifications, alarms, storage)
    and the bridge address that patch_csp already allows. Every check runs before the
    loader is touched, so a stock build whose shape changed fails here and is left as it
    was. A bad import in the loader would stop the whole worker, hence the checks that
    each file parses and that every file it imports is present.
    """
    manifest = json.loads((out / "manifest.json").read_text())
    missing = [p for p in NOTIFIER_PERMISSIONS if p not in manifest.get("permissions", [])]
    if missing:
        sys.exit(f"notifier: the manifest lacks {', '.join(missing)}; this patch adds no permissions")
    config_path = out / "remote-config.json"
    if not config_path.is_file():
        sys.exit("notifier: remote-config.json is missing; run patch_remote_panel first")
    if json.loads(config_path.read_text()).get("api") != bridge_http:
        sys.exit("notifier: remote-config.json points at a different bridge than --bridge-http")

    loader = out / "service-worker-loader.js"
    if not loader.is_file():
        sys.exit("notifier: service-worker-loader.js is missing; bundle changed shape")
    lines = [line.strip() for line in loader.read_text().splitlines() if line.strip()]
    add = "import './sw-notifier.js';"
    if len(lines) == 2 and WORKER_IMPORT.fullmatch(lines[0]) and lines[1] == add:
        patched = None
    elif len(lines) == 1 and WORKER_IMPORT.fullmatch(lines[0]):
        patched = loader.read_text().rstrip("\n") + "\n" + add + "\n"
    else:
        sys.exit("notifier: service-worker-loader.js is not the single import of the worker bundle "
                 f"({len(lines)} line(s)); bundle changed shape")
    bundle = out / "assets" / re.search(r"\./assets/([^'\"]+)", lines[0]).group(1)
    if not bundle.is_file():
        sys.exit(f"notifier: the loader names {bundle.name}, which is not in the extension")

    for name in NOTIFIER_FILES:
        if not (PANEL_DIR / name).is_file():
            sys.exit(f"notifier: missing {PANEL_DIR / name}")
    for name in NOTIFIER_FILES:
        (out / name).write_text((PANEL_DIR / name).read_text())
    for name in NOTIFIER_FILES:
        text = (out / name).read_text()
        check_js(out / name)
        code = re.sub(r"^\s*//.*$", "", text, flags=re.M)   # an example in a comment is not an import
        for spec in re.findall(r"""(?:from\s*|import\s*)['"](\.{1,2}/[^'"]+)['"]""", code):
            if not (out / spec).is_file():
                sys.exit(f"notifier: {name} imports {spec}, which is not in the extension")
    if patched is not None:
        check_js_text(loader.name, patched)
        loader.write_text(patched)
    print("  notifier: worker loader imports sw-notifier.js" if patched is not None
          else "  notifier already imported by the worker loader; files refreshed")


def check_js_text(label: str, text: str) -> None:
    """node --check on text that is about to be written."""
    with tempfile.NamedTemporaryFile("w", suffix=".mjs", delete=False) as fh:
        fh.write(text)
        tmp = fh.name
    try:
        r = subprocess.run(["node", "--check", tmp], capture_output=True, text=True)
        if r.returncode != 0:
            sys.exit(f"SYNTAX ERROR in {label}:\n{r.stderr.strip()}")
    finally:
        os.unlink(tmp)


def derive_extension_id(der: bytes) -> str:
    """Chrome's extension id: the first 16 bytes of SHA-256 over the DER-encoded
    SubjectPublicKeyInfo, written as hex and mapped 0-f -> a-p."""
    digest = hashlib.sha256(der).digest()[:16]
    return "".join(chr(ord("a") + (b >> 4)) + chr(ord("a") + (b & 0xF)) for b in digest)


def public_key_der(keyfile: Path) -> bytes:
    r = subprocess.run(["openssl", "rsa", "-in", str(keyfile), "-pubout", "-outform", "DER"],
                       capture_output=True)
    if r.returncode != 0:
        sys.exit(f"openssl could not read {keyfile}: {r.stderr.decode().strip()}")
    return r.stdout


def fork_identity(m: dict, keyfile: Path, name: str | None) -> str:
    """Give the extension its own id so it can be installed alongside the store
    build. The id is a pure function of the manifest `key`, so we generate (or
    reuse) a keypair and replace it. The private key is kept only so the id stays
    stable across rebuilds — an unpacked load needs just the public half."""
    if not keyfile.exists():
        keyfile.parent.mkdir(parents=True, exist_ok=True)
        r = subprocess.run(["openssl", "genpkey", "-algorithm", "RSA",
                            "-pkeyopt", "rsa_keygen_bits:2048", "-out", str(keyfile)],
                           capture_output=True)
        if r.returncode != 0:
            sys.exit(f"openssl keygen failed: {r.stderr.decode().strip()}")
        keyfile.chmod(0o600)
        print(f"  generated a new keypair: {keyfile}")
    der = public_key_der(keyfile)
    m["key"] = base64.b64encode(der).decode()
    if name:
        m["name"] = name
    return derive_extension_id(der)


def validate_bridge_url(value: str, schemes: tuple[str, ...]) -> str:
    u = urlsplit(value)
    if (u.scheme not in schemes or not u.hostname or u.username is not None
            or u.password is not None or u.path not in ("", "/") or u.query or u.fragment):
        sys.exit("Bridge URLs need an allowed scheme and host, with no credentials, path, query or fragment")
    try:
        u.port
    except ValueError:
        sys.exit("Invalid bridge port")
    return value.rstrip("/")


def patch_dial_url(path: Path, bridge_ws: str, remote: bool = False) -> None:
    s = path.read_text()
    m = one(r'e\.localBridge\?"wss?://[^"\\\\]*"', s, "dial url literal")
    s = s[:m.start()] + f'e.localBridge?{json.dumps(bridge_ws)}' + s[m.end():]
    if remote and "const ccbAuth=" not in s:
        old = 'const s=`${t}/chrome/${r}`;'
        one(re.escape(old), s, "pairing storage read")
        s = s.replace(old, 'const ccbAuth=await chrome.storage.local.get("ccb.browserToken");' + old)
        old = 'n?t.dev_user_id=r:t.oauth_token=i'
        one(re.escape(old), s, "connect authentication")
        s = s.replace(old, 'n?(t.dev_user_id=r,t.auth_token=ccbAuth["ccb.browserToken"]||""):t.oauth_token=i')
    path.write_text(s)
    print(f"  dial url -> {bridge_ws}")


def patch_local_bridge(path: Path) -> None:
    s = path.read_text()
    if "localBridge:!0" in s or "localBridge: !0" in s:
        print("  localBridge already true; skipping")
        return
    m = one(r"localBridge:\s*!1", s, "localBridge flag")
    path.write_text(s[:m.start()] + "localBridge:!0" + s[m.end():])


def patch_url_safety(path: Path) -> None:
    s = path.read_text()
    if 'return;return}' in s:
        print("  url-safety already patched; skipping")
        return
    old = '&&!(await B(K.ACCOUNT_UUID)))return;return"category_unknown_error"}'
    m = one(re.escape(old), s, "url-safety fail-closed branch")
    path.write_text(s[:m.start()] + '&&!(await B(K.ACCOUNT_UUID)))return;return}' + s[m.end():])


def patch_boot_hook(path: Path) -> None:
    s = path.read_text()
    if "ccbBoot" in s:
        print("  boot hook already present; skipping")
        return
    path.write_text(s + BOOT_HOOK)


def check_js(path: Path) -> None:
    """Parse a bundle the way Chrome will. This is the check that catches a
    mangled template literal — a beautifier once silently broke this bundle and
    the worker never booted."""
    with tempfile.NamedTemporaryFile("w", suffix=".mjs", delete=False) as fh:
        fh.write(path.read_text())
        tmp = fh.name
    try:
        r = subprocess.run(["node", "--check", tmp], capture_output=True, text=True)
        if r.returncode != 0:
            sys.exit(f"SYNTAX ERROR in {path.name}:\n{r.stderr.strip()}")
    finally:
        os.unlink(tmp)


def main() -> None:
    here = Path(__file__).resolve().parent.parent
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--crx", type=Path, help="path to a CRX3 you downloaded")
    src.add_argument("--src", type=Path, help="path to an already-unpacked extension")
    ap.add_argument("--out", type=Path, default=here / "extension-patched")
    ap.add_argument("--fork-id", action="store_true",
                    help="give the build its own extension id (new manifest key) so it can be "
                         "installed alongside the store extension instead of replacing it")
    ap.add_argument("--fork-name", default="Claude (local bridge)",
                    help="manifest name to use when --fork-id is set (default: %(default)s)")
    ap.add_argument("--fork-key", type=Path, default=here / ".fork-key.pem",
                    help="keypair backing the forked id; reused across rebuilds (default: %(default)s)")
    ap.add_argument("--bridge-ws", default="ws://localhost:8765",
                    help="WebSocket origin the extension dials, e.g. wss://evo-x2.local:8865")
    ap.add_argument("--bridge-http", default="http://127.0.0.1:8766",
                    help="HTTP origin used by the side panel, e.g. https://evo-x2.local:8866")
    ap.add_argument("--hermes-profile", help="Use the paired-browser panel for this Hermes profile")
    ap.add_argument("--build-label", help='Shown by Chrome/Edge in place of the version, e.g. "1.0.102 Hermes build 2"; the Windows updater compares its trailing number')
    ap.add_argument("--hermes-dashboard", help="Hermes dashboard origin for the panel's chat tab, e.g. http://evo-x2.local:9121")
    ap.add_argument("--replace", action="store_true", help="Replace the explicitly named output directory")
    args = ap.parse_args()
    args.bridge_ws = validate_bridge_url(args.bridge_ws, ("ws", "wss"))
    args.bridge_http = validate_bridge_url(args.bridge_http, ("http", "https"))
    remote_host = urlsplit(args.bridge_ws).hostname not in ("localhost", "127.0.0.1", "::1")
    if remote_host and not args.hermes_profile:
        sys.exit("Remote bridges require --hermes-profile (enables browser pairing)")

    out = args.out.resolve()
    if out == here or out in here.parents or out == Path(out.anchor):
        sys.exit("Output must not replace the repository or an ancestor")
    if args.src:
        source = args.src.expanduser().resolve()
        if source == out or source in out.parents or out in source.parents:
            sys.exit("Source and output must not overlap")
    if args.out.is_symlink():
        sys.exit("Output must not be a symlink")
    if out.exists():
        if not args.replace:
            sys.exit("Output already exists; choose a new --out or explicitly pass --replace")
        if not (out / "manifest.json").is_file():
            sys.exit("Refusing to replace a directory without manifest.json")
        shutil.rmtree(out)
    if args.crx:
        extract_crx(args.crx.expanduser().resolve(), out)
    else:
        shutil.copytree(args.src.resolve(), out)

    manifest_path = out / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    print(f"patching {manifest.get('name')} v{manifest.get('version')} -> {out}")

    # Fail loudly if the bundle isn't the one these patches were written for.
    # (Only the vendor files: the panel is ours, and gets written in by patch 5.)
    for rel, what in PATCHES[:4]:
        if not (out / rel).exists():
            sys.exit(f"missing {rel} — is this the Claude in Chrome extension? ({what})")

    patch_csp(manifest, args.bridge_ws, args.bridge_http)
    patch_local_bridge(out / PATCHES[1][0])
    patch_url_safety(out / PATCHES[2][0])
    patch_detach_last_error(out)
    patch_boot_hook(out / PATCHES[3][0])
    patch_uninstall_url(out)
    patch_install_signin(out)
    patch_dial_url(out / PATCHES[3][0], args.bridge_ws, bool(args.hermes_profile))
    patch_panel(out, args.bridge_http)
    if args.hermes_dashboard and not args.hermes_profile:
        sys.exit("--hermes-dashboard requires --hermes-profile")
    dashboard = validate_dashboard_url(args.hermes_dashboard) if args.hermes_dashboard else None
    if dashboard:
        patch_dashboard_csp(manifest, dashboard)
    if args.hermes_profile:
        patch_remote_panel(out, args.bridge_http, args.hermes_profile, dashboard)
        # guests only: a local bridge gives every session a random id but the same name, so reuse by
        # name would hand one local session another's group
        patch_session_group_reuse(out)
        patch_notifier(out, args.bridge_http)

    if args.build_label:
        if not re.fullmatch(r"[0-9][0-9.]* [A-Za-z][A-Za-z ]* build [1-9][0-9]*", args.build_label):
            sys.exit('--build-label must look like "1.0.102 Hermes build 2"')
        manifest["version_name"] = args.build_label

    if args.fork_id:
        new_id = fork_identity(manifest, args.fork_key, args.fork_name)
        print(f"  forked identity: {new_id}")
        print(f"  name: {manifest['name']}")
        print("  (installable next to the store build — no need to disable it)")

    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")

    print("verifying bundles parse...")
    for rel, _ in PATCHES[1:4]:
        check_js(out / rel)
    for name in PANEL_FILES:
        if name.endswith(".js"):
            check_js(out / name)

    print(f"done. load {out} with bridge/launch.mjs (or Load unpacked by hand).")


if __name__ == "__main__":
    main()
