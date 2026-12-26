//! Opt-in streaming check. No screen data or device identifiers are saved.
use aaphone_core::{
    adb::{Adb, resolve},
    mirror::{Video, VideoCodec, VideoOptions},
};
use anyhow::Result;
use std::time::Duration;

#[tokio::test]
#[ignore = "requires an explicitly selected physical phone with H.264 support"]
async fn scrcpy_stream() -> Result<()> {
    check_stream(VideoCodec::H264, 0).await
}

#[tokio::test]
#[ignore = "requires an explicitly selected physical phone with an H.265 encoder"]
async fn scrcpy_hevc() -> Result<()> {
    check_stream(VideoCodec::H265, 8).await
}

async fn check_stream(codec: VideoCodec, mbps: u16) -> Result<()> {
    let requested = std::env::var("AAPHONE_PHONE_SERIAL")?;
    anyhow::ensure!(!requested.trim().is_empty(), "Select a phone first.");
    let adb = Adb::discover();
    let serial = resolve(&adb.devices().await?, Some(&requested))?;
    let config = VideoOptions {
        size: 0,
        fps: 60,
        codec,
        mbps,
    }
    .resolve(false)?;
    let (mut video, _control) = Video::with_config(&adb, &serial, config).await?;
    let mut flags = 0;
    tokio::time::timeout(Duration::from_secs(15), async {
        for _ in 0..40 {
            let record = video.next_packet().await?;
            eprintln!("scrcpy flag={:02x} bytes={}", record[0], record.len());
            if codec == VideoCodec::H265 && record[0] & 0x40 != 0 {
                let types = record[12..]
                    .windows(4)
                    .filter(|w| w[..3] == [0, 0, 1])
                    .map(|w| (w[3] >> 1) & 63)
                    .collect::<Vec<_>>();
                for nal in [32, 33, 34] {
                    assert!(types.contains(&nal), "Missing HEVC parameter set {nal}");
                }
            }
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
