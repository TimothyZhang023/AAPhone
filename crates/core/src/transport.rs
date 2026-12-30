//! Device services over the existing local ADB server. A socket lives exactly as long as its
//! caller, even for a cancelled startup. No host port or persistent ADB forward is created.
use anyhow::{Context, Result, bail, ensure};
use std::{
    env,
    net::{IpAddr, SocketAddr},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};

fn server_address(
    spec: Option<&str>,
    host: Option<&str>,
    port: Option<&str>,
) -> Result<SocketAddr> {
    let (host, port) = match spec.filter(|s| !s.is_empty()) {
        Some(raw) => {
            let tcp = raw
                .strip_prefix("tcp:")
                .context("AAPhone requires a local TCP ADB server.")?;
            tcp.rsplit_once(':').unwrap_or(("127.0.0.1", tcp))
        }
        None => (host.unwrap_or("127.0.0.1"), port.unwrap_or("5037")),
    };
    let ip: IpAddr = match host {
        "" | "localhost" => std::net::Ipv4Addr::LOCALHOST.into(),
        s => s
            .trim_start_matches('[')
            .trim_end_matches(']')
            .parse()
            .context("The ADB server requires a loopback address.")?,
    };
    let port: u16 = port.parse().context("Invalid ADB server port.")?;
    ensure!(
        ip.is_loopback() && port != 0,
        "Only local ADB servers are supported."
    );
    Ok(SocketAddr::new(ip, port))
}

// The ADB client protocol uses 4 ASCII hex length bytes followed by the request.
// Exact reads leave the first byte of the phone protocol intact.
async fn request(stream: &mut (impl AsyncRead + AsyncWrite + Unpin), service: &str) -> Result<()> {
    ensure!(
        !service.is_empty() && service.len() <= 4096 && !service.contains('\0'),
        "Invalid ADB server options."
    );
    let command = format!("{:04x}{service}", service.len());
    stream.write_all(command.as_bytes()).await?;
    let mut status = [0u8; 4];
    stream.read_exact(&mut status).await?;
    match &status {
        b"OKAY" => Ok(()),
        b"FAIL" => {
            let mut len = [0u8; 4];
            stream.read_exact(&mut len).await?;
            let len = usize::from_str_radix(std::str::from_utf8(&len)?, 16)?;
            ensure!(len <= 4096, "ADB error message is too long.");
            let mut reason = vec![0; len];
            stream.read_exact(&mut reason).await?;
            bail!(
                "Could not connect to the ADB server · {}",
                String::from_utf8_lossy(&reason)
            )
        }
        _ => bail!("Invalid ADB server response."),
    }
}

pub(crate) fn address(port: Option<u16>) -> Result<SocketAddr> {
    if let Some(port) = port {
        ensure!(port >= 1024, "Invalid ADB server port.");
        return Ok(SocketAddr::from(([127, 0, 0, 1], port)));
    }
    server_address(
        env::var("ADB_SERVER_SOCKET").ok().as_deref(),
        env::var("ANDROID_ADB_SERVER_ADDRESS").ok().as_deref(),
        env::var("ANDROID_ADB_SERVER_PORT").ok().as_deref(),
    )
}

async fn server(port: Option<u16>) -> Result<TcpStream> {
    let stream = TcpStream::connect(address(port)?)
        .await
        .context("The local ADB server is unavailable.")?;
    stream.set_nodelay(true)?;
    Ok(stream)
}

async fn list(stream: &mut (impl AsyncRead + AsyncWrite + Unpin)) -> Result<Vec<u8>> {
    request(stream, "host:devices-l").await?;
    let mut header = [0; 4];
    stream.read_exact(&mut header).await?;
    let len = usize::from_str_radix(std::str::from_utf8(&header)?, 16)?;
    let mut bytes = vec![0; len];
    stream.read_exact(&mut bytes).await?;
    Ok(bytes)
}

// Ask the running daemon for a fresh list. Never cache device selection
// between commands; use the CLI to start the daemon if necessary.
pub(crate) async fn devices(port: Option<u16>) -> Result<Vec<u8>> {
    timeout(Duration::from_millis(500), async {
        list(&mut server(port).await?).await
    })
    .await
    .context("Timed out listing ADB devices.")?
}

async fn connect(port: Option<u16>, serial: &str, service: &str) -> Result<TcpStream> {
    timeout(Duration::from_secs(4), async {
        let mut stream = server(port).await?;
        request(&mut stream, &format!("host:transport:{serial}")).await?;
        request(&mut stream, service).await?;
        Ok::<_, anyhow::Error>(stream)
    })
    .await
    .context("Timed out connecting to the ADB device service.")?
}

pub(crate) async fn open(port: Option<u16>, serial: &str, name: &str) -> Result<TcpStream> {
    connect(port, serial, &format!("localabstract:{name}")).await
}

// Only validated integers are interpolated. The exec service does not
// transmit exit codes, so require an explicit success marker. Never retry
// an interrupted write, even if the peer closed before returning the marker.
pub(crate) async fn tap(
    port: Option<u16>,
    serial: &str,
    x: u32,
    y: u32,
    hold_ms: u32,
) -> Result<()> {
    timeout(Duration::from_secs(4), async {
        let command = format!("exec:input swipe {x} {y} {x} {y} {hold_ms} && echo AAPHONE_TAP_OK");
        let socket = connect(port, serial, &command).await?;
        let mut reply = Vec::new();
        socket.take(128).read_to_end(&mut reply).await?;
        ensure!(
            reply.as_slice() == b"AAPHONE_TAP_OK\n" || reply.as_slice() == b"AAPHONE_TAP_OK\r\n",
            "Phone tap was not confirmed."
        );
        Ok(())
    })
    .await
    .context("Timed out waiting for phone tap.")?
}

// Only for small, read-only, compile-time probes on a selected device.
// Reuse the local server rather than starting an adb.exe on each cold tap.
pub(crate) async fn probe(
    port: Option<u16>,
    serial: &str,
    command: &'static str,
) -> Result<String> {
    timeout(Duration::from_secs(1), async {
        let stream = connect(port, serial, &format!("exec:{command}")).await?;
        let mut bytes = Vec::new();
        stream.take(8193).read_to_end(&mut bytes).await?;
        ensure!(bytes.len() <= 8192, "Device status response is too long.");
        Ok(String::from_utf8(bytes)?)
    })
    .await
    .context("Timed out reading device status.")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_server_only() {
        assert_eq!(
            server_address(None, None, None).unwrap().to_string(),
            "127.0.0.1:5037"
        );
        for spec in ["tcp:localhost:5038", "tcp:5038", "tcp:[::1]:5038"] {
            assert_eq!(server_address(Some(spec), None, None).unwrap().port(), 5038);
        }
        assert_eq!(
            server_address(None, Some("127.0.0.1"), Some("5050"))
                .unwrap()
                .port(),
            5050
        );
        for spec in [
            "tcp:10.0.0.1:5037",
            "tcp:0",
            "tcp:0.0.0.0:5037",
            "local:other",
        ] {
            assert!(server_address(Some(spec), None, None).is_err());
        }
    }

    #[tokio::test]
    async fn device_list_is_framed_and_truncation_is_rejected() -> Result<()> {
        for (reply, expected) in [
            (&b"OKAY0009A\tdevice\n"[..], Some(&b"A\tdevice\n"[..])),
            (b"OKAY0000", Some(b"")),
            (b"OKAY0009A", None),
            (b"OKAYxxxx", None),
            (b"FAIL0000", None),
        ] {
            let (mut client, mut daemon) = tokio::io::duplex(64);
            daemon.write_all(reply).await?;
            daemon.shutdown().await?;
            assert_eq!(list(&mut client).await.ok().as_deref(), expected);
            let mut command = [0; 18];
            daemon.read_exact(&mut command).await?;
            assert_eq!(&command, b"000ehost:devices-l");
        }
        Ok(())
    }

    #[tokio::test]
    async fn preserves_application_bytes_and_rejects_malformed_status() -> Result<()> {
        let (mut client, mut server) = tokio::io::duplex(256);
        server.write_all(b"OKAYOKAY\x00h264").await?;
        request(&mut client, "host:transport:A").await?;
        request(&mut client, "localabstract:test").await?;
        let expected = b"0010host:transport:A0012localabstract:test";
        let mut received = vec![0; expected.len()];
        server.read_exact(&mut received).await?;
        assert_eq!(&received, expected);
        let mut header = [0; 5];
        client.read_exact(&mut header).await?;
        assert_eq!(&header, b"\x00h264");
        for reply in [
            b"FAIL0004busy".as_slice(),
            b"FAILffff",
            b"FAILoops",
            b"WHAT",
        ] {
            server.write_all(reply).await?;
            assert!(request(&mut client, "host:transport:A").await.is_err());
        }
        Ok(())
    }
}
