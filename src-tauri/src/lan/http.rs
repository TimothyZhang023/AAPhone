use super::{Service, access::Grant, audio, rtc, stream};
use aaphone_core::{
    android::{Action, Key},
    mirror::{AudioCodec, VideoCodec, VideoConfig, VideoOptions},
};
use axum::{
    Extension, Json, Router,
    body::Body,
    extract::{DefaultBodyLimit, Query, Request, State, WebSocketUpgrade, ws::Message},
    http::{HeaderMap, Method, StatusCode as Code, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use futures_util::{SinkExt, StreamExt};
use hyper::server::conn::http1;
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    service::TowerToHyperService,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{net::IpAddr, sync::Arc, time::Duration};
use tokio::{net::TcpListener, sync::Semaphore, time::timeout};
use tokio_rustls::TlsAcceptor;

type App = Arc<Service>;
#[derive(Copy, Clone)]
struct Peer {
    ip: IpAddr,
    local: IpAddr,
    port: u16,
}

pub(super) async fn run(listener: TcpListener, tls: TlsAcceptor, app: App) {
    let router = routes(app.clone());
    let permits = Arc::new(Semaphore::new(48));
    loop {
        let accepted = tokio::select! {
            _=app.shutdown.cancelled()=>break,
            a=listener.accept()=>a
        };
        let Ok((socket, remote)) = accepted else {
            tokio::time::sleep(Duration::from_millis(150)).await;
            continue;
        };
        let Ok(local) = socket.local_addr() else {
            continue;
        };
        if !app.network.permits(local.ip(), remote.ip()) {
            continue;
        }
        let Ok(permit) = permits.clone().try_acquire_owned() else {
            continue;
        };
        let peer = Peer {
            ip: remote.ip(),
            local: local.ip(),
            port: local.port(),
        };
        let _ = socket.set_nodelay(true);
        let tls = tls.clone();
        let rtc_tcp = app.rtc_tcp.clone();
        let closed = app.shutdown.clone();
        let router = router.clone().layer(Extension(peer));
        tokio::spawn(async move {
            let _permit = permit;
            let connection = async {
                let handshake = async {
                    let socket = rtc_tcp.https(socket).await?;
                    tls.accept(socket).await.ok()
                };
                let Ok(Some(socket)) = timeout(Duration::from_secs(6), handshake).await else {
                    return;
                };
                let mut builder = http1::Builder::new();
                builder
                    .timer(TokioTimer::new())
                    .header_read_timeout(Duration::from_secs(8))
                    .max_headers(48)
                    .max_buf_size(32768);
                let http = builder
                    .serve_connection(TokioIo::new(socket), TowerToHyperService::new(router))
                    .with_upgrades();
                let _ = timeout(Duration::from_secs(90), http).await;
            };
            tokio::select! {_=closed.cancelled()=>{},_=connection=>{}}
        });
    }
}

fn routes(app: App) -> Router {
    super::assets::router()
        .route("/api/login", post(login))
        .route("/api/logout", post(logout))
        .route("/api/status", get(status))
        .route("/api/frame", get(frame))
        .route("/api/input", post(input))
        .route("/api/rotation", post(rotation))
        .route("/api/stream", get(websocket))
        .route("/api/audio", get(sound))
        .route("/api/display-off", get(display_off))
        .layer(DefaultBodyLimit::max(16 * 1024))
        .layer(middleware::from_fn_with_state(app.clone(), guard))
        .with_state(app)
}

// Explicit authorities protect the loopback interface against DNS rebinding. The socket
// address is the authority, never an X-Forwarded-* header from the network.
fn approved(peer: Peer, method: &Method, path: &str, h: &HeaderMap) -> Option<String> {
    let host = h.get(header::HOST)?.to_str().ok()?;
    if host != format!("{}:{}", peer.local, peer.port)
        && !(peer.local.is_loopback() && host == format!("localhost:{}", peer.port))
    {
        return None;
    }
    let origin = format!("https://{host}");
    let stream = matches!(path, "/api/stream" | "/api/audio" | "/api/display-off");
    if let Some(value) = h.get(header::ORIGIN) {
        if value.to_str().ok()? != origin {
            return None;
        }
    } else if method == Method::POST || stream {
        return None;
    }
    if path.starts_with("/api/") && !stream && h.get("x-aaphone")?.as_bytes() != b"1" {
        return None;
    }
    Some(format!(
        "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; img-src 'self' blob:; media-src blob:; connect-src 'self' wss://{host}; manifest-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
    ))
}

async fn guard(
    State(app): State<App>,
    Extension(peer): Extension<Peer>,
    mut req: Request,
    next: Next,
) -> Response {
    let Some(csp) = approved(peer, req.method(), req.uri().path(), req.headers()) else {
        return protect(
            Code::FORBIDDEN.into_response(),
            "default-src 'none'; frame-ancestors 'none'",
        );
    };
    let path = req.uri().path();
    if path.starts_with("/api/") && !matches!(path, "/api/login" | "/api/logout") {
        match app.access.grant(peer.ip, req.headers()) {
            Ok(grant) => {
                req.extensions_mut().insert(grant);
            }
            Err(e) => return protect(e.into_response(), &csp),
        }
    }
    protect(next.run(req).await, &csp)
}

fn protect(mut response: Response, csp: &str) -> Response {
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, "no-store, private".parse().unwrap());
    headers.insert("x-frame-options", "DENY".parse().unwrap());
    headers.insert("x-content-type-options", "nosniff".parse().unwrap());
    headers.insert("referrer-policy", "no-referrer".parse().unwrap());
    headers.insert(
        "cross-origin-resource-policy",
        "same-origin".parse().unwrap(),
    );
    headers.insert("content-security-policy", csp.parse().unwrap());
    headers.insert(
        "permissions-policy",
        "camera=(), microphone=(), geolocation=()".parse().unwrap(),
    );
    response
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Credentials {
    password: String,
    #[serde(default)]
    remember: bool,
}

async fn login(
    State(app): State<App>,
    Extension(peer): Extension<Peer>,
    Json(c): Json<Credentials>,
) -> Result<Response, Code> {
    let value = app.access.login(peer.ip, c.password, c.remember).await?;
    Ok(([(header::SET_COOKIE, value)], Code::NO_CONTENT).into_response())
}
async fn logout(
    State(app): State<App>,
    Extension(peer): Extension<Peer>,
    headers: HeaderMap,
) -> Result<Response, Code> {
    let value = app.access.logout(peer.ip, &headers)?;
    Ok(([(header::SET_COOKIE, value)], Code::NO_CONTENT).into_response())
}

#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct StatusOptions {
    resources: bool,
    overview: bool,
}

async fn status(
    State(app): State<App>,
    Extension(grant): Extension<Grant>,
    Query(options): Query<StatusOptions>,
) -> Result<Json<Value>, Code> {
    let target = tokio::select! {
        _ = grant.ended() => return Err(Code::UNAUTHORIZED),
        result = app.target() => result.ok(),
    };
    // Never serialize Device or Info here. This view excludes serials,
    // installed packages and the foreground application.
    let transport = target.as_ref().map(|d| d.transport.as_str());
    let resources = match &target {
        Some(device) if options.resources => tokio::select! {
            biased;
            _ = grant.ended() => return Err(Code::UNAUTHORIZED),
            sample = app.host.adb.resources(device) => sample,
        },
        _ => None,
    };
    let overview = if options.overview && target.is_some() {
        // An optional details probe must not delay video startup or queue
        // unbounded ADB work behind screenshots.
        if let Ok(_permit) = app.frames.try_acquire() {
            tokio::select! {
                biased;
                _ = grant.ended() => return Err(Code::UNAUTHORIZED),
                result = timeout(Duration::from_secs(2), app.host.adb.overview(&app.serial)) => result.ok().and_then(Result::ok),
            }
        } else {
            None
        }
    } else {
        None
    };
    Ok(Json(json!({
      "model":app.model, "online":target.is_some(), "transport":transport,
      "publicUdp": app.public_udp_permit().is_some(),
      "resources":resources, "overview":overview,
    })))
}
async fn frame(
    State(app): State<App>,
    Extension(grant): Extension<Grant>,
) -> Result<Response, Code> {
    let _permit = app
        .frames
        .try_acquire()
        .map_err(|_| Code::TOO_MANY_REQUESTS)?;
    app.target().await.map_err(|_| Code::CONFLICT)?;
    let data = tokio::select! {
        _=grant.ended()=>return Err(Code::UNAUTHORIZED),
        screenshot=app.host.adb.screenshot(&app.serial)=>screenshot.map_err(|_|Code::SERVICE_UNAVAILABLE)?
    };
    Ok(([(header::CONTENT_TYPE, "image/png")], Body::from(data)).into_response())
}

fn supported(action: &Action) -> bool {
    matches!(
        action,
        Action::Tap { .. }
            | Action::FrameTap { .. }
            | Action::Swipe { .. }
            | Action::Key { .. }
            | Action::Edit(_)
            | Action::Text { .. }
            | Action::Notifications
            | Action::Collapse
            | Action::Companion
    )
}

async fn rotation(
    State(app): State<App>,
    Extension(grant): Extension<Grant>,
    Json(change): Json<aaphone_core::rotation::Change>,
) -> Result<Json<aaphone_core::rotation::Rotation>, Code> {
    let gate = if change.mode.is_some() {
        &app.input
    } else {
        &app.frames
    };
    let _permit = gate.try_acquire().map_err(|_| Code::TOO_MANY_REQUESTS)?;
    app.target().await.map_err(|_| Code::CONFLICT)?;
    tokio::select! {
        biased;
        _=grant.ended()=>Err(Code::UNAUTHORIZED),
        result=app.host.adb.rotation(&app.serial,change)=>result.map(Json).map_err(|_|Code::UNPROCESSABLE_ENTITY)
    }
}

async fn input(
    State(app): State<App>,
    Extension(grant): Extension<Grant>,
    Json(action): Json<Action>,
) -> Result<Code, Code> {
    if !supported(&action) {
        return Err(Code::FORBIDDEN);
    }
    let _permit = app
        .input
        .try_acquire()
        .map_err(|_| Code::TOO_MANY_REQUESTS)?;
    app.target().await.map_err(|_| Code::CONFLICT)?;
    tokio::select! {
        biased;
        _=grant.ended()=>Err(Code::UNAUTHORIZED),
        r=async {
            if matches!(action, Action::Key { key: Key::Wake }) {
                app.pool.displays.restore(&app.serial).await;
            }
            app.host.adb.act(&app.serial,action).await
        }=>r.map(|_|Code::NO_CONTENT).map_err(|_|Code::UNPROCESSABLE_ENTITY)
    }
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct StreamOptions {
    size: u16,
    fps: Option<u16>,
    jpeg: Option<String>,
    ack: Option<String>,
    codec: VideoCodec,
    mbps: u16,
    adaptive: Option<String>,
    rtc: Option<String>,
    transport: Option<rtc::Transport>,
}
impl StreamOptions {
    fn resolve(self) -> Result<VideoConfig, Code> {
        if !matches!(self.jpeg.as_deref(), None | Some("1"))
            || !matches!(self.rtc.as_deref(), None | Some("1"))
            || self.rtc.is_some() && self.jpeg.is_some()
            || self.transport.is_some() && self.rtc.is_none()
            || self
                .ack
                .as_deref()
                .is_some_and(|ack| ack != "paint" || self.jpeg.is_none())
            || !matches!(self.adaptive.as_deref(), None | Some("1"))
            || (self.adaptive.is_some() && (self.jpeg.is_some() || self.mbps != 0))
        {
            return Err(Code::BAD_REQUEST);
        }
        VideoOptions {
            size: self.size,
            fps: self.fps.unwrap_or(60),
            codec: self.codec,
            mbps: self.mbps,
        }
        .resolve(self.jpeg.is_some())
        .map_err(|_| Code::BAD_REQUEST)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AudioOptions {
    codec: AudioCodec,
}

// This socket owns a display handle, never a video encoder. Closing a tab,
// losing the connection or revoking the browser all release the handle.
async fn display_off(
    State(app): State<App>,
    Extension(grant): Extension<Grant>,
    upgrade: WebSocketUpgrade,
) -> Result<Response, Code> {
    app.target().await.map_err(|_| Code::CONFLICT)?;
    Ok(upgrade
        .max_message_size(32)
        .max_frame_size(32)
        .on_upgrade(move |socket| async move {
            let Ok(_permit) = app.displays.try_acquire() else {
                return;
            };
            let (mut output, mut input) = socket.split();
            let incoming = async {
                while let Ok(Some(Ok(Message::Text(text)))) =
                    timeout(Duration::from_secs(15), input.next()).await
                {
                    if text != "keepalive" {
                        break;
                    }
                }
            };
            let hold = async {
                let Ok(_display) = app.pool.displays.blank(&app.host, &app.serial).await else {
                    return;
                };
                if output.send(Message::Text("ready".into())).await.is_err() {
                    return;
                }
                loop {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    if app.target().await.is_err() {
                        break;
                    }
                }
            };
            tokio::select! {
                biased;
                _ = app.shutdown.cancelled() => {},
                _ = grant.ended() => {},
                _ = incoming => {},
                _ = hold => {},
            }
        }))
}

async fn sound(
    State(app): State<App>,
    Extension(grant): Extension<Grant>,
    Query(options): Query<AudioOptions>,
    upgrade: WebSocketUpgrade,
) -> Result<Response, Code> {
    app.target().await.map_err(|_| Code::CONFLICT)?;
    Ok(upgrade
        .max_message_size(128)
        .max_frame_size(128)
        .on_upgrade(move |socket| audio::session(socket, app, grant, options.codec)))
}

async fn websocket(
    State(app): State<App>,
    Extension(grant): Extension<Grant>,
    Extension(peer): Extension<Peer>,
    Query(options): Query<StreamOptions>,
    upgrade: WebSocketUpgrade,
) -> Result<Response, Code> {
    let adaptation = if options.jpeg.is_some() || options.mbps != 0 {
        stream::Adaptation::Fixed
    } else if options.adaptive.is_some() {
        stream::Adaptation::BitrateAndSize
    } else {
        stream::Adaptation::Bitrate
    };
    let endpoint = options.rtc.as_ref().map(|_| rtc::Endpoint {
        local: if options.transport == Some(rtc::Transport::Stun) {
            app.network.ip.into()
        } else {
            peer.local
        },
        peer: peer.ip,
        port: peer.port,
        codec: options.codec,
        transport: options.transport,
    });
    let paint_ack = options.ack.is_some();
    let public = options.transport == Some(rtc::Transport::Stun);
    let config = options.resolve()?;
    // Capture this particular grant before awaiting a slot. A later opt-in cannot
    // revive an older in-flight connection after permission was withdrawn.
    let permission = if public {
        Some(app.public_udp_permit().ok_or(Code::FORBIDDEN)?)
    } else {
        None
    };
    // Two browsers may be watching while one replaces its socket to select
    // another quality. Let the closing connection release its slot first.
    let permit = timeout(
        Duration::from_millis(900),
        app.video.clone().acquire_owned(),
    )
    .await
    .map_err(|_| Code::TOO_MANY_REQUESTS)?
    .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
    app.target().await.map_err(|_| Code::CONFLICT)?;
    Ok(upgrade
        .max_message_size(if endpoint.is_some() { 16384 } else { 2048 })
        .max_frame_size(if endpoint.is_some() { 16384 } else { 2048 })
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            let session =
                stream::session(socket, app, grant, config, adaptation, paint_ack, endpoint);
            if let Some(permission) = permission {
                tokio::select! {
                    biased;
                    _ = permission.cancelled() => {},
                    _ = session => {},
                }
            } else {
                session.await;
            }
        }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn even_rejected_requests_are_private_and_cannot_be_framed() {
        for code in [Code::UNAUTHORIZED, Code::FORBIDDEN, Code::TOO_MANY_REQUESTS] {
            let response = protect(code.into_response(), "default-src 'none'");
            assert_eq!(response.status(), code);
            let headers = response.headers();
            assert_eq!(headers[header::CACHE_CONTROL], "no-store, private");
            assert_eq!(headers["x-frame-options"], "DENY");
            assert_eq!(headers["referrer-policy"], "no-referrer");
            assert_eq!(headers["cross-origin-resource-policy"], "same-origin");
        }
    }

    #[test]
    fn status_only_accepts_resource_and_overview_flags() {
        fn parse(uri: &str) -> Option<(bool, bool)> {
            Query::<StatusOptions>::try_from_uri(&uri.parse().unwrap())
                .ok()
                .map(|q| (q.resources, q.overview))
        }
        assert_eq!(parse("/api/status"), Some((false, false)));
        assert_eq!(parse("/api/status?resources=true"), Some((true, false)));
        assert_eq!(parse("/api/status?resources=false"), Some((false, false)));
        assert_eq!(
            parse("/api/status?resources=true&overview=true"),
            Some((true, true))
        );
        assert_eq!(parse("/api/status?overview=true"), Some((false, true)));
        assert_eq!(parse("/api/status?overview=serial"), None);
        assert_eq!(parse("/api/status?overview=true&overview=false"), None);
        assert_eq!(parse("/api/status?serial=other"), None);
        assert_eq!(parse("/api/status?resources=other"), None);
        assert_eq!(parse("/api/status?resources=true&resources=false"), None);
    }

    #[test]
    fn validate_stream_query_before_allocating_a_video_slot() {
        fn parse(query: &str) -> Result<VideoConfig, Code> {
            let uri = format!("/api/stream?{query}").parse().unwrap();
            Query::<StreamOptions>::try_from_uri(&uri)
                .map_err(|_| Code::BAD_REQUEST)?
                .0
                .resolve()
        }
        assert_eq!(parse(""), parse("codec=h264&fps=60&size=0&mbps=24"));
        assert!(parse("codec=h265&size=1920&fps=30&mbps=8").is_ok());
        assert_ne!(parse("codec=h265"), parse("codec=h264"));
        assert!(parse("size=1080&jpeg=1").unwrap().jpeg());
        assert_eq!(parse("jpeg=1&ack=paint"), parse("jpeg=1"));
        assert_eq!(parse("codec=h265&adaptive=1"), parse("codec=h265"));
        assert_eq!(parse("rtc=1"), parse(""));
        assert_eq!(parse("rtc=1&transport=tcp"), parse(""));
        assert_eq!(parse("rtc=1&transport=stun"), parse(""));
        assert_eq!(parse("rtc=1&transport=udp&codec=h265"), parse("codec=h265"));
        for bad in [
            "rtc=0",
            "rtc=1&jpeg=1",
            "rtc=1&transport=other",
            "rtc=1&transport=tcp&transport=udp",
            "transport=tcp",
            "adaptive=0",
            "adaptive=1&mbps=8",
            "jpeg=1&adaptive=1",
            "ack=paint",
            "jpeg=1&ack=other",
            "jpeg=1&ack=paint&ack=paint",
            "codec=h263",
            "codec=h265%20foo",
            "codec=h265&jpeg=1",
            "jpeg=1&mbps=2",
            "codec=h264&codec=h265",
            "mbps=-1",
            "mbps=49",
            "mbps=1.5",
            "size=99",
            "fps=20",
            "extra=1",
            "jpeg=0",
        ] {
            assert_eq!(parse(bad), Err(Code::BAD_REQUEST), "{bad}");
        }
    }

    #[test]
    fn restrict_audio_to_supported_playback_codecs() {
        let valid = |query: &str| {
            Query::<AudioOptions>::try_from_uri(&format!("/api/audio?{query}").parse().unwrap())
                .is_ok()
        };
        for codec in ["opus", "aac", "raw"] {
            assert!(valid(&format!("codec={codec}")));
        }
        for query in [
            "",
            "codec=mic",
            "codec=opus&codec=raw",
            "codec=raw&source=mic",
            "codec=aac&serial=other",
        ] {
            assert!(!valid(query));
        }
    }

    #[test]
    fn reject_cross_origin_requests_and_unexpected_hosts() {
        let peer = Peer {
            ip: "192.168.77.7".parse().unwrap(),
            local: "192.168.77.8".parse().unwrap(),
            port: 8843,
        };
        let mut h = HeaderMap::new();
        h.insert(header::HOST, "192.168.77.8:8843".parse().unwrap());
        h.insert("x-aaphone", "1".parse().unwrap());
        assert!(approved(peer, &Method::POST, "/api/input", &h).is_none());
        assert!(approved(peer, &Method::GET, "/api/stream", &h).is_none());
        assert!(approved(peer, &Method::GET, "/api/audio", &h).is_none());
        assert!(approved(peer, &Method::GET, "/api/display-off", &h).is_none());
        h.insert(header::ORIGIN, "https://other.invalid".parse().unwrap());
        assert!(approved(peer, &Method::GET, "/api/stream", &h).is_none());
        assert!(approved(peer, &Method::GET, "/api/audio", &h).is_none());
        h.insert(header::ORIGIN, "https://192.168.77.8:8843".parse().unwrap());
        assert!(approved(peer, &Method::GET, "/api/stream", &h).is_some());
        assert!(approved(peer, &Method::POST, "/api/input", &h).is_some());
        h.remove("x-aaphone");
        assert!(approved(peer, &Method::GET, "/api/audio", &h).is_some());
        assert!(approved(peer, &Method::GET, "/api/display-off", &h).is_some());
        assert!(approved(peer, &Method::POST, "/api/input", &h).is_none());
        h.insert(header::HOST, "other.invalid".parse().unwrap());
        assert!(approved(peer, &Method::GET, "/", &h).is_none());
    }
    #[test]
    fn only_expose_phone_remote_actions() {
        assert!(supported(&Action::Tap { x: 1, y: 2 }));
        assert!(supported(&Action::FrameTap {
            interval_ms: None,
            x: 1,
            y: 2,
            width: 100,
            height: 200
        }));
        assert!(!supported(&Action::Stop {
            package: "example.test".into()
        }));
        assert!(!supported(&Action::Launch {
            package: "example.test".into()
        }));
        assert!(!supported(&Action::AccessSettings));
        assert!(!supported(&Action::BackgroundSettings));
    }
}
