//! Bounded IPv4 STUN discovery on the actual media socket. The destination set
//! is fixed, no credentials or application data leave the authenticated session.
use anyhow::{Result, bail};
use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    time::Duration,
};
use tokio::{
    net::{UdpSocket, lookup_host},
    time::timeout,
};
use uuid::Uuid;

const COOKIE: u32 = 0x2112a442;
const SERVERS: [(&str, u16); 4] = [
    ("stun.chat.bilibili.com", 3478),
    ("stun.douyucdn.cn", 18000),
    ("stun.hitv.com", 3478),
    ("stun.miwifi.com", 3478),
];

// Exclude LAN, localhost, link-local, CGNAT, documentation, benchmarking,
// multicast and reserved destinations. No TURN or private ICE probe targets.
pub(super) fn public_address(addr: SocketAddr) -> bool {
    let IpAddr::V4(ip) = addr.ip() else {
        return false;
    };
    let [a, b, c, _] = ip.octets();
    addr.port() != 0
        && !ip.is_private()
        && !ip.is_loopback()
        && !ip.is_link_local()
        && a != 0
        && a < 224
        && !(a == 100 && (64..=127).contains(&b))
        && !(a == 192 && b == 0 && (c == 0 || c == 2))
        && !(a == 192 && b == 88 && c == 99)
        && !(a == 198 && (b == 18 || b == 19 || (b == 51 && c == 100)))
        && !(a == 203 && b == 0 && c == 113)
}

fn request(tx: &[u8; 12]) -> [u8; 20] {
    let mut out = [0; 20];
    out[..2].copy_from_slice(&1_u16.to_be_bytes());
    out[4..8].copy_from_slice(&COOKIE.to_be_bytes());
    out[8..].copy_from_slice(tx);
    out
}

fn mapped(data: &[u8], tx: &[u8; 12]) -> Option<SocketAddr> {
    if data.len() < 20
        || data[..2] != [1, 1]
        || data[4..8] != COOKIE.to_be_bytes()
        || data[8..20] != tx[..]
    {
        return None;
    }
    let length = usize::from(u16::from_be_bytes([data[2], data[3]]));
    let end = 20 + length;
    if length % 4 != 0 || end > data.len() {
        return None;
    }
    let mut pos = 20;
    while pos + 4 <= end {
        let kind = u16::from_be_bytes([data[pos], data[pos + 1]]);
        let len = usize::from(u16::from_be_bytes([data[pos + 2], data[pos + 3]]));
        pos += 4;
        if pos + len > end {
            return None;
        }
        let v = &data[pos..pos + len];
        if kind == 0x20 && len == 8 && v[0] == 0 && v[1] == 1 {
            let port = u16::from_be_bytes([v[2], v[3]]) ^ ((COOKIE >> 16) as u16);
            let ip = Ipv4Addr::from(u32::from_be_bytes(v[4..8].try_into().ok()?) ^ COOKIE);
            let address = SocketAddr::new(ip.into(), port);
            return public_address(address).then_some(address);
        }
        pos += (len + 3) & !3;
    }
    None
}

pub(super) async fn discover(socket: &UdpSocket) -> Result<SocketAddr> {
    for (host, port) in SERVERS {
        let attempt = async {
            let server = lookup_host((host, port))
                .await
                .ok()?
                .find(|addr| public_address(*addr))?;
            let random = Uuid::new_v4();
            let tx: [u8; 12] = random.as_bytes()[..12].try_into().ok()?;
            socket.send_to(&request(&tx), server).await.ok()?;
            let mut reply = [0_u8; 1024];
            loop {
                let (n, sender) = socket.recv_from(&mut reply).await.ok()?;
                if sender == server
                    && let Some(address) = mapped(&reply[..n], &tx)
                {
                    return Some(address);
                }
            }
        };
        if let Ok(Some(address)) = timeout(Duration::from_millis(900), attempt).await {
            return Ok(address);
        }
    }
    bail!("domestic STUN servers did not return a public IPv4 UDP mapping")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn verifies_transaction_and_xor_address() {
        let tx = [4; 12];
        let address: SocketAddr = "8.8.8.8:40000".parse().unwrap();
        let mut response = request(&tx).to_vec();
        response[..2].copy_from_slice(&0x0101_u16.to_be_bytes());
        response[2..4].copy_from_slice(&12_u16.to_be_bytes());
        response.extend([0, 0x20, 0, 8, 0, 1]);
        response.extend((40000_u16 ^ ((COOKIE >> 16) as u16)).to_be_bytes());
        response.extend((u32::from(Ipv4Addr::new(8, 8, 8, 8)) ^ COOKIE).to_be_bytes());
        assert_eq!(mapped(&response, &tx), Some(address));
        assert_eq!(mapped(&response, &[5; 12]), None);
        assert_eq!(mapped(&response[..31], &tx), None);
        for ip in [
            "127.0.0.1:9",
            "192.168.77.1:9",
            "10.0.0.1:9",
            "169.254.1.1:9",
            "100.64.1.1:9",
            "198.18.0.1:9",
            "224.0.0.1:9",
            "[::1]:9",
        ] {
            assert!(!public_address(ip.parse().unwrap()));
        }
    }
}
