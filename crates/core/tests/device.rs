//! Opt-in streaming check. No screen data or device identifiers are saved.
use aaphone_core::{
    adb::{Adb, resolve},
    mirror::Video,
};
use anyhow::Result;
use std::time::Duration;

#[tokio::test]
#[ignore = "requires an explicitly selected physical phone with H.264 support"]
async fn scrcpy_stream() -> Result<()> {
    let requested = std::env::var("AAPHONE_PHONE_SERIAL")?;
    anyhow::ensure!(!requested.trim().is_empty(), "请指定目标手机");
    let adb = Adb::discover();
    let serial = resolve(&adb.devices().await?, Some(&requested))?;
    let (mut video, _control) = Video::open(&adb, &serial, 0, 60).await?;
    let mut flags = 0;
    tokio::time::timeout(Duration::from_secs(15), async {
        for _ in 0..40 {
            let record = video.next_packet().await?;
            eprintln!("scrcpy flag={:02x} bytes={}", record[0], record.len());
            flags |= record[0] & 0xe0;
            if flags == 0xe0 {
                break;
            }
        }
        Ok::<(), anyhow::Error>(())
    })
    .await??;
    assert_eq!(flags, 0xe0, "need session, config and keyframe");
    let info = adb.info(&serial).await?;
    assert_eq!(
        aaphone_core::android::png_size(&adb.screenshot(&serial).await?)?,
        (info.width, info.height),
        "screen coordinates must refer to the main display while mirroring"
    );
    Ok(())
}
