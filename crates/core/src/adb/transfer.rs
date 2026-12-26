use super::Adb;
use anyhow::{Context, Result, ensure};
use std::{ffi::OsStr, path::Path};
use uuid::Uuid;

pub fn is_apk(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("apk"))
}

fn file_name(path: &Path) -> Result<&str> {
    let name = path
        .file_name()
        .and_then(OsStr::to_str)
        .context("Invalid file name.")?;
    ensure!(
        !name.contains(['/', '\\']) && !name.chars().any(char::is_control),
        "The file name contains unsupported characters."
    );
    Ok(name)
}

// The remote shell receives only this fixed script. Read the generated
// staging path and the original basename as data, including quotes and $.
const FINISH: &str = r#"IFS= read -r tmp && IFS= read -r name || exit 1
dir=/sdcard/Download
stem=${name%.*}
ext=${name#"$stem"}
if [ -z "$stem" ]; then stem=$name; ext=; fi
dest=$name
i=0
while [ -e "$dir/$dest" ] || [ -L "$dir/$dest" ]; do
    i=$((i+1))
    [ "$i" -le 9999 ] || exit 1
    dest="$stem ($i)$ext"
done
mv -n "$tmp" "$dir/$dest" && [ ! -e "$tmp" ] && printf '%s' "$dest""#;

impl Adb {
    /// A native desktop drop supplies the local path. Never open the installed app.
    pub async fn transfer_file(&self, serial: &str, source: &Path) -> Result<String> {
        let name = file_name(source)?;
        ensure!(source.is_absolute(), "Select a local file.");
        let metadata = tokio::fs::symlink_metadata(source)
            .await
            .context("Could not read the file.")?;
        ensure!(
            metadata.is_file(),
            "Drop regular files only. Folders and links are unsupported."
        );
        // Allow slow wireless transfers as well as time for the Android install prompt.
        let seconds = 180 + (metadata.len() / (256 * 1024)).min(7200);
        if is_apk(source) {
            self.install_apk(serial, source, seconds).await?;
            return Ok(name.to_owned());
        }
        ensure!(name.len() <= 255, "Shorten the file name and try again.");
        self.shell(serial, &["mkdir", "-p", "/sdcard/Download"])
            .await?;
        let tmp = format!("/sdcard/Download/.aaphone-{}.part", Uuid::new_v4().simple());
        let result = async {
            self.run(
                Some(serial),
                &[OsStr::new("push"), source.as_os_str(), OsStr::new(&tmp)],
                seconds,
                None,
            )
            .await?;
            let bytes = self
                .run(
                    Some(serial),
                    &["shell", "-T", FINISH],
                    20,
                    Some(&format!("{tmp}\n{name}\n")),
                )
                .await
                .context("Could not save the file to Downloads on the phone.")?;
            let saved = String::from_utf8(bytes)?;
            ensure!(
                !saved.is_empty() && saved.len() <= 255 && !saved.contains('/'),
                "The phone did not confirm the transfer."
            );
            Ok(saved)
        }
        .await;
        if result.is_err() {
            let _ = self.shell(serial, &["rm", "-f", &tmp]).await;
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_final_apk_extension_installs() {
        for name in ["demo.apk", "app.v2.ApK", "测试 (1).APK"] {
            assert!(is_apk(Path::new(name)));
        }
        for name in [
            "app.apk.zip",
            "folder.apk/image.jpg",
            "app.apks",
            ".apk",
            "note",
        ] {
            assert!(!is_apk(Path::new(name)));
        }
    }

    #[test]
    fn only_one_basename_is_sent_on_stdin() {
        let name = "测试 d'$ & (1).txt";
        assert_eq!(file_name(&Path::new("folder").join(name)).unwrap(), name);
        for invalid in ["", "..", "line\nname", "bad\rname", "bad\0name"] {
            assert!(file_name(Path::new(invalid)).is_err());
        }
    }
}
