//! Workbench layout (user 10-14): while the sidebar is always shown (pinned or window mode), every
//! Terminal window on its display fills the rest of that display's work area, all stacked on the
//! same rect (switch with ⌘` or the sidebar rows).
//!
//! It never fights the user: windows are placed when they first appear and again only when the
//! layout itself changes (side, width, Dock, resolution, mode). A window the user moves or resizes
//! afterwards stays where they put it.
//!
//! New windows are spotted through CoreGraphics' window list (cheap, no permission prompt);
//! Terminal's AppleScript window `id` is the same number as the CoreGraphics window number, so the
//! placing itself goes through `osascript` (the Automation permission the row clicks already use).

use std::collections::HashSet;
use std::time::{Duration, Instant};

use crate::edge::Rect;

const POLL: Duration = Duration::from_millis(1000);
/// A width drag changes the layout every frame: wait until it stays put.
const SETTLE: Duration = Duration::from_millis(400);

#[derive(Default)]
pub struct DockState {
    /// The layout the windows in `seen` were placed for.
    placed: Option<Rect>,
    seen: HashSet<u32>,
    pending: Option<(Rect, Instant)>,
    polled_at: Option<Instant>,
}

impl DockState {
    pub fn new() -> Self {
        Self::default()
    }

    /// The sidebar stopped being always shown: the next time it is, everything is placed afresh.
    pub fn reset(&mut self) {
        *self = Self::default();
    }
}

/// The work area beside the sidebar.
pub fn rest_area(work: Rect, sidebar: Rect, left: bool) -> Rect {
    let (x, right) = if left {
        (sidebar.x + sidebar.width, work.x + work.width)
    } else {
        (work.x, sidebar.x)
    };
    Rect {
        x,
        y: work.y,
        width: (right - x).max(1.0),
        height: work.height,
    }
}

/// Which windows to place now: all of them when the layout changed, otherwise only the new ones.
fn to_place(state: &DockState, area: Rect, ids: &[u32]) -> Vec<u32> {
    if state.placed != Some(area) {
        return ids.to_vec();
    }
    ids.iter()
        .copied()
        .filter(|id| !state.seen.contains(id))
        .collect()
}

/// One pass of the cursor loop while the sidebar is always shown. `display` is the bounds of the
/// sidebar's display; only Terminal windows centred on it are placed.
pub fn tick(state: &mut DockState, area: Rect, display: Rect) {
    let now = Instant::now();
    if state.placed != Some(area) {
        match state.pending {
            Some((rect, since)) if rect == area => {
                if now.duration_since(since) < SETTLE {
                    return;
                }
            }
            _ => {
                state.pending = Some((area, now));
                return;
            }
        }
    } else if state
        .polled_at
        .is_some_and(|at| now.duration_since(at) < POLL)
    {
        return;
    }
    state.polled_at = Some(now);
    state.pending = None;
    let ids = terminal_windows(display);
    let place = to_place(state, area, &ids);
    state.placed = Some(area);
    state.seen = ids.into_iter().collect();
    if !place.is_empty() {
        // Off the 30 ms loop: osascript takes ~100 ms, more when Terminal is busy.
        std::thread::spawn(move || set_bounds(&place, area));
    }
}

fn set_bounds(ids: &[u32], area: Rect) {
    let list = ids
        .iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    let (left, top) = (area.x.round() as i64, area.y.round() as i64);
    let (right, bottom) = (
        (area.x + area.width).round() as i64,
        (area.y + area.height).round() as i64,
    );
    let script = format!(
        "tell application \"Terminal\"\n  repeat with i in {{{list}}}\n    try\n      set bounds of window id i to {{{left}, {top}, {right}, {bottom}}}\n    end try\n  end repeat\nend tell"
    );
    let _ = std::process::Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(script)
        .output();
}

/// On-screen Terminal windows (normal level) whose centre is on `display`, front to back.
#[cfg(target_os = "macos")]
fn terminal_windows(display: Rect) -> Vec<u32> {
    use core_foundation::array::{CFArray, CFArrayRef};
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::number::CFNumber;
    use core_foundation::string::CFString;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> CFArrayRef;
    }
    // kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements
    const OPTIONS: u32 = (1 << 0) | (1 << 4);

    // SAFETY: a Copy-rule CFArray (or null), owned by the wrapper from here on.
    let raw = unsafe { CGWindowListCopyWindowInfo(OPTIONS, 0) };
    if raw.is_null() {
        return Vec::new();
    }
    let list: CFArray<CFDictionary<CFString, CFType>> =
        unsafe { CFArray::wrap_under_create_rule(raw) };
    let key = CFString::from_static_string;
    let number = |dict: &CFDictionary<CFString, CFType>, name: &'static str| {
        dict.find(key(name))
            .and_then(|value| value.downcast::<CFNumber>())
            .and_then(|value| value.to_f64())
    };
    let mut ids = Vec::new();
    for dict in list.iter() {
        let owner = dict
            .find(key("kCGWindowOwnerName"))
            .and_then(|value| value.downcast::<CFString>())
            .map(|value| value.to_string());
        // The owner name is localised ("终端" on a Chinese system).
        if !matches!(owner.as_deref(), Some("Terminal" | "终端"))
            || number(&dict, "kCGWindowLayer") != Some(0.0)
        {
            continue;
        }
        let Some(id) = number(&dict, "kCGWindowNumber") else {
            continue;
        };
        let Some(bounds) = dict
            .find(key("kCGWindowBounds"))
            .and_then(|value| value.downcast::<CFDictionary>())
        else {
            continue;
        };
        // SAFETY: the bounds dictionary maps CFString keys to CFNumber values.
        let bounds: CFDictionary<CFString, CFType> =
            unsafe { CFDictionary::wrap_under_get_rule(bounds.as_concrete_TypeRef()) };
        let (Some(x), Some(y), Some(w), Some(h)) = (
            number(&bounds, "X"),
            number(&bounds, "Y"),
            number(&bounds, "Width"),
            number(&bounds, "Height"),
        ) else {
            continue;
        };
        // Tiny helper windows (sheets, the inspector) are not terminals worth placing.
        if w >= 200.0 && h >= 120.0 && display.contains(x + w / 2.0, y + h / 2.0) {
            ids.push(id as u32);
        }
    }
    ids
}

#[cfg(not(target_os = "macos"))]
fn terminal_windows(_: Rect) -> Vec<u32> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    const WORK: Rect = Rect {
        x: 0.0,
        y: 30.0,
        width: 1920.0,
        height: 950.0,
    };

    #[test]
    fn rest_is_beside_the_sidebar() {
        let left = rest_area(
            WORK,
            Rect {
                x: 0.0,
                y: 30.0,
                width: 368.0,
                height: 950.0,
            },
            true,
        );
        assert_eq!(
            (left.x, left.y, left.width, left.height),
            (368.0, 30.0, 1552.0, 950.0)
        );
        let right = rest_area(
            WORK,
            Rect {
                x: 1600.0,
                y: 30.0,
                width: 320.0,
                height: 950.0,
            },
            false,
        );
        assert_eq!((right.x, right.width), (0.0, 1600.0));
    }

    #[test]
    fn only_new_windows_unless_the_layout_changed() {
        let area = Rect {
            x: 368.0,
            y: 30.0,
            width: 1552.0,
            height: 950.0,
        };
        let mut state = DockState::new();
        assert_eq!(
            to_place(&state, area, &[1, 2]),
            vec![1, 2],
            "first time: all"
        );
        state.placed = Some(area);
        state.seen = [1, 2].into_iter().collect();
        assert_eq!(
            to_place(&state, area, &[1, 2, 3]),
            vec![3],
            "a new window only"
        );
        assert!(
            to_place(&state, area, &[2]).is_empty(),
            "closing one moves nothing"
        );
        let wider = Rect {
            width: 1500.0,
            x: 420.0,
            ..area
        };
        assert_eq!(
            to_place(&state, wider, &[1, 2]),
            vec![1, 2],
            "the layout changed: all again"
        );
    }
}
