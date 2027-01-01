[CmdletBinding()]
param(
    [switch]$Check,
    [switch]$Installer,
    [switch]$CleanInstall,
    [ValidateSet('Auto','Development','Release','PreSigned')][string]$Signing = 'Auto'
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/env.ps1"
. "$PSScriptRoot/android-signing.ps1"
if ($Installer -and $Signing -eq 'Auto') { $Signing = 'Release' }

function Invoke-BuildStep {
    param([string]$Program, [string[]]$Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program $Arguments failed ($LASTEXITCODE)" }
}

Push-Location -LiteralPath $root
$priorFlags = $env:CARGO_ENCODED_RUSTFLAGS
$priorCl = $env:CL
$priorPlugin = $env:AAPHONE_BUNDLED_MCP
try {
    if ($CleanInstall -or !(Test-Path -LiteralPath 'node_modules/.bin/tauri.cmd')) {
        Invoke-BuildStep npm.cmd @('ci', '--no-fund', '--no-audit')
    }
    if ($Signing -eq 'PreSigned') {
        # The trusted Android job already ran Gradle and the Android tests.
        Assert-AndroidApk -Path "$root/src-tauri/resources/aaphone.apk"
    } else {
        & "$PSScriptRoot/build-android.ps1" -Check:$Check -Signing $Signing
    }
    if ($Check) {
        Invoke-BuildStep cargo.exe @('fmt', '--all', '--', '--check')
        Invoke-BuildStep cargo.exe @('clippy', '--workspace', '--locked', '--all-targets', '--', '-D', 'warnings')
        Invoke-BuildStep cargo.exe @('test', '--workspace', '--locked')
        Invoke-BuildStep cargo.exe @('build', '--locked', '-p', 'aaphone-mcp')
        Invoke-BuildStep npm.cmd @('run', 'format:check')
        Invoke-BuildStep npm.cmd @('run', 'lint')
        Invoke-BuildStep npm.cmd @('test')
        Invoke-BuildStep npm.cmd @('run', 'test:ui')
    }
    $flags = & node.exe scripts/release-paths.mjs
    if ($LASTEXITCODE -or !$flags) { throw 'Could not prepare release path mappings.' }
    $env:CARGO_ENCODED_RUSTFLAGS = $flags
    # MSVC embeds __FILE__ in some native dependencies. Map the most specific path first.
    $env:CL = "$priorCl /experimental:deterministic `"/pathmap:$root=source`" `"/pathmap:$env:USERPROFILE=home`""
    Invoke-BuildStep cargo.exe @('build', '--locked', '--release', '-p', 'aaphone-mcp')
    Invoke-BuildStep node.exe @('scripts/notices.mjs')
    $env:AAPHONE_BUNDLED_MCP = "$root/target/release/aaphone-mcp.exe"
    if ($Installer) {
        Invoke-BuildStep npm.cmd @('run', 'tauri', '--', 'build', '--ci', '--config', 'scripts/installer.json', '--bundles', 'nsis', '--', '--locked')
    } else {
        Invoke-BuildStep npm.cmd @('run', 'tauri', '--', 'build', '--ci', '--no-bundle', '--', '--locked')
    }
    Invoke-BuildStep node.exe @('scripts/release-paths.mjs', '--check', 'target/release/aaphone.exe', 'target/release/aaphone-mcp.exe')
    & "$PSScriptRoot/package.ps1" -Installer:$Installer
} finally {
    $env:CARGO_ENCODED_RUSTFLAGS = $priorFlags
    $env:CL = $priorCl
    $env:AAPHONE_BUNDLED_MCP = $priorPlugin
    Pop-Location
}
