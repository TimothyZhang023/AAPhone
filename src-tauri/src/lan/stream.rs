use super::{Service, access::Grant};
use aaphone_core::mirror::{StreamInput, Video};
use axum::extract::ws::{Message, WebSocket};
use futures_util::{SinkExt, StreamExt};
use std::{sync::Arc, time::Duration};
use tokio::time::{sleep, timeout};

pub(super) async fn session(
    mut socket: WebSocket,
    app: Arc<Service>,
    grant: Grant,
    jpeg: bool,
    size: u16,
) {
    // A browser has its own scrcpy session, so a paused/minimized Tauri preview
    // cannot interrupt it. Each session is always pinned to the shared serial.
    let session = if jpeg {
        Video::compatible(&app.host.adb, &app.serial, size).await
    } else {
        Video::open(&app.host.adb, &app.serial, size).await
    };
    let Ok((mut video, mut control)) = session else {
        let _ = socket.send(Message::Text("fallback".into())).await;
        return;
    };
    let (mut output, mut input) = socket.split();
    // Keep the packet read alive while handling input. Cancelling read_exact midway
    // through a packet header would desynchronize the whole H.264 stream.
    let frames = async {
        let mut converter = if jpeg {
            let Ok(c) = super::compat::Converter::new() else {
                return;
            };
            Some(c)
        } else {
            None
        };
        while let Ok(packet) = video.next_packet().await {
            let packet = if let Some(c) = converter.take() {
                let Ok((next, image)) = c.packet(packet).await else {
                    // A codec incompatibility won't improve on reconnect.
                    let _ = output.send(Message::Text("fallback".into())).await;
                    break;
                };
                converter = Some(next);
                let Some(bytes) = image else {
                    continue;
                };
                bytes
            } else {
                packet
            };
            if !matches!(
                timeout(
                    Duration::from_secs(5),
                    output.send(Message::Binary(packet.into()))
                )
                .await,
                Ok(Ok(()))
            ) {
                break;
            }
        }
    };
    let gestures = async {
        while let Ok(Some(Ok(message))) = timeout(Duration::from_secs(55), input.next()).await {
            match message {
                Message::Text(data) if data.as_str() == "keepalive" => continue,
                Message::Text(data) => {
                    let Ok(event) = serde_json::from_str::<StreamInput>(data.as_str()) else {
                        break;
                    };
                    if event.requires_selection() {
                        let Ok(selection) = app.host.db.settings() else {
                            break;
                        };
                        if selection
                            .selected
                            .as_deref()
                            .is_some_and(|s| s != app.serial)
                        {
                            break;
                        }
                    }
                    if control.input(event).await.is_err() {
                        break;
                    }
                }
                Message::Ping(_) | Message::Pong(_) => continue,
                _ => break,
            }
        }
    };
    let watch_target = async {
        loop {
            sleep(Duration::from_secs(2)).await;
            if app.target().await.is_err() {
                break;
            }
        }
    };
    tokio::select! {
        biased;
        _=app.shutdown.cancelled()=>{},
        _=grant.ended()=>{},
        _=watch_target=>{},
        _=frames=>{},
        _=gestures=>{},
    }
}
