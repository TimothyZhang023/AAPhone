use aaphone_core::android::Key;
use aaphone_core::store::Query;
use rmcp::schemars::{self, JsonSchema};
use serde::Deserialize;

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PanelName {
    Settings,
    Notifications,
    Collapse,
    Companion,
    BackgroundSettings,
    AccessSettings,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct DeviceTarget {
    /// Exact ADB serial. Omit to use the desktop selection or the only online device.
    pub serial: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Connect {
    /// Previously paired phone address and port on a private network.
    pub address: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Ui {
    /// Exact ADB serial. Omit to use the desktop selection or the only online device.
    pub serial: Option<String>,
    /// Substring of label, accessibility description or resource ID.
    pub contains: Option<String>,
    /// 1–200 visible items. Default 80.
    pub limit: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Tap {
    /// Exact ADB serial. Omit to use the desktop selection or the only online device.
    pub serial: Option<String>,
    /// Horizontal pixel in the full screenshot.
    pub x: u32,
    /// Vertical pixel in the full screenshot.
    pub y: u32,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct TapNode {
    /// Exact ADB serial. Omit to use the desktop selection or the only online device.
    pub serial: Option<String>,
    /// Exact UI text, accessibility description or resource ID. Must match one enabled element.
    pub selector: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Swipe {
    /// Exact ADB serial. Omit to use the desktop selection or the only online device.
    pub serial: Option<String>,
    pub x1: u32,
    pub y1: u32,
    pub x2: u32,
    pub y2: u32,
    /// 50–5000 ms. Default 320. Equal endpoints produce a long press.
    pub duration_ms: Option<u32>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct KeyInput {
    /// Exact ADB serial. Omit to use the desktop selection or the only online device.
    pub serial: Option<String>,
    pub key: Key,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RotationInput {
    pub serial: Option<String>,
    /// Omit to read. Lock keeps the currently visible orientation. Auto restores system rotation.
    pub mode: Option<aaphone_core::rotation::Mode>,
    /// Explicitly override app orientation requests on this phone. May letterbox apps.
    pub force: Option<bool>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct TypeText {
    /// Exact ADB serial. Omit to use the desktop selection or the only online device.
    pub serial: Option<String>,
    /// Plain text to enter into the focused field.
    pub text: String,
    /// Set true for Unicode, newlines or literal %s. Overwrites the device clipboard. False uses ASCII key input.
    pub paste: Option<bool>,
    /// Enter longer drafts in stages. The local tool chooses chunk boundaries. Paste leaves the last part on the clipboard.
    #[serde(default)]
    pub paced: bool,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Apps {
    /// Exact ADB serial. Omit to use the desktop selection or the only online device.
    pub serial: Option<String>,
    /// Include preinstalled packages. Default false.
    pub include_system: Option<bool>,
    /// Case-insensitive package substring.
    pub filter: Option<String>,
    /// Zero-based offset. Pages contain at most 150 packages.
    pub offset: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Package {
    /// Exact ADB serial. Omit to use the desktop selection or the only online device.
    pub serial: Option<String>,
    /// Exact Android package name returned by android_apps.
    pub package: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Panel {
    /// Exact ADB serial. Omit to use the desktop selection or the only online device.
    pub serial: Option<String>,
    pub panel: PanelName,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Recent {
    /// Match this ADB serial only. Omit to include all locally stored devices.
    pub serial: Option<String>,
    /// Exact Android package, e.g. com.android.calendar.
    pub package: Option<String>,
    /// Literal substring of app, package, title or body.
    pub keyword: Option<String>,
    /// Earliest desktop receipt time in Unix milliseconds.
    pub since_ms: Option<i64>,
    /// Exclusive durable cursor from next_cursor. Omit for most recent or to wait from now.
    pub after_id: Option<i64>,
    /// Use next_before from a latest-first page to read older matching entries. Do not set after_id too.
    pub before_id: Option<i64>,
    /// Number of items to return, 1–100.
    pub limit: Option<u32>,
    /// Skip redacted notifications. Defaults to false for recent, true for waits.
    pub exclude_redacted: Option<bool>,
}

impl From<Recent> for Query {
    fn from(input: Recent) -> Self {
        Query {
            serial: input.serial,
            package: input.package,
            keyword: input.keyword,
            since_ms: input.since_ms,
            after_id: input.after_id,
            before_id: input.before_id,
            limit: input.limit,
            exclude_redacted: input.exclude_redacted.unwrap_or(false),
        }
    }
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Wait {
    /// Match this ADB serial only. Omit to include all locally stored devices.
    pub serial: Option<String>,
    /// Exact Android package, e.g. com.android.calendar.
    pub package: Option<String>,
    /// Literal substring of app, package, title or body.
    pub keyword: Option<String>,
    /// Earliest desktop receipt time in Unix milliseconds.
    pub since_ms: Option<i64>,
    /// Exclusive durable cursor from next_cursor. Omit for most recent or to wait from now.
    pub after_id: Option<i64>,
    /// Number of items to return, 1–100.
    pub limit: Option<u32>,
    /// Skip redacted notifications. Defaults to false for recent, true for waits.
    pub exclude_redacted: Option<bool>,
    /// Bound this call to 0–50000 ms. Defaults to 25000. Return the next_cursor even on timeout.
    pub timeout_ms: Option<u64>,
}

impl From<Wait> for Query {
    fn from(input: Wait) -> Self {
        Query {
            serial: input.serial,
            package: input.package,
            keyword: input.keyword,
            since_ms: input.since_ms,
            after_id: input.after_id,
            before_id: None,
            limit: input.limit,
            exclude_redacted: input.exclude_redacted.unwrap_or(true),
        }
    }
}
