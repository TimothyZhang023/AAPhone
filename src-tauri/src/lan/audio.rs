//! A separate authenticated socket keeps device sound independent of video
//! transport, bitrate changes and encoder restarts. Only one window owns
//! the device output. No media is persisted or exposed through MCP.
use super::{Service, access::Grant};
use aaphone_core::mirror::{Audio, AudioCodec};
use axum::extract::ws::{Message, WebSocket};
use futures_util::{SinkExt, StreamExt};
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::watch,
    time::{Instant, sleep, timeout},
};

const IDLE: Duration = Duration::from_secs(5);
const MAX_BACKLOG: Duration = Duration::from_millis(320);

pub(super) async fn session(
    mut socket: WebSocket,
    app: Arc<Service>,
    grant: Grant,
    codec: AudioCodec,
) {
    let Ok(_permit) = app.pool.audio.try_lock() else {
        let _ = socket.send(Message::Text("busy".into())).await;
        return;
    };
    let (mut output, mut input) = socket.split();
    let (played, progress) = watch::channel(None);
    let incoming = async {
        // Only the running player acknowledges delivered samples. A frozen
        // page may continue to answer transport pings without playing.
        while let Ok(Some(Ok(message))) = timeout(IDLE + Duration::from_secs(3), input.next()).await
        {
            match message {
                Message::Text(s) if s == "playing" => {
                    played.send_replace(Some(Instant::now()));
                }
                Message::Pong(_) | Message::Ping(_) => {}
                _ => break,
            }
        }
    };
    let forward = async {
        let Ok(Ok(mut sound)) = timeout(
            Duration::from_secs(7),
            Audio::open(&app.host.adb, &app.serial, codec),
        )
        .await
        else {
            let _ = output.send(Message::Text("unavailable".into())).await;
            return;
        };
        // Slow hardware can take time to produce its first sample. Start
        // the acknowledgement deadline only once it has something to play.
        let mut started = None;
        while let Ok(Ok(packet)) = timeout(IDLE, sound.next_packet()).await {
            let elapsed = progress
                .borrow()
                .or(started)
                .map_or(Duration::ZERO, |t: Instant| t.elapsed());
            if elapsed >= IDLE {
                break;
            }
            // Keep draining ADB during a network stall. Old sound is worse
            // than a gap. Codec headers must still reach the decoder.
            if packet[0] & 0x40 == 0 {
                if elapsed >= MAX_BACKLOG {
                    continue;
                }
                started.get_or_insert_with(Instant::now);
            }
            let send = output.send(Message::Binary(packet.into()));
            if !matches!(timeout(Duration::from_secs(1), send).await, Ok(Ok(()))) {
                break;
            }
        }
    };
    tokio::select! {
        biased;
        _ = app.shutdown.cancelled() => {},
        _ = grant.ended() => {},
        _ = incoming => {},
        _ = async {
            loop {
                sleep(Duration::from_secs(2)).await;
                if app.target().await.is_err() { break; }
            }
        } => {},
        _ = forward => {},
    }
}
