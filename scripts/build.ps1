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
    Invoke-BuildStep cargo.exe @('build', '--locked', '--release', '-p', 'aaphone-mcp')
    Invoke-BuildStep node.exe @('scripts/notices.mjs')
    if ($Installer) {
        Invoke-BuildStep npm.cmd @('run', 'tauri', '--', 'build', '--ci', '--config', 'scripts/installer.json', '--bundles', 'nsis', '--', '--locked')
    } else {
        Invoke-BuildStep npm.cmd @('run', 'tauri', '--', 'build', '--ci', '--no-bundle', '--', '--locked')
    }
    & "$PSScriptRoot/package.ps1" -Installer:$Installer
} finally {
    Pop-Location
}
