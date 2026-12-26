# Windows release signing. PowerShell 7 uses the current user's DPAPI for local passwords.
[CmdletBinding(DefaultParameterSetName='Import')]
param(
    [Parameter(Mandatory, ParameterSetName='Import')][string]$Import,
    [Parameter(ParameterSetName='Import')][string]$BackupDirectory,
    [Parameter(ParameterSetName='Import')][Security.SecureString]$StorePassword,
    [Parameter(ParameterSetName='Import')][Security.SecureString]$KeyPassword,
    [Parameter(Mandatory, ParameterSetName='Export')][string]$ExportRecoveryPassword,
    [Parameter(Mandatory, ParameterSetName='GitHub')][string]$PublishGitHub,
    [Parameter(ParameterSetName='GitHub')][switch]$Replace
)
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS) { throw 'Use a trusted local Windows account.' }
. "$PSScriptRoot/env.ps1"
. "$PSScriptRoot/android-signing.ps1"
$profileDir = Get-AndroidSigningHome
$store = Join-Path $profileDir 'release.p12'
$pin = Get-AndroidReleaseFingerprint

function New-SigningPassword {
    return [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
}

function Save-SigningPassword([string]$Directory, [string]$Name, [string]$Password) {
    $protected = ConvertTo-SecureString -AsPlainText -Force -String $Password | ConvertFrom-SecureString
    [IO.File]::WriteAllText((Join-Path $Directory "$Name.dpapi"), $protected)
}

function New-SigningDirectory([string]$Path) {
    if (Test-Path -LiteralPath $Path) { throw "Choose a new directory. Already exists at $Path" }
    $access = [Security.AccessControl.DirectorySecurity]::new()
    $access.SetAccessRuleProtection($true, $false)
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $access.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $user, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
    [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($Path), $access)
}

function Get-ExternalDestination([string]$Path) {
    $full = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
    $workspace = [IO.Path]::GetFullPath($root).TrimEnd('\') + '\'
    if ($full.StartsWith($workspace, [StringComparison]::OrdinalIgnoreCase) -or
        (Test-Path -LiteralPath $full)) {
        throw 'Choose a new path outside the source tree.'
    }
    return $full
}

function Copy-SigningIdentity([string]$Source, [string]$Target, [string[]]$Passwords) {
    $argsList = @("$PSScriptRoot/RepackAndroidKey.java", $Source, $Target, $pin)
    Invoke-WithPrivateInput "$env:JAVA_HOME/bin/java.exe" $argsList $Passwords 'Certificate check and PKCS12 export'
}

function Initialize-SigningProfile {
    if (Test-Path -LiteralPath $profileDir) { throw 'Signing profile already exists. It was not replaced.' }
    $source = (Get-Item -LiteralPath $Import -ErrorAction Stop).FullName
    if (!$StorePassword) { $StorePassword = Read-Host 'Keystore or recovery password' -AsSecureString }
    if (!$KeyPassword) { $KeyPassword = $StorePassword }
    $recovery = [Net.NetworkCredential]::new('', $StorePassword).Password
    if ($BackupDirectory) {
        $directory = Get-ExternalDestination $BackupDirectory
        New-SigningDirectory $directory
        $backup = Join-Path $directory 'AAPhone-recovery.p12'
        $key = [Net.NetworkCredential]::new('', $KeyPassword).Password
        $password = New-SigningPassword
        Copy-SigningIdentity $source $backup @($recovery, $key, $password, $password)
        $checksum = (Get-FileHash -LiteralPath $backup -Algorithm SHA256).Hash.ToLowerInvariant()
        [IO.File]::WriteAllText("$directory/SHA256SUMS", "$checksum  AAPhone-recovery.p12" + [Environment]::NewLine)
        $source = $backup
        $recovery = $password
    } elseif ($KeyPassword -ne $StorePassword -or $recovery.Length -lt 32) {
        throw 'For a first import, provide a new -BackupDirectory. For a restore, use the portable recovery file.'
    }
    # Read the actual portable backup before activating the local signing profile.
    $storePass = New-SigningPassword
    $keyPass = New-SigningPassword
    $staging = "$profileDir-$([Guid]::NewGuid().ToString('N'))"
    New-SigningDirectory $staging
    Copy-SigningIdentity $source "$staging/release.p12" @($recovery, $recovery, $storePass, $keyPass)
    Save-SigningPassword $staging 'store' $storePass
    Save-SigningPassword $staging 'key' $keyPass
    Save-SigningPassword $staging 'recovery' $recovery
    $parent = [IO.Path]::GetFullPath([IO.Path]::GetDirectoryName($profileDir))
    $pending = Get-Item -LiteralPath $staging
    if ($pending.LinkType -or $pending.Parent.FullName -ne $parent -or
        $pending.Name -notmatch '^Android-[a-f0-9]{32}' -or
        [IO.Path]::GetFullPath($profileDir) -ne (Join-Path $parent 'Android')) {
        throw 'Unexpected signing directory.'
    }
    Move-Item -LiteralPath $pending.FullName -Destination $profileDir
    Write-Host "Initialized Windows signing for certificate $pin"
}

function Export-RecoveryPassword {
    $path = Get-ExternalDestination $ExportRecoveryPassword
    if (Test-Path -LiteralPath (Join-Path (Split-Path -LiteralPath $path) 'AAPhone-recovery.p12')) {
        throw 'Store the recovery password separately from the keystore.'
    }
    $password = Read-AndroidProtectedValue 'recovery'
    $stream = [IO.File]::Open($path, 'CreateNew', 'Write', 'None')
    try { $stream.Write([Text.Encoding]::UTF8.GetBytes($password)) } finally { $stream.Dispose() }
    Write-Host 'Exported the recovery password. Protect this plaintext file separately.'
}

function Publish-SigningProfile {
    # Explicit destination and a single main-only environment. Never write repository-wide secrets.
    $repo = $PublishGitHub
    if ($repo -cnotmatch '^[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$' -or
        (git -C $root remote get-url origin) -cne "https://github.com/$repo.git") {
        throw 'Specify the exact owner/repository of the HTTPS origin.'
    }
    $gh = (Get-Command gh.exe -CommandType Application -ErrorAction Stop).Source
    $env:GH_HOST = 'github.com'
    $env:GH_PROMPT_DISABLED = '1'
    $base = "repos/$repo/environments/android-release"
    $environment = & $gh api $base | ConvertFrom-Json
    if ($LASTEXITCODE -or !$environment.deployment_branch_policy.custom_branch_policies) {
        throw 'Set up a restricted android-release environment first.'
    }
    $policies = & $gh api "$base/deployment-branch-policies" | ConvertFrom-Json
    if ($LASTEXITCODE -or $policies.total_count -ne 1 -or $policies.branch_policies[0].type -cne 'branch' -or
        $policies.branch_policies[0].name -cne 'main') { throw 'Only the main branch may sign.' }
    $names = @('AAPHONE_ANDROID_STORE_PASSWORD','AAPHONE_ANDROID_KEY_PASSWORD','AAPHONE_ANDROID_KEYSTORE_BASE64')
    $flags = @('--repo', "github.com/$repo", '--env', 'android-release')
    $found = & $gh secret list @flags --json name --jq '.[].name'
    if ($LASTEXITCODE) { throw 'Could not read Actions secret names.' }
    if (!$Replace -and @($found | Where-Object { $names -contains $_ }).Count) {
        throw 'Signing secrets already exist. Use -Replace only when intentionally rotating the CI passwords.'
    }
    $ciStore = New-SigningPassword
    $ciKey = New-SigningPassword
    $ciFile = Join-Path $profileDir "ci-$([Guid]::NewGuid().ToString('N')).p12"
    try {
        Copy-SigningIdentity $store $ciFile @(
            (Read-AndroidProtectedValue 'store'), (Read-AndroidProtectedValue 'key'), $ciStore, $ciKey
        )
        $values = @($ciStore, $ciKey, [Convert]::ToBase64String([IO.File]::ReadAllBytes($ciFile)))
        for ($i = 0; $i -lt $names.Count; $i++) {
            $arguments = @('secret','set',$names[$i]) + $flags
            Invoke-WithPrivateInput $gh $arguments @($values[$i]) "Uploading $($names[$i])"
        }
    } finally {
        if (Test-Path -LiteralPath $ciFile) { Remove-Item -LiteralPath $ciFile }
    }
    $found = & $gh secret list @flags --json name --jq '.[].name'
    if ($LASTEXITCODE -or @($names | Where-Object { $found -notcontains $_ }).Count) {
        throw 'Incomplete CI secret set. Verify all three secrets before building.'
    }
    Write-Host "Verified three signing secret names in $repo / android-release."
}

switch ($PSCmdlet.ParameterSetName) {
    'Import' { Initialize-SigningProfile }
    'Export' { Export-RecoveryPassword }
    'GitHub' { Publish-SigningProfile }
}
