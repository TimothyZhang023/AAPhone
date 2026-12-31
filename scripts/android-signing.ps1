# Shared by the Windows build, the release signer and the provisioning tool.
function Get-AndroidReleaseFingerprint {
    $pin = [IO.File]::ReadAllText("$PSScriptRoot/../android/release-cert.sha256").Trim()
    if ($pin -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid Android release certificate fingerprint.' }
    return $pin
}

function Get-AndroidSigningHome {
    return Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'AAPhoneSigning/Android'
}

function Read-AndroidProtectedValue([string]$Name) {
    if (!$IsWindows -or $env:GITHUB_ACTIONS) { throw 'Local signing requires the owning Windows user.' }
    $path = Join-Path (Get-AndroidSigningHome) "$Name.dpapi"
    $value = ConvertTo-SecureString -String ([IO.File]::ReadAllText($path).Trim())
    return [Net.NetworkCredential]::new('', $value).Password
}

# Use a pipe, never argv, a text password file, or the Gradle environment.
function Invoke-WithPrivateInput {
    param([string]$Program, [string[]]$Arguments, [string[]]$Lines, [string]$Operation)
    $start = [Diagnostics.ProcessStartInfo]::new($Program)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardInputEncoding = [Text.UTF8Encoding]::new($false)
    foreach ($item in $Arguments) { $start.ArgumentList.Add($item) }
    foreach ($name in @('GH_DEBUG','JAVA_TOOL_OPTIONS','JDK_JAVA_OPTIONS','_JAVA_OPTIONS')) {
        $null = $start.Environment.Remove($name)
    }
    $proc = [Diagnostics.Process]::Start($start)
    try {
        $stdout = $proc.StandardOutput.ReadToEndAsync()
        $stderr = $proc.StandardError.ReadToEndAsync()
        try {
            $proc.StandardInput.Write([string]::Join([Environment]::NewLine, $Lines))
        } finally { $proc.StandardInput.Close() }
        if (!$proc.WaitForExit(120000)) {
            $proc.Kill()
            throw "$Operation timed out."
        }
        $null = $stdout.GetAwaiter().GetResult()
        $null = $stderr.GetAwaiter().GetResult()
        if ($proc.ExitCode) {
            throw "$Operation failed ($($proc.ExitCode)). Check the input, credentials and destination."
        }
    } finally {
        $proc.Dispose()
    }
}

function Assert-AndroidApk {
    param([Parameter(Mandatory)][string]$Path, [switch]$Development)
    $tools = Join-Path $env:ANDROID_HOME 'build-tools/36.0.0'
    $apk = (Get-Item -LiteralPath $Path -ErrorAction Stop).FullName
    $report = & "$env:JAVA_HOME/bin/java.exe" '-Duser.language=en' '-Duser.country=US' -jar "$tools/lib/apksigner.jar" verify --verbose --print-certs $apk
    if ($LASTEXITCODE -ne 0 -or $report -notcontains 'Number of signers: 1' -or
        $report -notcontains 'Verified using v2 scheme (APK Signature Scheme v2): true') {
        throw 'Expected a valid v2 APK signature from one signer.'
    }
    $line = @($report | Where-Object { $_ -match '^Signer #1 certificate SHA-256 digest: ' })
    if ($line.Count -ne 1 -or $line[0] -notmatch '^Signer #1 certificate SHA-256 digest: ([0-9a-f]{64})$') {
        throw 'Missing or ambiguous Android signing certificate.'
    }
    $digest = $Matches[1].ToLowerInvariant()
    $release = $digest -ceq (Get-AndroidReleaseFingerprint)
    if (!$Development -and !$release) { throw 'APK certificate does not match android/release-cert.sha256.' }
    if ($Development -and $release) { throw 'Development builds must use a separate development key.' }

    $gradle = Get-Content -LiteralPath "$PSScriptRoot/../android/app/build.gradle" -Raw
    $code = [regex]::Match($gradle, 'versionCode\s*=\s*(\d+)').Groups[1].Value
    $version = (Get-Content -LiteralPath "$PSScriptRoot/../package.json" -Raw | ConvertFrom-Json).version
    $details = & "$tools/aapt2.exe" dump badging $apk
    $expected = "package: name='dev.aaphone.bridge' versionCode='$code' versionName='$version'"
    if ($LASTEXITCODE -ne 0 -or !$code -or !$version -or !$details[0].StartsWith($expected) -or
        ($details -match '^application-debuggable')) {
        throw 'Unexpected Android package, version or debug flag.'
    }
    $archive = [IO.Compression.ZipFile]::OpenRead($apk)
    try {
        foreach ($file in 'LICENSE', 'NOTICE') {
            $entry = $archive.GetEntry("assets/$file")
            if (!$entry) { throw "Missing Android asset $file." }
            $stream = $entry.Open()
            try {
                $hash = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash
            } finally { $stream.Dispose() }
            if ($hash -ne (Get-FileHash -LiteralPath "$PSScriptRoot/../$file" -Algorithm SHA256).Hash) {
                throw "Android asset $file does not match the source."
            }
        }
    } finally { $archive.Dispose() }
    $role = if ($Development) { 'development' } else { 'release' }
    Write-Host "Verified Android $version ($code), $role certificate SHA-256 $digest"
}
