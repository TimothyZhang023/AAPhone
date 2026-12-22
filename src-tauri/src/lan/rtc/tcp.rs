//! Passive ICE-TCP on the HTTPS port. A route exists only while the
//! authenticated WebSocket is negotiating. No HTTP request can enter it.
use anyhow::{Context, Result, ensure};
use axum::body::Bytes;
use futures_util::StreamExt;
use std::{
    collections::{HashMap, hash_map::Entry},
    io::IoSlice,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
};
use str0m::ice::StunMessage;
use tokio::{
    io::{AsyncWrite, AsyncWriteExt},
    net::TcpStream,
    sync::mpsc,
};
use tokio_util::codec::{FramedRead, LengthDelimitedCodec};

const MAX_PACKET: usize = 8192;
const BATCH: usize = 8;
type Datagram = ([u8; 2], Vec<u8>);

// The TCP source port differs from that of the signalling connection.
// Match the local address, the client's IP and the ephemeral ICE username.
// str0m additionally authenticates the first binding before accepting the pipe.
#[derive(Clone, Hash, Eq, PartialEq)]
struct Key {
    local: SocketAddr,
    peer: IpAddr,
    ufrag: String,
}

type Routes = HashMap<Key, mpsc::Sender<Incoming>>;

#[derive(Default, Clone)]
pub(in crate::lan) struct Hub(Arc<Mutex<Routes>>);

pub(super) struct Registration {
    hub: Hub,
    key: Key,
    pub rx: mpsc::Receiver<Incoming>,
}

impl Drop for Registration {
    fn drop(&mut self) {
        if let Ok(mut routes) = self.hub.0.lock() {
            routes.remove(&self.key);
        }
    }
}

pub(super) struct Incoming {
    pub channel: Channel,
    pub first: Bytes,
}

pub(super) struct Channel {
    pub peer: SocketAddr,
    socket: FramedRead<TcpStream, LengthDelimitedCodec>,
    pending: Vec<Datagram>,
}

impl Channel {
    // RFC 4571. The codec keeps a partially received length or payload
    // through select! cancellation. Empty frames carry no media.
    fn new(stream: TcpStream, peer: SocketAddr) -> Self {
        let codec = LengthDelimitedCodec::builder()
            .length_field_type::<u16>()
            .max_frame_length(MAX_PACKET)
            .new_codec();
        Self {
            peer,
            socket: FramedRead::new(stream, codec),
            pending: Vec::with_capacity(BATCH),
        }
    }

    pub async fn read(&mut self) -> Option<Bytes> {
        loop {
            let packet = self.socket.next().await?.ok()?;
            if !packet.is_empty() {
                return Some(packet.freeze());
            }
        }
    }

    pub async fn send(&mut self, packet: Vec<u8>) -> Result<()> {
        ensure!(packet.len() <= MAX_PACKET, "oversized ICE packet");
        self.pending
            .push(((packet.len() as u16).to_be_bytes(), packet));
        if self.pending.len() == BATCH {
            self.flush().await?;
        }
        Ok(())
    }

    pub async fn flush(&mut self) -> Result<()> {
        if !self.pending.is_empty() {
            write_batch(self.socket.get_mut(), &self.pending).await?;
            self.pending.clear();
        }
        Ok(())
    }
}

// Keep ownership of str0m's encrypted packets and gather their RFC 4571
// lengths and bodies in one write. Never wait for a batch to fill: the
// caller flushes before waiting for the next network event or video frame.
async fn write_batch(socket: &mut (impl AsyncWrite + Unpin), packets: &[Datagram]) -> Result<()> {
    let mut slices = [IoSlice::new(&[]); BATCH * 2];
    for (i, (length, body)) in packets.iter().enumerate() {
        slices[2 * i] = IoSlice::new(length);
        slices[2 * i + 1] = IoSlice::new(body);
    }
    let mut remaining = &mut slices[..packets.len() * 2];
    while !remaining.is_empty() {
        let n = socket.write_vectored(remaining).await?;
        ensure!(n > 0, "ICE socket closed");
        IoSlice::advance_slices(&mut remaining, n);
    }
    Ok(())
}

impl Hub {
    pub(super) fn register(
        &self,
        local: SocketAddr,
        peer: IpAddr,
        ufrag: String,
    ) -> Result<Registration> {
        let key = Key { local, peer, ufrag };
        let (tx, rx) = mpsc::channel(2);
        let mut routes = self.0.lock().ok().context("ICE routes closed")?;
        let Entry::Vacant(slot) = routes.entry(key.clone()) else {
            anyhow::bail!("duplicate ICE registration");
        };
        slot.insert(tx);
        Ok(Registration {
            hub: self.clone(),
            key,
            rx,
        })
    }

    // Called after the existing subnet check and under the TLS handshake
    // deadline. A TLS ClientHello goes to rustls with all bytes intact.
    pub(in crate::lan) async fn https(&self, stream: TcpStream) -> Option<TcpStream> {
        let local = stream.local_addr().ok()?;
        let peer = stream.peer_addr().ok()?;
        if !self
            .0
            .lock()
            .ok()?
            .keys()
            .any(|k| k.local == local && k.peer == peer.ip())
        {
            return Some(stream);
        }
        let mut prefix = [0u8];
        if stream.peek(&mut prefix).await.ok()? == 0 {
            return None;
        }
        if prefix[0] > 8 {
            return Some(stream);
        }
        let mut channel = Channel::new(stream, peer);
        let first = channel.read().await?;
        let key = binding_key(local, peer.ip(), &first).ok()?;
        let tx = self.0.lock().ok()?.get(&key)?.clone();
        let _ = tx.try_send(Incoming { channel, first });
        None
    }
}

fn binding_key(local: SocketAddr, peer: IpAddr, packet: &[u8]) -> Result<Key> {
    ensure!(
        (20..=2048).contains(&packet.len()),
        "invalid ICE check size"
    );
    let stun = StunMessage::parse(packet)?;
    ensure!(stun.is_binding_request(), "expected an ICE binding request");
    let (ufrag, _) = stun.split_username().context("missing ICE username")?;
    Ok(Key {
        local,
        peer,
        ufrag: ufrag.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use str0m::ice::TransId;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    async fn connect(listener: &TcpListener) -> (TcpStream, TcpStream) {
        let client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (server, _) = listener.accept().await.unwrap();
        (client, server)
    }

    #[tokio::test]
    async fn tls_is_untouched_and_only_the_registered_session_receives_a_check() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let local = listener.local_addr().unwrap();
        let hub = Hub::default();
        let mut one = hub.register(local, local.ip(), "one".into()).unwrap();
        let mut two = hub.register(local, local.ip(), "two".into()).unwrap();
        assert!(hub.register(local, local.ip(), "one".into()).is_err());

        let (mut client, server) = connect(&listener).await;
        client.write_all(&[22, 3, 1, 0, 0]).await.unwrap();
        let mut tls = hub.https(server).await.unwrap();
        let mut hello = [0; 5];
        tls.read_exact(&mut hello).await.unwrap();
        assert_eq!(hello, [22, 3, 1, 0, 0]);

        let mac = str0m::crypto::from_feature_flags().sha1_hmac_provider;
        let mut buf = [0; 512];
        let len = StunMessage::binding_request("two:browser", TransId::new(), true, 42, 100, true)
            .to_bytes(Some(b"fixture"), &mut buf, |key, parts| {
                mac.sha1_hmac(key, parts)
            })
            .unwrap();
        let (mut client, server) = connect(&listener).await;
        client.write_u16(len as u16).await.unwrap();
        client.write_all(&buf[..len]).await.unwrap();
        assert!(hub.https(server).await.is_none());
        assert!(one.rx.try_recv().is_err());
        assert_eq!(two.rx.try_recv().unwrap().first.as_ref(), &buf[..len]);

        drop(one);
        drop(two);
        assert!(hub.0.lock().unwrap().is_empty());
        let (_client, server) = connect(&listener).await;
        // Without an authenticated negotiation no read or peek is needed.
        assert!(hub.https(server).await.is_some());
    }

    #[tokio::test]
    async fn short_writes_across_prefixes_and_packet_bodies() {
        let (mut tx, mut rx) = tokio::io::duplex(3);
        let packets = [
            ([0, 2], vec![8, 9]),
            ([0, 0], vec![]),
            ([0, 4], vec![1, 2, 3, 4]),
        ];
        let read = async {
            let mut bytes = [0; 12];
            rx.read_exact(&mut bytes).await.unwrap();
            assert_eq!(bytes, [0, 2, 8, 9, 0, 0, 0, 4, 1, 2, 3, 4]);
        };
        let (result, ()) = tokio::join!(write_batch(&mut tx, &packets), read);
        result.unwrap();
    }

    #[tokio::test]
    async fn tcp_bursts_flush_bounded_and_preserve_packet_order() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (mut client, server) = connect(&listener).await;
        let mut channel = Channel::new(server, client.local_addr().unwrap());
        assert!(channel.send(vec![0; MAX_PACKET + 1]).await.is_err());
        for n in 1..=BATCH * 2 + 1 {
            channel.send(vec![n as u8; n]).await.unwrap();
            assert_eq!(channel.pending.len(), n % BATCH);
        }
        channel.flush().await.unwrap();
        for n in 1..=BATCH * 2 + 1 {
            assert_eq!(client.read_u16().await.unwrap() as usize, n);
            let mut packet = vec![0; n];
            client.read_exact(&mut packet).await.unwrap();
            assert_eq!(packet, vec![n as u8; n]);
        }
    }

    #[tokio::test]
    async fn framed_tcp_handles_empty_messages_split_reads_and_invalid_lengths() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (mut client, server) = connect(&listener).await;
        let mut channel = Channel::new(server, client.local_addr().unwrap());
        client.write_all(&[0, 0, 0, 3, 1]).await.unwrap();
        // A pending read may be cancelled by a timer or an outgoing frame.
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(10), channel.read())
                .await
                .is_err()
        );
        client.write_all(&[2, 3, 0, 1, 4, 0x20, 1]).await.unwrap();
        assert_eq!(channel.read().await.unwrap().as_ref(), &[1, 2, 3]);
        assert_eq!(channel.read().await.unwrap().as_ref(), &[4]);
        assert!(channel.read().await.is_none());
    }
}
