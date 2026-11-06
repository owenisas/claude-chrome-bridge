#!/usr/bin/env python3
import importlib.util
import sys
sys.dont_write_bytecode = True
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
SPEC = importlib.util.spec_from_file_location("ccb_patches", HERE / "apply-patches.py")
PATCH = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PATCH)


class RemotePatches(unittest.TestCase):
    def setUp(self):
        (ROOT / "tmp").mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(prefix="patch-test-", dir=ROOT / "tmp")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_url_validation(self):
        self.assertEqual(PATCH.validate_bridge_url("wss://gateway.local:8865/", ("ws", "wss")), "wss://gateway.local:8865")
        for bad in ("https://gateway", "wss://user:secret@gateway", "wss://gateway/t/secret", "wss://gateway?key=secret", "wss://gateway#x", "wss://gateway:bad"):
            with self.subTest(bad=bad), self.assertRaises(SystemExit):
                PATCH.validate_bridge_url(bad, ("ws", "wss"))

    def test_remote_csp(self):
        manifest = {"content_security_policy": {"extension_pages": "script-src 'self'; connect-src 'self';"}}
        PATCH.patch_csp(manifest, "wss://evo.local:8865", "https://evo.local:8866")
        csp = manifest["content_security_policy"]["extension_pages"]
        self.assertIn("wss://evo.local:8865", csp)
        self.assertIn("https://evo.local:8866", csp)
        PATCH.patch_csp(manifest, "wss://evo.local:8865", "https://evo.local:8866")
        self.assertEqual(csp, manifest["content_security_policy"]["extension_pages"])

    def test_remote_handshake_and_repoint(self):
        worker = self.root / "worker.js"
        worker.write_text('const t=e.localBridge?"ws://localhost:8765":"wss://stock"; async function f(){const s=`${t}/chrome/${r}`;n?t.dev_user_id=r:t.oauth_token=i;}')
        PATCH.patch_dial_url(worker, "wss://one.local:8865", True)
        first = worker.read_text()
        self.assertIn('chrome.storage.local.get("ccb.browserToken")', first)
        self.assertIn('t.auth_token=ccbAuth["ccb.browserToken"]', first)
        PATCH.patch_dial_url(worker, "wss://two.local:8875", True)
        second = worker.read_text()
        self.assertNotIn("one.local", second)
        self.assertIn("two.local", second)
        self.assertEqual(second.count("const ccbAuth="), 1)
        PATCH.check_js(worker)

    def test_unknown_bundle_fails_closed(self):
        worker = self.root / "worker.js"
        worker.write_text("const changedBundle = true;")
        with self.assertRaises(SystemExit):
            PATCH.patch_dial_url(worker, "wss://gateway.local", True)
        self.assertEqual(worker.read_text(), "const changedBundle = true;")

    @unittest.skipUnless((ROOT / "extension-clean" / "manifest.json").is_file(), "needs the stock extension copy")
    def test_session_group_reuse_is_for_guest_builds_only(self):
        local = self.root / "local-build"
        guest = self.root / "guest-build"
        for out, extra in ((local, []), (guest, ["--hermes-profile", "mei", "--bridge-ws", "wss://evo.local:8865", "--bridge-http", "https://evo.local:8866"])):
            result = subprocess.run(["python3", "-I", str(HERE / "apply-patches.py"), "--src", str(ROOT / "extension-clean"), "--out", str(out), *extra],
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("ccbKeep", (local / PATCH.PATCHES[2][0]).read_text(), "local sessions share one name, so no reuse by name")
        self.assertIn("ccbKeep", (guest / PATCH.PATCHES[2][0]).read_text())

    def test_session_group_reuse_refuses_a_changed_bundle_and_touches_nothing(self):
        out = self.root / "ext"
        (out / "assets").mkdir(parents=True)
        bundle = out / PATCH.PATCHES[2][0]
        bundle.write_text("class X{async getOrCreateSessionTabContext(t,r){return 1}}")
        with self.assertRaises(SystemExit):
            PATCH.patch_session_group_reuse(out)
        self.assertEqual(bundle.read_text(), "class X{async getOrCreateSessionTabContext(t,r){return 1}}")

    def test_detach_reads_last_error_once_and_refuses_a_changed_bundle(self):
        out = self.root / "ext"
        (out / "assets").mkdir(parents=True)
        bundle = out / PATCH.PATCHES[2][0]
        bundle.write_text("class X{async detachDebugger(e){return new Promise(t=>{chrome.debugger.detach({tabId:e},()=>{t()})})}}")
        PATCH.patch_detach_last_error(out)
        patched = bundle.read_text()
        self.assertIn("()=>{chrome.runtime.lastError;t()}", patched)
        PATCH.patch_detach_last_error(out)
        self.assertEqual(bundle.read_text(), patched, "second run must change nothing")
        PATCH.check_js(bundle)
        bundle.write_text("const changedBundle = true;")
        with self.assertRaises(SystemExit):
            PATCH.patch_detach_last_error(out)
        self.assertEqual(bundle.read_text(), "const changedBundle = true;")

    def test_source_output_overlap_preserved(self):
        source = self.root / "extension"
        source.mkdir()
        manifest = source / "manifest.json"
        manifest.write_text('{"sentinel":true}')
        for output in (source, source / "nested", self.root):
            result = subprocess.run(["python3", "-I", str(HERE / "apply-patches.py"), "--src", str(source), "--out", str(output), "--replace"], capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertTrue(manifest.exists())
            self.assertEqual(manifest.read_text(), '{"sentinel":true}')

    def test_output_replacement_requires_explicit_flag(self):
        source = self.root / "source"
        output = self.root / "existing"
        source.mkdir(); output.mkdir()
        (source / "manifest.json").write_text("{}")
        (output / "manifest.json").write_text('{"preserve":true}')
        result = subprocess.run(["python3", "-I", str(HERE / "apply-patches.py"), "--src", str(source), "--out", str(output)], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((output / "manifest.json").read_text(), '{"preserve":true}')

    def test_remote_panel_has_no_embedded_key(self):
        (self.root / "local-panel.html").write_text('<link rel="stylesheet" href="assets/i18n-test.css">')
        PATCH.patch_remote_panel(self.root, "https://evo.local:8866", "mei")
        config = json.loads((self.root / "remote-config.json").read_text())
        self.assertEqual(config, {"api": "https://evo.local:8866", "profile": "mei", "dashboard": None})
        self.assertIn("assets/i18n-test.css", (self.root / "local-panel.html").read_text())
        self.assertNotIn("token", json.dumps(config))
        self.assertIn("type=\"password\"", (self.root / "local-panel.html").read_text())

    # ---- patch_notifier: toolbar badge and notification from the worker
    LOADER = "import './assets/service-worker.ts-abc123.js';\n"

    def notifier_tree(self, loader=LOADER, permissions=("notifications", "alarms", "storage", "tabs"), api="https://evo.local:8866"):
        root = self.root / "ext"
        (root / "assets").mkdir(parents=True)
        (root / "assets" / "service-worker.ts-abc123.js").write_text("// stock worker\n")
        (root / "service-worker-loader.js").write_text(loader)
        (root / "manifest.json").write_text(json.dumps({"permissions": list(permissions)}))
        if api:
            (root / "remote-config.json").write_text(json.dumps({"api": api, "profile": "mei", "dashboard": None}))
        return root

    def test_notifier_is_a_static_import_in_the_worker_loader(self):
        root = self.notifier_tree()
        PATCH.patch_notifier(root, "https://evo.local:8866")
        loader = root / "service-worker-loader.js"
        self.assertEqual(loader.read_text(), self.LOADER + "import './sw-notifier.js';\n")
        self.assertEqual((root / "assets" / "service-worker.ts-abc123.js").read_text(), "// stock worker\n")
        for name in ("sw-notifier.js", "approvals.js"):
            self.assertEqual((root / name).read_text(), (PATCH.PANEL_DIR / name).read_text())
        PATCH.patch_notifier(root, "https://evo.local:8866")          # running it again changes nothing
        self.assertEqual(loader.read_text().count("sw-notifier.js"), 1)
        PATCH.check_js(loader)

    def test_notifier_refuses_a_bundle_of_another_shape_and_touches_nothing(self):
        for loader in ("", "import './assets/other.js';\n", self.LOADER + "import './more.js';\n",
                       "import('./assets/service-worker.ts-abc123.js');\n", "// changed\n" + self.LOADER):
            with self.subTest(loader=loader):
                if (self.root / "ext").exists():
                    import shutil
                    shutil.rmtree(self.root / "ext")
                root = self.notifier_tree(loader=loader)
                with self.assertRaises(SystemExit):
                    PATCH.patch_notifier(root, "https://evo.local:8866")
                self.assertEqual((root / "service-worker-loader.js").read_text(), loader)
                self.assertFalse((root / "sw-notifier.js").exists())

    def test_notifier_needs_the_existing_permissions_the_bridge_address_and_the_bundle(self):
        import shutil
        cases = {
            "no notifications permission": dict(permissions=("alarms", "storage")),
            "no alarms permission": dict(permissions=("notifications", "storage")),
            "no storage permission": dict(permissions=("notifications", "alarms")),
            "no remote-config.json": dict(api=None),
            "another bridge": dict(api="https://elsewhere.local:8866"),
        }
        for label, kwargs in cases.items():
            with self.subTest(label):
                if (self.root / "ext").exists():
                    shutil.rmtree(self.root / "ext")
                root = self.notifier_tree(**kwargs)
                with self.assertRaises(SystemExit):
                    PATCH.patch_notifier(root, "https://evo.local:8866")
                self.assertEqual((root / "service-worker-loader.js").read_text(), self.LOADER)
        shutil.rmtree(self.root / "ext")
        root = self.notifier_tree()
        (root / "assets" / "service-worker.ts-abc123.js").unlink()
        with self.assertRaises(SystemExit):
            PATCH.patch_notifier(root, "https://evo.local:8866")

    def test_notifier_sources_stay_loadable_by_a_service_worker(self):
        import re
        for name in PATCH.NOTIFIER_FILES:
            text = (PATCH.PANEL_DIR / name).read_text()
            code = re.sub(r"^\s*//.*$", "", text, flags=re.M)
            self.assertIsNone(re.search(r"\bimport\s*\(", code), f"{name}: a worker cannot use dynamic import()")
            for spec in re.findall(r"""(?:from\s*|import\s*)['"](\.{1,2}/[^'"]+)['"]""", code):
                self.assertTrue((PATCH.PANEL_DIR / spec).resolve().is_file(), f"{name} imports {spec}")
            self.assertNotIn("document.", code, f"{name} runs in the worker, which has no document")
            self.assertNotIn("window.", code, f"{name} runs in the worker, which has no window")

    @unittest.skipUnless((ROOT / "extension-clean" / "manifest.json").is_file(), "needs the stock extension copy")
    def test_whole_build_adds_the_notifier_and_no_permissions(self):
        out = self.root / "built"
        result = subprocess.run(["python3", "-I", str(HERE / "apply-patches.py"), "--src", str(ROOT / "extension-clean"), "--out", str(out),
                                 "--hermes-profile", "mei", "--bridge-ws", "wss://evo.local:8865", "--bridge-http", "https://evo.local:8866"],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        stock = json.loads((ROOT / "extension-clean" / "manifest.json").read_text())
        built = json.loads((out / "manifest.json").read_text())
        self.assertEqual(built["permissions"], stock["permissions"])
        self.assertEqual(built["host_permissions"], stock["host_permissions"])
        loader = (out / "service-worker-loader.js").read_text().splitlines()
        self.assertEqual(loader[-1], "import './sw-notifier.js';")
        self.assertTrue((out / "sw-notifier.js").is_file() and (out / "approvals.js").is_file())
        self.assertIn("notifier", result.stdout)
        for script in ("service-worker-loader.js", "sw-notifier.js", "approvals.js", "remote-panel.js"):
            PATCH.check_js(out / script)

    @unittest.skipUnless((ROOT / "extension-clean" / "manifest.json").is_file(), "needs the stock extension copy")
    def test_first_install_does_not_open_the_anthropic_sign_in_tab(self):
        out = self.root / "built-install"
        result = subprocess.run(["python3", "-I", str(HERE / "apply-patches.py"), "--src", str(ROOT / "extension-clean"), "--out", str(out)],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        worker = next((out / "assets").glob("service-worker.ts-*.js")).read_text()
        self.assertNotRegex(worker, r"OnInstalledReason\.INSTALL&&\w+\(\)")
        self.assertIn("OnInstalledReason.INSTALL&&void 0,", worker)
        self.assertIn("install sign-in tab removed", result.stdout)

    # ---- --hermes-dashboard: the chat tab's config, CSP and files (protocol agent)
    CHAT_CLIENT_FILES = ("hermes-client.js", "hermes-auth.js", "hermes-events.js", "hermes-text.js", "jsonrpc.js")

    def test_hermes_dashboard_validation_accepts_only_an_origin(self):
        self.assertEqual(PATCH.validate_dashboard_url("http://evo.local:9121"), "http://evo.local:9121")
        self.assertEqual(PATCH.validate_dashboard_url("http://evo.local:9121/"), "http://evo.local:9121")
        self.assertEqual(PATCH.validate_dashboard_url("https://evo.local"), "https://evo.local")
        for bad in ("evo.local:9121", "ftp://evo.local", "http://user:pw@evo.local:9121", "http://evo.local:9121/chat",
                    "http://evo.local:9121?x=1", "http://evo.local:9121#top", "http://"):
            with self.subTest(bad=bad), self.assertRaises(SystemExit):
                PATCH.validate_dashboard_url(bad)

    def test_hermes_dashboard_csp_gets_http_and_ws_origins_once(self):
        manifest = {"content_security_policy": {"extension_pages": "script-src 'self'; connect-src 'self' https://x.test;"}}
        PATCH.patch_dashboard_csp(manifest, "http://evo.local:9121")
        csp = manifest["content_security_policy"]["extension_pages"]
        self.assertIn(" http://evo.local:9121", csp)
        self.assertIn(" ws://evo.local:9121", csp)
        self.assertTrue(csp.startswith("script-src 'self'; connect-src 'self' https://x.test"))
        self.assertNotIn("http://evo.local:9121/", csp)
        PATCH.patch_dashboard_csp(manifest, "http://evo.local:9121")
        self.assertEqual(csp, manifest["content_security_policy"]["extension_pages"])
        tls = {"content_security_policy": {"extension_pages": "connect-src 'self'; img-src 'self'"}}
        PATCH.patch_dashboard_csp(tls, "https://evo.local:9443")
        csp = tls["content_security_policy"]["extension_pages"]
        self.assertIn("https://evo.local:9443", csp)
        self.assertIn("wss://evo.local:9443", csp)
        self.assertLess(csp.index("wss://evo.local:9443"), csp.index("img-src"), "stays inside connect-src")

    def test_hermes_dashboard_remote_panel_config_and_chat_files(self):
        (self.root / "local-panel.html").write_text('<link rel="stylesheet" href="assets/i18n-test.css">')
        PATCH.patch_remote_panel(self.root, "https://evo.local:8866", "mei", "http://evo.local:9121")
        config = json.loads((self.root / "remote-config.json").read_text())
        self.assertEqual(config, {"api": "https://evo.local:8866", "profile": "mei", "dashboard": "http://evo.local:9121"})
        chat = self.root / "chat"
        for name in self.CHAT_CLIENT_FILES:
            self.assertEqual((chat / name).read_text(), (PATCH.PANEL_DIR / "chat" / name).read_text(), name)
        shipped = sorted(p.suffix for p in chat.rglob("*") if p.is_file())
        self.assertTrue(set(shipped) <= {".js", ".css"}, f"only scripts and styles ship: {shipped}")
        self.assertFalse((chat / "CONTRACT.md").exists(), "the contract is documentation, not part of the extension")
        self.assertFalse(list(chat.rglob("*.mjs")) or list(chat.rglob("*.test.*")), "no tests in the extension")

    def test_hermes_dashboard_files_are_plain_browser_modules(self):
        import re
        chat = PATCH.PANEL_DIR / "chat"
        for name in self.CHAT_CLIENT_FILES:
            code = re.sub(r"^\s*//.*$", "", (chat / name).read_text(), flags=re.M)
            for spec in re.findall(r"""(?:from\s*|import\s*)['"]([^'"]+)['"]""", code):
                self.assertTrue(spec.startswith("./"), f"{name} imports {spec}: only sibling files, no packages")
                self.assertTrue((chat / spec).is_file(), f"{name} imports {spec}")
            for banned in (r"\beval\s*\(", r"\bnew\s+Function\b", r"\brequire\s*\(", r"\bimport\s*\(", r"\bprocess\.", r"console\.(log|debug|info)"):
                self.assertIsNone(re.search(banned, code), f"{name}: {banned}")

    @unittest.skipUnless((ROOT / "extension-clean" / "manifest.json").is_file(), "needs the stock extension copy")
    def test_hermes_dashboard_whole_build(self):
        out = self.root / "built-dashboard"
        base = ["python3", "-I", str(HERE / "apply-patches.py"), "--src", str(ROOT / "extension-clean"), "--out", str(out),
                "--hermes-profile", "mei", "--bridge-ws", "wss://evo.local:8865", "--bridge-http", "https://evo.local:8866"]
        result = subprocess.run(base + ["--hermes-dashboard", "http://evo.local:9121"], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        config = json.loads((out / "remote-config.json").read_text())
        self.assertEqual(config["dashboard"], "http://evo.local:9121")
        csp = json.loads((out / "manifest.json").read_text())["content_security_policy"]["extension_pages"]
        connect = [part for part in csp.split(";") if part.strip().startswith("connect-src")][0].split()
        for origin in ("http://evo.local:9121", "ws://evo.local:9121", "wss://evo.local:8865", "https://evo.local:8866"):
            self.assertIn(origin, connect)
        for name in self.CHAT_CLIENT_FILES:
            self.assertTrue((out / "chat" / name).is_file(), name)
            PATCH.check_js(out / "chat" / name)
        self.assertFalse((out / "chat" / "CONTRACT.md").exists())
        # without the flag the chat tab is off and the dashboard is not allowed by the CSP
        plain = self.root / "built-plain"
        result = subprocess.run([*base[:6], str(plain), *base[7:]], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIsNone(json.loads((plain / "remote-config.json").read_text())["dashboard"])
        self.assertNotIn("9121", (plain / "manifest.json").read_text())

    @unittest.skipUnless((ROOT / "extension-clean" / "manifest.json").is_file(), "needs the stock extension copy")
    def test_hermes_dashboard_flag_needs_a_profile_and_a_plain_origin(self):
        for args in (["--hermes-dashboard", "http://evo.local:9121"],
                     ["--hermes-profile", "mei", "--hermes-dashboard", "http://evo.local:9121/chat"],
                     ["--hermes-profile", "mei", "--hermes-dashboard", "http://u:p@evo.local:9121"]):
            with self.subTest(args=args):
                out = self.root / f"rejected-{abs(hash(tuple(args)))}"
                result = subprocess.run(["python3", "-I", str(HERE / "apply-patches.py"), "--src", str(ROOT / "extension-clean"), "--out", str(out), *args],
                                        capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("hermes-dashboard", result.stdout + result.stderr)

    def test_key_provisioning_does_not_overwrite_or_print(self):
        target = self.root / "private"
        command = ["node", str(ROOT / "deploy/provision-keys.mjs"), str(target)]
        result = subprocess.run(command, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        keys = [(target / name).read_text() for name in ("controller.key", "browser.key")]
        self.assertNotEqual(*keys)
        for key in keys:
            self.assertNotIn(key.strip(), result.stdout + result.stderr)
        self.assertEqual((target.stat().st_mode & 0o777), 0o700)
        self.assertEqual(((target / "browser.key").stat().st_mode & 0o777), 0o600)
        result = subprocess.run(command, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(keys, [(target / name).read_text() for name in ("controller.key", "browser.key")])


if __name__ == "__main__":
    unittest.main()
