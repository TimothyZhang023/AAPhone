# Build and install only the published plugin files. Never walk a user's data directory.
$files = Get-Content -LiteralPath "$PSScriptRoot/plugin-files.json" -Raw -Encoding utf8 | ConvertFrom-Json
$localPluginFiles = @($files.local | ForEach-Object {
    if ($_ -eq 'bin/aaphone-mcp') { "$_.exe" } else { $_ }
})
$dotsPluginFiles = @($files.dots)
$portableDocs = @($files.portableDocs)
