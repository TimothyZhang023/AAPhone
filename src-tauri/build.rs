fn main() {
    let apk = "resources/aaphone.apk";
    println!("cargo:rerun-if-changed={apk}");
    if !std::path::Path::new(apk).is_file() {
        panic!(
            "Bundled APK missing. From the repository root run pwsh -File scripts/build-android.ps1"
        );
    }
    tauri_build::build()
}
