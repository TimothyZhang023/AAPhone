//! A browser without VideoDecoder still gets the live scrcpy controls. Convert
//! H.264 to JPEG locally and once per explicitly requested compatibility stream.
use aaphone_core::mirror::Video;
use anyhow::{Result, ensure};
use jpeg_encoder::{Encoder, ImageBuffer, JpegColorType};
use openh264::{
    decoder::{DecodedYUV, Decoder},
    formats::YUVSource,
};
use tokio::sync::mpsc;

// Even under sustained decoder pressure, compress at least one in every
// 32 consecutive packets. Normally the three-packet queue drains first.
const MAX_JPEG_SKIPS: usize = 31;

pub(crate) struct Converter {
    decoder: Decoder,
    config: Vec<u8>,
}

impl Converter {
    pub fn new() -> Result<Self> {
        Ok(Self {
            decoder: Decoder::new()?,
            config: Vec::new(),
        })
    }
    pub async fn stream(
        self,
        mut video: Video,
        emit: impl FnMut(Vec<u8>) -> Result<()>,
    ) -> Result<()> {
        // Read whole packets even while the blocking worker is compressing
        // a JPEG. Never cancel a partially read scrcpy record to skip ahead.
        let (tx, rx) = mpsc::channel(3);
        let read = async move {
            while tx.send(video.next_packet().await?).await.is_ok() {}
            Ok(())
        };
        tokio::select! {
            result = read => result,
            result = self.images(rx, emit) => result,
        }
    }

    async fn images(
        mut self,
        mut packets: mpsc::Receiver<Vec<u8>>,
        mut emit: impl FnMut(Vec<u8>) -> Result<()>,
    ) -> Result<()> {
        let mut skipped = 0;
        while let Some(packet) = packets.recv().await {
            // Decode every dependency, but avoid the expensive JPEG pass
            // when a newer packet is already available. A busy decoder
            // must still make progress and a lone final frame always wins.
            let render = packets.is_empty() || skipped >= MAX_JPEG_SKIPS;
            let (next, image) = self.packet(packet, render).await?;
            self = next;
            if let Some(jpeg) = image {
                emit(jpeg)?;
                skipped = 0;
            } else if !render {
                skipped += 1;
            }
        }
        Ok(())
    }

    async fn packet(self, packet: Vec<u8>, render: bool) -> Result<(Self, Option<Vec<u8>>)> {
        tokio::task::spawn_blocking(move || {
            let mut converter = self;
            let image = converter.convert(&packet, render)?;
            Ok((converter, image))
        })
        .await?
    }
    fn convert(&mut self, packet: &[u8], render: bool) -> Result<Option<Vec<u8>>> {
        ensure!(packet.len() >= 12, "Invalid scrcpy packet");
        if packet[0] & 0x80 != 0 {
            self.config.clear();
            self.decoder = Decoder::new()?;
            return Ok(None);
        }
        if packet[0] & 0x40 != 0 {
            self.config = packet[12..].to_vec();
            return Ok(None);
        }
        let combined;
        let payload = if !self.config.is_empty() && packet[0] & 0x20 != 0 {
            combined = [self.config.as_slice(), &packet[12..]].concat();
            combined.as_slice()
        } else {
            &packet[12..]
        };
        let Some(frame) = self.decoder.decode(payload)? else {
            return Ok(None);
        };
        let (width, height) = frame.dimensions();
        ensure!(
            (1..=8192).contains(&width)
                && (1..=8192).contains(&height)
                && width * height <= 12_000_000,
            "Unexpected video size"
        );
        if !render {
            return Ok(None);
        }
        let mut bytes = Vec::with_capacity(64 * 1024);
        // Preserve small type in full-size screens. Keep scaled streams lighter
        // for clients that explicitly chose a lower-bandwidth profile.
        let quality = if width.max(height) > 1600 { 89 } else { 82 };
        Encoder::new(&mut bytes, quality).encode_image(Planar(frame))?;
        Ok(Some(bytes))
    }
}

// Both sides use YCbCr. Expand the 4:2:0 chroma planes without an RGB round trip.
struct Planar<'a>(DecodedYUV<'a>);
impl ImageBuffer for Planar<'_> {
    fn get_jpeg_color_type(&self) -> JpegColorType {
        JpegColorType::Ycbcr
    }
    fn width(&self) -> u16 {
        self.0.dimensions().0 as u16
    }
    fn height(&self) -> u16 {
        self.0.dimensions().1 as u16
    }
    fn fill_buffers(&self, row: u16, buf: &mut [Vec<u8>; 4]) {
        let w = usize::from(self.width());
        let y = usize::from(row);
        let (ys, us, vs) = self.0.strides();
        buf[0].extend_from_slice(&self.0.y()[y * ys..y * ys + w]);
        for (index, plane, stride) in [(1, self.0.u(), us), (2, self.0.v(), vs)] {
            let offset = (y / 2) * stride;
            let data = &plane[offset..offset + w.div_ceil(2)];
            buf[index].extend(data.iter().flat_map(|c| [*c, *c]).take(w));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use openh264::{encoder::Encoder as Avc, formats::YUVBuffer};

    #[tokio::test]
    async fn jpeg_backlog_decodes_dependencies_and_always_emits_the_last_update() -> Result<()> {
        let mut encoder = Avc::new()?;
        let mut reference = Converter::new()?;
        let (tx, rx) = mpsc::channel(35);
        let mut expected = Vec::new();
        for i in 0..35 {
            let mut pixels = vec![128; 64 * 64 * 3 / 2];
            pixels[..64 * 64].fill(30 + i * 5);
            let frame = YUVBuffer::from_vec(pixels, 64, 64);
            let mut packet = vec![0; 12];
            packet.extend(encoder.encode(&frame)?.to_vec());
            let image = reference
                .convert(&packet, true)?
                .expect("encoded test picture");
            if matches!(i, 31 | 34) {
                expected.push(image);
            }
            tx.send(packet).await.unwrap();
        }
        drop(tx);
        let mut rendered = Vec::new();
        Converter::new()?
            .images(rx, |image| {
                rendered.push(image);
                Ok(())
            })
            .await?;
        assert_eq!(rendered.len(), 2);
        assert!(rendered == expected);
        Ok(())
    }
}
