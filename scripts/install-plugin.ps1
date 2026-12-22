[CmdletBinding()]
param([switch]$Build)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
. "$PSScriptRoot/plugin-files.ps1"
$source = "$root/plugins/aaphone"
$market = Join-Path $env:LOCALAPPDATA 'AAPhone/marketplace'
$target = "$market/plugins/aaphone"
if ($Build) {
    . "$PSScriptRoot/env.ps1"
    & cargo.exe build --locked --release --manifest-path "$root/Cargo.toml" -p aaphone-mcp
    if ($LASTEXITCODE -ne 0) { throw 'MCP build failed.' }
    & node.exe "$root/scripts/notices.mjs" --rust-only
    if ($LASTEXITCODE -ne 0) { throw 'Dependency inventory failed.' }
    New-Item -ItemType Directory -Force -Path "$source/bin" | Out-Null
    Copy-Item -LiteralPath "$root/target/release/aaphone-mcp.exe" -Destination "$source/bin/"
    Copy-Item -LiteralPath "$root/crates/core/assets/scrcpy-LICENSE.txt" -Destination "$source/assets/"
}
if (!(Test-Path "$source/bin/aaphone-mcp.exe")) { throw 'Missing aaphone-mcp.exe. Use -Build from the source tree.' }
$codex = (Get-Command codex.exe -ErrorAction Stop).Source
$manifest = Get-Content -LiteralPath "$source/plugin.json" -Raw -Encoding utf8 | ConvertFrom-Json
$existing = (& $codex plugin marketplace list --json | Out-String | ConvertFrom-Json).marketplaces | Where-Object name -eq 'aaphone-local'
if ($existing -and ([IO.Path]::GetFullPath($existing.root) -ne [IO.Path]::GetFullPath($market))) {
    throw "A different marketplace is registered as aaphone-local at $($existing.root)."
}
New-Item -ItemType Directory -Force -Path "$market/.agents/plugins","$target" | Out-Null
Copy-Item -LiteralPath "$root/.agents/plugins/marketplace.json" -Destination "$market/.agents/plugins/marketplace.json" -Force
foreach ($rel in $localPluginFiles) {
    $file = Get-Item -LiteralPath (Join-Path $source $rel) -Force
    $dest = Join-Path $target $rel
    New-Item -ItemType Directory -Force -Path (Split-Path $dest -Parent) | Out-Null
    if ((Test-Path -LiteralPath $dest) -and (Get-FileHash -LiteralPath $dest).Hash -eq (Get-FileHash -LiteralPath $file.FullName).Hash) { continue }
    Copy-Item -LiteralPath $file.FullName -Destination $dest -Force
}
if (!$existing) {
    & $codex plugin marketplace add $market --json
    if ($LASTEXITCODE -ne 0) { throw 'Marketplace registration failed.' }
}
$plugin = (& $codex plugin list --json -m aaphone-local | Out-String | ConvertFrom-Json).installed | Where-Object name -eq 'aaphone'
if (!$plugin.enabled -or $plugin.version -ne $manifest.version) {
    & $codex plugin add aaphone@aaphone-local --json
    if ($LASTEXITCODE -ne 0) { throw 'Plugin install failed.' }
}
$plugin = (& $codex plugin list --json -m aaphone-local | Out-String | ConvertFrom-Json).installed | Where-Object name -eq 'aaphone'
if (!$plugin.enabled -or $plugin.version -ne $manifest.version) { throw 'Codex has not enabled the expected plugin version.' }
Write-Host "Enabled $($plugin.pluginId) $($plugin.version)"
