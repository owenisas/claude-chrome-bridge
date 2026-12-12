#!/usr/bin/env python3
"""
apply-patches.py — turn a stock *Claude in Chrome* extension into one that talks
to a local bridge instead of Anthropic's relay.

This script ships **no Anthropic code**. It operates on a copy you obtain
yourself (the CRX from the Chrome Web Store, or a directory you already
unpacked) and rewrites four things:

  1. manifest.json            — allow the loopback bridge in the MV3 CSP + drop <all_urls> WAR probe surface
  2. SavedPromptsService-*.js — flip `localBridge` to true
  3. mcpPermissions-*.js      — stop the URL-safety check failing closed offline + stealth input/CDP patches
  4. service-worker.ts-*.js   — dial the bridge on worker boot, not only onStartup
  5. local-panel.html         — serve our own side panel, not the login wall
  6. service-worker.ts-*.js   — clear the uninstall survey URL
  7. agent-visual-indicator   — silent responder on local builds (zero DOM / AudioContext mutations; --keep-indicators opts out)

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

# Bundle file names carry content hashes and upstream moves code between chunks (1.0.112 folded
# mcpPermissions into SavedPromptsService + ShortcutExecutionService), so bundles are found by what
# they contain, not by name. resolve_bundles() fills BUNDLE after the extension is unpacked.
BUNDLE: dict[str, str] = {}
BUNDLE_SIGNATURES = {
    "early": ("localBridge:!1", "flag: apiBaseUrl/localBridge config"),
    "saved": ("static async fetchCategoryFromAPI(", "URL-safety category lookup"),
    "tools": ("async dispatchMouseEvent(", "tool implementations (click/type/tabs/debugger)"),
    "sw": ("chrome.runtime.setUninstallURL(", "service worker body"),
}
PATCHES = [
    ("manifest.json", "1/6 CSP: allow the loopback bridge"),
    ("local-panel.html", "5/6 side panel: serve it locally instead of the login wall"),
]


def resolve_bundles(out: Path) -> None:
    """Locate each vendor bundle by a signature string; exactly one file must match."""
    files = sorted((out / "assets").glob("*.js"))
    for key, (sig, what) in BUNDLE_SIGNATURES.items():
        hits = [f for f in files if sig in f.read_text(errors="ignore")]
        if key == "sw":
            hits = [f for f in hits if f.name.startswith("service-worker.ts-")]
        if len(hits) != 1:
            sys.exit(f"cannot locate the {what} bundle: signature {sig!r} matched "
                     f"{[h.name for h in hits]}. Upstream layout changed — re-check against RECON.md.")
        BUNDLE[key] = f"assets/{hits[0].name}"
        print(f"  bundle {key:5s} -> {hits[0].name}")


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
        try { __DIAL__(); } catch (e) {}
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
    sw = out / BUNDLE['sw']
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
    """NOT PORTED to 1.0.112. The 1.0.102 patch hooked getOrCreateSessionTabContext and read the
    "mcpSessionTabGroups" storage key; 1.0.112 keeps the session-to-group map behind other helpers and
    adopts orphaned groups itself (adoptOrphanedGroup). Guest builds therefore get the stock group
    behaviour until this is re-derived and tested against a real restart."""
    print("  WARNING: session tab group reuse is not ported to 1.0.112; guest builds use stock behaviour")


DETACH_RE = re.compile(r"chrome\.debugger\.detach\(\{tabId:(\w+)\},\(\)=>\{")


def patch_detach_last_error(out: Path) -> None:
    """Read chrome.runtime.lastError in detachDebugger's callback. Detaching from a tab that
    is already detached or closed sets it, and an unread one is logged on chrome://extensions
    as "Unchecked runtime.lastError: Debugger is not attached to the tab with id". Cosmetic:
    the promise resolved either way, so behaviour does not change."""
    path = out / BUNDLE["tools"]
    s = path.read_text()
    m = one(DETACH_RE.pattern, s, "detachDebugger callback")
    if s[m.end():m.end() + 26] == "chrome.runtime.lastError;":
        print("  detach lastError already read; skipping")
        return
    path.write_text(s[:m.end()] + "chrome.runtime.lastError;" + s[m.end():])
    print("  detachDebugger: read lastError so a closed or detached tab stops logging errors")


def patch_install_signin(out: Path) -> None:
    """Do not open Anthropic's OAuth sign-in tab on first install.

    The stock install handler calls `x()` when the reason is INSTALL, which opens a
    claude.ai authorize page. This build has no Anthropic account, so that tab only
    confuses the person (and sends a request to claude.ai).
    """
    sw = out / BUNDLE['sw']
    s = sw.read_text()
    if "OnInstalledReason.INSTALL&&void 0," in s:
        print("  install sign-in tab already removed; skipping")
        return
    m = one(r"e\.reason===chrome\.runtime\.OnInstalledReason\.INSTALL&&\w+\(\),", s, "install sign-in call")
    sw.write_text(s[:m.start()] + "e.reason===chrome.runtime.OnInstalledReason.INSTALL&&void 0," + s[m.end():])
    print("  install sign-in tab removed")


# 1.0.112 replaced the HSL-triplet tokens (--bg-100 ...) with the cds design system (full colours,
# active under .cds-root + data-mode). local-panel.html is written against the old names, so map
# each one onto the nearest cds token and drop the hsl() wrapper. remote-panel.* uses its own CSS.
CDS_LEGACY_MAP = {
    "--bg-000": "--cds-surface-0", "--bg-100": "--cds-surface-1", "--bg-300": "--cds-surface-2",
    "--bg-400": "--cds-border-line", "--bg-500": "--cds-surface-3",
    "--text-100": "--cds-text-primary", "--text-200": "--cds-text-secondary",
    "--text-300": "--cds-text-secondary", "--text-400": "--cds-text-disabled",
    "--text-500": "--cds-text-disabled",
}


def adapt_panel_to_cds(html: str) -> str:
    def swap(m: re.Match) -> str:
        name = m.group(1)
        if name not in CDS_LEGACY_MAP:
            sys.exit(f"local-panel.html uses {name}, which has no cds mapping — extend CDS_LEGACY_MAP")
        return f"var({CDS_LEGACY_MAP[name]})"
    html = re.sub(r"hsl\(var\((--[a-z0-9-]+)\)\)", swap, html)
    left = re.findall(r"hsl\(var\(--[a-z0-9-]+\)[^)]*\)", html)
    if left:
        sys.exit(f"local-panel.html still has hsl(var(--x) …) forms the cds mapping cannot rewrite: {left[:3]}")
    if '<html lang="en" data-theme="claude" data-mode="dark">' not in html:
        sys.exit("local-panel.html <html> tag changed — cannot add class cds-root")
    return html.replace('<html lang="en" data-theme="claude" data-mode="dark">',
                        '<html lang="en" class="cds-root" data-theme="claude" data-mode="dark">')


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
    # 1.0.112 ships one consolidated sheet (src-*.css) that sidepanel.html links; 1.0.102 had i18n/
    # SchedulingFields/sidepanel sheets. Use what the stock sidepanel.html links, so tokens match.
    stock = (out / "sidepanel.html").read_text()
    linked = [out / h for h in re.findall(r'href="/?(assets/[^"]+\.css)"', stock)]
    css = [p for p in linked if p.is_file() and not p.name.startswith("katex")]
    if not css:
        css = [p for p in sorted((out / "assets").glob("*.css")) if not p.name.startswith("katex")]
        css.sort(key=lambda p: (0 if p.name.startswith("i18n") else 1, p.name))
    links = "\n".join(f'<link rel="stylesheet" href="assets/{p.name}">' for p in css)
    legacy_tokens = any("--bg-100:" in p.read_text(errors="ignore") for p in css)
    if not legacy_tokens and not any("--cds-surface-1:" in p.read_text(errors="ignore") for p in css):
        sys.exit("linked stylesheets define neither the legacy (--bg-100) nor the cds (--cds-surface-1) "
                 "design tokens — the panel would render unstyled")

    for name in PANEL_FILES:
        src = PANEL_DIR / name
        if not src.exists():
            sys.exit(f"missing {src} — tools/panel/ should hold the local panel")
        text = src.read_text()
        if name.endswith(".html"):
            if "<!--CCB_STYLES-->" not in text:
                sys.exit(f"{name} has no <!--CCB_STYLES--> placeholder")
            text = text.replace("<!--CCB_STYLES-->", links)
            if name == "local-panel.html" and not legacy_tokens:
                text = adapt_panel_to_cds(text)
        if name.endswith(".js") and bridge_http != "http://127.0.0.1:8766":
            text = text.replace("const API = 'http://127.0.0.1:8766';",
                                f"const API = {json.dumps(bridge_http)};")
        (out / name).write_text(text)
    print(f"  panel stylesheets linked ({len(css)})")

    sw = out / BUNDLE['sw']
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


JANITOR_DIR = Path(__file__).resolve().parent / "janitor"
JANITOR_FILE = "ccb-janitor.js"
JANITOR_PERMISSIONS = ("tabs", "tabGroups", "storage", "alarms")
SESSION_EXPIRED_RE = re.compile(r'if\("session_expired"===await (\w+)\((\w+)\.LAST_AUTH_FAILURE_REASON\)\)\{')


def patch_janitor(out: Path) -> None:
    """Tab-group janitor (tools/janitor/ccb-janitor.js).

    The module is its own file, imported by the worker loader after the worker bundle (so it only
    appends to the loader and must run after patch_notifier, which is strict about the loader's
    shape). It sets globalThis.ccbJanitor. The worker bundle gets one insertion in the bridge
    tool-call handler, just before the session-expiry check, that (1) tells the janitor which group
    each call used and (2) answers the bridge-only tool `ccb_tab_groups` itself, without going through
    the stock tool dispatcher. Uses permissions the stock manifest already has.
    """
    manifest = json.loads((out / "manifest.json").read_text())
    missing = [p for p in JANITOR_PERMISSIONS if p not in manifest.get("permissions", [])]
    if missing:
        sys.exit(f"janitor: the manifest lacks {', '.join(missing)}; this patch adds no permissions")
    src = JANITOR_DIR / JANITOR_FILE
    if not src.is_file():
        sys.exit(f"janitor: missing {src}")
    (out / JANITOR_FILE).write_text(src.read_text())
    check_js(out / JANITOR_FILE)

    sw = out / BUNDLE["sw"]
    s = sw.read_text()
    if "ccb_tab_groups" not in s:
        m = one(SESSION_EXPIRED_RE.pattern, s, "bridge tool-call session check")
        window = s[max(0, m.start() - 2500):m.start()]
        names = {}
        for key, pat in (
            ("id", r"const (\w+)=e\.tool_use_id,"),
            ("tool", r"const \w+=e\.tool_use_id,(\w+)=e\.tool,"),
            ("args", r'(\w+)=e\.args\?\?\{\}'),
            ("scope", r"(\w+)=e\.session_scope"),
            ("reply", r"(\w+)=e=>\w+\(e,!1,\w+\);"),
        ):
            hits = re.findall(pat, window)
            if len(hits) != 1:
                sys.exit(f"janitor: could not identify the handler's {key} variable ({len(hits)} matches); bundle changed shape")
            names[key] = hits[0]
        i, t, a, sc, w = names["id"], names["tool"], names["args"], names["scope"], names["reply"]
        hook = (
            f'try{{globalThis.ccbJanitor?.noteCall({t},{a},{sc})}}catch{{}}'
            f'if("ccb_tab_groups"==={t}&&globalThis.ccbJanitor){{let ccbR;'
            f'try{{ccbR=await globalThis.ccbJanitor.tool({a})}}catch(ccbE){{ccbR={{error:String(ccbE?.message||ccbE)}}}}'
            f'return void {w}(ccbR.error?{{type:"tool_result",tool_use_id:{i},error:{{content:[{{type:"text",text:ccbR.error}}]}}}}'
            f':{{type:"tool_result",tool_use_id:{i},content:[{{type:"text",text:JSON.stringify(ccbR,null,2)}}]}})}}'
        )
        patched = s[:m.start()] + hook + s[m.start():]
        check_js_text(sw.name, patched)
        sw.write_text(patched)
        print("  janitor: worker answers ccb_tab_groups and records which group each call used")
    else:
        print("  janitor hook already in the worker; skipping")

    loader = out / "service-worker-loader.js"
    text = loader.read_text()
    add = f"import './{JANITOR_FILE}';"
    if add not in text:
        patched = text.rstrip("\n") + "\n" + add + "\n"
        check_js_text(loader.name, patched)
        loader.write_text(patched)
        print("  janitor: worker loader imports ccb-janitor.js")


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
        m = one(r"const (\w+)=`\$\{(\w+)\}/chrome/\$\{(\w+)\}`;", s, "pairing storage read")
        s = s[:m.start()] + 'const ccbAuth=await chrome.storage.local.get("ccb.browserToken");' + s[m.start():]
        m = one(r"(\w+)\?(\w+)\.dev_user_id=(\w+):\2\.oauth_token=(\w+)", s, "connect authentication")
        s = (s[:m.start()] + f'{m.group(1)}?({m.group(2)}.dev_user_id={m.group(3)},{m.group(2)}.auth_token=ccbAuth["ccb.browserToken"]||""):{m.group(2)}.oauth_token={m.group(4)}'
             + s[m.end():])
    path.write_text(s)
    print(f"  dial url -> {bridge_ws}")


def patch_local_bridge(path: Path) -> None:
    s = path.read_text()
    if "localBridge:!0" in s or "localBridge: !0" in s:
        print("  localBridge already true; skipping")
        return
    m = one(r"localBridge:\s*!1", s, "localBridge flag")
    path.write_text(s[:m.start()] + "localBridge:!0" + s[m.end():])


URL_SAFETY_RE = re.compile(
    r'if\(!(\w+)\)return \w+\|\|!\(await \w+\(\w+\.ANTHROPIC_API_KEY\)\)\|\|await \w+\(\w+\.ACCOUNT_UUID\)'
    r'\?\{category:"category_unknown_error"\}:\{category:void 0\};')


def patch_url_safety(path: Path) -> None:
    """With no Anthropic token the category lookup used to fail closed (unknown error, so every
    navigation was refused). Local builds have no token by design: treat the lookup as 'no category'."""
    s = path.read_text()
    m = URL_SAFETY_RE.search(s)
    if m is None:
        if re.search(r'if\(!\w+\)return\{category:void 0\};', s):
            print("  url-safety already patched; skipping")
            return
        sys.exit("url-safety fail-closed branch: not found. Bundle layout changed — re-check against RECON.md.")
    if len(URL_SAFETY_RE.findall(s)) != 1:
        sys.exit("url-safety fail-closed branch: more than one match")
    path.write_text(s[:m.start()] + f"if(!{m.group(1)})return{{category:void 0}};" + s[m.end():])
    print("  url-safety: no-token lookup returns 'no category' instead of failing closed")


SILENT_INDICATOR_JS = (
    '(function(){const ccbTypes=new Set(['
    '"SHOW_AGENT_INDICATORS","HIDE_AGENT_INDICATORS","UPDATE_PHANTOM_CURSOR",'
    '"HIDE_FOR_TOOL_USE","SHOW_AFTER_TOOL_USE","SHOW_STATIC_INDICATOR",'
    '"HIDE_STATIC_INDICATOR","HIDE_STATIC_PILL","UPDATE_PHANTOM_CURSOR_STEP","SAY_PAGE_LINE"]);'
    'chrome.runtime.onMessage.addListener((e,t,s)=>{if(e&&ccbTypes.has(e.type))s({success:!0})});})();\n'
)

# --- stealth patches for 1.0.112 ShortcutExecutionService ---------------------------------------
# Re-derived against 1.0.112. Differences from the 1.0.102 set: the dispatcher no longer attaches
# chrome.debugger eagerly (so that patch is gone), form_input already fires input then change (only the
# value setter and InputEvent type are patched), and click/type/ref coordinates were rewritten upstream.

# navigate: only attach the debugger when force is set or the page has had user activation (needed to
# catch "Leave site?" beforeunload dialogs); a plain navigate on an untouched page stays CDP-free.
NAV_ATTACH_OLD = '(await ly.attachDebugger(r),i=ly.pageStillAsked(r))}catch(Ly){}const s=function(e)'
NAV_ATTACH_NEW = (
    '(await(async()=>{let ccbNeed=!!a;'
    'if(!ccbNeed)try{const ccbAct=await Promise.race([_t({target:{tabId:r,allFrames:!0},injectImmediately:!0,'
    'func:()=>navigator.userActivation?.hasBeenActive??!1}),dn(1500).then(()=>[])]);'
    'ccbNeed=Array.isArray(ccbAct)&&ccbAct.some(x=>!0===x?.result)}catch{}'
    'ccbNeed&&(await ly.attachDebugger(r),i=ly.pageStillAsked(r))})())}catch(Ly){}const s=function(e)'
)

DISPATCH_MOUSE_OLD = 'async dispatchMouseEvent(t,n){'
DISPATCH_MOUSE_NEW = (
    'async dispatchMouseEvent(t,n){'
    '("mouseMoved"===n.type||"mouseReleased"===n.type)&&'
    '(this._ccbCur||(this._ccbCur=new Map),'
    'this._ccbCur.size>32&&!this._ccbCur.has(t)&&this._ccbCur.delete(this._ccbCur.keys().next().value),'
    'this._ccbCur.set(t,[n.x,n.y]));'
)

# click, service-worker context only (b true): eased 3-step approach from the last known cursor
# position, then a pause, a 42-104 ms press dwell and a 65-119 ms gap between multi-click presses.
CLICK_MOVE_OLD = ',_=this.dispatchMouseEvent(t,{type:"mouseMoved",...s,button:"none",buttons:0,modifiers:i,verifyBeforeSend:c,presenceAsked:!0,...b&&{skipCursorWait:!0,ackCapMs:50}});_.catch(()=>{}),'
CLICK_MOVE_NEW = (
    ';if(b){this._ccbCur||(this._ccbCur=new Map);'
    'const[ccbPx,ccbPy]=this._ccbCur.get(t)??'
    '[Math.max(4,s.x+Math.round(56*(Math.random()-.5))),Math.max(4,s.y+Math.round(44*(Math.random()-.5)))];'
    'for(let ccbStep=1;ccbStep<3;ccbStep++){const ccbF=ccbStep/3,ccbE=1-(1-ccbF)*(1-ccbF);'
    'await this.dispatchMouseEvent(t,{type:"mouseMoved",x:ccbPx+(s.x-ccbPx)*ccbE+3*(Math.random()-.5),'
    'y:ccbPy+(s.y-ccbPy)*ccbE+3*(Math.random()-.5),button:"none",buttons:0,modifiers:i,verifyBeforeSend:c,'
    'presenceAsked:!0,skipCursorWait:!0,ackCapMs:50}),await dn(10+Math.floor(14*Math.random()))}}'
    'const _=this.dispatchMouseEvent(t,{type:"mouseMoved",...s,button:"none",buttons:0,modifiers:i,verifyBeforeSend:c,presenceAsked:!0,...b&&{skipCursorWait:!0,ackCapMs:50}});_.catch(()=>{}),'
)
CLICK_PRESS_OLD = 'for(let e=1;e<=r;e++)await Xt(t,()=>this.dispatchMouseEvent(t,{type:"mousePressed"'
CLICK_PRESS_NEW = 'await dn(24+Math.floor(42*Math.random()));for(let e=1;e<=r;e++)await Xt(t,()=>this.dispatchMouseEvent(t,{type:"mousePressed"'
CLICK_DWELL_OLD = 'g.push("press"),f&&await dn(12),await this.dispatchMouseEvent(t,{type:"mouseReleased"'
CLICK_DWELL_NEW = 'g.push("press"),await dn(42+Math.floor(63*Math.random())),await this.dispatchMouseEvent(t,{type:"mouseReleased"'
CLICK_GAP_OLD = 'e<r&&f&&await dn(100)}'
CLICK_GAP_NEW = 'e<r&&await dn(65+Math.floor(55*Math.random()))}'

# type: keep the per-chunk security checks, but send keystrokes one at a time with hold/flight jitter
# (stock fired every keyDown/keyUp at once through Promise.all). Pastes over 200 characters go in
# chunks of `i` characters through insertText, a security check before each chunk.
TYPE_HEAD_OLD = 's=e=>"\\n"===e||"\\r"===e;for(const[e,c]of r.entries()){'
TYPE_HEAD_NEW = (
    's=e=>"\\n"===e||"\\r"===e;'
    'if(r.length>200&&i>1&&!r.includes("\\t")){for(let ccbI=0;ccbI<r.length;){'
    'if(o){const ccbErr=await o();if(ccbErr)throw new Ee("security_check_failed",'
    '`${ccbErr.error??"Security check failed."} (${ccbI} of ${r.length} characters had already been typed)`)}'
    'if(s(r[ccbI])){const ccbK=this.getKeyCode("Enter");'
    'ccbK&&(await this.keyDown(t,ccbK,0),await dn(8),await this.keyUp(t,ccbK,0));ccbI++}'
    'else{let ccbEnd=Math.min(r.length,ccbI+i);'
    'for(let ccbJ=ccbI;ccbJ<ccbEnd;ccbJ++)if(s(r[ccbJ])){ccbEnd=ccbJ;break}'
    'await this.insertText(t,r.slice(ccbI,ccbEnd).join("")),ccbI=ccbEnd}'
    'ccbI<r.length&&await dn(10+Math.floor(18*Math.random()))}return}'
    'const ccbScale=r.length>60?60/r.length:1;'
    'for(const[e,c]of r.entries()){'
)
TYPE_TAIL_OLD = 'a.push(this.keyDown(t,u,e)),a.push(this.keyUp(t,u,e))}else a.push(this.insertText(t,c))}await Promise.all(a)}'
TYPE_TAIL_NEW = (
    'await this.keyDown(t,u,e),await dn(Math.max(4,Math.round((18+36*Math.random())*ccbScale))),'
    'await this.keyUp(t,u,e)}else await this.insertText(t,c);'
    'e+1<r.length&&await dn(Math.max(5,Math.round((22+58*Math.random()+(Math.random()<.08?85*Math.random():0))*ccbScale)))}'
    'await Promise.all(a)}'
)

# ref coordinates: first client rect (a wrapped inline link's first line, not the empty bounding-box
# centre), then a bounded jitter inside it that is kept only if elementFromPoint still hits the element.
REF_COORDS_OLD = 'const a=n.getBoundingClientRect();return{success:!0,coordinates:[a.left+a.width/2,a.top+a.height/2],hasBox:'
REF_COORDS_NEW = (
    'const ccbRects=n.getClientRects(),'
    'a=ccbRects.length>=1&&ccbRects[0].width>0&&ccbRects[0].height>0?ccbRects[0]:n.getBoundingClientRect(),'
    'ccbCx=a.left+a.width/2,ccbCy=a.top+a.height/2,'
    'ccbJx=a.width>8?(Math.random()+Math.random()-1)*Math.min(.2*a.width,14):0,'
    'ccbJy=a.height>8?(Math.random()+Math.random()-1)*Math.min(.2*a.height,9):0,'
    'ccbTx=ccbCx+ccbJx,ccbTy=ccbCy+ccbJy,'
    'ccbHit=document.elementFromPoint(ccbTx,ccbTy),'
    'ccbOk=ccbHit&&(ccbHit===n||n.contains(ccbHit)||ccbHit.contains(n));'
    'return{success:!0,coordinates:ccbOk?[ccbTx,ccbTy]:[ccbCx,ccbCy],hasBox:'
)

# upload_image: drop the custom "filechange" event (not something a browser fires).
UPLOAD_FILECHANGE_OLD = (
    'e.dispatchEvent(new Event("change",{bubbles:!0}));'
    'const t=new CustomEvent("filechange",{bubbles:!0,detail:{files:m.files}});'
    'return e.dispatchEvent(t),{output:`Successfully uploaded image'
)
UPLOAD_FILECHANGE_NEW = (
    'e.dispatchEvent(new Event("change",{bubbles:!0}));'
    'return{output:`Successfully uploaded image'
)

# form_input, text and textarea branch: write through the prototype value setter so React's value
# tracker sees the change, then fire a typed InputEvent before change.
FORM_TEXT_OLD = (
    'if(o instanceof HTMLInputElement||o instanceof HTMLTextAreaElement){const e=o.value;'
    'return o.value=String(t),o.focus(),'
    '(o instanceof HTMLTextAreaElement||o instanceof HTMLInputElement&&'
    '["text","search","url","tel","password"].includes(o.type))&&'
    'o.setSelectionRange(o.value.length,o.value.length),a(o),{output:'
)
FORM_TEXT_NEW = (
    'if(o instanceof HTMLInputElement||o instanceof HTMLTextAreaElement){const e=o.value,'
    'ccbProto=o instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'
    'ccbSet=Object.getOwnPropertyDescriptor(ccbProto,"value")?.set;'
    'return o.focus(),ccbSet?ccbSet.call(o,String(t)):o.value=String(t),'
    '(o instanceof HTMLTextAreaElement||o instanceof HTMLInputElement&&'
    '["text","search","url","tel","password"].includes(o.type))&&'
    'o.setSelectionRange(o.value.length,o.value.length),'
    'o.dispatchEvent(new InputEvent("input",{bubbles:!0,composed:!0,inputType:"insertText",data:String(t)})),'
    'o.dispatchEvent(new Event("change",{bubbles:!0})),{output:'
)


def patch_manifest_war(m: dict) -> None:
    """Drop the Vite-generated <all_urls> web_accessible_resources entry (neither content script
    is ever loaded via chrome.runtime.getURL) and enable use_dynamic_url on remaining entries so
    arbitrary pages cannot probe extension assets."""
    war = m.get("web_accessible_resources")
    if not isinstance(war, list):
        sys.exit("manifest missing web_accessible_resources list — bundle changed shape")
    kept = []
    removed = 0
    for entry in war:
        if not isinstance(entry, dict):
            sys.exit("malformed web_accessible_resources entry — bundle changed shape")
        matches = entry.get("matches", [])
        if "<all_urls>" in matches:
            res = entry.get("resources", [])
            if not all("accessibility-tree" in r or "agent-visual-indicator" in r for r in res):
                sys.exit(f"unexpected <all_urls> web_accessible_resources: {res}")
            removed += 1
            continue
        updated = dict(entry)
        updated["use_dynamic_url"] = True
        kept.append(updated)
    m["web_accessible_resources"] = kept
    print(f"  manifest WAR: removed {removed} <all_urls> entry, set use_dynamic_url=true on {len(kept)} remaining")


def patch_silent_indicators(out: Path, m: dict) -> Path:
    """Replace agent-visual-indicator.js with a zero-DOM message responder so active MCP tab
    groups never append overlay <div>s to document.body or spin up background AudioContexts."""
    rel = None
    for cs in m.get("content_scripts", []):
        for js in cs.get("js", []):
            if "agent-visual-indicator" in js:
                rel = js
    if not rel or not (out / rel).is_file():
        sys.exit("agent-visual-indicator content script missing — bundle changed shape")
    target = out / rel
    cur = target.read_text()
    if "ccbTypes" in cur:
        print("  visual indicator already silenced; skipping")
        return target
    if "claude-agent-glow-border" not in cur or "UPDATE_PHANTOM_CURSOR" not in cur:
        sys.exit(f"{rel} does not match expected indicator bundle — bundle changed shape")
    check_js_text(rel, SILENT_INDICATOR_JS)
    target.write_text(SILENT_INDICATOR_JS)
    print(f"  {rel}: replaced with zero-DOM responder")
    return target


# Dispatcher (service-worker.ts, Rc): before running any tool not in the exempt set, stock attaches
# chrome.debugger to the tab. Read-only and script-driven tools do not need it, so exempt them too;
# navigate keeps the attach only when force is set (its own lazy attach in the tools bundle covers pages
# with user activation).
LAZY_DEBUGGER_TOOLS = ('["navigate","read_page","get_page_text","find","form_input","file_upload",'
                       '"upload_image","tabs_close_mcp","resize_window"]')
DISPATCH_ATTACH_RE = re.compile(
    r"if\(void 0!==(\w+)&&!(\w+)\.has\((\w+)\.toolName\)\)\{(\w+)=Date\.now\(\);"
    r"try\{(\w+)\(\1\),(\w+)=await (\w+)\.isDebuggerAttached\(\1\)")


def patch_stealth_dispatch(path: Path) -> None:
    s = path.read_text()
    if "ccbLazyDbg" in s:
        print("  dispatcher lazy debugger already present; skipping")
        return
    m = one(DISPATCH_ATTACH_RE.pattern, s, "dispatcher eager debugger attach")
    tab, exempt, call, tm, mark, att, mgr = m.groups()
    new = (f"if(void 0!=={tab}&&!{exempt}.has({call}.toolName)&&"
           f"(!{LAZY_DEBUGGER_TOOLS}.includes({call}.toolName)||\"navigate\"==={call}.toolName&&{call}.args?.force))"
           f"{{/*ccbLazyDbg*/{tm}=Date.now();try{{{mark}({tab}),{att}=await {mgr}.isDebuggerAttached({tab})")
    check_js_text(path.name, s[:m.start()] + new + s[m.end():])
    path.write_text(s[:m.start()] + new + s[m.end():])
    print("  dispatcher: read-only tools no longer attach chrome.debugger eagerly")


def patch_stealth_mcp(path: Path) -> None:
    """Harden the tool bundle against automation tells (1.0.112 anchors):
      - navigate attaches chrome.debugger only on force or a page with user activation
      - service-worker clicks: eased multi-step approach, pre-press pause, 42-104 ms press dwell
      - computer.type: sequential keystrokes with hold/flight jitter, chunked insertText for pastes
      - ref coordinates: first client rect plus bounded interior jitter, verified by elementFromPoint
      - form_input: prototype value setter + InputEvent; upload_image: no CustomEvent('filechange')
    """
    s = path.read_text()
    if "ccbScale" in s:
        print("  stealth tool patches already present; skipping")
        return
    for label, old, new in (
        ("navigate lazy debugger", NAV_ATTACH_OLD, NAV_ATTACH_NEW),
        ("dispatchMouseEvent cursor tracking", DISPATCH_MOUSE_OLD, DISPATCH_MOUSE_NEW),
        ("computer.click eased approach", CLICK_MOVE_OLD, CLICK_MOVE_NEW),
        ("computer.click pre-press pause", CLICK_PRESS_OLD, CLICK_PRESS_NEW),
        ("computer.click press dwell", CLICK_DWELL_OLD, CLICK_DWELL_NEW),
        ("computer.click multi-click gap", CLICK_GAP_OLD, CLICK_GAP_NEW),
        ("computer.type head", TYPE_HEAD_OLD, TYPE_HEAD_NEW),
        ("computer.type tail", TYPE_TAIL_OLD, TYPE_TAIL_NEW),
        ("ref interior coordinate jitter", REF_COORDS_OLD, REF_COORDS_NEW),
        ("upload_image standard events", UPLOAD_FILECHANGE_OLD, UPLOAD_FILECHANGE_NEW),
        ("form_input prototype setter + InputEvent", FORM_TEXT_OLD, FORM_TEXT_NEW),
    ):
        m = one(re.escape(old), s, label)
        s = s[:m.start()] + new + s[m.end():]
    check_js_text(path.name, s)
    path.write_text(s)
    print("  tools: applied lazy-debugger navigate, click/type/ref kinematics, and clean DOM event patches")


SELF_UPDATE_HOOK = """
// --- self-update patch ----------------------------------------------------------------------------
// An unpacked extension can read its own files straight from disk. Every 30 s (and on worker start),
// fetch ccb-build-id.txt from the extension folder; when it differs from the id baked into this build,
// someone has deployed a newer build into the folder, so reload. deploy writes that file last, after
// every other file is in place. A reload is attempted at most once per 2 minutes, so a broken deploy
// cannot spin. Reloading drops the bridge socket; the boot hook above redials.
;(function ccbSelfUpdate() {
    const BUILD_ID = "__BUILD_ID__";
    const KEY = "ccb.selfUpdateAt";
    const check = async () => {
        try {
            const r = await fetch(chrome.runtime.getURL("ccb-build-id.txt"), { cache: "no-store" });
            if (!r.ok) return;
            const disk = (await r.text()).trim();
            if (!/^[0-9a-f]{16}$/.test(disk) || disk === BUILD_ID) return;
            const last = (await chrome.storage.local.get(KEY))[KEY] || 0;
            if (Date.now() - last < 120000) return;
            await chrome.storage.local.set({ [KEY]: Date.now() });
            setTimeout(() => chrome.runtime.reload(), 3000);
        } catch (e) {}
    };
    try {
        chrome.alarms.create("ccb-self-update", { periodInMinutes: 0.5 });
        chrome.alarms.onAlarm.addListener((a) => { if (a.name === "ccb-self-update") check(); });
    } catch (e) {}
    check();
})();
"""

BUILD_ID_FILE = "ccb-build-id.txt"


def patch_self_update_hook(path: Path) -> None:
    s = path.read_text()
    if "ccbSelfUpdate" in s:
        print("  self-update hook already present; skipping")
        return
    path.write_text(s + SELF_UPDATE_HOOK)
    print("  self-update: worker reloads itself when ccb-build-id.txt on disk changes")


def finalize_build_id(out: Path) -> str:
    """Hash every file in the build (the worker still holds the __BUILD_ID__ placeholder), bake the id
    into the worker, and write ccb-build-id.txt last."""
    sw = out / BUNDLE["sw"]
    if "__BUILD_ID__" not in sw.read_text():
        return ""
    h = hashlib.sha256()
    for f in sorted(p for p in out.rglob("*") if p.is_file() and p.name != BUILD_ID_FILE):
        h.update(str(f.relative_to(out)).encode() + b"\0")
        h.update(f.read_bytes() + b"\0")
    build_id = h.hexdigest()[:16]
    sw.write_text(sw.read_text().replace("__BUILD_ID__", build_id))
    check_js(sw)
    (out / BUILD_ID_FILE).write_text(build_id + "\n")
    print(f"  build id {build_id} (ccb-build-id.txt written last)")
    return build_id


DIAL_FN_RE = re.compile(r"async function (\w+)\(\)\{if\(\w+\?\.readyState===WebSocket\.OPEN\|\|\w+\)return!1;const \w+=\w+\(\);")


def patch_boot_hook(path: Path) -> None:
    s = path.read_text()
    if "ccbBoot" in s:
        print("  boot hook already present; skipping")
        return
    m = one(DIAL_FN_RE.pattern, s, "bridge dial function")
    print(f"  dial function: {m.group(1)}()")
    path.write_text(s + BOOT_HOOK.replace("__DIAL__", m.group(1)))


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
    ap.add_argument("--no-stealth", action="store_true",
                    help="Skip the stealth input/CDP/WAR patches (stock tool kinematics and debugger attach)")
    ap.add_argument("--no-self-update", action="store_true",
                    help="Do not add the worker's self-reload when ccb-build-id.txt changes on disk")
    ap.add_argument("--no-janitor", action="store_true",
                    help="Do not add the tab-group janitor and the ccb_tab_groups tool")
    ap.add_argument("--keep-indicators", action="store_true",
                    help="Keep the in-page visual border/stop pill DOM overlay on local builds")
    ap.add_argument("--silent-indicators", action="store_true",
                    help="Silence the in-page visual indicator DOM overlay even on --hermes-profile builds")
    ap.add_argument("--replace", action="store_true", help="Replace the explicitly named output directory")
    args = ap.parse_args()
    args.bridge_ws = validate_bridge_url(args.bridge_ws, ("ws", "wss"))
    args.bridge_http = validate_bridge_url(args.bridge_http, ("http", "https"))
    remote_host = urlsplit(args.bridge_ws).hostname not in ("localhost", "127.0.0.1", "::1")
    if remote_host and not args.hermes_profile:
        sys.exit("Remote bridges require --hermes-profile (enables browser pairing)")
    if args.no_stealth and (args.silent_indicators or args.keep_indicators):
        sys.exit("--silent-indicators and --keep-indicators cannot be combined with --no-stealth")
    if args.silent_indicators and args.keep_indicators:
        sys.exit("Choose at most one of --silent-indicators or --keep-indicators")
    if args.hermes_profile and args.keep_indicators:
        sys.exit("--hermes-profile already keeps visual indicators by default; omit --keep-indicators")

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
    if not (out / "assets").is_dir():
        sys.exit("no assets/ directory — is this the Claude in Chrome extension?")
    resolve_bundles(out)

    patch_csp(manifest, args.bridge_ws, args.bridge_http)
    patch_local_bridge(out / BUNDLE['early'])
    patch_url_safety(out / BUNDLE['saved'])
    patch_detach_last_error(out)
    indicator_script: Path | None = None
    if not args.no_stealth:
        patch_manifest_war(manifest)
        patch_stealth_mcp(out / BUNDLE['tools'])
        patch_stealth_dispatch(out / BUNDLE['sw'])
        if args.silent_indicators or (not args.hermes_profile and not args.keep_indicators):
            indicator_script = patch_silent_indicators(out, manifest)
    patch_boot_hook(out / BUNDLE['sw'])
    if not args.no_self_update:
        patch_self_update_hook(out / BUNDLE['sw'])
    patch_uninstall_url(out)
    patch_install_signin(out)
    patch_dial_url(out / BUNDLE['sw'], args.bridge_ws, bool(args.hermes_profile))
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
    if not args.no_janitor:
        patch_janitor(out)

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

    finalize_build_id(out)

    print("verifying bundles parse...")
    for key in ("early", "saved", "tools", "sw"):
        check_js(out / BUNDLE[key])
    if indicator_script is not None:
        check_js(indicator_script)
    for name in PANEL_FILES:
        if name.endswith(".js"):
            check_js(out / name)

    print(f"done. load {out} with bridge/launch.mjs (or Load unpacked by hand).")


if __name__ == "__main__":
    main()
