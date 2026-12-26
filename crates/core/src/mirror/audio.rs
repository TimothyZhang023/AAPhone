//! Device playback only. No microphone, clipboard, or input channel.
use super::{Adb, Channels, packet};
use anyhow::{Result, ensure};
use serde::Deserialize;
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    net::TcpStream,
    process::Child,
};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AudioCodec {
    Opus,
    Aac,
    Raw,
}

impl AudioCodec {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Opus => "opus",
            Self::Aac => "aac",
            Self::Raw => "raw",
        }
    }

    pub(super) fn verify(self, id: u32) -> Result<()> {
        let expected = u32::from_be_bytes(match self {
            Self::Opus => *b"opus",
            Self::Aac => *b"\0aac",
            Self::Raw => *b"\0raw",
        });
        // scrcpy emits 0 when capture is unavailable and 1 on a config error.
        ensure!(id == expected, "Could not start audio on the phone.");
        Ok(())
    }
}

pub struct Audio {
    socket: TcpStream,
    _child: Child,
    codec: AudioCodec,
}

impl Audio {
    pub async fn open(adb: &Adb, serial: &str, codec: AudioCodec) -> Result<Self> {
        let (_, socket, child) = Channels::Output(codec).connect(adb, serial).await?;
        Ok(Self {
            socket,
            _child: child,
            codec,
        })
    }

    pub async fn next_packet(&mut self) -> Result<Vec<u8>> {
        read_packet(&mut self.socket, self.codec).await
    }
}

async fn read_packet(stream: &mut (impl AsyncRead + Unpin), codec: AudioCodec) -> Result<Vec<u8>> {
    let mut header = [0; 12];
    stream.read_exact(&mut header).await?;
    let len = u32::from_be_bytes(header[8..].try_into().unwrap()) as usize;
    // No video session records. Raw is always 48 kHz stereo signed PCM16LE.
    ensure!(
        header[0] & 0x80 == 0 && (1..=8192).contains(&len),
        "Invalid audio packet."
    );
    if codec == AudioCodec::Raw {
        ensure!(
            len.is_multiple_of(4) && header[0] & 0x40 == 0,
            "Invalid PCM audio packet."
        );
    }
    packet::read_wire(stream, header, len).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_only_known_codecs_and_no_device_inputs() {
        for (codec, id) in [
            (AudioCodec::Opus, *b"opus"),
            (AudioCodec::Aac, *b"\0aac"),
            (AudioCodec::Raw, *b"\0raw"),
        ] {
            let args = Channels::Output(codec).arguments();
            assert!(args.contains(
                "audio=true video=false control=false audio_source=output audio_dup=false"
            ));
            assert!(args.contains(&format!("audio_codec={}", codec.name())));
            assert!(codec.verify(u32::from_be_bytes(id)).is_ok());
            for bad in [0, 1, 0x68323634] {
                assert!(codec.verify(bad).is_err());
            }
        }
        assert!(Channels::Mirror(None).arguments().contains("audio=false"));
    }

    #[tokio::test]
    async fn keep_audio_timing_and_reject_truncation_before_delivery() {
        let conf = [64, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 1, 2];
        let pcm = [0, 0, 0, 0, 0, 0, 6, 7, 0, 0, 0, 4, 1, 2, 3, 4];
        let mut stream = &pcm[..];
        assert_eq!(
            read_packet(&mut stream, AudioCodec::Raw).await.unwrap(),
            pcm
        );
        assert_eq!(
            read_packet(&mut &conf[..], AudioCodec::Aac).await.unwrap(),
            conf
        );
        assert!(read_packet(&mut &conf[..], AudioCodec::Raw).await.is_err());
        assert!(
            read_packet(&mut &pcm[..15], AudioCodec::Opus)
                .await
                .is_err()
        );
        for (flag, len) in [(0, 0u32), (0, 8193), (128, 4), (0, u32::MAX)] {
            let mut bytes = pcm;
            bytes[0] = flag;
            bytes[8..12].copy_from_slice(&len.to_be_bytes());
            assert!(
                read_packet(&mut &bytes[..], AudioCodec::Opus)
                    .await
                    .is_err()
            );
        }
    }
}
