//! Read a complete scrcpy packet while preserving its original header.
use super::payload_size;
use anyhow::{Context, Result, ensure};
use tokio::io::{AsyncRead, AsyncReadExt};

pub(super) async fn read_video(stream: &mut (impl AsyncRead + Unpin)) -> Result<Vec<u8>> {
    let mut header = [0; 12];
    stream
        .read_exact(&mut header)
        .await
        .context("Mirroring disconnected.")?;
    read_wire(stream, header, payload_size(&header)?).await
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
        ensure!(
            limited.read_buf(&mut data).await? > 0,
            "Incomplete media frame."
        );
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
        for expected in [&key[..], &delta, &session, &key, &delta] {
            assert_eq!(read_video(&mut receiver).await?, expected);
        }
        writer.await?;
        Ok(())
    }

    #[tokio::test]
    async fn truncated_headers_and_payloads_never_escape() -> Result<()> {
        for end in 0..15 {
            let packet = [0x20, 0, 0, 0, 0, 0, 0, 7, 0, 0, 0, 3, 1, 2, 3];
            let mut src = &packet[..end];
            assert!(read_video(&mut src).await.is_err());
        }
        Ok(())
    }
}
