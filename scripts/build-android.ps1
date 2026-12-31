[CmdletBinding()]
param(
    [switch]$Check,
    [ValidateSet('Auto','Development','Release','PrepareRelease')][string]$Signing = 'Auto'
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/env.ps1"
. "$PSScriptRoot/android-signing.ps1"
$wrapper = "$root/android/gradle/wrapper"
# Pin the entire configuration, including the distribution URL and SHA-256.
if ((Get-FileHash -LiteralPath "$wrapper/gradle-wrapper.jar" -Algorithm SHA256).Hash -ne
    'ad16bca46cb71bb5887c546860d93992aeee35c1fdaf4a242b0a612375d937e0' -or
    (Get-FileHash -LiteralPath "$wrapper/gradle-wrapper.properties" -Algorithm SHA256).Hash -ne
    '44562a92f293b5e810a4953ea8fd4e39eb0ef8ee6c86122bbe0be58b917f9a0c') {
    throw 'Check the Gradle 8.14.9 Wrapper and distribution against the official Gradle checksums.'
}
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
