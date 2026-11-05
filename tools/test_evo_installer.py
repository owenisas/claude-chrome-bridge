#!/usr/bin/env python3
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location('evo_installer', ROOT / 'deploy/evo-install.py')
INSTALL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(INSTALL)


class PrivilegeBoundaries(unittest.TestCase):
    def test_manager_environment_is_not_guest_writable(self):
        unit = (ROOT / 'deploy/claude-browser@.service').read_text()
        self.assertIn('EnvironmentFile=/etc/claude-chrome-bridge/%i.env', unit)
        self.assertNotIn('EnvironmentFile=/home/', unit)

    def test_guest_directories_dispatch_without_root_filesystem_actions(self):
        with patch.object(INSTALL, 'run') as run, patch('os.chown', side_effect=AssertionError('root chown')):
            INSTALL.directory(Path('/home/mei/.config/claude-chrome-bridge'), 'mei')
        self.assertEqual(run.call_args.kwargs['user'], 'mei')
        self.assertIn('O_NOFOLLOW', run.call_args.args[0][3])

    def test_guest_new_file_uses_stdin_and_guest_uid(self):
        with patch.object(INSTALL, 'run') as run, patch('os.open', side_effect=AssertionError('root file open')):
            INSTALL.new_file(Path('/home/mei/.config/claude-chrome-bridge/tls/ca.pem'), 'fixture-public-certificate', 'mei')
        self.assertEqual(run.call_args.kwargs['user'], 'mei')
        self.assertEqual(run.call_args.kwargs['input_text'], 'fixture-public-certificate')
        self.assertNotIn('fixture-public-certificate', run.call_args.args[0])

    def test_guest_existing_file_is_not_read_as_root(self):
        with patch.object(INSTALL, 'run') as run, patch.object(Path, 'read_bytes', side_effect=AssertionError('root read')):
            INSTALL.same_or_new(Path('/home/patrick/.config/claude-chrome-bridge/tls/ca.pem'), b'fixture-public-certificate', 'patrick')
        self.assertEqual(run.call_args.kwargs['user'], 'patrick')

    def test_root_health_refuses_before_reading_a_guest_key(self):
        with patch.object(INSTALL.os, 'geteuid', return_value=0), patch.object(INSTALL.pwd, 'getpwnam', return_value=SimpleNamespace(pw_uid=1001)), patch.object(Path, 'read_text', side_effect=AssertionError('root key read')):
            with self.assertRaisesRegex(RuntimeError, 'health checks must run as that guest'):
                INSTALL.health('mei')

    def test_root_config_merge_refuses_before_opening_guest_config(self):
        with patch.dict(sys.modules, {'yaml': SimpleNamespace()}), patch.object(INSTALL.os, 'geteuid', return_value=0), patch.object(INSTALL.pwd, 'getpwnam', return_value=SimpleNamespace(pw_uid=1002)), patch.object(Path, 'lstat', side_effect=AssertionError('root config access')):
            with self.assertRaisesRegex(RuntimeError, 'config merges must run as that guest'):
                INSTALL.link('patrick')

    def test_certificate_replacement_cannot_target_private_keys(self):
        with patch.object(INSTALL, 'run') as run:
            with self.assertRaisesRegex(RuntimeError, 'Only public certificate'):
                INSTALL.replace_public_certificate(Path('/home/mei/.config/claude-chrome-bridge/tls/key.pem'), 'not-a-key', 'mei')
            run.assert_not_called()

    def test_skill_install_must_run_as_the_guest(self):
        with patch.object(INSTALL.os, 'geteuid', return_value=0), patch.object(INSTALL.pwd, 'getpwnam', return_value=SimpleNamespace(pw_uid=1001)):
            with self.assertRaisesRegex(RuntimeError, 'must run as that guest'):
                INSTALL.skill('mei', home='/nonexistent')

    def test_dry_run_never_requires_or_touches_evo(self):
        result = subprocess.run([sys.executable, '-I', str(ROOT / 'deploy/evo-install.py'), '--stage', 'health', '--profile', 'mei', '--reissue-certificates'], capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(json.loads(result.stdout)['dry_run'])


import contextlib
import http.server
import io
import os
import shutil
import socket
import tempfile
import threading
import time

NODE = shutil.which('node')
OPENSSL = shutil.which('openssl')
RENDER_SPEC = importlib.util.spec_from_file_location('render_profile', ROOT / 'deploy/render-profile.py')
RENDER = importlib.util.module_from_spec(RENDER_SPEC)
RENDER_SPEC.loader.exec_module(RENDER)


def free_port():
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        return probe.getsockname()[1]


class DashboardFront(unittest.TestCase):
    """The HTTPS front for the Hermes dashboards: bridge/dashboard-tls.mjs, its unit, its rendered environment, the installer stages.
    Everything here runs on this machine; nothing connects to the EVO."""

    TLS = '/etc/claude-chrome-bridge-tls/{0}/'

    def setUp(self):
        (ROOT / 'tmp').mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(prefix='dashboard-front-test-', dir=ROOT / 'tmp')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def render(self, profile, name=None):
        out = self.root / (name or profile)
        guest = f'/home/{profile}/.config/claude-chrome-bridge/tls/'
        RENDER.render(profile, guest + 'fullchain.pem', guest + 'key.pem', guest + 'ca.pem', out)
        return out

    def env_of(self, path):
        return INSTALL.parse_env(path.read_text())

    # ---- the unit
    def test_unit_runs_as_the_guest_from_a_root_owned_environment_and_is_hardened(self):
        unit = (ROOT / 'deploy/hermes-dashboard-tls@.service').read_text()
        self.assertIn('EnvironmentFile=/etc/claude-chrome-bridge/%i.dashboard-tls.env', unit)
        self.assertNotIn('EnvironmentFile=/home/', unit)
        self.assertIn('User=%i', unit)
        self.assertIn('Group=%i', unit)
        self.assertIn('ExecStart=/opt/node/bin/node /opt/claude-chrome-bridge/bridge/dashboard-tls.mjs\n', unit)
        for hardening in ('NoNewPrivileges=true', 'RestrictSUIDSGID=true', 'CapabilityBoundingSet=\n', 'PrivateTmp=true', 'PrivateDevices=true',
                          'ProtectSystem=strict', 'ProtectHome=true\n', 'UMask=0077', 'RestartPreventExitStatus=78\n', 'Restart=on-failure', 'LimitNOFILE=2048'):
            self.assertIn(hardening, unit)
        self.assertNotIn('ReadWritePaths', unit, 'the front writes nothing')
        self.assertNotRegex(unit, r'(?m)^(Requires|BindsTo|PartOf|Wants=hermes|Before)=', 'it never starts, stops or restarts a dashboard')
        self.assertNotRegex(unit, r'(?mi)(token|secret|password)', 'no secret in a unit file')

    def test_unit_has_no_path_into_the_guests_home(self):
        # A bind mount of a guest-owned directory is resolved as root and follows the guest's symlinks (reviewed finding).
        unit = (ROOT / 'deploy/hermes-dashboard-tls@.service').read_text()
        directives = [line for line in unit.splitlines() if line and not line.startswith('#')]
        self.assertFalse([line for line in directives if line.startswith(('BindPaths', 'BindReadOnlyPaths', 'ReadWritePaths', 'ReadOnlyPaths'))], directives)
        self.assertFalse([line for line in directives if '/home/' in line], 'no setting names a path in /home')
        self.assertIn('ProtectHome=true', directives)
        self.assertIn('/etc/claude-chrome-bridge-tls/%i', unit, 'the comment says where the certificate is read from')

    @unittest.skipUnless(shutil.which('systemd-analyze'), 'systemd-analyze is not available here; the unit was NOT validated by systemd')
    def test_unit_passes_systemd_analyze(self):
        result = subprocess.run(['systemd-analyze', 'verify', str(ROOT / 'deploy/hermes-dashboard-tls@.service')], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    # ---- the rendered environment
    def test_each_guest_gets_its_own_ports_and_a_root_owned_certificate_and_a_loopback_upstream(self):
        expected = {'mei': ('9121', '9131'), 'patrick': ('9122', '9132')}
        for profile, (dashboard, front) in expected.items():
            out = self.render(profile)
            env = self.env_of(out / 'dashboard-tls.env')
            self.assertEqual(env, {
                'HDT_LISTEN_HOST': '192.168.128.125,127.0.0.1', 'HDT_LISTEN_PORT': front, 'HDT_UPSTREAM_HOST': '127.0.0.1', 'HDT_UPSTREAM_PORT': dashboard,
                'HDT_TLS_CERT': self.TLS.format(profile) + 'fullchain.pem', 'HDT_TLS_KEY': self.TLS.format(profile) + 'key.pem',
            })
            self.assertNotIn('/home/', (out / 'dashboard-tls.env').read_text(), 'the front never reads a file the guest can change')
            meta = json.loads((out / 'profile.json').read_text())
            self.assertEqual((meta['dashboard_port'], meta['dashboard_https_port']), (int(dashboard), int(front)))
            self.assertEqual(meta['dashboard_https'], f'https://owenisas-NucBox-EVO-X2.local:{front}')
            self.assertEqual(self.env_of(out / 'bridge.env')['CCB_WS_PORT'], '8865' if profile == 'mei' else '8875', 'the bridge files are unchanged')
            self.assertEqual(self.env_of(out / 'bridge.env')['CCB_TLS_KEY'], f'/home/{profile}/.config/claude-chrome-bridge/tls/key.pem', 'the bridge still reads the guest\'s own files')
            self.assertNotRegex((out / 'dashboard-tls.env').read_text(), r'(?i)token|secret|password|BEGIN')
        self.assertEqual(INSTALL.DASHBOARDS, {k: (int(a), int(b)) for k, (a, b) in expected.items()})
        self.assertEqual(RENDER.DASHBOARD_PORTS, INSTALL.DASHBOARDS, 'the renderer and the installer agree on the port table')
        self.assertEqual(str(INSTALL.FRONT_TLS), RENDER.FRONT_TLS, 'and on where the certificate copy lives')
        taken = {8865, 8866, 8875, 8876, 9130, 9121, 9122, *range(9200, 9220)}
        self.assertFalse(taken & {9131, 9132}, 'the front ports collide with nothing already in use on the EVO')

    def test_installer_refuses_another_guests_or_a_guest_owned_environment(self):
        mei = (self.render('mei') / 'dashboard-tls.env').read_text()
        patrick = (self.render('patrick') / 'dashboard-tls.env').read_text()
        INSTALL.check_dashboard_env('mei', mei)
        INSTALL.check_dashboard_env('patrick', patrick)
        with self.assertRaisesRegex(RuntimeError, 'HDT_LISTEN_PORT'):
            INSTALL.check_dashboard_env('patrick', mei)
        with self.assertRaisesRegex(RuntimeError, 'HDT_TLS_CERT'):
            INSTALL.check_dashboard_env('patrick', patrick.replace('/etc/claude-chrome-bridge-tls/patrick/', '/etc/claude-chrome-bridge-tls/mei/'))
        for guest_path in ('/home/mei/.config/claude-chrome-bridge/tls/key.pem', '/etc/claude-chrome-bridge-tls/mei/../../../home/mei/key.pem', '/tmp/key.pem'):
            with self.subTest(guest_path=guest_path), self.assertRaisesRegex(RuntimeError, 'HDT_TLS_KEY .*never a file the guest can change'):
                INSTALL.check_dashboard_env('mei', mei.replace('/etc/claude-chrome-bridge-tls/mei/key.pem', guest_path))
        with self.assertRaisesRegex(RuntimeError, 'HDT_UPSTREAM_HOST'):
            INSTALL.check_dashboard_env('mei', mei.replace('HDT_UPSTREAM_HOST=127.0.0.1', 'HDT_UPSTREAM_HOST=192.168.128.125'))
        with self.assertRaisesRegex(RuntimeError, 'unexpected settings'):
            INSTALL.check_dashboard_env('mei', mei + 'HDT_ALLOW_WILDCARD=1\n')
        with self.assertRaisesRegex(RuntimeError, 'Malformed or repeated'):
            INSTALL.check_dashboard_env('mei', mei + 'HDT_LISTEN_PORT=9999\n')

    @unittest.skipUnless(NODE, 'node is not available')
    def test_rendered_environment_is_accepted_by_the_real_proxy_and_a_non_loopback_upstream_is_not(self):
        probe = "import('" + (ROOT / 'bridge/dashboard-tls.mjs').as_uri() + "').then(m => console.log(JSON.stringify(m.configFromEnv(process.env))))"
        for profile in ('mei', 'patrick'):
            env = self.env_of(self.render(profile) / 'dashboard-tls.env')
            run = lambda extra={}: subprocess.run([NODE, '-e', probe], env={'PATH': os.environ['PATH'], **env, **extra}, capture_output=True, text=True, timeout=20)
            good = run()
            self.assertEqual(good.returncode, 0, good.stderr)
            config = json.loads(good.stdout)
            self.assertEqual((config['listenHosts'], config['listenPort'], config['upstreamHost'], config['upstreamPort']),
                             (['192.168.128.125', '127.0.0.1'], int(env['HDT_LISTEN_PORT']), '127.0.0.1', int(env['HDT_UPSTREAM_PORT'])))
            self.assertEqual((config['maxUpstream'], config['loginCheckMs'], config['allowedOrigins']),
                             (200, 30000, ['chrome-extension://ioohpagdjalmcbkcmmbnbdjfokmjaodl']), 'defaults: the fork\'s extension id is the only extra origin')
            for bad in ('192.168.128.125', '0.0.0.0', 'evo.local'):
                refused = run({'HDT_UPSTREAM_HOST': bad})
                self.assertNotEqual(refused.returncode, 0, bad)
                self.assertIn('not loopback', refused.stderr)

    # ---- the stages
    def test_new_stages_are_dry_runs_by_default_and_apply_needs_the_evo(self):
        for stage in ('dashboard', 'dashboard-firewall', 'dashboard-health'):
            result = subprocess.run([sys.executable, '-I', str(ROOT / 'deploy/evo-install.py'), '--stage', stage], capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            data = json.loads(result.stdout)
            self.assertTrue(data['dry_run'])
            self.assertFalse(data['restart_hermes'])
            applied = subprocess.run([sys.executable, '-I', str(ROOT / 'deploy/evo-install.py'), '--stage', stage, '--apply'], capture_output=True, text=True, timeout=10)
            self.assertNotEqual(applied.returncode, 0)
            self.assertIn('Apply requires EVO', applied.stderr)
        self.assertEqual(INSTALL.GUEST_STAGES, ('health', 'link', 'skill', 'dashboard-health'))
        self.assertNotIn('dashboard', INSTALL.GUEST_STAGES, 'installing a unit is root work; only the check runs as the guest')

    def stage_root(self):
        self.stages = getattr(self, 'stages', 0) + 1
        root = self.root / f'opt{self.stages}'
        for profile in ('mei', 'patrick'):
            shutil.copytree(self.render(profile, f'rendered-{profile}-{self.stages}'), root / 'deploy/profiles' / profile)
        shutil.copy(ROOT / 'deploy/hermes-dashboard-tls@.service', root / 'deploy/hermes-dashboard-tls@.service')
        return root

    def run_dashboard_stage(self, root, changed=()):
        events = []
        with patch.object(INSTALL, 'ROOT', root), patch.object(INSTALL, 'directory'), \
                patch.object(INSTALL, 'same_or_new', side_effect=lambda path, contents, user='root', mode=0o600: events.append(('write', str(path), contents, mode))), \
                patch.object(INSTALL, 'install_front_certificate', side_effect=lambda user, **kw: events.append(('certificate', user)) or user in changed), \
                patch.object(INSTALL, 'run', side_effect=lambda args, **kw: events.append(('run', [str(a) for a in args]))), contextlib.redirect_stdout(io.StringIO()):
            INSTALL.dashboard_front()
        return events

    def test_dashboard_stage_installs_environments_certificate_copies_and_unit_and_enables_only_the_fronts(self):
        root = self.stage_root()
        events = self.run_dashboard_stage(root)
        self.assertEqual([e[:2] for e in events if e[0] != 'run'], [
            ('write', '/etc/claude-chrome-bridge/mei.dashboard-tls.env'), ('certificate', 'mei'),
            ('write', '/etc/claude-chrome-bridge/patrick.dashboard-tls.env'), ('certificate', 'patrick'),
            ('write', '/etc/systemd/system/hermes-dashboard-tls@.service')])
        writes = {e[1]: e for e in events if e[0] == 'write'}
        self.assertEqual([writes[p][3] for p in writes], [0o600, 0o600, 0o644], 'environments stay root-private, the unit is world-readable')
        self.assertEqual(writes['/etc/claude-chrome-bridge/mei.dashboard-tls.env'][2], (root / 'deploy/profiles/mei/dashboard-tls.env').read_bytes())
        ran = [e[1] for e in events if e[0] == 'run']
        self.assertEqual(ran, [['systemd-analyze', 'verify', '/etc/systemd/system/hermes-dashboard-tls@.service'], ['systemctl', 'daemon-reload'],
                               ['systemctl', 'enable', '--now', 'hermes-dashboard-tls@mei.service'], ['systemctl', 'enable', '--now', 'hermes-dashboard-tls@patrick.service']])
        self.assertFalse([c for c in ran if any('hermes-serve' in a or a in ('restart', 'reload', 'stop') for a in c)], 'no dashboard is touched or restarted')
        self.assertLess(events.index(('certificate', 'mei')), events.index(('run', ran[2])), 'the certificate copy exists before the front starts')

    def test_dashboard_stage_restarts_a_running_front_only_when_its_certificate_copy_changed(self):
        events = self.run_dashboard_stage(self.stage_root(), changed=('patrick',))
        ran = [e[1] for e in events if e[0] == 'run']
        self.assertEqual(ran[2:], [['systemctl', 'enable', '--now', 'hermes-dashboard-tls@mei.service'],
                                   ['systemctl', 'try-restart', 'hermes-dashboard-tls@patrick.service'], ['systemctl', 'enable', '--now', 'hermes-dashboard-tls@patrick.service']])

    def test_dashboard_stage_changes_nothing_when_a_rendered_file_is_missing_or_wrong(self):
        root = self.stage_root()
        (root / 'deploy/profiles/patrick/dashboard-tls.env').unlink()
        with patch.object(INSTALL, 'ROOT', root), patch.object(INSTALL, 'directory'), patch.object(INSTALL, 'same_or_new') as write, \
                patch.object(INSTALL, 'install_front_certificate') as certificate, patch.object(INSTALL, 'run') as run:
            with self.assertRaisesRegex(RuntimeError, 'Missing .*patrick.*render-profile'):
                INSTALL.dashboard_front()
            for mock in (write, certificate, run):
                mock.assert_not_called()
        root = self.stage_root()
        shutil.copy(root / 'deploy/profiles/patrick/dashboard-tls.env', root / 'deploy/profiles/mei/dashboard-tls.env')
        with patch.object(INSTALL, 'ROOT', root), patch.object(INSTALL, 'directory'), patch.object(INSTALL, 'same_or_new') as write, \
                patch.object(INSTALL, 'install_front_certificate') as certificate, patch.object(INSTALL, 'run') as run:
            with self.assertRaisesRegex(RuntimeError, 'mei: HDT_LISTEN_PORT'):
                INSTALL.dashboard_front()
            for mock in (write, certificate, run):
                mock.assert_not_called()

    def test_firewall_stage_opens_only_the_two_front_ports_from_the_home_lan(self):
        with patch.object(INSTALL, 'run') as run, contextlib.redirect_stdout(io.StringIO()):
            INSTALL.dashboard_firewall()
        calls = [c.args[0] for c in run.call_args_list]
        self.assertEqual(calls, [
            ['ufw', 'allow', 'in', 'on', 'wlp195s0', 'from', '192.168.128.0/24', 'to', '192.168.128.125', 'port', '9131', 'proto', 'tcp', 'comment', 'Hermes dashboard HTTPS mei (home LAN)'],
            ['ufw', 'allow', 'in', 'on', 'wlp195s0', 'from', '192.168.128.0/24', 'to', '192.168.128.125', 'port', '9132', 'proto', 'tcp', 'comment', 'Hermes dashboard HTTPS patrick (home LAN)'],
        ])
        self.assertFalse({'9121', '9122', '9130'} & {a for c in calls for a in c}, 'the dashboards\' own ports and the setup share are not touched')

    # ---- the certificate copy the unit reads (reviewed finding: no bind of a guest-owned directory)
    def make_pki(self, name='pki', host='owenisas-NucBox-EVO-X2.local'):
        out = self.root / name
        out.mkdir()
        (out / 'ca.cnf').write_text('[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=Test CA\n[ext]\nbasicConstraints=critical,CA:true,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n')
        (out / 'leaf.cnf').write_text(f'basicConstraints=critical,CA:false\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:{host},IP:127.0.0.1,IP:192.168.128.125\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\n')
        curve = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes']
        run = lambda *args: subprocess.run([OPENSSL, *args], check=True, capture_output=True)
        run('req', '-x509', *curve, '-days', '2', '-keyout', str(out / 'ca.key'), '-out', str(out / 'ca.pem'), '-config', str(out / 'ca.cnf'))
        run('req', '-new', *curve, '-subj', f'/CN={host}', '-keyout', str(out / 'key.pem'), '-out', str(out / 'leaf.csr'))
        run('x509', '-req', '-in', str(out / 'leaf.csr'), '-CA', str(out / 'ca.pem'), '-CAkey', str(out / 'ca.key'), '-CAcreateserial', '-days', '2', '-sha256', '-extfile', str(out / 'leaf.cnf'), '-out', str(out / 'cert.pem'))
        return SimpleNamespace(ca=out / 'ca.pem', cert=(out / 'cert.pem').read_text(), key=(out / 'key.pem').read_text(), dir=out)

    def install_copy(self, pki, base, reader=None, user='mei'):
        guest = SimpleNamespace(pw_gid=os.getegid(), pw_uid=os.geteuid())
        files = {'fullchain.pem': pki.cert, 'key.pem': pki.key}
        read = reader or (lambda who, path: files[Path(path).name])
        with patch.object(INSTALL.pwd, 'getpwnam', return_value=guest), contextlib.redirect_stdout(io.StringIO()):
            return INSTALL.install_front_certificate(user, base=base, ca_file=pki.ca, reader=read)

    @unittest.skipUnless(OPENSSL, 'needs openssl')
    def test_certificate_copy_is_root_owned_group_readable_atomic_and_idempotent(self):
        pki, base = self.make_pki(), self.root / 'front-tls'
        self.assertTrue(self.install_copy(pki, base), 'first install changes things')
        target = base / 'mei'
        modes = lambda p: oct(p.stat().st_mode & 0o7777)
        self.assertEqual((modes(base), modes(target), modes(target / 'fullchain.pem'), modes(target / 'key.pem')), ('0o711', '0o750', '0o640', '0o640'))
        for path in (base, target, target / 'fullchain.pem', target / 'key.pem'):
            self.assertEqual((path.stat().st_uid, path.stat().st_gid if path != base else os.getegid()), (os.geteuid(), os.getegid()), path)
        self.assertEqual((target / 'key.pem').read_text(), pki.key)
        self.assertEqual((target / 'fullchain.pem').read_text(), pki.cert)
        self.assertEqual(sorted(p.name for p in target.iterdir()), ['fullchain.pem', 'key.pem'], 'no temp file is left behind')
        inode = (target / 'key.pem').stat().st_ino
        self.assertFalse(self.install_copy(pki, base), 'a second run changes nothing')
        self.assertEqual((target / 'key.pem').stat().st_ino, inode, 'and does not even rewrite the file')

    @unittest.skipUnless(OPENSSL, 'needs openssl')
    def test_certificate_copy_follows_a_renewal_and_refuses_bad_input_without_touching_the_copy(self):
        pki, base = self.make_pki(), self.root / 'front-tls'
        self.install_copy(pki, base)
        target = base / 'mei'
        renewed = self.make_pki('renewed')
        # a renewal reuses the key: new certificate, same key
        shutil.copy(pki.dir / 'key.pem', renewed.dir / 'key.pem')
        subprocess.run([OPENSSL, 'req', '-new', '-key', str(pki.dir / 'key.pem'), '-subj', '/CN=owenisas-NucBox-EVO-X2.local', '-out', str(renewed.dir / 'again.csr')], check=True, capture_output=True)
        subprocess.run([OPENSSL, 'x509', '-req', '-in', str(renewed.dir / 'again.csr'), '-CA', str(pki.ca), '-CAkey', str(pki.dir / 'ca.key'), '-CAcreateserial', '-days', '3', '-sha256',
                        '-extfile', str(pki.dir / 'leaf.cnf'), '-out', str(renewed.dir / 'cert.pem')], check=True, capture_output=True)
        newer = SimpleNamespace(ca=pki.ca, cert=(renewed.dir / 'cert.pem').read_text(), key=pki.key, dir=pki.dir)
        self.assertNotEqual(newer.cert, pki.cert)
        self.assertTrue(self.install_copy(newer, base), 'the copy follows the guest\'s reissued certificate')
        self.assertEqual((target / 'fullchain.pem').read_text(), newer.cert)
        self.assertEqual(oct((target / 'fullchain.pem').stat().st_mode & 0o7777), '0o640')
        other = self.make_pki('other')
        before = {p.name: p.read_text() for p in target.iterdir()}
        cases = {
            'a key that is not the certificate\'s': (SimpleNamespace(ca=pki.ca, cert=newer.cert, key=other.key), 'not the certificate\'s key'),
            'a certificate another CA signed': (SimpleNamespace(ca=pki.ca, cert=other.cert, key=other.key), 'verification|error|unable|self'),
            'a certificate for another host name': (None, 'Hostname|mismatch|verification|error'),
            'something that is not PEM': (SimpleNamespace(ca=pki.ca, cert='garbage', key=newer.key), 'not a PEM file'),
        }
        wrong_host = self.make_pki('wrong-host', host='elsewhere.example')
        cases['a certificate for another host name'] = (SimpleNamespace(ca=wrong_host.ca, cert=wrong_host.cert, key=wrong_host.key), 'Hostname|mismatch|verification|error')
        for label, (bad, message) in cases.items():
            with self.subTest(label):
                with self.assertRaisesRegex(RuntimeError, message):
                    self.install_copy(bad, base)
                self.assertEqual({p.name: p.read_text() for p in target.iterdir()}, before, 'the installed copy is untouched')

    @unittest.skipUnless(OPENSSL, 'needs openssl')
    def test_certificate_copy_refuses_symlinks_in_its_own_place(self):
        pki = self.make_pki()
        victim = self.root / 'victim.txt'
        victim.write_text('do not overwrite')
        for label, plant in (('a symlinked key file', lambda base: (base / 'mei' / 'key.pem').symlink_to(victim)),
                             ('a symlinked certificate file', lambda base: (base / 'mei' / 'fullchain.pem').symlink_to(victim)),
                             ('a symlinked guest directory', lambda base: (base / 'mei').symlink_to(self.root)),
                             ('a symlinked base directory', None)):
            with self.subTest(label):
                base = self.root / f'front-{abs(hash(label))}'
                if plant is None:
                    base.symlink_to(self.root)
                else:
                    (base / 'mei').mkdir(parents=True)
                    if label == 'a symlinked guest directory':
                        (base / 'mei').rmdir()
                    plant(base)
                with self.assertRaisesRegex(RuntimeError, 'Refusing symlink'):
                    self.install_copy(pki, base)
                self.assertEqual(victim.read_text(), 'do not overwrite')

    def test_guest_files_are_read_as_the_guest_never_as_root(self):
        with patch.object(INSTALL, 'run', return_value='-----BEGIN CERTIFICATE-----\n') as run, patch('builtins.open', side_effect=AssertionError('the installer read a guest file itself')):
            INSTALL.read_as_guest('mei', '/home/mei/.config/claude-chrome-bridge/tls/key.pem')
        self.assertEqual(run.call_args.kwargs['user'], 'mei')
        code = run.call_args.args[0][3]
        self.assertIn('O_NOFOLLOW', code)
        self.assertIn('S_ISREG', code)
        self.assertIn('st_uid!=os.getuid()', code, 'a file somebody else owns is refused')
        self.assertEqual(run.call_args.args[0][-1], '/home/mei/.config/claude-chrome-bridge/tls/key.pem')

    def test_reissue_refreshes_the_front_copy_and_restarts_only_an_installed_front(self):
        order = []
        with patch.object(INSTALL, 'run', side_effect=lambda args, **kw: order.append(['run'] + [str(a) for a in args])), \
                patch.object(INSTALL, 'refresh_front_certificate', side_effect=lambda user: order.append(['refresh', user])):
            INSTALL.after_reissue()
        self.assertEqual(order, [['run', 'systemctl', 'restart', 'claude-browser@mei.service'], ['refresh', 'mei'],
                                 ['run', 'systemctl', 'restart', 'claude-browser@patrick.service'], ['refresh', 'patrick']])
        base = self.root / 'front'
        with patch.object(INSTALL, 'FRONT_TLS', base), patch.object(INSTALL, 'install_front_certificate') as install, patch.object(INSTALL, 'run') as run:
            self.assertFalse(INSTALL.refresh_front_certificate('mei'), 'no front installed: nothing to refresh')
            install.assert_not_called()
            (base / 'mei').mkdir(parents=True)
            install.return_value = False
            self.assertFalse(INSTALL.refresh_front_certificate('mei'))
            run.assert_not_called()
            install.return_value = True
            self.assertTrue(INSTALL.refresh_front_certificate('mei'))
            run.assert_called_once_with(['systemctl', 'try-restart', 'hermes-dashboard-tls@mei.service'])
        self.assertIn('after_reissue()', Path(ROOT / 'deploy/evo-install.py').read_text(), 'the install stage runs it after --reissue-certificates')

    # ---- health
    def test_health_runs_as_the_guest_and_judges_the_answers(self):
        guest = SimpleNamespace(pw_uid=1001)
        asked = []
        GATED = (302, '')

        def check(root, gate, user='mei'):
            def fake(url, cafile):
                asked.append((url, cafile))
                return root if url.endswith(':9131/') or url.endswith(':9132/') else (gate, '')
            with patch.object(INSTALL.os, 'geteuid', return_value=1001), patch.object(INSTALL.pwd, 'getpwnam', return_value=guest), \
                    patch.object(INSTALL, 'https_fetch', side_effect=fake), contextlib.redirect_stdout(io.StringIO()) as out:
                INSTALL.dashboard_health(user)
            return json.loads(out.getvalue())

        result = check(GATED, 401)
        self.assertEqual(result, {'profile': 'mei', 'dashboard_https_ok': True, 'port': 9131, 'root_status': 302, 'anonymous_api_status': 401})
        self.assertEqual(asked[:2], [('https://127.0.0.1:9131/', '/home/mei/.config/claude-chrome-bridge/tls/ca.pem'),
                                     ('https://127.0.0.1:9131/api/auth/me', '/home/mei/.config/claude-chrome-bridge/tls/ca.pem')])
        self.assertEqual(check((302, '<a href="/login">'), 401, 'patrick')['port'], 9132)
        self.assertEqual(check((401, ''), 401)['root_status'], 401, 'a 401 or 403 on / is also a gate')
        for root, gate, message in (
                ((200, '<html>dashboard</html>'), 401, 'answered 200.*sign-in is turned off'),            # the reviewer's fake: 200 on /, 401 on /api/*
                ((200, '<script>window.__HERMES_SESSION_TOKEN__="t"</script>'), 401, 'session token in the page'),
                ((404, 'x __HERMES_SESSION_TOKEN__ x'), 401, 'session token in the page'),
                ((302, '__HERMES_SESSION_TOKEN__'), 401, 'session token in the page'),
                ((302, ''), 200, 'refusing to call this healthy'),
                ((200, 'x'), 200, 'refusing to call this healthy'),
                ((502, 'x'), 502, 'not reachable through it'),
                ((302, ''), 403, 'not 401')):
            with self.subTest(root=root, gate=gate), self.assertRaisesRegex(RuntimeError, message):
                check(root, gate)
        with self.assertRaisesRegex(RuntimeError, 'front closed itself.*sign-in turned off|closed itself'):
            check((503, 'Sign-in is turned off on this dashboard, so this address is closed.\n'), 503)
        with patch.object(INSTALL.os, 'geteuid', return_value=0), patch.object(INSTALL.pwd, 'getpwnam', return_value=guest), patch.object(INSTALL, 'https_fetch') as fetch:
            with self.assertRaisesRegex(RuntimeError, 'must run as that guest'):
                INSTALL.dashboard_health('mei')
            fetch.assert_not_called()

    # ---- the installer's health check and the front, against the real proxy and fake dashboards that behave like Hermes
    @unittest.skipUnless(NODE and OPENSSL, 'needs node and openssl')
    def test_health_against_the_real_proxy_with_a_gated_a_loginless_and_a_missing_dashboard(self):
        pki = self.make_pki()
        # a real gated Hermes: 302 to /login on /, 401 on /api/*. A loginless one (bound to loopback): 200 with the token on /, 401 on /api/*.
        mode = {'login': True}

        class Dashboard(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path.startswith('/api/'):
                    self.send_response(401); self.send_header('content-type', 'application/json'); body = b'{"error":"unauthenticated"}'
                elif mode['login']:
                    self.send_response(302); self.send_header('location', '/login'); body = b''
                else:
                    self.send_response(200); self.send_header('content-type', 'text/html'); body = b'<html><script>window.__HERMES_SESSION_TOKEN__="secret";</script></html>'
                self.send_header('content-length', str(len(body))); self.end_headers(); self.wfile.write(body)

            def log_message(self, *args):
                pass

        fake = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Dashboard)
        threading.Thread(target=fake.serve_forever, daemon=True).start()
        self.addCleanup(fake.server_close)
        front = free_port()
        (self.root / 'serve').mkdir()
        shutil.copy(pki.dir / 'cert.pem', self.root / 'serve/cert.pem')
        shutil.copy(pki.dir / 'key.pem', self.root / 'serve/key.pem')
        env = {'PATH': os.environ['PATH'], 'HDT_LISTEN_HOST': '127.0.0.1', 'HDT_LISTEN_PORT': str(front), 'HDT_UPSTREAM_HOST': '127.0.0.1', 'HDT_LOGIN_CHECK_MS': '100',
               'HDT_UPSTREAM_PORT': str(fake.server_address[1]), 'HDT_TLS_CERT': str(self.root / 'serve/cert.pem'), 'HDT_TLS_KEY': str(self.root / 'serve/key.pem')}
        proxy = subprocess.Popen([NODE, str(ROOT / 'bridge/dashboard-tls.mjs')], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(proxy.stderr.close)
        self.addCleanup(proxy.stdout.close)
        self.addCleanup(proxy.wait)
        self.addCleanup(proxy.terminate)
        self.assertIn('listening', proxy.stdout.readline())
        guest = SimpleNamespace(pw_uid=1001)
        ca = str(pki.ca)

        def health():
            with patch.object(INSTALL.os, 'geteuid', return_value=1001), patch.object(INSTALL.pwd, 'getpwnam', return_value=guest), \
                    patch.dict(INSTALL.DASHBOARDS, {'mei': (fake.server_address[1], front)}), contextlib.redirect_stdout(io.StringIO()) as out:
                INSTALL.dashboard_health('mei', ca=ca)
            return json.loads(out.getvalue())

        self.assertEqual(health()['root_status'], 302, 'gated: 302 on /, 401 on /api/*')
        self.assertEqual(INSTALL.https_fetch(f'https://127.0.0.1:{front}/', ca)[0], 302, 'a redirect is reported, not followed')
        other = self.make_pki('other-ca')
        with self.assertRaisesRegex(RuntimeError, 'No verified TLS answer'):
            INSTALL.https_fetch(f'https://127.0.0.1:{front}/', str(other.ca))
        mode['login'] = False  # the dashboard's login goes off: the reviewer's proof, a fake like the real one with no login
        deadline = time.time() + 5
        while time.time() < deadline and INSTALL.https_fetch(f'https://127.0.0.1:{front}/', ca)[0] != 503:
            time.sleep(0.1)
        status, page = INSTALL.https_fetch(f'https://127.0.0.1:{front}/', ca)
        self.assertEqual((status, page), (503, 'Sign-in is turned off on this dashboard, so this address is closed.\n'), 'the front itself closes: nothing of the page, and no token, is served')
        self.assertNotIn('secret', page)
        with self.assertRaisesRegex(RuntimeError, 'front closed itself'):
            health()
        mode['login'] = True
        deadline = time.time() + 5
        while time.time() < deadline and INSTALL.https_fetch(f'https://127.0.0.1:{front}/', ca)[0] == 503:
            time.sleep(0.1)
        self.assertEqual(health()['anonymous_api_status'], 401, 'and it reopens once the dashboard asks for a login again')
        fake.shutdown()
        fake.server_close()
        with self.assertRaisesRegex(RuntimeError, 'not reachable through it'):
            health()


if __name__ == '__main__':
    unittest.main()
