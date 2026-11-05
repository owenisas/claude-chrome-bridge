#!/usr/bin/env python3
"""Source regressions for the Windows installer: assemblies PS7 auto-loads but Windows PS5.1 does not,
PowerShell 6+/.NET 5+ only constructs, and the install/update safety properties."""
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parent.parent
SOURCE = (ROOT / 'deploy/mei-browser-setup.ps1').read_text()
CORE = 'Add-Type -AssemblyName System.IO.Compression\n'
FILESYSTEM = 'Add-Type -AssemblyName System.IO.Compression.FileSystem\n'


POWERSHELL7_ONLY = {  # label: (pattern, a line that must match it)
    'null-coalescing / conditional access': (r'\?\?|\?\.|\?\[', "$a = $b ?? 'x'"),
    'null-conditional member': (r'\?\?|\?\.|\?\[', '$x = $y?.Name'),
    'ternary': (r'\)\s*\?\s*[^\s].*\s:\s', '$v = ($a -gt 1) ? "big" : "small"'),
    'pipeline chain operators': (r'\)\s*(&&|\|\|)\s|\w\s(&&|\|\|)\s\w', 'Test-Path x && Write-Host ok'),
    'ForEach-Object -Parallel': (r'-Parallel\b', '1..3 | ForEach-Object -Parallel { $_ }'),
    'Join-Path -AdditionalChildPath': (r'AdditionalChildPath', 'Join-Path $a -AdditionalChildPath b, c'),
    'Join-Path with three positional parts': (r'Join-Path\s+\S+\s+\S+\s+[\'"$]', "Join-Path $a 'b' 'c'"),
    'ConvertFrom-Json -AsHashtable/-Depth': (r'ConvertFrom-Json[^|\n]*-(AsHashtable|Depth)', '$x | ConvertFrom-Json -AsHashtable'),
    'Get-Content -AsByteStream': (r'-AsByteStream', 'Get-Content -AsByteStream f'),
    'utf8NoBOM encoding name': (r'utf8NoBOM', 'Out-File -Encoding utf8NoBOM f'),
    'automatic $IsWindows/$IsLinux/$IsMacOS': (r'\$Is(Windows|Linux|MacOS)\b', 'if ($IsWindows) { 1 }'),
    'Split-Path -LeafBase/-Extension': (r'Split-Path[^|\n]*-(LeafBase|Extension)', 'Split-Path $p -LeafBase'),
    '.NET 5+ helpers': (r'GetRelativePath|ToHexString|Path\]::Join\(', '[Convert]::ToHexString($bytes)'),
    'String.Contains(string, StringComparison)': (r'\.Contains\([^()]*StringComparison', '$s.Contains("a", [StringComparison]::Ordinal)'),
    'Test-Json / Get-Error': (r'\bTest-Json\b|\bGet-Error\b', 'Test-Json $x'),
    'generic collection ::new()': (r'\[System\.Collections\.Generic\.[A-Za-z]+\[[^\]]+\]\]::new', '[System.Collections.Generic.List[string]]::new()'),
}


def function_body(source, name):
    return source.split('function ' + name + ' {', 1)[1].split('\nfunction ', 1)[0]


def function_names(source):
    return re.findall(r'^function ([A-Za-z-]+) \{', source, re.M)


def has_explicit_compression_before(source, name, type_reference):
    body = function_body(source, name)
    return CORE in body and FILESYSTEM in body and body.index(CORE) < body.index(FILESYSTEM) < body.index(type_reference)


def code_lines(source):
    """Source lines without full-line comments, for pattern scans."""
    return [line for line in source.splitlines() if not line.lstrip().startswith('#')]


class WindowsDependencies(unittest.TestCase):
    def test_preflight_loads_both_assemblies_before_type_check(self):
        self.assertTrue(has_explicit_compression_before(SOURCE, 'Assert-HermesWindows', '[IO.Compression.ZipArchiveEntry]'))

    def test_archive_reader_loads_both_assemblies(self):
        self.assertTrue(has_explicit_compression_before(SOURCE, 'Assert-HermesArchive', '[IO.Compression.ZipFile]'))

    def test_every_function_using_compression_types_loads_both_assemblies_first(self):
        users = [name for name in function_names(SOURCE) if '[IO.Compression.' in function_body(SOURCE, name)]
        self.assertGreaterEqual(len(users), 2)
        for name in users:
            with self.subTest(name):
                first = function_body(SOURCE, name).index('[IO.Compression.')
                self.assertTrue(has_explicit_compression_before(SOURCE, name, function_body(SOURCE, name)[first:first + 20]))

    def test_framework_guard_is_not_bypassed(self):
        preflight = function_body(SOURCE, 'Assert-HermesWindows')
        self.assertIn("GetProperty('ExternalAttributes')", preflight)
        self.assertIn('.NET Framework 4.7.2 or newer', preflight)
        main = function_body(SOURCE, 'Invoke-HermesBrowserSetup')
        self.assertLess(main.index('Assert-HermesWindows'), main.index('Get-HermesDownload'))
        self.assertLess(main.index('Assert-HermesWindows'), main.index('Add-HermesCurrentUserTrust'))

    def test_checker_catches_the_published_regression(self):
        old = SOURCE.replace('    Add-Type -AssemblyName System.IO.Compression\n', '')
        self.assertFalse(has_explicit_compression_before(old, 'Assert-HermesWindows', '[IO.Compression.ZipArchiveEntry]'))
        self.assertFalse(has_explicit_compression_before(old, 'Assert-HermesArchive', '[IO.Compression.ZipFile]'))

    def test_no_powershell6_or_dotnet5_only_constructs(self):
        # Mei runs Windows PowerShell 5.1 on .NET Framework 4.7.2+. These parse or run only on PowerShell 6/7 or .NET 5+.
        for label, (pattern, _example) in POWERSHELL7_ONLY.items():
            with self.subTest(label):
                hits = [line for line in code_lines(SOURCE) if re.search(pattern, line)]
                self.assertEqual(hits, [])

    def test_the_scan_catches_each_construct_it_claims_to_forbid(self):
        for label, (pattern, example) in POWERSHELL7_ONLY.items():
            with self.subTest(label): self.assertRegex(example, pattern)

    def test_script_is_plain_ascii_and_within_the_bootstrap_bound(self):
        SOURCE.encode('ascii')
        self.assertLess(len(SOURCE.encode()), 65536)
        self.assertNotIn('\r', SOURCE)

    def test_param_block_is_first_statement_so_update_switch_binds(self):
        first = next(line for line in SOURCE.splitlines() if line.strip() and not line.startswith('#'))
        self.assertEqual(first, 'param([switch]$UpdateOnly)')
        self.assertIn('Invoke-HermesBrowserSetup -UpdateOnly:$UpdateOnly', SOURCE)
        self.assertIn('if ($MyInvocation.InvocationName -ne \'.\')', SOURCE)


class SecurityProperties(unittest.TestCase):
    def test_no_admin_elevation_execution_policy_or_machine_store_writes(self):
        code = '\n'.join(code_lines(SOURCE))
        for needle in ('Set-ExecutionPolicy', 'RunAs', 'Start-Process -Verb', 'Set-Item WSMan', 'Disable-', 'Import-PfxCertificate', 'certutil', 'netsh', 'New-NetFirewallRule', 'reg add', 'Set-ItemProperty'):
            with self.subTest(needle): self.assertNotIn(needle, code)
        imports = [line for line in code.splitlines() if 'Import-Certificate' in line]
        self.assertEqual(len(imports), 1)
        self.assertIn("'Cert:\\CurrentUser\\Root'", imports[0])
        self.assertNotRegex(code, r'CertStoreLocation\s+[\'"]?Cert:\\LocalMachine')

    def test_removal_is_limited_to_our_own_scratch_and_update_note(self):
        removals = [line.strip() for line in code_lines(SOURCE) if 'Remove-Item' in line]
        self.assertTrue(removals)
        for line in removals:
            with self.subTest(line): self.assertRegex(line, r'\$scratch\b|\$journal\b')
        self.assertNotIn('Remove-Item -LiteralPath $Destination', SOURCE)
        self.assertNotIn('Remove-Item -LiteralPath $backup', SOURCE)
        self.assertNotRegex(SOURCE, r'Remove-Item[^\n]*\$target|Remove-Item[^\n]*\$destination|Remove-Item[^\n]*\$base\b')

    def test_directories_are_moved_never_merged_or_copied_over(self):
        code = '\n'.join(code_lines(SOURCE))
        self.assertNotRegex(code, r'\bCopy-Item\b|\bMove-Item\b|robocopy|xcopy')
        self.assertEqual(len(re.findall(r'\[IO\.Directory\]::Move', code)), 1)  # one choke point, which refuses an existing destination
        mover = function_body(SOURCE, 'Move-HermesDirectory')
        self.assertIn('The destination folder already exists.', mover)
        self.assertLess(mover.index('The destination folder already exists.'), mover.index('[IO.Directory]::Move'))

    def test_update_never_touches_the_install_folder_before_every_check_has_passed(self):
        main = function_body(SOURCE, 'Invoke-HermesBrowserSetup')
        start = main.index('$target = $plan.Target')
        update = main[start:]
        verified = ['Get-HermesBytesSha256 $bytes', 'Assert-HermesArchive', 'Expand-Archive', '$new.ExtensionId -cne $config.ExtensionId', 'Get-HermesCertificate']
        positions = [main.index(item) for item in verified]
        self.assertEqual(positions, sorted(positions))
        self.assertLess(positions[-1], start)
        checks = ['Compare-HermesBuild', 'Test-HermesInstalledTree', 'Add-HermesCurrentUserTrust', 'Assert-HermesGatewayTls', 'Switch-HermesInstallFolder']
        positions = [update.index(item) for item in checks]
        self.assertEqual(positions, sorted(positions))
        self.assertNotIn('Move-HermesDirectory', update)  # only Switch-HermesInstallFolder (rollback-aware) may swap an existing install

    def test_plan_is_decided_before_any_download_and_never_guesses(self):
        main = function_body(SOURCE, 'Invoke-HermesBrowserSetup')
        self.assertLess(main.index('Get-HermesInstallPlan'), main.index('Get-HermesDownload'))
        self.assertLess(main.index('Restore-HermesInterruptedUpdate'), main.index('Get-HermesInstallPlan'))
        plan = function_body(SOURCE, 'Get-HermesInstallPlan')
        for message in ('more than one earlier', 'did not guess', 'is not', 'could not find an earlier'):
            with self.subTest(message): self.assertIn(message, plan)
        self.assertEqual(plan.count('Nothing was changed'), 3)  # more than one, foreign folder, update-only with nothing to update

    def test_identity_checks_name_key_and_pinned_extension_id(self):
        candidates = function_body(SOURCE, 'Get-HermesInstallCandidates')
        self.assertIn('-cne $Configuration.ExtensionName', candidates)
        self.assertIn('-cne $Configuration.ExtensionId', candidates)
        main = function_body(SOURCE, 'Invoke-HermesBrowserSetup')
        self.assertIn('$new.ExtensionId -cne $config.ExtensionId', main)
        self.assertIn('$new.Label -cne $config.BuildLabel', main)
        derive = function_body(SOURCE, 'Get-HermesExtensionId')
        self.assertIn('SHA256', derive)
        self.assertIn('97 +', derive)

    def test_downgrade_and_equal_build_are_refused_or_noop(self):
        main = function_body(SOURCE, 'Invoke-HermesBrowserSetup')
        self.assertIn('if ($order -lt 0) { throw', main)
        self.assertIn("$mode = 'current'", main)
        self.assertLess(main.index('if ($order -lt 0)'), main.index('Switch-HermesInstallFolder'))

    def test_swap_rolls_back_and_keeps_a_note_for_recovery(self):
        swap = function_body(SOURCE, 'Switch-HermesInstallFolder')
        self.assertLess(swap.index('.update-in-progress.json'), swap.index('Move-HermesDirectory -Source $Destination -Destination $backup'))
        self.assertIn('Move-HermesDirectory -Source $backup -Destination $Destination', swap)
        self.assertIn('could not undo itself', swap)
        restore = function_body(SOURCE, 'Restore-HermesInterruptedUpdate')
        self.assertIn('Move-HermesDirectory -Source $backup -Destination $destination', restore)

    def test_messages_for_her_name_the_next_click_and_warn_about_remove(self):
        main = function_body(SOURCE, 'Invoke-HermesBrowserSetup')
        for text in ('Click the round Reload arrow', 'Do NOT click Remove', 'Old version:', 'New version:', 'Click Load unpacked', 'Do not load this folder'):
            with self.subTest(text): self.assertIn(text, main)

    def test_pairing_key_is_never_read_or_requested(self):
        code = '\n'.join(code_lines(SOURCE))
        self.assertNotRegex(code, r'(?i)Local Extension Settings|leveldb|indexeddb|chrome\.storage|Read-Host|-AsSecureString')
        finder = function_body(SOURCE, 'Find-HermesBrowsersWithExtension')
        self.assertIn("'Secure Preferences', 'Preferences'", finder)


if __name__ == '__main__':
    unittest.main()
