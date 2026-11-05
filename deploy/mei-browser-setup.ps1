# Windows PowerShell 5.1+; no administrator rights or execution-policy changes.
# Fresh install, or in-place update of an earlier install (-UpdateOnly refuses to install fresh).
# The pins in Get-HermesSetupConfiguration are stamped by deploy/build-windows-setup.py.
param([switch]$UpdateOnly)

function Get-HermesSetupConfiguration {
    [pscustomobject]@{
        Profile = 'mei'
        DisplayName = 'Mei'
        ExtensionName = 'Hermes browser (Mei)'
        FolderName = 'Mei'
        PackageUri = 'http://192.168.128.125:9130/mei-browser.zip'
        PackageSha256 = '75A81CC56D1D1FDAB05666C2C3C515CFCB547F71AEA2CC8E137776A71EBBD90F'
        CertificateName = 'EVO-Hermes-Browser-Mei-CA.crt'
        CertificateSha256 = 'D74094C1D7997E669270B0B64FD5598AB70249651233F9A74F65EE64BB56C706'
        Subject = 'CN=EVO Hermes Browser Mei CA 2026'
        ExtensionId = 'ioohpagdjalmcbkcmmbnbdjfokmjaodl'
        Version = '1.0.102'
        BuildLabel = '1.0.102'
        BuildNumber = 0
        ForbiddenTrust = @(
            '8ADA10B364A66F67934504AC2AF47F3DDCD3C15E0A644B7715736776142D2EE1',
            '58D45BE3690C643BF99C5F31FB0DDB987AB1B50CFE2FED686A05B023F1E62BA7'
        )
        GatewayUri = 'https://owenisas-NucBox-EVO-X2.local:8866/status'
        InstallBase = (Join-Path $env:LOCALAPPDATA 'HermesBrowser')
    }
}

function Assert-HermesWindows {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
        throw 'Run this installer in Windows PowerShell on Mei''s laptop, not on EVO or a Mac.'
    }
    if ($PSVersionTable.PSVersion -lt [version]'5.1') {
        throw 'Windows PowerShell 5.1 or newer is required.'
    }
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    if (-not [IO.Compression.ZipArchiveEntry].GetProperty('ExternalAttributes')) {
        throw 'This Windows installation needs .NET Framework 4.7.2 or newer. Update Windows before retrying; nothing was installed.'
    }
}

function Join-HermesPath {
    param([string]$Root, [string[]]$Child)
    $path = $Root
    foreach ($part in $Child) { $path = Join-Path $path $part }
    return $path
}

function Get-HermesStamp {
    return (Get-Date).ToString('yyyyMMdd-HHmmss', [Globalization.CultureInfo]::InvariantCulture)
}

function Get-HermesBytesSha256 {
    param([byte[]]$Bytes)
    $hash = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($hash.ComputeHash($Bytes))).Replace('-', '') }
    finally { $hash.Dispose() }
}

function Get-HermesDownload {
    param([string]$Uri, [int]$MaximumBytes = 16777216)
    Add-Type -AssemblyName System.Net.Http
    $handler = New-Object System.Net.Http.HttpClientHandler
    $handler.UseProxy = $false
    $handler.AllowAutoRedirect = $false
    $client = New-Object System.Net.Http.HttpClient -ArgumentList $handler
    $client.Timeout = [TimeSpan]::FromSeconds(45)
    $client.MaxResponseContentBufferSize = $MaximumBytes
    try {
        $bytes = $client.GetByteArrayAsync($Uri).GetAwaiter().GetResult()
        if ($bytes.Length -gt $MaximumBytes) { throw 'The download exceeds the allowed size.' }
        return ,$bytes
    }
    catch { throw 'Download failed. Connect to the home Wi-Fi and check that the temporary EVO setup share is still running.' }
    finally { $client.Dispose() }
}

function Assert-HermesArchive {
    param([string]$Path)
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($Path)
    try {
        if ($zip.Entries.Count -gt 10000) { throw 'Too many files in the package.' }
        [long]$total = 0
        $names = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
        foreach ($entry in $zip.Entries) {
            $name = $entry.FullName.Replace('\', '/')
            $parts = $name.Split('/')
            if ($name.StartsWith('/') -or $parts -contains '..' -or $parts -contains '.' -or $name -match '[<>:"|?*]') {
                throw 'Unsafe package path.'
            }
            if (-not ($name.StartsWith('extension/', [StringComparison]::Ordinal) -or $name -eq 'INSTALL.txt' -or $name -eq 'EVO-Hermes-Browser-Mei-CA.crt')) {
                throw 'The package contains an unexpected file.'
            }
            if (-not $names.Add($name)) { throw 'The package contains duplicate paths.' }
            if ((($entry.ExternalAttributes -shr 16) -band 61440) -eq 40960) { throw 'Symbolic links are not allowed in the package.' }
            $total += $entry.Length
            if ($total -gt 134217728) { throw 'The extracted package is too large.' }
        }
    }
    finally { $zip.Dispose() }
}

function Get-HermesCertificate {
    param([string]$Path, $Configuration)
    $pem = [IO.File]::ReadAllText($Path)
    $blocks = [regex]::Matches($pem, '-----BEGIN CERTIFICATE-----\s*([A-Za-z0-9+/=\s]+)-----END CERTIFICATE-----')
    if ($blocks.Count -ne 1) { throw 'Expected exactly one public CA certificate.' }
    $der = [Convert]::FromBase64String($blocks[0].Groups[1].Value)
    if ((Get-HermesBytesSha256 $der) -ne $Configuration.CertificateSha256) { throw 'CA fingerprint mismatch. Nothing was trusted.' }
    $cert = New-Object Security.Cryptography.X509Certificates.X509Certificate2 -ArgumentList (,$der)
    if ($cert.Subject -ne $Configuration.Subject -or $cert.HasPrivateKey) {
        $cert.Dispose(); throw 'Unexpected certificate identity or private-key material.'
    }
    if ([DateTime]::UtcNow -lt $cert.NotBefore.ToUniversalTime() -or [DateTime]::UtcNow -gt $cert.NotAfter.ToUniversalTime()) {
        $cert.Dispose(); throw 'The certificate is not currently valid. Check the Windows clock.'
    }
    return $cert
}

function Add-HermesCurrentUserTrust {
    param([string]$Path, $Certificate, $Configuration)
    foreach ($store in @('Cert:\CurrentUser\Root', 'Cert:\LocalMachine\Root')) {
        foreach ($existing in @(Get-ChildItem -LiteralPath $store -ErrorAction Stop)) {
            if ($Configuration.ForbiddenTrust -contains (Get-HermesBytesSha256 $existing.RawData)) {
                throw 'A superseded shared CA or Patrick''s CA is already trusted on this Windows account. Remove that trust through Certificate Manager before installing Mei''s CA. No existing certificates were removed.'
            }
        }
    }
    $location = 'Cert:\CurrentUser\Root\' + $Certificate.Thumbprint
    $existing = Get-Item -LiteralPath $location -ErrorAction SilentlyContinue
    if (-not $existing) {
        Write-Host 'Trusting the verified Mei EVO certificate for this Windows user only.'
        $null = Import-Certificate -FilePath $Path -CertStoreLocation 'Cert:\CurrentUser\Root' -ErrorAction Stop
    }
    $actual = Get-Item -LiteralPath $location -ErrorAction Stop
    if ((Get-HermesBytesSha256 $actual.RawData) -ne $Configuration.CertificateSha256) {
        throw 'Windows certificate trust verification failed.'
    }
}

function Test-HermesInstalledTree {
    param([string]$Expected, [string]$Actual)
    if (-not (Test-Path -LiteralPath (Join-Path $Actual '.hermes-browser-install.json') -PathType Leaf)) { return $false }
    if (((Get-Item -LiteralPath $Actual).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
    $expectedFiles = @(Get-ChildItem -LiteralPath $Expected -File -Recurse)
    $actualFiles = @(Get-ChildItem -LiteralPath $Actual -File -Recurse)
    if ($expectedFiles.Count -ne $actualFiles.Count) { return $false }
    foreach ($file in $expectedFiles) {
        $relative = $file.FullName.Substring($Expected.TrimEnd([char[]]@('\', '/')).Length + 1)
        $other = Join-Path $Actual $relative
        if (-not (Test-Path -LiteralPath $other -PathType Leaf)) { return $false }
        if (((Get-Item -LiteralPath $other).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
        if ((Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $other -Algorithm SHA256).Hash) { return $false }
    }
    return $true
}

function Assert-HermesGatewayTls {
    param($Configuration, [string]$FailureMessage = 'Files are prepared, but EVO TLS could not be verified. Keep the certificate and files in place, check the home Wi-Fi/name resolution, and rerun. Certificate validation was not disabled.')
    Add-Type -AssemblyName System.Net.Http
    $handler = New-Object Net.Http.HttpClientHandler
    $handler.UseProxy = $false
    $handler.AllowAutoRedirect = $false
    $handler.SslProtocols = [Security.Authentication.SslProtocols]::Tls12
    $client = New-Object Net.Http.HttpClient -ArgumentList $handler
    $client.Timeout = [TimeSpan]::FromSeconds(15)
    try {
        $response = $client.GetAsync($Configuration.GatewayUri).GetAwaiter().GetResult()
        try {
            if ([int]$response.StatusCode -ne 401) { throw 'Unexpected gateway response.' }
        }
        finally { $response.Dispose() }
    }
    catch { throw $FailureMessage }
    finally { $client.Dispose() }
}

function Get-HermesJsonValue {
    param($Object, [string]$Name)
    if ($null -eq $Object) { return $null }
    $property = $Object.PSObject.Properties[$Name]
    if ($property) { return $property.Value }
    return $null
}

function ConvertTo-HermesVersion {
    param([string]$Text)
    if ($Text -notmatch '^\d{1,5}(\.\d{1,5}){0,3}$') { return $null }
    $parts = @($Text.Split('.') | ForEach-Object { [int]$_ })
    while ($parts.Count -lt 4) { $parts += 0 }
    return (New-Object Version -ArgumentList $parts[0], $parts[1], $parts[2], $parts[3])
}

# Chrome derives the extension ID from the manifest key: SHA-256 of the DER key, first 16 bytes, each nibble as a-p.
function Get-HermesExtensionId {
    param([string]$Key)
    if ([string]::IsNullOrWhiteSpace($Key)) { return $null }
    try { $der = [Convert]::FromBase64String($Key) } catch { return $null }
    if ($der.Length -lt 32) { return $null }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = $sha.ComputeHash($der) } finally { $sha.Dispose() }
    $id = New-Object Text.StringBuilder
    foreach ($byte in $hash[0..15]) { $null = $id.Append([char](97 + ($byte -shr 4))).Append([char](97 + ($byte -band 15))) }
    return $id.ToString()
}

# Returns $null when the manifest is missing or unreadable. BuildNumber is $null when version_name has no trailing integer.
function Get-HermesBuildInfo {
    param([string]$ManifestPath)
    try { $manifest = [IO.File]::ReadAllText($ManifestPath) | ConvertFrom-Json } catch { return $null }
    if ($null -eq $manifest) { return $null }
    $versionText = [string](Get-HermesJsonValue $manifest 'version')
    $versionName = [string](Get-HermesJsonValue $manifest 'version_name')
    $key = ([string](Get-HermesJsonValue $manifest 'key')) -replace '\s', ''
    $label = $versionText
    $build = 0
    if ($versionName) {
        $label = $versionName
        $build = $null
        if ($versionName -match '(?<!\d)(\d{1,9})\s*$') { $build = [int]$Matches[1] }
    }
    return [pscustomobject]@{
        Name = [string](Get-HermesJsonValue $manifest 'name')
        ManifestVersion = Get-HermesJsonValue $manifest 'manifest_version'
        ExtensionId = Get-HermesExtensionId $key
        VersionText = $versionText
        Version = ConvertTo-HermesVersion $versionText
        Label = $label
        BuildNumber = $build
    }
}

function Compare-HermesBuild {
    param($Left, $Right)
    if ($null -eq $Left.Version -or $null -eq $Right.Version -or $null -eq $Left.BuildNumber -or $null -eq $Right.BuildNumber) {
        throw 'I could not read a version and build number from one of the packages. Nothing was changed. Send this message to the operator.'
    }
    $order = $Left.Version.CompareTo($Right.Version)
    if ($order -ne 0) { return $order }
    return $Left.BuildNumber.CompareTo($Right.BuildNumber)
}

function Get-HermesInstallCandidates {
    param([string]$Base, $Configuration)
    $items = @()
    foreach ($dir in @(Get-ChildItem -LiteralPath $Base -Directory -Force)) {
        $name = $dir.Name
        if (-not ($name -eq $Configuration.FolderName -or $name.StartsWith($Configuration.FolderName + '-', [StringComparison]::OrdinalIgnoreCase))) { continue }
        $info = $null
        $kind = 'other'
        $reason = ''
        if (($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { $reason = 'it is a shortcut or link' }
        else {
            $manifest = Join-HermesPath $dir.FullName @('extension', 'manifest.json')
            if (Test-Path -LiteralPath $manifest -PathType Leaf) { $info = Get-HermesBuildInfo -ManifestPath $manifest }
            if (-not $info) { $reason = 'it has no readable extension manifest' }
            elseif ($info.Name -cne $Configuration.ExtensionName) { $reason = ('its extension is named "' + $info.Name + '"') }
            elseif ($info.ExtensionId -cne $Configuration.ExtensionId) { $reason = 'its extension ID is different' }
            else { $kind = 'match' }
        }
        $items += [pscustomobject]@{ Path = $dir.FullName; Kind = $kind; Reason = $reason; Info = $info }
    }
    return $items
}

# Decides before any download whether this is a fresh install or an in-place update. Never guesses.
function Get-HermesInstallPlan {
    param([string]$Base, $Configuration, [bool]$UpdateOnly)
    $nl = [Environment]::NewLine
    $name = $Configuration.ExtensionName
    $candidates = @(Get-HermesInstallCandidates -Base $Base -Configuration $Configuration)
    $same = @($candidates | Where-Object { $_.Kind -eq 'match' })
    $other = @($candidates | Where-Object { $_.Kind -ne 'match' })
    if ($same.Count -gt 1) {
        throw ('I found more than one earlier ' + $name + ' folder, so I did not guess which one to update. Nothing was changed.' + $nl + 'Folders: ' + ($same.Path -join ', ') + $nl + 'Send this message to the operator.')
    }
    if ($same.Count -eq 1) { return [pscustomobject]@{ Mode = 'update'; Target = $same[0]; Skipped = $other } }
    if ($other.Count -gt 0) {
        throw ('I found the folder ' + $other[0].Path + ' but ' + $other[0].Reason + ', so it is not ' + $name + '. I did not touch it. Nothing was changed.' + $nl + 'Send this message to the operator.')
    }
    if ($UpdateOnly) {
        throw ('I could not find an earlier ' + $name + ' install to update in ' + $Base + '. Nothing was changed.' + $nl + 'Do not load a new folder in the browser: you would have to enter your pairing key again. Send this message to the operator.')
    }
    return [pscustomobject]@{ Mode = 'install'; Target = $null; Skipped = @() }
}

# One rename on one volume. Retries briefly in case a virus scanner holds a file for a moment.
function Move-HermesDirectory {
    param([string]$Source, [string]$Destination, [int]$Attempts = 4, [int]$DelayMilliseconds = 1000)
    if (-not (Test-Path -LiteralPath $Source -PathType Container)) { throw 'The folder to move is missing.' }
    if (Test-Path -LiteralPath $Destination) { throw 'The destination folder already exists.' }
    $try = 0
    while ($true) {
        $try++
        try { [IO.Directory]::Move($Source, $Destination); return }
        catch {
            if ($try -ge $Attempts) { throw }
            Start-Sleep -Milliseconds $DelayMilliseconds
        }
    }
}

function Restore-HermesInterruptedUpdate {
    param([string]$Base)
    $journal = Join-Path $Base '.update-in-progress.json'
    if (-not (Test-Path -LiteralPath $journal -PathType Leaf)) { return }
    $root = [IO.Path]::GetFullPath($Base).TrimEnd([char[]]@('\', '/'))
    try {
        $record = [IO.File]::ReadAllText($journal) | ConvertFrom-Json
        $destination = [IO.Path]::GetFullPath([string](Get-HermesJsonValue $record 'destination'))
        $backup = [IO.Path]::GetFullPath([string](Get-HermesJsonValue $record 'backup'))
        $valid = ((Split-Path -Parent $destination) -eq $root) -and ((Split-Path -Parent $backup) -eq $root) -and
            ((Split-Path -Leaf $destination) -match '^Mei(-.+)?$') -and ((Split-Path -Leaf $backup) -match '^backup-Mei')
    }
    catch { $valid = $false }
    if (-not $valid) { throw ('A note left by an interrupted update is damaged: ' + $journal + ' Nothing was changed. Send this message to the operator.') }
    if (-not (Test-Path -LiteralPath $destination) -and (Test-Path -LiteralPath $backup)) {
        Move-HermesDirectory -Source $backup -Destination $destination
        Write-Host 'The last update was interrupted. I put your earlier Hermes browser files back.'
    }
    Remove-Item -LiteralPath $journal -Force
}

# Replaces the install folder without changing its name: old folder is renamed to a backup, the verified
# stage is renamed into its place, and any failure renames everything back. Returns the backup path.
function Switch-HermesInstallFolder {
    param([string]$Stage, [string]$Destination, [string]$Base, [string]$ExpectedManifestSha256)
    $leaf = Split-Path -Leaf $Destination
    $stamp = Get-HermesStamp
    $backup = Join-Path $Base ('backup-' + $leaf + '-' + $stamp)
    $count = 1
    while (Test-Path -LiteralPath $backup) { $count++; $backup = Join-Path $Base ('backup-' + $leaf + '-' + $stamp + '-' + $count) }
    $journal = Join-Path $Base '.update-in-progress.json'
    $note = [ordered]@{ destination = $Destination; backup = $backup } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($journal, $note, (New-Object Text.UTF8Encoding -ArgumentList $false))
    try { Move-HermesDirectory -Source $Destination -Destination $backup }
    catch {
        Remove-Item -LiteralPath $journal -Force
        throw 'Windows would not let the update replace the Hermes browser folder, probably because something has it open. Nothing was changed. Close any File Explorer window showing it, then run the same command again. If it still stops, close the browser, run the command once more, then reopen the browser.'
    }
    try {
        Move-HermesDirectory -Source $Stage -Destination $Destination
        $installed = Join-HermesPath $Destination @('extension', 'manifest.json')
        if (-not (Test-Path -LiteralPath $installed -PathType Leaf) -or (Get-FileHash -LiteralPath $installed -Algorithm SHA256).Hash -ne $ExpectedManifestSha256) {
            throw 'The new files did not check out after the swap.'
        }
    }
    catch {
        $reason = $_.Exception.Message
        try {
            if (Test-Path -LiteralPath $Destination) { Move-HermesDirectory -Source $Destination -Destination $Stage }
            Move-HermesDirectory -Source $backup -Destination $Destination
        }
        catch {
            throw ('The update stopped halfway and could not undo itself. Your earlier files are safe in ' + $backup + '. Run the same command again: it puts them back first. Details for the operator: ' + $reason)
        }
        Remove-Item -LiteralPath $journal -Force
        throw ('The update could not be finished. Your earlier Hermes browser files were put back and nothing was changed. Details for the operator: ' + $reason)
    }
    Remove-Item -LiteralPath $journal -Force
    return $backup
}

function Get-HermesBrowserExecutable {
    param([string]$Name)
    $roots = @(${env:ProgramFiles(x86)}, $env:ProgramFiles, $env:LOCALAPPDATA) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    $parts = @('Google', 'Chrome', 'Application', 'chrome.exe')
    if ($Name -eq 'edge') { $parts = @('Microsoft', 'Edge', 'Application', 'msedge.exe') }
    foreach ($root in $roots) {
        $candidate = Join-HermesPath $root $parts
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
    }
    return $null
}

# Reads only each browser profile's extension list (Preferences), never extension storage, to learn
# which browser has the extension loaded. Any problem just means "unknown".
function Find-HermesBrowsersWithExtension {
    param([string]$ExtensionId)
    $found = @()
    $roots = [ordered]@{
        edge = (Join-HermesPath $env:LOCALAPPDATA @('Microsoft', 'Edge', 'User Data'))
        chrome = (Join-HermesPath $env:LOCALAPPDATA @('Google', 'Chrome', 'User Data'))
    }
    foreach ($name in $roots.Keys) {
        try {
            $profiles = @(Get-ChildItem -LiteralPath $roots[$name] -Directory -ErrorAction Stop | Where-Object { $_.Name -eq 'Default' -or $_.Name -like 'Profile *' } | Select-Object -First 20)
            foreach ($profile in $profiles) {
                foreach ($leaf in @('Secure Preferences', 'Preferences')) {
                    $file = Join-Path $profile.FullName $leaf
                    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { continue }
                    if ((Get-Item -LiteralPath $file).Length -gt 16777216) { continue }
                    $stream = [IO.File]::Open($file, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
                    try { $text = (New-Object IO.StreamReader -ArgumentList $stream).ReadToEnd() } finally { $stream.Dispose() }
                    if ($text.Contains($ExtensionId) -and $found -notcontains $name) { $found += $name }
                }
            }
        }
        catch { continue }
    }
    return $found
}

function Open-HermesBrowserSetup {
    param([string]$ExtensionPath, [string]$ExtensionId = '', [switch]$Update)
    $pages = @{ edge = 'edge://extensions'; chrome = 'chrome://extensions' }
    $names = @()
    if ($ExtensionId) { $names = @(Find-HermesBrowsersWithExtension -ExtensionId $ExtensionId) }
    $known = ($names.Count -gt 0)
    if (-not $known) { $names = @('edge', 'chrome') }
    $opened = 0
    foreach ($name in $names) {
        $exe = Get-HermesBrowserExecutable -Name $name
        if (-not $exe) { continue }
        Start-Process -FilePath $exe -ArgumentList $pages[$name]
        $opened++
        if (-not $known) { break }
    }
    if ($opened -eq 0) { Write-Host 'Open edge://extensions or chrome://extensions in your existing browser.' }
    elseif ($Update -and -not $known) { Write-Host 'If you use Chrome rather than Edge, open chrome://extensions instead.' }
    if (-not $Update) { Start-Process -FilePath (Join-Path $env:WINDIR 'explorer.exe') -ArgumentList ('"{0}"' -f $ExtensionPath) }
}

function Invoke-HermesBrowserSetup {
    [CmdletBinding()]
    param([switch]$UpdateOnly)
    Set-StrictMode -Version Latest
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    Assert-HermesWindows
    $config = Get-HermesSetupConfiguration
    $nl = [Environment]::NewLine
    $base = [IO.Path]::GetFullPath($config.InstallBase)
    if (Test-Path -LiteralPath $base) {
        if (((Get-Item -LiteralPath $base).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'The installation folder must not be a link.' }
    }
    elseif (-not $UpdateOnly) { $null = New-Item -ItemType Directory -Path $base -Force }
    if (Test-Path -LiteralPath $base) { Restore-HermesInterruptedUpdate -Base $base }
    if ($UpdateOnly -and -not (Test-Path -LiteralPath $base)) {
        throw ('I could not find an earlier ' + $config.ExtensionName + ' install to update. Nothing was changed.' + $nl + 'Do not load a new folder in the browser: you would have to enter your pairing key again. Send this message to the operator.')
    }
    $plan = Get-HermesInstallPlan -Base $base -Configuration $config -UpdateOnly ([bool]$UpdateOnly)
    $scratch = Join-Path $base ('.setup-' + [guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Path $scratch
    $certificate = $null
    try {
        Write-Host 'Downloading Mei''s browser package from EVO...'
        [byte[]]$bytes = Get-HermesDownload -Uri $config.PackageUri
        if ((Get-HermesBytesSha256 $bytes) -ne $config.PackageSha256) { throw 'Package SHA-256 mismatch. Nothing was trusted or installed.' }
        $archive = Join-Path $scratch 'browser.zip'
        [IO.File]::WriteAllBytes($archive, $bytes)
        Assert-HermesArchive $archive
        $stage = Join-Path $scratch 'bundle'
        Expand-Archive -LiteralPath $archive -DestinationPath $stage -ErrorAction Stop
        $manifestPath = Join-HermesPath $stage @('extension', 'manifest.json')
        $new = Get-HermesBuildInfo -ManifestPath $manifestPath
        if (-not $new -or $new.Name -cne $config.ExtensionName -or $new.ManifestVersion -ne 3) { throw 'Unexpected extension identity.' }
        if ($new.ExtensionId -cne $config.ExtensionId) { throw 'This package is a different extension from the one this installer expects. Nothing was changed.' }
        if ($new.VersionText -cne $config.Version -or $new.Label -cne $config.BuildLabel -or $new.BuildNumber -ne [int]$config.BuildNumber) {
            throw 'This package is not the build this installer expects. Nothing was changed.'
        }
        $remote = [IO.File]::ReadAllText((Join-HermesPath $stage @('extension', 'remote-config.json'))) | ConvertFrom-Json
        if ($remote.profile -ne 'mei' -or $remote.api -ne 'https://owenisas-NucBox-EVO-X2.local:8866') { throw 'Wrong browser profile or gateway in the package.' }
        $certificate = Get-HermesCertificate -Path (Join-Path $stage $config.CertificateName) -Configuration $config
        $marker = [ordered]@{ profile = 'mei'; package_sha256 = $config.PackageSha256; extension_id = $new.ExtensionId; version = $new.VersionText; build_label = $new.Label }
        [IO.File]::WriteAllText((Join-Path $stage '.hermes-browser-install.json'), ($marker | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding -ArgumentList $false))

        if ($plan.Mode -eq 'install') {
            $destination = Join-Path $base $config.FolderName
            if (Test-Path -LiteralPath $destination) { throw ('A file named ' + $config.FolderName + ' is in the way and was not touched: ' + $destination) }
            Move-HermesDirectory -Source $stage -Destination $destination
            Add-HermesCurrentUserTrust -Path (Join-Path $destination $config.CertificateName) -Certificate $certificate -Configuration $config
            Assert-HermesGatewayTls -Configuration $config
            $extension = Join-Path $destination 'extension'
            Write-Host ''
            Write-Host 'The files are ready. Keep this folder where it is:'
            Write-Host $extension
            Write-Host ''
            Write-Host 'Next, in the browser page that just opened:'
            Write-Host '  1. Turn on Developer mode (top right).'
            Write-Host '  2. Click Load unpacked and choose the folder shown above.'
            Write-Host '  3. Click Hermes browser (Mei) and enter the pairing key you were given.'
            Write-Host ''
            Write-Host 'Already have Hermes browser (Mei) in your list? Do not load this folder. Stop and tell the operator.'
            Write-Host 'This installer never asks for, downloads or saves a pairing key.'
            Open-HermesBrowserSetup -ExtensionPath $extension -ExtensionId $new.ExtensionId
            return [pscustomobject]@{ Profile = 'mei'; Mode = 'install'; ExtensionPath = $extension; CertificateVerified = $true; BrowserConfirmationRequired = $true; PairingRequired = $true; OldLabel = $null; NewLabel = $new.Label; BackupPath = $null }
        }

        $target = $plan.Target
        $old = $target.Info
        $extension = Join-Path $target.Path 'extension'
        $order = Compare-HermesBuild -Left $new -Right $old
        if ($order -lt 0) { throw ('This package (' + $new.Label + ') is older than the one you already have (' + $old.Label + '). Nothing was changed.') }
        $mode = 'update'
        $backup = $null
        if ($order -eq 0) {
            if (-not (Test-HermesInstalledTree -Expected $stage -Actual $target.Path)) {
                throw ('An existing folder differs from the verified package and was not overwritten: ' + $target.Path + $nl + 'Nothing was changed. Send this message to the operator.')
            }
            $mode = 'current'
        }
        Add-HermesCurrentUserTrust -Path (Join-Path $stage $config.CertificateName) -Certificate $certificate -Configuration $config
        Assert-HermesGatewayTls -Configuration $config -FailureMessage 'EVO could not be reached securely, so nothing was changed. Check that you are on the home Wi-Fi, then run the same command again. Certificate validation was not disabled.'
        if ($mode -eq 'update') {
            $backup = Switch-HermesInstallFolder -Stage $stage -Destination $target.Path -Base $base -ExpectedManifestSha256 (Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash
            Write-Host ''
            Write-Host 'The new files are in place. Your pairing key was not touched.'
            Write-Host ('Old version: ' + $old.Label)
            Write-Host ('New version: ' + $new.Label)
            Write-Host ''
            Write-Host 'One step left, in the browser page that just opened:'
            Write-Host '  1. Find Hermes browser (Mei).'
            Write-Host '  2. Click the round Reload arrow on its card.'
            Write-Host ('  3. Check that its version now says: ' + $new.Label)
            Write-Host '     (If you cannot see it, click Details.)'
            Write-Host ''
            Write-Host 'Do NOT click Remove. Removing it would erase your pairing key.'
            Write-Host 'Your earlier files are saved here. You can delete that folder later, once the new version works:'
            Write-Host $backup
        }
        else {
            Write-Host ''
            Write-Host ('Already up to date. Nothing was changed. Version: ' + $new.Label)
            Write-Host 'If the browser still shows an older version, click the round Reload arrow on Hermes browser (Mei).'
            Write-Host 'Do NOT click Remove. Removing it would erase your pairing key.'
        }
        if ($plan.Skipped.Count -gt 0) { Write-Host ('Note: I left these other folders alone: ' + ($plan.Skipped.Path -join ', ')) }
        Open-HermesBrowserSetup -ExtensionPath $extension -ExtensionId $new.ExtensionId -Update
        return [pscustomobject]@{ Profile = 'mei'; Mode = $mode; ExtensionPath = $extension; CertificateVerified = $true; BrowserConfirmationRequired = $true; PairingRequired = $false; OldLabel = $old.Label; NewLabel = $new.Label; BackupPath = $backup }
    }
    finally {
        if ($certificate) { $certificate.Dispose() }
        if ($scratch -and (Test-Path -LiteralPath $scratch)) { Remove-Item -LiteralPath $scratch -Recurse -Force }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    try { $null = Invoke-HermesBrowserSetup -UpdateOnly:$UpdateOnly }
    catch {
        Write-Host ''
        Write-Host 'Stopped. This is what went wrong:' -ForegroundColor Red
        Write-Host $_.Exception.Message -ForegroundColor Red
        Write-Host ''
        Write-Host 'Copy the text in this window and send it to the operator. Do not try to fix it by loading a different folder.'
    }
}
