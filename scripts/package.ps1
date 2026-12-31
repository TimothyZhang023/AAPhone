[CmdletBinding()]
param([switch]$Installer)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
. "$PSScriptRoot/plugin-files.ps1"
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$out = Join-Path $root 'out'
$release = Join-Path $root 'target/release'
$source = Join-Path $root 'plugins/aaphone'
$version = (Get-Content "$root/package.json" -Raw -Encoding utf8 | ConvertFrom-Json).version
New-Item -ItemType Directory -Path "$source/bin", $out -Force | Out-Null
Copy-Item -LiteralPath "$release/aaphone-mcp.exe" -Destination "$source/bin/" -Force
Copy-Item -LiteralPath "$release/aaphone.exe" -Destination "$out/AAPhone.exe" -Force
Copy-Item -LiteralPath "$root/src-tauri/resources/aaphone.apk" -Destination "$out/AAPhone.apk" -Force
Copy-Item -LiteralPath "$root/crates/core/assets/scrcpy-LICENSE.txt" -Destination "$source/assets/" -Force

function Write-ReleaseArchive {
    param([string]$Name, [System.Collections.IDictionary]$Entries)
    $file = [System.IO.File]::Create((Join-Path $out $Name))
    try {
        $archive = [System.IO.Compression.ZipArchive]::new($file, 'Create', $true)
        try {
            foreach ($entry in $Entries.GetEnumerator()) {
                [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                    $archive, $entry.Value, $entry.Key, 'Optimal') | Out-Null
            }
        } finally {
            $archive.Dispose()
        }
    } finally {
        $file.Dispose()
    }
}

$portable = [ordered]@{
    'AAPhone.exe' = "$out/AAPhone.exe"
    'AAPhone.apk' = "$out/AAPhone.apk"
    'THIRD-PARTY.txt' = "$out/THIRD-PARTY.txt"
    'scripts/install-plugin.ps1' = "$root/scripts/install-plugin.ps1"
    'scripts/plugin-files.ps1' = "$root/scripts/plugin-files.ps1"
    'scripts/plugin-files.json' = "$root/scripts/plugin-files.json"
    'scripts/check-phone.mjs' = "$root/scripts/check-phone.mjs"
    'scripts/companion-labels.mjs' = "$root/scripts/companion-labels.mjs"
    'scripts/check-codex.mjs' = "$root/scripts/check-codex.mjs"
    '.agents/plugins/marketplace.json' = "$root/.agents/plugins/marketplace.json"
}
foreach ($name in $portableDocs) {
    $portable[$name] = "$root/$name"
}
$local = [ordered]@{}
foreach ($name in $localPluginFiles) {
    $local[$name] = "$source/$name"
    $portable["plugins/aaphone/$name"] = $local[$name]
}
$dots = [ordered]@{}
foreach ($file in 'LICENSE', 'NOTICE') {
    Copy-Item -LiteralPath "$root/$file" -Destination "$root/plugins/aaphone-dots/assets/$file.txt" -Force
}
foreach ($name in $dotsPluginFiles) {
    $dots[$name] = "$root/plugins/aaphone-dots/$name"
}

Write-ReleaseArchive 'aaphone-plugin.zip' $local
Write-ReleaseArchive 'aaphone-dots.zip' $dots
Write-ReleaseArchive 'AAPhone-windows-x64.zip' $portable
$artifacts = @('AAPhone.exe', 'AAPhone.apk', 'aaphone-plugin.zip', 'aaphone-dots.zip', 'AAPhone-windows-x64.zip', 'THIRD-PARTY.txt')
if ($Installer) {
    $installerName = "AAPhone_$($version)_x64-setup.exe"
    Copy-Item -LiteralPath "$release/bundle/nsis/$installerName" -Destination "$out/$installerName" -Force
    $artifacts += $installerName
}
$artifacts | ForEach-Object {
    $hash = (Get-FileHash -LiteralPath "$out/$_" -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $_"
} | Set-Content -LiteralPath "$out/SHA256SUMS" -Encoding ascii
Write-Host "Packaged AAPhone $version in $out"
