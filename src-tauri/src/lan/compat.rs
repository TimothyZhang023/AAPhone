//! A browser without VideoDecoder still gets the live scrcpy controls. Convert
//! H.264 to JPEG locally and once per explicitly requested compatibility stream.
use anyhow::{Result, ensure};
use jpeg_encoder::{Encoder, ImageBuffer, JpegColorType};
use openh264::{
    decoder::{DecodedYUV, Decoder},
    formats::YUVSource,
};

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
    pub async fn packet(self, packet: Vec<u8>) -> Result<(Self, Option<Vec<u8>>)> {
        tokio::task::spawn_blocking(move || {
            let mut converter = self;
            let image = converter.convert(&packet)?;
            Ok((converter, image))
        })
        .await?
    }
    fn convert(&mut self, packet: &[u8]) -> Result<Option<Vec<u8>>> {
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
