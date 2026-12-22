[CmdletBinding()]
param(
    [switch]$Check,
    [switch]$Installer,
    [switch]$CleanInstall,
    [ValidatePattern('^emulator-[0-9]+$')][string]$TestSerial
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/env.ps1"

function Invoke-BuildStep {
    param([string]$Program, [string[]]$Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program $Arguments failed ($LASTEXITCODE)" }
}

$previousSerial = $env:AAPHONE_TEST_SERIAL
Push-Location -LiteralPath $root
try {
    $env:AAPHONE_TEST_SERIAL = $TestSerial
    if ($CleanInstall -or !(Test-Path -LiteralPath 'node_modules/.bin/tauri.cmd')) {
        Invoke-BuildStep npm.cmd @('ci', '--no-fund', '--no-audit')
    }
    $verify = $Check -or [bool]$TestSerial
    & "$PSScriptRoot/build-android.ps1" -Check:$verify
    if ($verify) {
        Invoke-BuildStep cargo.exe @('fmt', '--all', '--', '--check')
        Invoke-BuildStep cargo.exe @('clippy', '--workspace', '--locked', '--all-targets', '--', '-D', 'warnings')
        Invoke-BuildStep cargo.exe @('test', '--workspace', '--locked')
        if ($TestSerial) {
            Invoke-BuildStep cargo.exe @('test', '--locked', '-p', 'aaphone-core', '--test', 'device', '--', '--ignored', '--test-threads=1')
        }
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
    $env:AAPHONE_TEST_SERIAL = $previousSerial
    Pop-Location
}
