//! Share the physical panel across viewers, independently of video encoders.
use super::{Channels, Key, keyboard::key_packet};
use crate::Host;
use anyhow::{Result, ensure};
use std::{
    collections::HashMap,
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::{io::AsyncWriteExt, net::TcpStream, process::Child, sync::Mutex, time::timeout};

#[derive(Clone, Default)]
pub struct Displays(Arc<Mutex<HashMap<String, Weak<DisplayOff>>>>);

/// Dropping the last handle closes scrcpy's control socket. Its Android
/// cleanup helper restores the panel even on an unexpected ADB disconnect.
pub struct DisplayOff(Mutex<Option<(TcpStream, Child)>>);

fn blank_packet(asleep: bool) -> Vec<u8> {
    // scrcpy 5.0.1 TYPE_SET_DISPLAY_POWER + false. Wake through this
    // controller so scrcpy keeps the panel off after Android wakes up.
    let mut bytes = vec![10, 0];
    if asleep {
        bytes.extend(key_packet(Key::Wake));
    }
    bytes
}

impl Displays {
    pub async fn blank(&self, host: &Host, serial: &str) -> Result<Arc<DisplayOff>> {
        let mut sessions = self.0.lock().await;
        sessions.retain(|_, session| session.strong_count() > 0);
        if let Some(session) = sessions.get(serial).and_then(Weak::upgrade) {
            let mut state = session.0.lock().await;
            if let Some((_, child)) = state.as_mut()
                && child.try_wait()?.is_none()
            {
                drop(state);
                return Ok(session);
            }
        }
        let (_, mut socket, child) = Channels::Display.connect(&host.adb, serial).await?;
        let asleep = host.adb.screen_asleep(serial).await?;
        ensure!(
            host.target(None).await? == serial,
            "The selected phone changed."
        );
        timeout(
            Duration::from_secs(2),
            socket.write_all(&blank_packet(asleep)),
        )
        .await??;
        let session = Arc::new(DisplayOff(Mutex::new(Some((socket, child)))));
        sessions.insert(serial.to_owned(), Arc::downgrade(&session));
        Ok(session)
    }

    /// An explicit Wake must also undo a panel-only blank on an awake phone.
    pub async fn restore(&self, serial: &str) {
        if let Some(session) = self.0.lock().await.remove(serial).and_then(|w| w.upgrade()) {
            session.0.lock().await.take();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn panel_off_never_sends_sleep_or_a_power_toggle() {
        assert_eq!(blank_packet(false), [10, 0]);
        let wake = blank_packet(true);
        assert_eq!(&wake[..2], &[10, 0]);
        assert_eq!(&wake[2..], &key_packet(Key::Wake));
        assert_eq!(&wake[4..8], &224u32.to_be_bytes());
        assert_eq!(
            Channels::Display.arguments(),
            "audio=false video=false control=true"
        );
    }
}
