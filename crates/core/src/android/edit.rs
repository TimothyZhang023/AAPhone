//! Editing shortcuts for the focused preview. Keep the allowed combinations
//! independent of the system keys exposed by the single-key MCP tool.
use anyhow::{Result, ensure};
use serde::Deserialize;

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
enum EditKey {
    Up = 19,
    Down = 20,
    Left = 21,
    Right = 22,
    A = 29,
    C = 31,
    V = 50,
    X = 52,
    Y = 53,
    Z = 54,
    Shift = 59,
    Tab = 61,
    Enter = 66,
    Backspace = 67,
    PageUp = 92,
    PageDown = 93,
    Delete = 112,
    Home = 122, // KEYCODE_MOVE_HOME, distinct from Android's Home button.
    End = 123,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Edit {
    key: EditKey,
    #[serde(default)]
    ctrl: bool,
    #[serde(default)]
    shift: bool,
}

pub(crate) const CTRL_LEFT: u32 = 113;
pub(crate) const SHIFT_LEFT: u32 = EditKey::Shift as u32;

impl Edit {
    pub(crate) fn keys(self) -> Result<impl DoubleEndedIterator<Item = u32> + Clone> {
        use EditKey::*;
        let supported = match self.key {
            A | C | V | X | Y | Z | Backspace | Delete => self.ctrl && !self.shift,
            Tab | Enter => self.shift && !self.ctrl,
            Shift => !self.shift && !self.ctrl,
            Up | Down | Left | Right => self.ctrl || self.shift,
            Home | End | PageUp | PageDown => true,
        };
        ensure!(supported, "Unsupported editing shortcut.");
        Ok([
            self.ctrl.then_some(CTRL_LEFT),
            self.shift.then_some(SHIFT_LEFT),
            Some(self.key as u32),
        ]
        .into_iter()
        .flatten())
    }
}
