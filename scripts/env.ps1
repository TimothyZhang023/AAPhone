# Optional local toolchains take precedence without editing the user's PATH.
$root = Split-Path $PSScriptRoot -Parent
if (!$env:GRADLE_USER_HOME -and (Test-Path "$root/.tools/gradle-home")) {
    $env:GRADLE_USER_HOME = "$root/.tools/gradle-home"
}
if (Test-Path "$root/.tools/cargo/bin/cargo.exe") {
    $env:CARGO_HOME = "$root/.tools/cargo"
    $env:RUSTUP_HOME = "$root/.tools/rustup"
    $env:Path = "$env:CARGO_HOME/bin;$env:Path"
}
if (Test-Path "$root/.tools/android-sdk/platform-tools/adb.exe") {
    $env:ANDROID_HOME = "$root/.tools/android-sdk"
} elseif (!$env:ANDROID_HOME) {
    $env:ANDROID_HOME = $env:ANDROID_SDK_ROOT
    if (!$env:ANDROID_HOME) { $env:ANDROID_HOME = "$env:LOCALAPPDATA/Android/Sdk" }
}
if (!$env:JAVA_HOME) {
    $java = Get-Command javac.exe -ErrorAction SilentlyContinue
    if ($java) { $env:JAVA_HOME = Split-Path (Split-Path $java.Source -Parent) -Parent }
    elseif (Test-Path "$HOME/.jdks") {
        $env:JAVA_HOME = (Get-ChildItem "$HOME/.jdks" -Directory | Where-Object { Test-Path (Join-Path $_.FullName 'bin/javac.exe') } | Sort-Object Name -Descending | Select-Object -First 1).FullName
    }
}
if ($env:JAVA_HOME) { $env:Path = "$env:JAVA_HOME/bin;$env:Path" }
$env:Path = "$env:ANDROID_HOME/platform-tools;$env:Path"
# Keep the Windows USB backend local to this process tree. Honor an explicit override.
if ($env:OS -eq "Windows_NT" -and !$env:ADB_LIBUSB) { $env:ADB_LIBUSB = "1" }
$env:PYTHONUTF8 = "1"
