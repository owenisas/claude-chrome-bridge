param([Parameter(Mandatory=$true)][string]$Installer, [Parameter(Mandatory=$true)][string]$ShareUri)
# Run the BUILT installer (deploy/build-windows-setup.py output) against the share it was built with:
#   pwsh -NoProfile -File deploy/test-windows-setup.ps1 -Installer <out>/mei-browser.ps1 -ShareUri http://127.0.0.1:<port>
# The share must serve <out> (deploy/setup-server.py --allow-network 127.0.0.0/8). Windows trust, TLS and browser launching are mocked.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$script:Passed = 0
function Check { param([bool]$Condition,[string]$Name) if (-not $Condition) { throw ('FAIL: ' + $Name) }; $script:Passed++; Write-Host ('PASS: ' + $Name) }
function Expect-Failure {
    param([scriptblock]$Action,[string]$Pattern,[string]$Name)
    $failed=$false; $script:LastFailure=''
    try { & $Action | Out-Null } catch { $script:LastFailure=$_.Exception.Message; $failed=$script:LastFailure -match $Pattern }
    Check $failed $Name
}
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

# ---- static checks on the installer source ----------------------------------------------------------------------
$tokens=$null; $parseErrors=$null
$tree=[Management.Automation.Language.Parser]::ParseFile($Installer,[ref]$tokens,[ref]$parseErrors)
Check ($parseErrors.Count -eq 0) 'installer parses'
$source=[IO.File]::ReadAllText($Installer)
$coreLoad='Add-Type -AssemblyName System\.IO\.Compression\s*\r?\n'
$fileSystemLoad='Add-Type -AssemblyName System\.IO\.Compression\.FileSystem\s*\r?\n'
$compressionFunctions=0
foreach ($fn in $tree.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] },$true)) {
    $uses=@($fn.FindAll({ param($n) $n -is [Management.Automation.Language.TypeExpressionAst] -and $n.TypeName.FullName -like 'IO.Compression.*' },$true))
    if ($uses.Count -eq 0) { continue }
    $compressionFunctions++
    $text=$fn.Extent.Text; $first=$uses[0].Extent.StartOffset-$fn.Extent.StartOffset
    $core=[regex]::Match($text,$coreLoad); $fs=[regex]::Match($text,$fileSystemLoad)
    Check ($core.Success -and $fs.Success -and $core.Index -lt $fs.Index -and $fs.Index -lt $first) ('5.1 regression: both compression assemblies load before first type use in '+$fn.Name)
}
Check ($compressionFunctions -ge 2) 'compression regression covers the preflight and the archive reader'
Check (-not ($source -match '(?m)^\s*Set-ExecutionPolicy|-Verb\s+RunAs|LocalMachine\\Root.*Import')) 'no execution-policy change, elevation or machine-store import'

$script:TestRoot = Join-Path ([IO.Path]::GetTempPath()) ('hermes setup test ' + [guid]::NewGuid().ToString('N'))
$env:LOCALAPPDATA = Join-Path (Join-Path (Join-Path $script:TestRoot 'Mei Lin') 'AppData') 'Local'   # spaces in the user name
$null=New-Item -ItemType Directory -Path $env:LOCALAPPDATA -Force
try {
    . $Installer
    Check ((Get-HermesBytesSha256 ([Text.Encoding]::UTF8.GetBytes('abc'))) -eq 'BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD') 'SHA256 known vector'
    $script:Configuration = Get-HermesSetupConfiguration
    $realPin = $script:Configuration.PackageSha256
    $shareZip = $ShareUri.TrimEnd('/') + '/' + ([Uri]$script:Configuration.PackageUri).Segments[-1]
    $script:Configuration.PackageUri = $shareZip
    $script:Configuration.InstallBase = Join-Path $env:LOCALAPPDATA 'HermesBrowser'
    $script:RealTrust = ${function:Add-HermesCurrentUserTrust}
    $script:RealOpen = ${function:Open-HermesBrowserSetup}
    $script:RealMove = ${function:Move-HermesDirectory}
    $script:RealDownload = ${function:Get-HermesDownload}
    $script:RealStamp = ${function:Get-HermesStamp}
    $script:OriginalForbidden = $script:Configuration.ForbiddenTrust
    $script:TrustCalls=0; $script:GatewayCalls=0; $script:Launches=@(); $script:Downloads=0
    function Assert-HermesWindows {}
    function Get-HermesSetupConfiguration { return $script:Configuration }
    function Add-HermesCurrentUserTrust { param($Path,$Certificate,$Configuration) $script:TrustCalls++; if ((Get-HermesBytesSha256 $Certificate.RawData) -ne $Configuration.CertificateSha256) { throw 'bad mock trust identity' } }
    function Assert-HermesGatewayTls { param($Configuration,[string]$FailureMessage) $script:GatewayCalls++ }
    function Open-HermesBrowserSetup { param($ExtensionPath,[string]$ExtensionId='',[switch]$Update) $script:Launches+=,@($ExtensionPath,$Update.IsPresent,$ExtensionId) }

    function Get-Digest { param([string]$Root) $n=$Root.TrimEnd([char[]]@('\','/')).Length; (@(Get-ChildItem -LiteralPath $Root -File -Recurse -Force | ForEach-Object { $_.FullName.Substring($n)+'|'+(Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash } | Sort-Object)) -join "`n" }
    function Get-Dirs { param([string]$Base) $names=@(Get-ChildItem -LiteralPath $Base -Directory -Force | ForEach-Object { $_.Name }); [Array]::Sort($names,[StringComparer]::Ordinal); return ($names -join ',') }
    function Get-Backups { param([string]$Base) @(Get-ChildItem -LiteralPath $Base -Directory -Force -Filter 'backup-*') }
    function Assert-Clean { param([string]$Base,[string]$Name) Check ((@(Get-ChildItem -LiteralPath $Base -Directory -Force -Filter '.setup-*').Count -eq 0) -and -not (Test-Path -LiteralPath (Join-Path $Base '.update-in-progress.json'))) $Name }
    function Reset-Counters { $script:TrustCalls=0; $script:GatewayCalls=0; $script:Launches=@(); $script:Downloads=0; $script:MoveCalls=0; $script:MoveHook=$null; $script:AfterMove=$null }
    $script:Scenarios=0
    function New-Scenario { $script:Scenarios++; Reset-Counters; $script:Configuration.InstallBase = Join-Path $env:LOCALAPPDATA ('Hermes Browser ' + $script:Scenarios); return $script:Configuration.InstallBase }
    function Invoke-Setup {
        param([switch]$UpdateOnly)
        $items=@(Invoke-HermesBrowserSetup -UpdateOnly:$UpdateOnly 6>&1)
        $text=(@($items | Where-Object { $_ -is [Management.Automation.InformationRecord] } | ForEach-Object { [string]$_.MessageData })) -join "`n"
        $result=@($items | Where-Object { $_ -isnot [Management.Automation.InformationRecord] }) | Select-Object -Last 1
        [pscustomobject]@{ Result=$result; Text=$text }
    }

    # ---- 1. fresh install through the real download path --------------------------------------------------------
    $base = New-Scenario
    $script:BaseBytes = & $script:RealDownload -Uri $shareZip
    Check ((Get-HermesBytesSha256 $script:BaseBytes) -eq $script:Configuration.PackageSha256) 'share serves the package this script pins'
    $run=Invoke-Setup; $result=$run.Result
    Check ($result.Mode -eq 'install' -and $result.CertificateVerified -and $result.BrowserConfirmationRequired -and $result.PairingRequired) 'fresh install: honest manual confirmations remain'
    Check ((Split-Path (Split-Path $result.ExtensionPath -Parent) -Leaf) -eq 'Mei') 'fresh install uses the stable hash-free folder name'
    Check (Test-Path -LiteralPath (Join-Path $result.ExtensionPath 'manifest.json')) 'verified extension prepared (path with spaces)'
    Check ($run.Text -match 'Load unpacked' -and $run.Text -match 'Do not load this folder') 'fresh install tells her to load once, and not again if already listed'
    Check ($script:TrustCalls -eq 1 -and $script:GatewayCalls -eq 1 -and $script:Launches.Count -eq 1 -and -not $script:Launches[0][1]) 'mocked Windows adapters invoked once (explorer mode)'
    Assert-Clean $base 'scratch and update note cleaned after success'
    $manifest=Join-Path $result.ExtensionPath 'manifest.json'
    $stamp=(Get-Item -LiteralPath $manifest).LastWriteTimeUtc
    $pinnedId=$script:Configuration.ExtensionId
    $manifestObject=[IO.File]::ReadAllText($manifest) | ConvertFrom-Json
    Check ((Get-HermesExtensionId $manifestObject.key) -eq $pinnedId) 'script derives the pinned extension ID from the manifest key'
    $again=Invoke-Setup
    Check ($again.Result.Mode -eq 'current' -and $again.Result.ExtensionPath -eq $result.ExtensionPath -and (Get-Item -LiteralPath $manifest).LastWriteTimeUtc -eq $stamp) 'rerun reuses identical files without overwrite'
    Check ($again.Text -match 'Already up to date' -and @(Get-Backups $base).Count -eq 0 -and (Get-Dirs $base) -eq 'Mei') 'rerun is idempotent: no backup, no extra folder'
    $original=[IO.File]::ReadAllText($manifest)
    [IO.File]::WriteAllText($manifest,$original+' ')
    $trustBefore=$script:TrustCalls
    Expect-Failure { Invoke-HermesBrowserSetup } 'not overwritten' 'modified existing installation rejected'
    Check ($script:TrustCalls -eq $trustBefore -and [IO.File]::ReadAllText($manifest).EndsWith(' ')) 'modified installation preserved and no new trust action'
    [IO.File]::WriteAllText($manifest,$original)
    $script:Configuration.PackageSha256='0'*64
    Expect-Failure { Invoke-HermesBrowserSetup } 'SHA-256 mismatch' 'incorrect package hash fails closed'
    Check ($script:TrustCalls -eq $trustBefore) 'bad package never reaches trust'
    $script:Configuration.PackageSha256=$realPin
    $caPin=$script:Configuration.CertificateSha256
    $script:Configuration.CertificateSha256='0'*64
    Expect-Failure { Invoke-HermesBrowserSetup } 'fingerprint mismatch' 'incorrect CA pin fails before trust'
    Check ($script:TrustCalls -eq $trustBefore) 'bad CA never reaches trust'
    $script:Configuration.CertificateSha256=$caPin
    Assert-Clean $base 'scratch cleaned after failures'

    # ---- 2. unsafe archives ---------------------------------------------------------------------------------------
    foreach ($bad in @('../outside.ps1','extension/../../outside.ps1','C:/outside.ps1','extension/link')) {
        $file=Join-Path $script:TestRoot ([guid]::NewGuid().ToString('N')+'.zip')
        $z=[IO.Compression.ZipFile]::Open($file,[IO.Compression.ZipArchiveMode]::Create)
        $entry=$z.CreateEntry($bad)
        if ($bad -eq 'extension/link') { $entry.ExternalAttributes=([int]40960 -shl 16) }
        $z.Dispose()
        Expect-Failure { Assert-HermesArchive $file } 'Unsafe|links|unexpected' ('unsafe ZIP rejected: '+$bad)
    }

    # ---- 3. certificate trust helper (store mocked) ---------------------------------------------------------------
    $certificatePath=Join-Path (Split-Path $result.ExtensionPath -Parent) $script:Configuration.CertificateName
    $cert=Get-HermesCertificate -Path $certificatePath -Configuration $script:Configuration
    try {
        $script:ImportCalls=0; $script:ImportedStore=''; $script:Trusted=$false
        & {
            function Get-ChildItem { [CmdletBinding()]param($LiteralPath) return @() }
            function Get-Item { [CmdletBinding()]param($LiteralPath) if ($script:Trusted) { return $cert }; return $null }
            function Import-Certificate { [CmdletBinding()]param($FilePath,$CertStoreLocation) $script:ImportCalls++;$script:ImportedStore=$CertStoreLocation;$script:Trusted=$true;return $cert }
            & $script:RealTrust -Path $certificatePath -Certificate $cert -Configuration $script:Configuration
        }
        Check ($script:ImportCalls -eq 1 -and $script:ImportedStore -eq 'Cert:\CurrentUser\Root') 'trust helper targets only CurrentUser Root (mocked store)'
        $script:Configuration.ForbiddenTrust=@($caPin)
        $before=$script:ImportCalls
        & {
            function Get-ChildItem { [CmdletBinding()]param($LiteralPath) return $cert }
            function Import-Certificate { [CmdletBinding()]param($FilePath,$CertStoreLocation) $script:ImportCalls++ }
            Expect-Failure { & $script:RealTrust -Path $certificatePath -Certificate $cert -Configuration $script:Configuration } 'already trusted' 'conflicting/shared CA trust fails closed'
        }
        Check ($script:ImportCalls -eq $before) 'conflicting trust never imports another root'
    }
    finally { $cert.Dispose() }
    $script:Configuration.ForbiddenTrust=$script:OriginalForbidden

    # ---- 4. package variants for update tests (same bytes, edited manifest) ---------------------------------------
    function New-Variant {
        param([int]$Build,[string]$Key='',[string]$Name='')
        $label=$script:Configuration.Version+' Hermes build '+$Build
        $path=Join-Path $script:TestRoot ('variant-'+[guid]::NewGuid().ToString('N')+'.zip')
        [IO.File]::WriteAllBytes($path,$script:BaseBytes)
        $zip=[IO.Compression.ZipFile]::Open($path,[IO.Compression.ZipArchiveMode]::Update)
        try {
            $entry=$zip.GetEntry('extension/manifest.json')
            $reader=New-Object IO.StreamReader -ArgumentList $entry.Open()
            try { $text=$reader.ReadToEnd() } finally { $reader.Dispose() }
            $entry.Delete()
            if ($text -match '"version_name"\s*:\s*"[^"]*"') { $text=([regex]'"version_name"\s*:\s*"[^"]*"').Replace($text,('"version_name": "'+$label+'"'),1) }
            else { $text=([regex]'("version"\s*:\s*"[^"]*")').Replace($text,('$1, "version_name": "'+$label+'"'),1) }
            if ($Key) { $text=$text.Replace($script:OldKey,$Key) }
            if ($Name) { $text=$text.Replace('"name": "'+$script:Configuration.ExtensionName+'"','"name": "'+$Name+'"') }
            $new=$zip.CreateEntry('extension/manifest.json')
            $writer=New-Object IO.StreamWriter -ArgumentList $new.Open(),(New-Object Text.UTF8Encoding -ArgumentList $false)
            try { $writer.Write($text) } finally { $writer.Dispose() }
        }
        finally { $zip.Dispose() }
        $bytes=[IO.File]::ReadAllBytes($path); Remove-Item -LiteralPath $path -Force
        [pscustomobject]@{ Bytes=$bytes; Sha=(Get-HermesBytesSha256 $bytes); Label=$label; Number=$Build }
    }
    function Use-Package { param($Package) $c=$script:Configuration; $c.PackageSha256=$Package.Sha; $c.BuildLabel=$Package.Label; $c.BuildNumber=$Package.Number; $script:Download=$Package.Bytes }
    function Get-HermesDownload { param([string]$Uri,[int]$MaximumBytes=16777216) $script:Downloads++; return ,$script:Download }
    $script:OldKey=$manifestObject.key
    $otherKey=$script:OldKey.Substring(0,100)+'QUFB'+$script:OldKey.Substring(104)
    Check ($otherKey -cne $script:OldKey -and (Get-HermesExtensionId $otherKey) -cne $pinnedId) 'test fixture: a different key gives a different extension ID'
    $v1=New-Variant -Build 1; $v2=New-Variant -Build 2; $v3=New-Variant -Build 3; $v5=New-Variant -Build 5
    $vOtherKey=New-Variant -Build 3 -Key $otherKey
    $vPatrick=New-Variant -Build 3 -Name 'Hermes browser (Patrick)'
    # An earlier install the way the old script left it: hash-named folder, pairing key lives in browser storage elsewhere.
    function New-LegacyInstall {
        param($Package,[string]$Leaf='Mei-0123456789ab')
        Use-Package $Package
        $first=Invoke-HermesBrowserSetup 6>$null
        $legacy=Join-Path $script:Configuration.InstallBase $Leaf
        [IO.Directory]::Move((Split-Path $first.ExtensionPath -Parent),$legacy)
        [IO.File]::WriteAllText((Join-Path (Join-Path $legacy 'extension') 'old-only.txt'),'previous build')
        Reset-Counters
        return $legacy
    }
    # A folder the script itself would refuse to create (other key, other guest), extracted straight from a variant package.
    function New-ManualInstall {
        param($Package,[string]$Leaf='Mei-0123456789ab')
        $zip=Join-Path $script:TestRoot ('manual-'+[guid]::NewGuid().ToString('N')+'.zip')
        [IO.File]::WriteAllBytes($zip,$Package.Bytes)
        $legacy=Join-Path (Join-Path $env:LOCALAPPDATA ('Hermes Browser '+$script:Scenarios)) $Leaf
        [IO.Compression.ZipFile]::ExtractToDirectory($zip,$legacy)
        Remove-Item -LiteralPath $zip -Force
        Reset-Counters
        return $legacy
    }
    $storage=Join-Path (Join-Path $script:TestRoot 'browser-storage') 'pairing.sentinel'
    $null=New-Item -ItemType Directory -Path (Split-Path $storage -Parent)
    [IO.File]::WriteAllText($storage,'pairing key stays in the browser')

    # ---- 5. in-place update: same folder name, same key, old files kept in a backup -------------------------------
    $base=New-Scenario
    $legacy=New-LegacyInstall $v1
    $before=Get-Digest $legacy
    Use-Package $v3
    $run=Invoke-Setup -UpdateOnly; $result=$run.Result
    Check ($result.Mode -eq 'update' -and -not $result.PairingRequired -and $result.BrowserConfirmationRequired) 'update: reload confirmation required, pairing not required'
    Check ($result.ExtensionPath -eq (Join-Path $legacy 'extension') -and (Get-Dirs $base) -match '^Mei-0123456789ab,backup-Mei-0123456789ab-\d{8}-\d{6}$') 'update keeps the existing folder name and path; only a backup appears beside it'
    $installedLabel=([IO.File]::ReadAllText((Join-Path $result.ExtensionPath 'manifest.json')) | ConvertFrom-Json).version_name
    Check ($installedLabel -eq $v3.Label -and -not (Test-Path -LiteralPath (Join-Path $result.ExtensionPath 'old-only.txt'))) 'update replaced the files (no leftovers from the old build)'
    Check ((Split-Path $result.BackupPath -Parent) -eq $base -and (Get-Digest $result.BackupPath) -eq $before) 'backup holds the previous files byte for byte'
    Check ($run.Text.Contains($v1.Label) -and $run.Text.Contains($v3.Label) -and $run.Text -match 'Reload' -and $run.Text -match 'Do NOT click Remove' -and $run.Text.Contains($result.BackupPath)) 'update message shows old and new labels, the one next step, the Remove warning and the backup path'
    Check ($script:TrustCalls -eq 1 -and $script:GatewayCalls -eq 1 -and $script:Launches.Count -eq 1 -and $script:Launches[0][1] -and $script:Launches[0][2] -eq $pinnedId) 'update opens the extensions page for the pinned extension ID, no folder picker'
    Check (([IO.File]::ReadAllText((Join-Path $legacy '.hermes-browser-install.json')) | ConvertFrom-Json).package_sha256 -eq $v3.Sha) 'install marker records the new package hash'
    Assert-Clean $base 'update leaves no scratch folder or update note'
    Check ([IO.File]::ReadAllText($storage) -eq 'pairing key stays in the browser') 'nothing outside the install folder is touched (pairing key store)'
    $stamp=(Get-Item -LiteralPath (Join-Path $result.ExtensionPath 'manifest.json')).LastWriteTimeUtc
    $again=Invoke-Setup -UpdateOnly
    Check ($again.Result.Mode -eq 'current' -and @(Get-Backups $base).Count -eq 1 -and (Get-Item -LiteralPath (Join-Path $result.ExtensionPath 'manifest.json')).LastWriteTimeUtc -eq $stamp) 're-run after an update changes nothing and makes no second backup'

    # ---- 6. refusals that change nothing -------------------------------------------------------------------------
    $base=New-Scenario; $legacy=New-LegacyInstall $v5; $before=Get-Digest $legacy; Use-Package $v3
    Expect-Failure { Invoke-HermesBrowserSetup -UpdateOnly } 'older than the one you already have' 'downgrade refused'
    Check ((Get-Digest $legacy) -eq $before -and @(Get-Backups $base).Count -eq 0 -and $script:TrustCalls -eq 0) 'downgrade leaves the installed folder intact and never reaches trust'
    Assert-Clean $base 'downgrade leaves no scratch'

    $base=New-Scenario; $legacy=New-LegacyInstall $v3; $before=Get-Digest $legacy; Use-Package $v3
    $manifest=Join-Path (Join-Path $legacy 'extension') 'manifest.json'; $text=[IO.File]::ReadAllText($manifest); [IO.File]::WriteAllText($manifest,$text+' ')
    Expect-Failure { Invoke-HermesBrowserSetup -UpdateOnly } 'not overwritten' 'same build with changed files is not overwritten'
    Check ([IO.File]::ReadAllText($manifest).EndsWith(' ') -and @(Get-Backups $base).Count -eq 0) 'same-build refusal preserved the modified file'

    $base=New-Scenario; $null=New-LegacyInstall $v1; Use-Package $vOtherKey
    Expect-Failure { Invoke-HermesBrowserSetup -UpdateOnly } 'different extension' 'package with a different key than the pin refused'
    Assert-Clean $base 'different-key package leaves no scratch'

    $base=New-Scenario; $legacy=New-LegacyInstall $v1; $before=Get-Digest $legacy; Use-Package $v3
    $script:Configuration.BuildLabel='1.0.102 Hermes build 9'
    Expect-Failure { Invoke-HermesBrowserSetup -UpdateOnly } 'not the build this installer expects' 'package whose build marker differs from the pin refused'
    Check ((Get-Digest $legacy) -eq $before) 'build-marker refusal leaves the installed folder intact'

    $base=New-Scenario; $legacy=New-LegacyInstall $v1; $before=Get-Digest $legacy; Use-Package $v3; $script:Configuration.PackageSha256='0'*64
    Expect-Failure { Invoke-HermesBrowserSetup -UpdateOnly } 'SHA-256 mismatch' 'update: package hash mismatch refused'
    Check ((Get-Digest $legacy) -eq $before -and @(Get-Backups $base).Count -eq 0 -and $script:TrustCalls -eq 0) 'hash mismatch leaves the installed folder intact and never reaches trust'
    Use-Package $v3; $script:Configuration.CertificateSha256='0'*64
    Expect-Failure { Invoke-HermesBrowserSetup -UpdateOnly } 'fingerprint mismatch' 'update: CA fingerprint mismatch refused'
    Check ((Get-Digest $legacy) -eq $before -and $script:TrustCalls -eq 0) 'CA mismatch leaves the installed folder intact and never reaches trust'
    $script:Configuration.CertificateSha256=$caPin
    Assert-Clean $base 'refused updates leave no scratch'

    $base=New-Scenario; $legacy=New-LegacyInstall $v1; $before=Get-Digest $legacy; Use-Package $v3
    $second=Join-Path $base 'Mei-aaaaaaaaaaaa'; Copy-Item -LiteralPath $legacy -Destination $second -Recurse
    Expect-Failure { Invoke-HermesBrowserSetup -UpdateOnly } 'more than one earlier' 'two candidate folders refused'
    Check ($script:LastFailure -match 'Nothing was changed' -and $script:LastFailure.Contains($legacy) -and $script:LastFailure.Contains($second)) 'two-candidate message names both folders and says nothing changed'
    Check ((Get-Digest $legacy) -eq $before -and (Get-Digest $second) -eq $before -and $script:Downloads -eq 0 -and @(Get-Backups $base).Count -eq 0) 'both candidates intact and nothing downloaded'

    $base=New-Scenario; $legacy=New-ManualInstall $vPatrick; $before=Get-Digest $legacy; Use-Package $v3
    Expect-Failure { Invoke-HermesBrowserSetup -UpdateOnly } 'Patrick' 'folder of a different guest refused'
    Check ((Get-Digest $legacy) -eq $before -and $script:Downloads -eq 0) 'different-guest folder untouched and nothing downloaded'

    $base=New-Scenario; $legacy=New-ManualInstall $vOtherKey; $before=Get-Digest $legacy; Use-Package $v3
    Expect-Failure { Invoke-HermesBrowserSetup -UpdateOnly } 'extension ID is different' 'folder of a different extension (other key) refused'
    Expect-Failure { Invoke-HermesBrowserSetup } 'extension ID is different' 'same refusal in install-or-update mode (never installs beside it)'
    Check ((Get-Digest $legacy) -eq $before -and $script:Downloads -eq 0 -and (Get-Dirs $base) -eq 'Mei-0123456789ab') 'different-extension folder untouched, nothing downloaded, no new folder'

    $base=New-Scenario; Use-Package $v3
    Expect-Failure { Invoke-HermesBrowserSetup -UpdateOnly } 'could not find an earlier' 'update-only with no HermesBrowser folder refused'
    Check (-not (Test-Path -LiteralPath $base) -and $script:Downloads -eq 0) 'refusal created nothing'
    $null=New-Item -ItemType Directory -Path $base
    Expect-Failure { Invoke-HermesBrowserSetup -UpdateOnly } 'could not find an earlier' 'update-only with an empty folder refused'
    Check ((Get-Dirs $base) -eq '' -and $script:Downloads -eq 0) 'empty folder stays empty'
    $null=New-Item -ItemType Directory -Path (Join-Path $base 'Mei-bogus')
    Expect-Failure { Invoke-HermesBrowserSetup } 'no readable extension manifest' 'unrecognised Mei-* folder refused, never overwritten'
    Remove-Item -LiteralPath (Join-Path $base 'Mei-bogus') -Force
    [IO.File]::WriteAllText((Join-Path $base 'Mei'),'a file in the way')
    Expect-Failure { Invoke-HermesBrowserSetup } 'in the way' 'a file named Mei is not overwritten by a fresh install'
    Check ([IO.File]::ReadAllText((Join-Path $base 'Mei')) -eq 'a file in the way' -and $script:TrustCalls -eq 0) 'file in the way preserved'
    Remove-Item -LiteralPath (Join-Path $base 'Mei') -Force
    $script:Downloads=0
    [IO.File]::WriteAllText((Join-Path $base '.update-in-progress.json'),'{ not json')
    Expect-Failure { Invoke-HermesBrowserSetup } 'damaged' 'damaged interrupted-update note stops everything'
    Check ((Get-Content -LiteralPath (Join-Path $base '.update-in-progress.json') -Raw) -eq '{ not json' -and $script:Downloads -eq 0) 'damaged note kept for the operator, nothing downloaded'

    # ---- 7. failures in the middle of the swap ----------------------------------------------------------------------
    function Move-HermesDirectory {
        param([string]$Source,[string]$Destination,[int]$Attempts=4,[int]$DelayMilliseconds=1000)
        $script:MoveCalls++
        if ($script:MoveHook) { & $script:MoveHook $script:MoveCalls $Source $Destination }
        & $script:RealMove -Source $Source -Destination $Destination -Attempts 1 -DelayMilliseconds 0
        if ($script:AfterMove) { & $script:AfterMove $script:MoveCalls $Source $Destination }
    }
    $base=New-Scenario; $legacy=New-LegacyInstall $v1; $before=Get-Digest $legacy; Use-Package $v3
    $script:MoveHook={ param($n) if ($n -eq 1) { throw 'simulated: folder locked' } }
    Expect-Failure { Invoke-HermesBrowserSetup -UpdateOnly } 'Nothing was changed' 'locked folder: update stops and says nothing changed'
    Check ((Get-Digest $legacy) -eq $before -and @(Get-Backups $base).Count -eq 0 -and (Get-Dirs $base) -eq 'Mei-0123456789ab') 'locked folder: old folder intact, no backup, no extra folder'
    Assert-Clean $base 'locked folder: no scratch and no update note'

    $script:MoveCalls=0; $script:MoveHook={ param($n) if ($n -eq 2) { throw 'simulated: copy interrupted' } }
    Expect-Failure { Invoke-HermesBrowserSetup -UpdateOnly } 'put back' 'interrupted swap: earlier files put back'
    Check ((Get-Digest $legacy) -eq $before -and @(Get-Backups $base).Count -eq 0 -and (Get-Dirs $base) -eq 'Mei-0123456789ab') 'interrupted swap: old folder byte-identical at the same path, no half-updated folder'
    Assert-Clean $base 'interrupted swap: no scratch and no update note'

    $script:MoveCalls=0; $script:AfterMove={ param($n,$s,$d) if ($n -eq 2) { Remove-Item -LiteralPath (Join-Path (Join-Path $d 'extension') 'manifest.json') -Force } }; $script:MoveHook=$null
    Expect-Failure { Invoke-HermesBrowserSetup -UpdateOnly } 'put back' 'swap that fails verification is rolled back'
    Check ((Get-Digest $legacy) -eq $before -and @(Get-Backups $base).Count -eq 0) 'failed verification: old folder byte-identical, no backup left'
    Assert-Clean $base 'failed verification: no scratch and no update note'

    $script:MoveCalls=0; $script:AfterMove=$null; $script:MoveHook={ param($n) if ($n -eq 2 -or $n -eq 3) { throw 'simulated: power cut' } }
    Expect-Failure { Invoke-HermesBrowserSetup -UpdateOnly } 'could not undo itself' 'swap and rollback both failing is reported honestly'
    $backups=@(Get-Backups $base)
    Check (-not (Test-Path -LiteralPath $legacy) -and $backups.Count -eq 1 -and (Get-Digest $backups[0].FullName) -eq $before -and (Test-Path -LiteralPath (Join-Path $base '.update-in-progress.json'))) 'worst case: old files complete in the backup, update note left for recovery'
    Check ($script:LastFailure.Contains($backups[0].FullName)) 'worst case message names the backup folder'
    $script:MoveCalls=0; $script:MoveHook=$null
    $run=Invoke-Setup -UpdateOnly
    Check ($run.Text -match 'interrupted' -and $run.Result.Mode -eq 'update' -and (Test-Path -LiteralPath $legacy)) 'next run puts the old folder back, then updates it'
    Check ((Get-Digest $run.Result.BackupPath) -eq $before -and (([IO.File]::ReadAllText((Join-Path $run.Result.ExtensionPath 'manifest.json')) | ConvertFrom-Json).version_name -eq $v3.Label)) 'recovered update: new files in place, original files in the new backup'
    Assert-Clean $base 'recovery leaves no scratch and no update note'
    Reset-Counters

    # ---- 8. backup names never collide -------------------------------------------------------------------------------
    function Get-HermesStamp { return '20261105-120000' }
    $base=New-Scenario; $legacy=New-LegacyInstall $v1; Use-Package $v2; $null=Invoke-HermesBrowserSetup -UpdateOnly; Use-Package $v3; $null=Invoke-HermesBrowserSetup -UpdateOnly
    Check ((Get-Dirs $base) -eq 'Mei-0123456789ab,backup-Mei-0123456789ab-20261105-120000,backup-Mei-0123456789ab-20261105-120000-2') 'two updates in the same second keep both backups'
    Set-Item -Path Function:\Get-HermesStamp -Value $script:RealStamp
    Set-Item -Path Function:\Move-HermesDirectory -Value $script:RealMove
    Check ((Get-HermesStamp) -match '^\d{8}-\d{6}$') 'backup time stamp format'

    # ---- 9. Windows paths with spaces, browser choice, no Explorer on update ----------------------------------------
    function Start-Process { param($FilePath,$ArgumentList) $script:Started+=,@([string]$FilePath,[string]$ArgumentList) }
    $savedEnv=@{ x86=${env:ProgramFiles(x86)}; pf=$env:ProgramFiles; win=$env:WINDIR }
    try {
        $programs=Join-Path $script:TestRoot 'Program Files (x86)'
        foreach ($exe in @(@('Microsoft','Edge','Application','msedge.exe'),@('Google','Chrome','Application','chrome.exe'))) {
            $dir=$programs; foreach ($part in $exe[0..2]) { $dir=Join-Path $dir $part }
            $null=New-Item -ItemType Directory -Path $dir -Force; [IO.File]::WriteAllText((Join-Path $dir $exe[3]),'')
        }
        ${env:ProgramFiles(x86)}=$programs; $env:ProgramFiles=Join-Path $script:TestRoot 'missing'; $env:WINDIR=Join-Path $script:TestRoot 'Win Dir'
        $folder=Join-Path $env:LOCALAPPDATA 'Hermes Browser 1\Mei\extension'
        $script:Started=@()
        & $script:RealOpen -ExtensionPath $folder -ExtensionId $pinnedId
        Check ($script:Started.Count -eq 2 -and $script:Started[0][0].EndsWith('msedge.exe') -and $script:Started[0][1] -eq 'edge://extensions') 'fresh install, browser unknown: Edge extensions page opened'
        Check ($script:Started[1][0].EndsWith('explorer.exe') -and $script:Started[1][1] -eq ('"'+$folder+'"') -and $script:Started[1][1].Contains(' ')) 'folder path with spaces is quoted for Explorer'
        $prefs=Join-Path (Join-Path (Join-Path (Join-Path (Join-Path $env:LOCALAPPDATA 'Google') 'Chrome') 'User Data') 'Default') 'Secure Preferences'
        $null=New-Item -ItemType Directory -Path (Split-Path $prefs -Parent) -Force
        [IO.File]::WriteAllText($prefs,'{"extensions":{"settings":{"'+$pinnedId+'":{"path":"C:\\Users\\Mei Lin\\x"}}}}')
        Check ((@(Find-HermesBrowsersWithExtension -ExtensionId $pinnedId) -join ',') -eq 'chrome') 'extension found in Chrome profile only'
        $script:Started=@()
        & $script:RealOpen -ExtensionPath $folder -ExtensionId $pinnedId -Update
        Check ($script:Started.Count -eq 1 -and $script:Started[0][0].EndsWith('chrome.exe') -and $script:Started[0][1] -eq 'chrome://extensions') 'update opens only the browser that has the extension, and no Explorer window'
        $edgePrefs=Join-Path (Join-Path (Join-Path (Join-Path (Join-Path $env:LOCALAPPDATA 'Microsoft') 'Edge') 'User Data') 'Profile 1') 'Preferences'
        $null=New-Item -ItemType Directory -Path (Split-Path $edgePrefs -Parent) -Force
        [IO.File]::WriteAllText($edgePrefs,'{"extensions":{"settings":{"'+$pinnedId+'":{}}}}')
        $script:Started=@()
        & $script:RealOpen -ExtensionPath $folder -ExtensionId $pinnedId -Update
        Check ($script:Started.Count -eq 2 -and $script:Started[0][1] -eq 'edge://extensions' -and $script:Started[1][1] -eq 'chrome://extensions') 'extension in both browsers: both pages opened'
        Remove-Item -LiteralPath $prefs,$edgePrefs -Force
        $script:Started=@()
        & $script:RealOpen -ExtensionPath $folder -ExtensionId $pinnedId -Update
        Check ($script:Started.Count -eq 1 -and $script:Started[0][1] -eq 'edge://extensions') 'extension in neither profile list: falls back to Edge, then tells her about Chrome'
    }
    finally {
        Remove-Item Function:\Start-Process
        ${env:ProgramFiles(x86)}=$savedEnv.x86
        if ($null -eq $savedEnv.pf) { Remove-Item Env:\ProgramFiles -ErrorAction SilentlyContinue } else { $env:ProgramFiles=$savedEnv.pf }
        if ($null -eq $savedEnv.win) { Remove-Item Env:\WINDIR -ErrorAction SilentlyContinue } else { $env:WINDIR=$savedEnv.win }
    }
    Write-Host ('RESULT: '+$script:Passed+' passed; Windows trust/TLS/browser adapters mocked; native Windows 5.1 not tested')
}
finally {
    if (Test-Path -LiteralPath $script:TestRoot) { Remove-Item -LiteralPath $script:TestRoot -Recurse -Force }
}
