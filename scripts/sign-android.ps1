# Sign only the unsigned release output. Gradle never receives the release credentials.
[CmdletBinding()]
param([switch]$FromCI)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/env.ps1"
. "$PSScriptRoot/android-signing.ps1"
$source = "$root/android/app/build/outputs/apk/release/app-release-unsigned.apk"
if (!(Test-Path -LiteralPath $source -PathType Leaf)) { throw 'Build the unsigned Android release first.' }
$folder = Join-Path $root 'src-tauri/resources'
$null = New-Item -Path $folder -ItemType Directory -Force
$pending = Join-Path $folder "signed-$([Guid]::NewGuid().ToString('N')).apk"
$temporaryKey = $null
try {
    if ($FromCI) {
        if ($env:GITHUB_ACTIONS -cne 'true' -or $env:GITHUB_REPOSITORY -cne 'TimothyZhang023/AAPhone' -or
            $env:GITHUB_REF -cne 'refs/heads/main' -or
            $env:GITHUB_EVENT_NAME -notin @('push','workflow_dispatch') -or !$env:RUNNER_TEMP) {
            throw 'CI release signing requires a trusted main run.'
        }
        $encoded = $env:AAPHONE_ANDROID_KEYSTORE_BASE64
        $storePassword = $env:AAPHONE_ANDROID_STORE_PASSWORD
        $keyPassword = $env:AAPHONE_ANDROID_KEY_PASSWORD
        $env:AAPHONE_ANDROID_KEYSTORE_BASE64 = $null
        $env:AAPHONE_ANDROID_STORE_PASSWORD = $null
        $env:AAPHONE_ANDROID_KEY_PASSWORD = $null
        if (!$encoded -or !$storePassword -or !$keyPassword) {
            throw 'Missing android-release signing secrets. No development key will be used.'
        }
        $temporaryKey = Join-Path $env:RUNNER_TEMP "aaphone-$([Guid]::NewGuid().ToString('N')).p12"
        [IO.File]::WriteAllBytes($temporaryKey, [Convert]::FromBase64String($encoded))
        $encoded = $null
        $keystore = $temporaryKey
    } else {
        $keystore = Join-Path (Get-AndroidSigningHome) 'release.p12'
        if ($env:GITHUB_ACTIONS -or !(Test-Path -LiteralPath $keystore -PathType Leaf)) {
            throw 'Missing local release key. Restore the signing profile or explicitly request -Signing Development.'
        }
        $storePassword = Read-AndroidProtectedValue 'store'
        $keyPassword = Read-AndroidProtectedValue 'key'
    }
    if ($storePassword -cnotmatch '^[0-9A-F]{64}$' -or $keyPassword -cnotmatch '^[0-9A-F]{64}$' -or
        $storePassword -ceq $keyPassword) { throw 'Invalid or identical signing passwords.' }
    $arguments = @(
        '-jar', "$env:ANDROID_HOME/build-tools/36.0.0/lib/apksigner.jar", 'sign',
        '--ks', $keystore, '--ks-type', 'PKCS12', '--ks-key-alias', 'aaphone-release',
        '--ks-pass', 'stdin', '--key-pass', 'stdin', '--v4-signing-enabled', 'false',
        '--out', $pending, $source
    )
    Invoke-WithPrivateInput "$env:JAVA_HOME/bin/java.exe" $arguments @($storePassword, $keyPassword) 'APK signing'
    Assert-AndroidApk -Path $pending
    [IO.File]::Move($pending, "$folder/aaphone.apk", $true)
} finally {
    if ($temporaryKey -and (Test-Path -LiteralPath $temporaryKey)) { Remove-Item -LiteralPath $temporaryKey }
    if (Test-Path -LiteralPath $pending) { Remove-Item -LiteralPath $pending }
}
