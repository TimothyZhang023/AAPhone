# Verify the installer build before exposing it as a CI artifact.
[CmdletBinding()]
param([string]$StagingDirectory, [switch]$Development)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/env.ps1"
. "$PSScriptRoot/android-signing.ps1"
$out = Join-Path $root 'out'
Assert-AndroidApk -Path "$out/AAPhone.apk" -Development:$Development
if ((Get-FileHash -LiteralPath "$out/AAPhone.apk").Hash -ne
    (Get-FileHash -LiteralPath "$root/src-tauri/resources/aaphone.apk").Hash) {
    throw 'Packaged Android app differs from the desktop resource.'
}
. "$PSScriptRoot/plugin-files.ps1"

$version = (Get-Content -LiteralPath "$root/package.json" -Raw | ConvertFrom-Json).version
$bundled = @('AAPhone.exe', 'AAPhone.apk', 'THIRD-PARTY.txt')
$files = $bundled + @(
    "AAPhone_${version}_x64-setup.exe"
    'AAPhone-windows-x64.zip'
    'aaphone-plugin.zip'
    'aaphone-dots.zip'
)
$checksums = @(Get-Content -LiteralPath "$out/SHA256SUMS" -Encoding ascii)
if ($checksums.Count -ne $files.Count) { throw 'Unexpected SHA256SUMS entry count.' }
foreach ($name in $files) {
    $file = Get-Item -LiteralPath "$out/$name"
    if (!$file.Length) { throw "Empty artifact: $name" }
    $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($checksums -cnotcontains "$hash  $name") { throw "SHA-256 mismatch: $name" }
}

function Assert-ReleaseArchive {
    param([string]$Archive, [string]$Base, [string[]]$Expected)
    $zip = [IO.Compression.ZipFile]::OpenRead("$out/$Archive")
    try {
        if ($zip.Entries.Count -ne $Expected.Count) { throw "Unexpected entry count in $Archive" }
        foreach ($name in $Expected) {
            $entry = $zip.GetEntry($name)
            if (!$entry -or !$entry.Length) { throw "Missing or empty entry in ${Archive}: $name" }
            $source = if ($bundled -ccontains $name) { "$out/$name" } else { "$Base/$name" }
            $stream = $entry.Open()
            try {
                $hash = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash
            } finally {
                $stream.Dispose()
            }
            if ($hash -ne (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash) {
                throw "Content mismatch in ${Archive}: $name"
            }
        }
        Write-Host "Verified $Archive ($($Expected.Count) files)"
    } finally {
        $zip.Dispose()
    }
}

$portable = $bundled + $portableDocs + @(
    'scripts/install-plugin.ps1'
    'scripts/plugin-files.ps1'
    'scripts/plugin-files.json'
    'scripts/check-phone.mjs'
    'scripts/companion-labels.mjs'
    'scripts/check-codex.mjs'
    '.agents/plugins/marketplace.json'
) + @($localPluginFiles | ForEach-Object { "plugins/aaphone/$_" })
Assert-ReleaseArchive 'aaphone-plugin.zip' "$root/plugins/aaphone" $localPluginFiles
Assert-ReleaseArchive 'aaphone-dots.zip' "$root/plugins/aaphone-dots" $dotsPluginFiles
Assert-ReleaseArchive 'AAPhone-windows-x64.zip' $root $portable

# Keep local reports, old installers and any other out/ files out of the upload.
if ($StagingDirectory) {
    $stage = New-Item -ItemType Directory -Path $StagingDirectory
    foreach ($name in $files + 'SHA256SUMS') {
        Copy-Item -LiteralPath "$out/$name" -Destination $stage.FullName
    }
}
Write-Host "Verified AAPhone $version and all $($files.Count) SHA-256 checksums."
