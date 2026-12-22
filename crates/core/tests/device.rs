//! Explicit, opt-in integration checks against a disposable Android emulator.
use aaphone_core::{
    Host,
    adb::Adb,
    store::{Query, Store},
};
use anyhow::{Result, ensure};
use std::{process::Command, time::Duration};
use tokio::time::sleep;

fn emulator() -> (Adb, String) {
    let serial =
        std::env::var("AAPHONE_TEST_SERIAL").expect("Set AAPHONE_TEST_SERIAL to an emulator");
    assert!(serial.starts_with("emulator-"));
    (Adb::discover(), serial)
}

#[tokio::test]
#[ignore = "needs an Android emulator with an H.264 encoder"]
async fn scrcpy_stream() -> Result<()> {
    use aaphone_core::mirror::Video;
    let (adb, serial) = emulator();
    let (mut video, _control) = Video::open(&adb, &serial, 1080).await?;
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

#[tokio::test]
#[ignore = "needs an emulator with the companion installed and notification access enabled"]
async fn notification_round_trip() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (adb, serial) = emulator();
    let host = Host {
        adb,
        db: Store::open(dir.path())?,
    };
    let mut settings = host.db.settings()?;
    settings.selected = Some(serial.clone());
    host.db.save_settings(&settings)?;
    let task = host.start_monitor();
    let other = host.start_monitor();
    for _ in 0..50 {
        if host.db.link()?.state == "live" {
            break;
        }
        sleep(Duration::from_millis(250)).await;
    }
    let link = host.db.link()?;
    ensure!(link.state == "live", "link: {link:?}");
    let token = format!("AAPhone-{}", aaphone_core::store::now());
    let notify = |tag: &str, text: &str| -> Result<()> {
        let status = Command::new(host.adb.path())
            .args([
                "-s",
                &serial,
                "shell",
                &format!("cmd notification post -t '{token}' {tag} '{text}'"),
            ])
            .status()?;
        ensure!(status.success());
        Ok(())
    };
    notify("aaphone-rust", "中文消息 · 连接成功")?;
    for _ in 0..40 {
        let page = host.db.query(&Query {
            keyword: Some(token.clone()),
            ..Default::default()
        })?;
        if page.items.len() == 1 {
            break;
        }
        sleep(Duration::from_millis(200)).await;
    }
    let page = host.db.query(&Query {
        keyword: Some(token.clone()),
        ..Default::default()
    })?;
    ensure!(
        page.items.len() == 1,
        "notification was not delivered exactly once"
    );
    assert_eq!(page.items[0].body, "中文消息 · 连接成功");
    notify("aaphone-rust-secret", "验证码 889965")?;
    let query = Query {
        after_id: Some(page.next_cursor),
        package: Some("com.android.shell".into()),
        ..Default::default()
    };
    for _ in 0..40 {
        if !host.db.query(&query)?.items.is_empty() {
            break;
        }
        sleep(Duration::from_millis(200)).await;
    }
    let page = host.db.query(&query)?;
    ensure!(
        page.items
            .iter()
            .any(|event| event.redacted && event.body.is_empty()),
        "missing redaction"
    );
    for event in page.items {
        assert!(!format!("{event:?}").contains("889965"));
    }
    task.abort();
    other.abort();
    Ok(())
}

#[tokio::test]
#[ignore = "opens the companion's app filter on a disposable Android emulator"]
async fn control_and_unicode() -> Result<()> {
    use aaphone_core::android::{Action, Key, png_size};
    use aaphone_core::mirror::{Touch, TouchAction, Video};
    let (adb, serial) = emulator();
    adb.act(&serial, Action::Key { key: Key::Home }).await?;
    adb.act(
        &serial,
        Action::Launch {
            package: "dev.aaphone.bridge".into(),
        },
    )
    .await?;
    sleep(Duration::from_millis(400)).await;
    let info = adb.info(&serial).await?;
    assert_eq!(info.foreground.as_deref(), Some("dev.aaphone.bridge"));
    assert_eq!(
        png_size(&adb.screenshot(&serial).await?)?,
        (info.width, info.height)
    );
    let nodes = adb.nodes(&serial).await?;
    let [x, y] = nodes
        .iter()
        .find(|n| n.text == "选择来源应用")
        .expect("filter control")
        .center;
    let (mut video, mut control) = Video::open(&adb, &serial, 1080).await?;
    let header = video.next_packet().await?;
    let width = u32::from_be_bytes(header[4..8].try_into()?);
    let height = u32::from_be_bytes(header[8..12].try_into()?);
    for action in [TouchAction::Down, TouchAction::Up] {
        control
            .touch(Touch {
                action,
                x: (x * width / info.width) as u16,
                y: (y * height / info.height) as u16,
                width: width as u16,
                height: height as u16,
            })
            .await?;
        sleep(Duration::from_millis(100)).await;
    }
    sleep(Duration::from_millis(350)).await;
    let dialog = adb.nodes(&serial).await?;
    let [x, y] = dialog
        .iter()
        .find(|n| n.class == "android.widget.EditText")
        .expect("paired touch should open dialog")
        .center;
    adb.act(&serial, Action::Tap { x, y }).await?;
    sleep(Duration::from_millis(350)).await;
    adb.act(
        &serial,
        Action::Text {
            text: "AA test".into(),
            paste: false,
        },
    )
    .await?;
    adb.act(
        &serial,
        Action::Text {
            text: "中文测试".into(),
            paste: true,
        },
    )
    .await?;
    sleep(Duration::from_millis(350)).await;
    let edited = adb.nodes(&serial).await?;
    ensure!(
        edited.iter().any(|n| n.text.contains("AA test中文测试")),
        "Unicode not pasted: {edited:?}"
    );
    adb.tap_node(&serial, "取消").await?;
    Ok(())
}
