use super::{Service, access::Grant};
use aaphone_core::mirror::StreamInput;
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
    fps: u16,
) {
    let session = app
        .pool
        .subscribe(&app.host.adb, &app.serial, size, fps, jpeg)
        .await;
    let Ok((mut video, control)) = session else {
        let _ = socket.send(Message::Text("unavailable".into())).await;
        return;
    };
    let (mut output, mut input) = socket.split();
    let frames = async {
        while let Ok(packet) = video.next_packet().await {
            if !matches!(
                timeout(Duration::from_secs(5), output.send(Message::Binary(packet))).await,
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
