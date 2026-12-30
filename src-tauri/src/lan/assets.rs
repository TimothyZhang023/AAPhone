//! Only these files are compiled into the LAN site. There is no filesystem fallback.
use super::Service;
use axum::{Router, http::header, routing::get};
use std::sync::Arc;

const JS: &str = "text/javascript; charset=utf-8";
const CSS: &str = "text/css; charset=utf-8";

macro_rules! asset {
    ($name:literal, $mime:expr) => {
        (
            concat!("/", $name),
            $mime,
            include_str!(concat!("../../../remote/", $name)),
        )
    };
}

const FILES: &[(&str, &str, &str)] = &[
    (
        "/",
        "text/html; charset=utf-8",
        include_str!("../../../remote/index.html"),
    ),
    asset!("app.webmanifest", "application/manifest+json"),
    asset!("theme.css", CSS),
    asset!("workspace.css", CSS),
    asset!("remote.css", CSS),
    asset!("audio.mjs", JS),
    asset!("client.mjs", JS),
    asset!("device.mjs", JS),
    asset!("display.mjs", JS),
    asset!("i18n.mjs", JS),
    asset!("messages.mjs", JS),
    asset!("input.mjs", JS),
    asset!("timed-tap.mjs", JS),
    asset!("layout.mjs", JS),
    asset!("login.mjs", JS),
    asset!("mse.mjs", JS),
    asset!("panel.mjs", JS),
    asset!("remote.mjs", JS),
    asset!("resources.mjs", JS),
    asset!("stream.mjs", JS),
    asset!("rtc.mjs", JS),
    asset!("worker-decoder.mjs", JS),
    asset!("decoder-worker.mjs", JS),
];

pub(super) fn router() -> Router<Arc<Service>> {
    let mut router = Router::new();
    for &(path, mime, content) in FILES {
        router = router.route(
            path,
            get(move || async move { ([(header::CONTENT_TYPE, mime)], content) }),
        );
    }
    router.route(
        "/icon.png",
        get(|| async {
            (
                [(header::CONTENT_TYPE, "image/png")],
                include_bytes!("../../icons/icon.png").as_slice(),
            )
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::HashSet, fs, path::Path};

    #[test]
    fn browser_modules_and_styles_match_the_embedded_site() {
        let shipped: HashSet<_> = FILES.iter().map(|(route, _, _)| *route).collect();
        assert_eq!(shipped.len(), FILES.len());
        assert!(shipped.contains("/") && shipped.contains("/app.webmanifest"));
        for &(path, _, content) in FILES {
            assert!(!content.is_empty());
            assert!(!path.contains("..") && !path.starts_with("/api/"));
        }
        // Compile-time allowlist in production. Compare it to the browser test
        // fixture's runtime sources here so a new module cannot be silently omitted.
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../remote");
        for entry in fs::read_dir(root).unwrap() {
            let path = entry.unwrap().path();
            let mime = match path.extension().and_then(|value| value.to_str()) {
                Some("mjs") => JS,
                Some("css") => CSS,
                _ => continue,
            };
            let url = format!("/{}", path.file_name().unwrap().to_str().unwrap());
            assert!(
                FILES
                    .iter()
                    .any(|&(route, kind, _)| route == url && kind == mime),
                "{url} is missing or has the wrong MIME type"
            );
        }
    }
}
