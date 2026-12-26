[CmdletBinding()]
param(
    [switch]$Check,
    [ValidateSet('Auto','Development','Release','PrepareRelease')][string]$Signing = 'Auto'
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/env.ps1"
. "$PSScriptRoot/android-signing.ps1"
if (!(Test-Path "$env:JAVA_HOME/bin/javac.exe")) { throw "Install JDK 17 or 21 and set JAVA_HOME." }
if (!(Test-Path "$env:ANDROID_HOME/platforms/android-36/android.jar")) {
    throw 'Install Android SDK Platform 36 and Build Tools 36.0.0, then set ANDROID_HOME.'
}
if ($Signing -eq 'Auto') {
    $Signing = if (Test-Path -LiteralPath (Get-AndroidSigningHome)) { 'Release' } else { 'Development' }
}
$development = $Signing -eq 'Development'
$task = if ($development) { ':app:assembleLocal' } else { ':app:assembleRelease' }
$tasks = @($task)
if ($Check) {
    $tasks += @(':app:testDebugUnitTest', ':app:lintDebug')
    if (!$development) { $tasks += ':app:assembleLocal' }
}
& "$root/android/gradlew.bat" -p "$root/android" @tasks --console=plain
if ($LASTEXITCODE -ne 0) { throw 'Android build failed.' }

# A development build must never use the pinned release key.
$source = "$root/android/app/build/outputs/apk/local/app-local.apk"
if ($Check -or $development) { Assert-AndroidApk -Path $source -Development }
if ($Signing -eq 'PrepareRelease') { return }
if ($development) {
    New-Item -ItemType Directory -Force -Path "$root/src-tauri/resources" | Out-Null
    Copy-Item -LiteralPath $source -Destination "$root/src-tauri/resources/aaphone.apk" -Force
} else {
    & "$PSScriptRoot/sign-android.ps1"
}
Write-Host "APK  $root/src-tauri/resources/aaphone.apk"
