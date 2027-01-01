use std::{env, fs, path::PathBuf};

// Use the portable package allowlist. Never bundle a developer's plugin directory.
fn embed_plugin() {
    println!("cargo:rerun-if-env-changed=AAPHONE_BUNDLED_MCP");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let table = out.join("plugin.rs");
    let Some(binary) = env::var_os("AAPHONE_BUNDLED_MCP") else {
        assert!(
            env::var_os("CARGO_FEATURE_CUSTOM_PROTOCOL").is_none(),
            "Use scripts/build.ps1 or scripts/build-unix.sh to bundle the local plugin"
        );
        fs::write(table, "&[]").unwrap();
        return;
    };
    let windows = env::var("CARGO_CFG_TARGET_OS").unwrap() == "windows";
    let list = "../scripts/plugin-files.json";
    println!("cargo:rerun-if-changed={list}");
    let files: serde_json::Value = serde_json::from_slice(&fs::read(list).unwrap()).unwrap();
    let mut code = String::from("&[\n");
    for file in files["local"].as_array().unwrap() {
        let mut name = file.as_str().unwrap();
        let mut path = if name == "bin/aaphone-mcp" {
            if windows {
                name = "bin/aaphone-mcp.exe";
            }
            PathBuf::from(&binary)
        } else {
            PathBuf::from("../plugins/aaphone").join(name)
        };
        println!("cargo:rerun-if-changed={}", path.display());
        if !windows && matches!(name, "mcp.json" | ".mcp.json") {
            let config = fs::read_to_string(&path)
                .unwrap()
                .replace("./bin/aaphone-mcp.exe", "./bin/aaphone-mcp");
            path = out.join(name);
            fs::write(&path, config).unwrap();
        }
        code.push_str(&format!(
            "({name:?}, include_bytes!({:?}) as &[u8]),\n",
            path.canonicalize().unwrap()
        ));
    }
    code.push(']');
    fs::write(table, code).unwrap();
}

fn main() {
    embed_plugin();
    let apk = "resources/aaphone.apk";
    println!("cargo:rerun-if-changed={apk}");
    if !std::path::Path::new(apk).is_file() {
        panic!(
            "Bundled APK missing. From the repository root run pwsh -File scripts/build-android.ps1"
        );
    }
    tauri_build::build()
}
