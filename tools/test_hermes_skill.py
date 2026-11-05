#!/usr/bin/env python3
"""The guest agent's browser skill: installs safely, and every claim it makes still matches the code."""
import importlib.util
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location('evo_installer', ROOT / 'deploy/evo-install.py')
INSTALL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(INSTALL)
TEMPLATE = (ROOT / 'deploy/skills/laptop-browser/SKILL.md').read_text()
PANEL = ''.join((ROOT / 'tools/panel' / name).read_text() for name in ('remote-panel.html', 'remote-panel.js'))
NOTIFIER = (ROOT / 'tools/panel/sw-notifier.js').read_text()
CHAT = ''.join(p.read_text() for p in sorted((ROOT / 'tools/panel/chat').glob('*.js')))
MCP = (ROOT / 'bridge/mcp.mjs').read_text()
RENDER = (ROOT / 'deploy/render-profile.py').read_text()


def front_matter(text):
    match = re.match(r'---\n(.*?)\n---\n', text, re.S)
    assert match, 'missing front matter'
    return dict(line.split(': ', 1) for line in match.group(1).splitlines() if re.match(r'^[a-z_]+: ', line))


class Rendering(unittest.TestCase):
    def test_each_guest_gets_their_own_name_and_nothing_unfilled(self):
        for user in INSTALL.USERS:
            text = INSTALL.render_skill(user)
            self.assertIn(user.title(), text)
            self.assertNotIn('{{', text)
            meta = front_matter(text)
            self.assertEqual(meta['name'], 'laptop-browser')
            self.assertIn(user.title(), meta['description'])
            self.assertLessEqual(len(meta['description']), 160)

    def test_no_secrets_commands_or_other_guests(self):
        for user in INSTALL.USERS:
            text = INSTALL.render_skill(user)
            other = 'Patrick' if user == 'mei' else 'Mei'
            self.assertNotIn(other, text)
            for forbidden in ('cli.mjs', 'allow <host>', 'controller.key', 'browser.key', '.config/claude-chrome-bridge',
                              'allow.json', 'Bearer', 'CCB_', '192.168.', '8866', '8876'):
                self.assertNotIn(forbidden, text)
            self.assertIsNone(re.search(r'\b[0-9a-f]{32,}\b', text))


class StaysTrue(unittest.TestCase):
    def test_the_group_name_it_gives_is_the_one_the_bridge_sets(self):
        # The skill and the panel call the group by name, because its colour changes from one group to the next.
        self.assertIn('"CCB_SESSION_NAME": f"Hermes - {profile.title()}"', RENDER)
        for user in INSTALL.USERS:
            self.assertIn(f'"Hermes - {user.title()}"', INSTALL.render_skill(user))
        self.assertIn('named “Hermes - ${properName(config.profile)}”', PANEL)
        for text in (TEMPLATE, PANEL):
            self.assertNotIn('orange', text.lower(), 'the group has no fixed colour')

    def test_tab_housekeeping_rules_are_there(self):
        for rule in ('Keeping tabs tidy', 'Reuse before you open', 'Never close the last tab', 'chrome://newtab/',
                     'about three tabs', 'Ask before closing a tab they dragged into your group', 'Close group'):
            self.assertIn(rule, TEMPLATE, rule)
        # the adapter's own tool descriptions say the same, for agents that never load the skill
        for rule in ('never makes a second group', 'Reuse the tabs it lists', 'Never close the last tab'):
            self.assertIn(rule, MCP, rule)

    def test_stated_wait_matches_the_bridge_setting(self):
        configured = int(re.search(r'"CCB_APPROVAL_WAIT_MS": "(\d+)"', RENDER).group(1)) // 1000
        stated = int(re.search(r'up to about (\d+) seconds', TEMPLATE).group(1))
        self.assertEqual(stated, configured)

    def test_panel_labels_it_quotes_exist_in_the_panel(self):
        for label in ('Site requests', 'Allowed sites', 'Connect browser', 'Disconnect browser', 'Always allow',
                      'Stop allowing', 'This tab', 'Allow for 1 hour', 'Not now'):
            self.assertIn(label, PANEL, label)
            self.assertIn(label, TEMPLATE, label)

    def test_it_does_not_name_buttons_that_no_longer_exist(self):
        # "Allow" on its own and "Revoke" were renamed: the skill must not send the person to them
        self.assertNotIn('Revoke', TEMPLATE)
        self.assertNotIn("'Revoke'", PANEL)
        self.assertEqual(re.findall(r'\bAllow\b(?! for 1\s+hour)', TEMPLATE), [])
        self.assertNotIn("'Allow'", PANEL)
        self.assertNotIn('Hermes profile', PANEL)

    def test_what_it_says_cannot_be_allowed_for_good_is_what_the_panel_withholds(self):
        # the skill: a script, or reading a page's contents, network traffic or console, has no Always allow
        approvals = (ROOT / 'tools/panel/approvals.js').read_text()
        risky = re.search(r'const RISKY = new Set\(\[(.*?)\]\)', approvals, re.S).group(1)
        self.assertEqual(set(re.findall(r"'([a-z_]+)'", risky)),
                         {'execute_javascript', 'read_page_content', 'read_network_requests', 'read_console_messages'})
        for words in ('run a script', "page's contents", 'network traffic', 'console', 'only Not now and Allow for 1 hour'):
            self.assertIn(words, ' '.join(TEMPLATE.split()), words)
        self.assertRegex(PANEL, r"if \(!risky\) actions\.append\(bindAction\(makeButton\('Always allow'")

    def test_notification_it_describes_is_the_one_the_extension_shows(self):
        # the skill quotes the notice's title and says it has Allow for 1 hour and Not now buttons
        self.assertIn('Hermes wants to open', TEMPLATE)
        self.assertIn('Hermes wants to open', NOTIFIER)
        self.assertIn("{ title: 'Allow for 1 hour' }", NOTIFIER)
        self.assertIn("{ title: 'Not now' }", NOTIFIER)
        # ...and that a number appears on the toolbar icon
        self.assertIn('setBadgeText', NOTIFIER)
        self.assertIn('number', TEMPLATE)

    def test_the_tabs_and_the_chat_card_it_mentions_exist(self):
        self.assertIn('>Chat</button>', PANEL)
        self.assertIn('>Browser<', PANEL)
        self.assertIn('Chat tab', TEMPLATE)
        self.assertIn('Browser tab', TEMPLATE)
        # the Chat tab's request card: wired to the shared approvals module, with at least the two
        # choices the skill promises there (it does not quote the rest)
        self.assertIn("../approvals.js", CHAT)
        for label in ('Allow for 1 hour', 'Not now'):
            self.assertIn(f"'{label}'", CHAT, label)

    def test_the_one_hour_it_promises_is_the_one_the_panel_sends(self):
        self.assertIn('Allow for 1 hour', TEMPLATE)
        self.assertRegex(PANEL, r'allowSite\(host, \{ minutes: 60 \}\)')

    def test_tool_names_it_cites_exist_in_the_adapter(self):
        names = ('tabs_context_mcp', 'tabs_create_mcp', 'tabs_close_mcp', 'navigate', 'get_page_text', 'read_page', 'find', 'form_input',
                 'computer', 'list_connected_browsers', 'select_browser', 'file_upload', 'javascript_tool',
                 'read_network_requests', 'read_console_messages')
        for name in names:
            self.assertIn(f'`{name}`', TEMPLATE, name)
            self.assertIn(f"name: '{name}'", MCP, name)
        cited = set(re.findall(r'`([a-z]+(?:_[a-z]+)+)`', TEMPLATE)) - {'permission_denied_user'}
        self.assertLessEqual(cited, set(names))

    def test_denial_code_it_names_is_the_one_the_bridge_returns(self):
        self.assertIn('permission_denied_user', TEMPLATE)
        self.assertIn("'permission_denied_user'", MCP)
        self.assertIn('permission_denied_user', (ROOT / 'bridge/approval-selftest.mjs').read_text())

    def test_it_never_tells_the_agent_to_touch_credentials(self):
        self.assertIn('Never ask them to paste the key in', TEMPLATE)
        self.assertIn('must not look for it', TEMPLATE)
        self.assertIn('Never approve on their behalf', TEMPLATE)


class Installing(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=ROOT / 'tmp' if (ROOT / 'tmp').is_dir() else None)
        self.home = Path(self.tmp.name)
        (self.home / '.hermes/skills/web').mkdir(parents=True)
        self.patches = [patch.object(INSTALL.os, 'geteuid', return_value=os.getuid()),
                        patch.object(INSTALL.pwd, 'getpwnam', return_value=SimpleNamespace(pw_uid=os.getuid()))]
        for p in self.patches:
            p.start()
        self.path = self.home / '.hermes/skills/web/laptop-browser/SKILL.md'

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.tmp.cleanup()

    def test_creates_then_is_unchanged_and_world_readable(self):
        INSTALL.skill('mei', home=self.home)
        self.assertEqual(self.path.read_text(), INSTALL.render_skill('mei'))
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o644)
        before = self.path.stat().st_mtime_ns
        INSTALL.skill('mei', home=self.home)
        self.assertEqual(self.path.stat().st_mtime_ns, before)
        self.assertEqual(list(self.path.parent.glob('SKILL.md.bak-*')), [])

    def test_a_changed_file_is_replaced_after_keeping_a_backup(self):
        INSTALL.skill('mei', home=self.home)
        self.path.write_text('edited by hand\n')
        INSTALL.skill('mei', home=self.home)
        self.assertEqual(self.path.read_text(), INSTALL.render_skill('mei'))
        backups = list(self.path.parent.glob('SKILL.md.bak-*'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_text(), 'edited by hand\n')
        self.assertFalse(list(self.path.parent.glob('.SKILL-*')))

    def test_refuses_symlinked_skill_file_and_folders(self):
        INSTALL.skill('mei', home=self.home)
        secret = self.home / 'elsewhere'
        secret.write_text('keep')
        self.path.unlink()
        self.path.symlink_to(secret)
        with self.assertRaisesRegex(RuntimeError, 'symlink'):
            INSTALL.skill('mei', home=self.home)
        self.assertEqual(secret.read_text(), 'keep')
        self.path.unlink()
        folder = self.path.parent
        for child in folder.iterdir():
            child.unlink()
        folder.rmdir()
        folder.symlink_to(self.home)
        with self.assertRaisesRegex(RuntimeError, 'Unexpected skill folder'):
            INSTALL.skill('mei', home=self.home)

    def test_missing_skills_folder_is_not_created_for_the_guest(self):
        (self.home / '.hermes/skills/web').rmdir()
        with self.assertRaises(FileNotFoundError):
            INSTALL.skill('mei', home=self.home)


if __name__ == '__main__':
    unittest.main()
