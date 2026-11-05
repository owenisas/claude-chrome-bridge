#!/usr/bin/env python3
import base64
import contextlib
import hashlib
import http.client
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import threading
import unittest
import zipfile

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parent.parent


def load(name, relative):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SERVER = load('setup_server', 'deploy/setup-server.py')
BUILDER = load('build_windows_setup', 'deploy/build-windows-setup.py')


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        self.server = SERVER.SetupServer(('127.0.0.1', 0), {'/mei-browser.ps1': (b'# fixture', 'text/plain'), '/mei-browser.zip': (b'fixture-zip', 'application/zip')}, '127.0.0.0/8')
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def request(self, method, path):
        connection = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=2)
        connection.request(method, path)
        response = connection.getresponse()
        value = response.status, dict(response.getheaders()), response.read()
        connection.close()
        return value

    def test_public_script_and_zip_only(self):
        status, headers, body = self.request('GET', '/mei-browser.ps1')
        self.assertEqual((status, body), (200, b'# fixture'))
        self.assertEqual(headers['Cache-Control'], 'no-store')
        self.assertEqual(headers['X-Content-Type-Options'], 'nosniff')
        self.assertEqual(self.request('GET', '/mei-browser.zip')[0], 200)

    def test_head_has_length_without_body(self):
        status, headers, body = self.request('HEAD', '/mei-browser.zip')
        self.assertEqual(status, 200)
        self.assertEqual(int(headers['Content-Length']), len(b'fixture-zip'))
        self.assertEqual(body, b'')

    def test_no_directory_private_file_or_path_escape(self):
        for path in ('/', '/manifest.json', '/controller.key', '/browser.key', '/../controller.key', '/%2e%2e/controller.key', '/mei-browser.ps1?token=x', '/patrick-browser.zip'):
            with self.subTest(path=path): self.assertEqual(self.request('GET', path)[0], 404)

    def test_post_refused(self):
        self.assertEqual(self.request('POST', '/mei-browser.ps1')[0], 405)

    def test_non_lan_source_refused(self):
        self.server.allowed_network = SERVER.ipaddress.ip_network('192.168.128.0/24')
        self.assertEqual(self.request('GET', '/mei-browser.ps1')[0], 403)


class ArtifactTests(unittest.TestCase):
    def setUp(self):
        (ROOT / 'tmp').mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(prefix='setup-share-test-', dir=ROOT / 'tmp')
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.manifest = {}
        for name, body in (('mei-browser.ps1', b'# public fixture'), ('mei-browser.zip', b'zip fixture')):
            path = self.directory / name
            path.write_bytes(body); path.chmod(0o644)
            self.manifest['/' + name] = {'file': name, 'sha256': hashlib.sha256(body).hexdigest()}
        self.save()

    def save(self):
        (self.directory / 'manifest.json').write_text(json.dumps(self.manifest))

    def test_valid_hashes(self):
        self.assertEqual(set(SERVER.load_artifacts(self.directory)), set(self.manifest))

    def test_tampered_artifact_refused(self):
        (self.directory / 'mei-browser.ps1').write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'hash mismatch'): SERVER.load_artifacts(self.directory)

    def test_writable_artifact_refused(self):
        (self.directory / 'mei-browser.ps1').chmod(0o666)
        with self.assertRaisesRegex(ValueError, 'permissions'): SERVER.load_artifacts(self.directory)

    def test_symlink_refused(self):
        path = self.directory / 'mei-browser.ps1'; path.unlink(); path.symlink_to(self.directory / 'manifest.json')
        with self.assertRaises(OSError): SERVER.load_artifacts(self.directory)

    def test_other_routes_or_filenames_refused(self):
        self.manifest['/secret'] = self.manifest['/mei-browser.zip']; self.save()
        with self.assertRaises(ValueError): SERVER.load_artifacts(self.directory)
        del self.manifest['/secret']; self.manifest['/mei-browser.zip']['file'] = 'controller.key'; self.save()
        with self.assertRaises(ValueError): SERVER.load_artifacts(self.directory)

    def rename(self, script, package):
        """Re-point the fixture at differently named public files (what the builder's name options produce)."""
        for old, new in (('mei-browser.ps1', script), ('mei-browser.zip', package)):
            (self.directory / old).rename(self.directory / new)
        self.manifest = {'/' + new: {'file': new, 'sha256': item['sha256']} for new, item in zip((script, package), self.manifest.values())}
        self.save()

    def test_custom_safe_names_accepted(self):
        self.rename('mei-browser-r3.ps1', 'mei-browser-r3.zip')
        self.assertEqual(set(SERVER.load_artifacts(self.directory)), {'/mei-browser-r3.ps1', '/mei-browser-r3.zip'})

    def test_unsafe_or_wrong_kind_names_refused(self):
        for script, package in (('mei.ps1', 'mei.ps1'), ('a.zip', 'b.zip'), ('.hidden.ps1', 'p.zip'), ('a b.ps1', 'p.zip'), ('a.ps1', 'controller.key'), ('a.PS1', 'p.zip'), ('x' * 70 + '.ps1', 'p.zip')):
            with self.subTest(script=script, package=package):
                for path in self.directory.iterdir():
                    if path.name != 'manifest.json': path.unlink()
                for name, body in ((script, b'# public fixture'), (package, b'zip fixture')):
                    (self.directory / name).write_bytes(body); (self.directory / name).chmod(0o644)
                self.manifest = {'/' + script: {'file': script, 'sha256': hashlib.sha256(b'# public fixture').hexdigest()},
                                 '/' + package: {'file': package, 'sha256': hashlib.sha256(b'zip fixture').hexdigest()}}
                self.save()
                if script == package:  # one manifest key cannot name two artifacts
                    self.assertEqual(len(self.manifest), 1)
                with self.assertRaises(ValueError): SERVER.load_artifacts(self.directory)

    def test_extra_routes_with_valid_names_refused(self):
        self.manifest['/other.zip'] = self.manifest['/mei-browser.zip']; self.save()
        with self.assertRaises(ValueError): SERVER.load_artifacts(self.directory)

    def test_default_network_is_the_home_lan_and_can_be_narrowed_for_tests(self):
        self.assertEqual(SERVER.parse_args(['--root', 'x']).allow_network, '192.168.128.0/24')
        self.assertEqual(SERVER.parse_args(['--root', 'x', '--allow-network', '127.0.0.0/8']).allow_network, '127.0.0.0/8')


def fixture_package(directory, *, version='1.0.102', version_name='1.0.102 Hermes build 3', name='Hermes browser (Mei)', key=True,
                    remote=None, extra=(), certificate=True, key_seed=1, manifest_extra=None):
    """A small stand-in for the real package: same layout and same checks, no real certificate needed."""
    der = bytes((key_seed + n) % 256 for n in range(64))
    ca_der = bytes(range(10, 90))
    pem = '-----BEGIN CERTIFICATE-----\n' + base64.b64encode(ca_der).decode() + '\n-----END CERTIFICATE-----\n'
    manifest = {'manifest_version': 3, 'name': name, 'version': version}
    if version_name: manifest['version_name'] = version_name
    if key: manifest['key'] = base64.b64encode(der).decode()
    manifest.update(manifest_extra or {})
    path = directory / 'package.zip'
    with zipfile.ZipFile(path, 'w') as archive:
        archive.writestr('extension/manifest.json', json.dumps(manifest))
        archive.writestr('extension/remote-config.json', json.dumps(remote or {'api': 'https://owenisas-NucBox-EVO-X2.local:8866', 'profile': 'mei'}))
        archive.writestr('INSTALL.txt', 'fixture')
        if certificate: archive.writestr('EVO-Hermes-Browser-Mei-CA.crt', pem)
        for extra_name in extra: archive.writestr(extra_name, 'x')
    record = {'profile': 'mei', 'archive': 'package.zip', 'sha256': hashlib.sha256(path.read_bytes()).hexdigest(),
              'ca_fingerprint': ':'.join('%02X' % byte for byte in hashlib.sha256(ca_der).digest())}
    deployment = directory / 'deployment.json'
    deployment.write_text(json.dumps({'packages': [record]}))
    return deployment, record, base64.b64encode(der).decode()


class BuilderTests(unittest.TestCase):
    def setUp(self):
        (ROOT / 'tmp').mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(prefix='setup-builder-test-', dir=ROOT / 'tmp')
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.out = self.directory / 'out'

    def run_builder(self, deployment, *extra, out=None):
        args = BUILDER.parse_args(['--out', str(out or self.out), '--deployment', str(deployment), *extra])
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            BUILDER.build(args)
        return json.loads(stdout.getvalue()), stderr.getvalue()

    @unittest.skipUnless((ROOT / 'extension-clean/manifest.json').exists() and (ROOT / 'extension-patched/manifest.json').exists(), 'extension manifests not present')
    def test_known_extension_id_vectors(self):
        # The store key from the unmodified extension must give the real Chrome Web Store ID; the fork key gives the documented fork ID.
        clean = json.loads((ROOT / 'extension-clean/manifest.json').read_text())
        self.assertEqual(BUILDER.extension_id(clean['key']), 'fcoeoabgfenejglbffodgkkbkcdhcgfn')
        patched = json.loads((ROOT / 'extension-patched/manifest.json').read_text())
        self.assertEqual(BUILDER.extension_id(patched['key']), 'ioohpagdjalmcbkcmmbnbdjfokmjaodl')

    def test_builds_a_fully_pinned_bundle(self):
        deployment, record, key = fixture_package(self.directory)
        info, warning = self.run_builder(deployment)
        self.assertEqual(warning, '')
        script = (self.out / 'mei-browser.ps1').read_bytes()
        text = script.decode('ascii')
        digest = hashlib.sha256(script).hexdigest().upper()
        pins = BUILDER.read_pins(text, ['PackageUri', 'PackageSha256', 'CertificateSha256', 'ExtensionId', 'Version', 'BuildLabel', 'BuildNumber'])
        self.assertEqual(pins, {'PackageUri': 'http://192.168.128.125:9130/mei-browser.zip', 'PackageSha256': record['sha256'].upper(),
                                'CertificateSha256': record['ca_fingerprint'].replace(':', ''), 'ExtensionId': BUILDER.extension_id(key),
                                'Version': '1.0.102', 'BuildLabel': '1.0.102 Hermes build 3', 'BuildNumber': 3})
        self.assertEqual((info['script_sha256'], info['build_number'], info['unmarked_build']), (digest, 3, False))
        self.assertEqual((self.out / 'mei-browser.zip').read_bytes(), (self.directory / 'package.zip').read_bytes())
        install, update = ((self.out / name).read_text().strip() for name in ('one-line.txt', 'one-line-update.txt'))
        for line in (install, update):
            self.assertEqual(line.count('\n'), 0)
            self.assertIn("'http://192.168.128.125:9130/mei-browser.ps1'", line)
            self.assertIn("if($v -ne '" + digest + "')", line)
            self.assertIn('MaxResponseContentBufferSize=65536', line)
        self.assertTrue(update.endswith('GetString($b))) -UpdateOnly }'))
        self.assertTrue(install.endswith('GetString($b))) }'))
        manifest = json.loads((self.out / 'manifest.json').read_text())
        self.assertEqual(manifest['/mei-browser.ps1']['sha256'], digest.lower())
        self.assertEqual(set(SERVER.load_artifacts(self.out)), {'/mei-browser.ps1', '/mei-browser.zip'})
        self.assertEqual(oct((self.out / 'mei-browser.ps1').stat().st_mode & 0o777), '0o644')

    def test_unpinned_parts_of_the_script_are_unchanged(self):
        deployment, _, _ = fixture_package(self.directory)
        self.run_builder(deployment)
        source = (ROOT / 'deploy/mei-browser-setup.ps1').read_text()
        built = (self.out / 'mei-browser.ps1').read_text()
        keep = lambda text: [line for line in text.splitlines() if not re.match(r'\s*(PackageUri|PackageSha256|CertificateSha256|ExtensionId|Version|BuildLabel|BuildNumber) = ', line)]
        self.assertEqual(keep(source), keep(built))

    def test_output_folder_file_names_and_share_url_options(self):
        deployment, _, _ = fixture_package(self.directory)
        out = self.directory / 'nested' / 'windows-setup-r3'
        info, _ = self.run_builder(deployment, '--script-name', 'mei-r3.ps1', '--zip-name', 'mei-r3.zip', '--share-url', 'http://10.0.0.5:9130', out=out)
        self.assertEqual(info['public_routes'], ['/mei-r3.ps1', '/mei-r3.zip'])
        self.assertEqual(info['package_uri'], 'http://10.0.0.5:9130/mei-r3.zip')
        self.assertIn("'http://10.0.0.5:9130/mei-r3.ps1'", (out / 'one-line.txt').read_text())
        self.assertEqual(set(SERVER.load_artifacts(out)), {'/mei-r3.ps1', '/mei-r3.zip'})

    def test_unmarked_build_needs_the_dry_run_flag_and_warns(self):
        deployment, _, _ = fixture_package(self.directory, version_name=None)
        with self.assertRaisesRegex(ValueError, 'version_name'): self.run_builder(deployment)
        self.assertFalse(self.out.exists())
        info, warning = self.run_builder(deployment, '--allow-unmarked-build')
        self.assertIn('Dry run only', warning)
        self.assertEqual((info['build_label'], info['build_number'], info['unmarked_build']), ('1.0.102', 0, True))

    def test_refusals_write_nothing(self):
        cases = {
            'build number zero': (dict(version_name='1.0.102 Hermes build 0'), [], 'Build numbers start at 1'),
            'no trailing number': (dict(version_name='1.0.102 Hermes build'), [], 'must end with a build number'),
            'unpinnable label': (dict(version_name="1.0.102 Mei's build 3"), [], 'cannot pin'),
            'odd version': (dict(version='1.0.x'), [], 'plain dotted number'),
            'no key': (dict(key=False), [], 'no key'),
            'other guest': (dict(name='Hermes browser (Patrick)'), [], 'Unexpected extension identity'),
            'no certificate': (dict(certificate=False), [], 'missing the public CA'),
            'keys differing only by case (breaks PowerShell 5.1 JSON)': (dict(manifest_extra={'Permissions': [], 'permissions': []}), [], 'case-colliding'),
            'empty JSON key (breaks PowerShell 5.1 JSON)': (dict(manifest_extra={'': 1}), [], 'case-colliding'),
            'wider remote config': (dict(remote={'api': 'https://owenisas-NucBox-EVO-X2.local:8866', 'profile': 'mei', 'x': 1}), [], 'Remote config'),
            'credential file': (dict(extra=['extension/pairing.json']), [], 'Credential-like'),
            'private key file': (dict(extra=['extension/key.pem']), [], 'Credential-like'),
            'unexpected top-level file': (dict(extra=['notes.txt']), [], 'unexpected file'),
            'path escape': (dict(extra=['extension/../evil']), [], 'Unsafe package path'),
            'wrong guest extension id': (dict(), ['--expect-extension-id', 'a' * 32], 'not the expected'),
            'wrong build label': (dict(), ['--expect-build-label', '1.0.102 Hermes build 4'], 'not the expected'),
            'bad script name': (dict(), ['--script-name', '../x.ps1'], 'Unsafe or reserved'),
            'script name wrong suffix': (dict(), ['--script-name', 'x.txt'], 'must end'),
            'reserved name': (dict(), ['--zip-name', 'manifest.json'], 'Unsafe or reserved|must end'),
            'same name twice': (dict(), ['--script-name', 'x.ps1', '--zip-name', 'x.ps1'], 'must end'),
            'share url with path': (dict(), ['--share-url', 'http://host/path'], 'no path'),
        }
        for label, (options, flags, pattern) in cases.items():
            with self.subTest(label), tempfile.TemporaryDirectory(dir=self.directory) as scratch:
                scratch = Path(scratch)
                out = scratch / 'out'
                deployment, _, _ = fixture_package(scratch, **options)
                with self.assertRaisesRegex(Exception, pattern): self.run_builder(deployment, *flags, out=out)
                self.assertFalse(out.exists())

    def test_hash_and_fingerprint_mismatches_refused(self):
        deployment, record, _ = fixture_package(self.directory)
        for field, value, pattern in (('sha256', '0' * 64, 'source package changed'), ('ca_fingerprint', 'AA:' * 31 + 'AA', 'CA fingerprint')):
            with self.subTest(field):
                changed = dict(record, **{field: value})
                deployment.write_text(json.dumps({'packages': [changed]}))
                with self.assertRaisesRegex(ValueError, pattern): self.run_builder(deployment)
                self.assertFalse(self.out.exists())

    def test_existing_output_folder_and_oversized_package_refused(self):
        deployment, _, _ = fixture_package(self.directory)
        self.out.mkdir()
        with self.assertRaisesRegex(ValueError, 'already exists'): self.run_builder(deployment)
        self.assertEqual(list(self.out.iterdir()), [])
        other = self.directory / 'second'
        original = BUILDER.MAX_ZIP_BYTES
        BUILDER.MAX_ZIP_BYTES = 100
        self.addCleanup(setattr, BUILDER, 'MAX_ZIP_BYTES', original)
        with self.assertRaisesRegex(ValueError, '16 MiB'): self.run_builder(deployment, out=other)
        self.assertFalse(other.exists())

    def test_stamp_needs_exactly_one_plain_literal_per_pin(self):
        line = "        PackageSha256 = 'AB'\n"
        self.assertEqual(BUILDER.stamp(line, {'PackageSha256': 'CD'}), "        PackageSha256 = 'CD'\n")
        self.assertEqual(BUILDER.stamp("  BuildNumber = 0\n", {'BuildNumber': 7}), "  BuildNumber = 7\n")
        for text in ('', line + line, "PackageSha256 = $computed\n"):
            with self.subTest(text=text), self.assertRaisesRegex(ValueError, 'exactly one literal'): BUILDER.stamp(text, {'PackageSha256': 'CD'})
        with self.assertRaisesRegex(ValueError, 'Unsafe value'): BUILDER.stamp(line, {'PackageSha256': "x'; Invoke-Evil #"})

    def test_real_installer_source_has_every_pin_once(self):
        source = (ROOT / 'deploy/mei-browser-setup.ps1').read_text()
        keys = ['PackageUri', 'PackageSha256', 'CertificateSha256', 'ExtensionId', 'Version', 'BuildLabel', 'BuildNumber']
        current = BUILDER.read_pins(source, keys)
        self.assertTrue(all(value is not None for value in current.values()))
        for key, value in current.items():  # stamping a pin with its own value is a no-op, which also proves exactly one literal line
            with self.subTest(key): self.assertEqual(BUILDER.stamp(source, {key: value}), source)
        source.encode('ascii')


if __name__ == '__main__':
    unittest.main()
