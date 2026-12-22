//! Choose the destination after parsing the scrcpy header, before reading frame bytes.
use super::payload_size;
use anyhow::{Context, Result, ensure};
use std::sync::Arc;
use tokio::{
    io::{AsyncRead, AsyncReadExt, ReadBuf},
    net::TcpStream,
};

#[must_use = "consume the payload before reading the next header"]
pub struct VideoRecord<'a, R = TcpStream> {
    stream: &'a mut R,
    header: [u8; 12],
    len: usize,
}

impl<'a, R: AsyncRead + Unpin> VideoRecord<'a, R> {
    pub(super) async fn read(stream: &'a mut R) -> Result<Self> {
        let mut header = [0; 12];
        stream.read_exact(&mut header).await.context("投屏已断开")?;
        let len = payload_size(&header)?;
        Ok(Self {
            stream,
            header,
            len,
        })
    }

    pub fn media(&self) -> bool {
        self.header[0] & 0xc0 == 0
    }

    pub async fn wire(self) -> Result<Vec<u8>> {
        read_wire(self.stream, self.header, self.len).await
    }

    /// Read straight into str0m's shared Annex B sample, reserving parameter
    /// sets at the front only on keyframes. Preserve the original header
    /// separately so another viewer can still receive the exact wire record.
    pub async fn sample(self, config: &[u8]) -> Result<([u8; 12], Arc<[u8]>)> {
        ensure!(self.media(), "预期视频数据包");
        let prefix = if self.header[0] & 0x20 != 0 {
            config
        } else {
            &[]
        };
        ensure!(prefix.len() <= super::MAX_PACKET, "无效的视频参数");
        let mut data = Arc::<[u8]>::new_uninit_slice(prefix.len() + self.len);
        let mut buffer = ReadBuf::uninit(Arc::get_mut(&mut data).unwrap());
        buffer.put_slice(prefix);
        while buffer.remaining() != 0 {
            ensure!(self.stream.read_buf(&mut buffer).await? > 0, "视频帧不完整");
        }
        // SAFETY: put_slice initialized the prefix and read_buf advanced
        // through every remaining byte. EOF, error and cancellation all drop
        // the MaybeUninit allocation before reaching this conversion.
        Ok((self.header, unsafe { data.assume_init() }))
    }
}

pub(super) async fn read_wire<R: AsyncRead + Unpin>(
    stream: &mut R,
    header: [u8; 12],
    len: usize,
) -> Result<Vec<u8>> {
    let mut data = Vec::with_capacity(header.len() + len);
    data.extend_from_slice(&header);
    // Bound even an over-allocated Vec to this record. No pre-zeroing or
    // intermediate full-frame buffer, even with fragmented ADB reads.
    let mut limited = stream.take(len as u64);
    while limited.limit() != 0 {
        ensure!(limited.read_buf(&mut data).await? > 0, "媒体帧不完整");
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn fragmented_key_delta_and_session_preserve_boundaries() -> Result<()> {
        use tokio::io::AsyncWriteExt;
        let (mut sender, mut receiver) = tokio::io::duplex(3);
        let key = [0x20, 0, 0, 0, 0, 0, 0, 7, 0, 0, 0, 3, 1, 2, 3];
        let delta = [0, 0, 0, 0, 0, 0, 0, 8, 0, 0, 0, 2, 4, 5];
        let session = [0x80, 0, 0, 0, 0, 0, 1, 1, 0, 0, 2, 2];
        let writer = tokio::spawn(async move {
            for data in [&key[..], &delta, &session, &key, &delta] {
                sender.write_all(data).await.unwrap();
            }
        });
        let (header, bytes) = VideoRecord::read(&mut receiver)
            .await?
            .sample(&[6, 7])
            .await?;
        assert_eq!(header, key[..12]);
        assert_eq!(&*bytes, &[6, 7, 1, 2, 3]);
        let (_, bytes) = VideoRecord::read(&mut receiver)
            .await?
            .sample(&[6, 7])
            .await?;
        assert_eq!(&*bytes, &[4, 5]);
        for expected in [&session[..], &key, &delta] {
            assert_eq!(
                VideoRecord::read(&mut receiver).await?.wire().await?,
                expected
            );
        }
        writer.await?;
        Ok(())
    }

    #[tokio::test]
    async fn incomplete_samples_never_escape() -> Result<()> {
        for end in 12..15 {
            let packet = [0x20, 0, 0, 0, 0, 0, 0, 7, 0, 0, 0, 3, 1, 2, 3];
            let mut src = &packet[..end];
            assert!(
                VideoRecord::read(&mut src)
                    .await?
                    .sample(&[9])
                    .await
                    .is_err()
            );
            let mut src = &packet[..end];
            assert!(VideoRecord::read(&mut src).await?.wire().await.is_err());
        }
        Ok(())
    }
}
