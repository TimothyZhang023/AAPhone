[CmdletBinding()]
param([switch]$Check)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/env.ps1"
if (!(Test-Path "$env:JAVA_HOME/bin/javac.exe")) { throw "Install JDK 17 or 21 and set JAVA_HOME." }
if (!(Test-Path "$env:ANDROID_HOME/platforms/android-36/android.jar")) {
    throw 'Install Android SDK Platform 36 and Build Tools 36.0.0, then set ANDROID_HOME.'
}
$tasks = @(':app:assembleLocal')
if ($Check) { $tasks += @(':app:testDebugUnitTest', ':app:lintDebug') }
& "$root/android/gradlew.bat" -p "$root/android" @tasks --console=plain
if ($LASTEXITCODE -ne 0) { throw "Android build failed." }
$source = "$root/android/app/build/outputs/apk/local/app-local.apk"
& "$env:JAVA_HOME/bin/java.exe" -jar "$env:ANDROID_HOME/build-tools/36.0.0/lib/apksigner.jar" verify --verbose $source
if ($LASTEXITCODE -ne 0) { throw "The Android package signature could not be verified." }
New-Item -ItemType Directory -Force -Path "$root/src-tauri/resources" | Out-Null
Copy-Item -LiteralPath $source -Destination "$root/src-tauri/resources/aaphone.apk" -Force
Write-Host "APK  $root/src-tauri/resources/aaphone.apk"
