$ErrorActionPreference = 'Stop'
if (!(Test-Path "$env:ANDROID_HOME/platforms/android-36/android.jar") -or
    !(Test-Path "$env:ANDROID_HOME/build-tools/36.0.0/lib/apksigner.jar")) {
    & "$env:ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager.bat" 'platforms;android-36' 'build-tools;36.0.0'
    if ($LASTEXITCODE) { throw 'Android SDK installation failed' }
}
