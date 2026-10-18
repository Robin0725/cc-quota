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
/// A click this recently means the user raised a window themselves: not ours to undo.
const PRESS_GRACE: Duration = Duration::from_millis(1500);
/// After raising the sidebar, keep it up this long: an app still finishing its activation (Chrome
/// opening a page) can cover it again right after, before the next poll sees a change.
const RAISE_HOLD: Duration = Duration::from_millis(3000);
/// A width drag changes the layout every frame: wait until it stays put.
const SETTLE: Duration = Duration::from_millis(400);

#[derive(Default)]
pub struct DockState {
    /// The layout the windows in `seen` were placed for.
    placed: Option<Rect>,
    seen: HashSet<u32>,
    pending: Option<(Rect, Instant)>,
    polled_at: Option<Instant>,
    /// Window mode only: ids of the windows covering the sidebar at the last poll (`None` = first
    /// poll pending).
    covering: Option<Snapshot>,
    /// The last time a mouse button was down (fed every cursor-loop pass).
    last_press: Option<Instant>,
    /// When the sidebar was last raised (see `RAISE_HOLD`).
    raised_at: Option<Instant>,
}

/// Within `RAISE_HOLD` of a raise, covered again with no click since: raise again.
fn hold_up(
    raised_at: Option<Instant>,
    last_press: Option<Instant>,
    covered: bool,
    now: Instant,
) -> bool {
    raised_at.is_some_and(|at| {
        covered && now.duration_since(at) < RAISE_HOLD && last_press.is_none_or(|press| press < at)
    })
}

impl DockState {
    pub fn new() -> Self {
        Self::default()
    }

    /// The sidebar stopped being always shown: the next time it is, everything is placed afresh.
    pub fn reset(&mut self) {
        *self = Self::default();
    }

    /// A mouse button is down right now.
    pub fn note_press(&mut self) {
        self.last_press = Some(Instant::now());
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
/// sidebar's display; only Terminal windows centred on it are placed. `sidebar` is the panel's rect
/// and `windowed` says it sits on the normal window level; returns true when a window that just
/// appeared overlaps it and the panel should be brought back to the front (once per window).
pub fn tick(
    state: &mut DockState,
    area: Rect,
    display: Rect,
    sidebar: Rect,
    windowed: bool,
) -> bool {
    if !windowed {
        state.covering = None;
    }
    let now = Instant::now();
    if state.placed != Some(area) {
        match state.pending {
            Some((rect, since)) if rect == area => {
                if now.duration_since(since) < SETTLE {
                    return false;
                }
            }
            _ => {
                state.pending = Some((area, now));
                return false;
            }
        }
    } else if state
        .polled_at
        .is_some_and(|at| now.duration_since(at) < POLL)
    {
        return false;
    }
    state.polled_at = Some(now);
    state.pending = None;
    let wins = normal_windows();
    let raise = windowed
        && match snapshot(&wins, sidebar, std::process::id()) {
            Some(now_snap) => {
                let pressed = state
                    .last_press
                    .is_some_and(|at| at.elapsed() < PRESS_GRACE);
                let hit = should_raise(state.covering.as_ref(), &now_snap, pressed)
                    || hold_up(
                        state.raised_at,
                        state.last_press,
                        !now_snap.covering.is_empty(),
                        now,
                    );
                state.covering = Some(now_snap);
                hit
            }
            None => false,
        };
    if raise {
        // A raise inside the hold window does not extend it, so two apps can never ping-pong.
        if state
            .raised_at
            .is_none_or(|at| now.duration_since(at) >= RAISE_HOLD)
        {
            state.raised_at = Some(now);
        }
    }
    let ids: Vec<u32> = wins
        .iter()
        .filter(|w| w.is_terminal && w.bounds.width >= 200.0 && w.bounds.height >= 120.0)
        .filter(|w| {
            display.contains(
                w.bounds.x + w.bounds.width / 2.0,
                w.bounds.y + w.bounds.height / 2.0,
            )
        })
        .map(|w| w.id)
        .collect();
    let place = to_place(state, area, &ids);
    state.placed = Some(area);
    state.seen = ids.into_iter().collect();
    if !place.is_empty() {
        // Off the 30 ms loop: osascript takes ~100 ms, more when Terminal is busy.
        std::thread::spawn(move || set_bounds(&place, area));
    }
    raise
}

/// A normal-level (layer 0) on-screen window from the CoreGraphics list.
#[derive(Debug, Clone, PartialEq)]
pub struct Win {
    pub id: u32,
    pub pid: u32,
    pub is_terminal: bool,
    pub bounds: Rect,
}

fn overlaps(a: Rect, b: Rect) -> bool {
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

/// Window mode: ids of the windows drawn in front of the sidebar that overlap it. The list is
/// front to back and the sidebar is itself a layer-0 window of ours (the one of our windows that
/// overlaps its rect most); `None` when it is not in the list (hidden). Terminal windows (dock.rs
/// moves them aside), our own windows and tiny helpers never count.
fn covering_ids(wins: &[Win], sidebar: Rect, own_pid: u32) -> Option<HashSet<u32>> {
    let area = |r: Rect| (r.x + r.width).min(sidebar.x + sidebar.width) - r.x.max(sidebar.x);
    let overlap_area = |r: Rect| {
        let w = area(r);
        let h = (r.y + r.height).min(sidebar.y + sidebar.height) - r.y.max(sidebar.y);
        if w > 0.0 && h > 0.0 {
            w * h
        } else {
            0.0
        }
    };
    let mut own: Option<(usize, f64)> = None;
    for (i, w) in wins.iter().enumerate() {
        let a = overlap_area(w.bounds);
        if w.pid == own_pid && a > 0.0 && own.is_none_or(|(_, best)| a > best) {
            own = Some((i, a));
        }
    }
    let (index, _) = own?;
    Some(
        wins[..index]
            .iter()
            .filter(|w| {
                !w.is_terminal
                    && w.pid != own_pid
                    && w.bounds.width >= 50.0
                    && w.bounds.height >= 50.0
                    && overlaps(w.bounds, sidebar)
            })
            .map(|w| w.id)
            .collect(),
    )
}

/// What the window list says about the sidebar at one poll.
#[derive(Debug, Clone, PartialEq)]
struct Snapshot {
    /// The frontmost window of another process (Terminal included), if any.
    front: Option<u32>,
    covering: HashSet<u32>,
}

fn snapshot(wins: &[Win], sidebar: Rect, own_pid: u32) -> Option<Snapshot> {
    let covering = covering_ids(wins, sidebar, own_pid)?;
    let front = wins
        .iter()
        .find(|w| w.pid != own_pid && w.bounds.width >= 50.0 && w.bounds.height >= 50.0)
        .map(|w| w.id);
    Some(Snapshot { front, covering })
}

/// Jump back to the front when something covers the sidebar and the picture just changed (the
/// frontmost window differs, or a new window covers it), unless the user clicked within the last
/// moment on the very window that covers it (they raised it themselves). Covers: Claude opens a
/// page and Chrome jumps forward; the user clicks Terminal while Chrome still covers the sidebar.
/// First poll (`prev == None`): nothing triggers. Known side effect: ⌘Tab to a covering app also
/// brings the sidebar back (acceptable).
fn should_raise(prev: Option<&Snapshot>, now: &Snapshot, pressed: bool) -> bool {
    let Some(prev) = prev else {
        return false;
    };
    if now.covering.is_empty() {
        return false;
    }
    let event =
        now.front != prev.front || now.covering.iter().any(|id| !prev.covering.contains(id));
    let user_clicked_it = pressed && now.front.is_some_and(|f| now.covering.contains(&f));
    event && !user_clicked_it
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

/// All on-screen normal-level windows, front to back.
#[cfg(target_os = "macos")]
fn normal_windows() -> Vec<Win> {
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
    let mut wins = Vec::new();
    for dict in list.iter() {
        let owner = dict
            .find(key("kCGWindowOwnerName"))
            .and_then(|value| value.downcast::<CFString>())
            .map(|value| value.to_string());
        if number(&dict, "kCGWindowLayer") != Some(0.0) {
            continue;
        }
        // The owner name is localised ("终端" on a Chinese system).
        let is_terminal = matches!(owner.as_deref(), Some("Terminal" | "终端"));
        let pid = number(&dict, "kCGWindowOwnerPID").unwrap_or(0.0) as u32;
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
        wins.push(Win {
            id: id as u32,
            pid,
            is_terminal,
            bounds: Rect {
                x,
                y,
                width: w,
                height: h,
            },
        });
    }
    wins
}

#[cfg(not(target_os = "macos"))]
fn normal_windows() -> Vec<Win> {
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

    fn win(id: u32, x: f64, terminal: bool, pid: u32) -> Win {
        Win {
            id,
            pid,
            is_terminal: terminal,
            bounds: Rect {
                x,
                y: 30.0,
                width: 800.0,
                height: 600.0,
            },
        }
    }

    const SIDEBAR: Rect = Rect {
        x: 1600.0,
        y: 30.0,
        width: 320.0,
        height: 950.0,
    };
    const ME: u32 = 99;

    fn me() -> Win {
        Win {
            bounds: SIDEBAR,
            ..win(100, 0.0, false, ME)
        }
    }

    fn cover(list: &[Win]) -> Option<HashSet<u32>> {
        covering_ids(list, SIDEBAR, ME)
    }

    fn set(ids: &[u32]) -> HashSet<u32> {
        ids.iter().copied().collect()
    }

    fn snap(front: Option<u32>, covering: &[u32]) -> Snapshot {
        Snapshot {
            front,
            covering: set(covering),
        }
    }

    #[test]
    fn covering_rules() {
        let behind = [me(), win(1, 1400.0, false, 50)];
        let front = [win(1, 1400.0, false, 50), me()];
        assert_eq!(cover(&behind), Some(set(&[])));
        assert_eq!(cover(&front), Some(set(&[1])));
        assert_eq!(cover(&[win(1, 0.0, false, 50), me()]), Some(set(&[])));
        assert_eq!(cover(&[win(1, 1400.0, true, 50), me()]), Some(set(&[])));
        assert_eq!(cover(&[win(1, 1400.0, false, ME), me()]), Some(set(&[])));
        assert_eq!(cover(&[win(1, 1400.0, false, 50)]), None, "sidebar hidden");
        assert_eq!(
            snapshot(&[me(), win(7, 0.0, true, 50)], SIDEBAR, ME),
            Some(snap(Some(7), &[]))
        );
    }

    #[test]
    fn a_raise_holds_for_three_seconds_unless_the_user_clicks() {
        let t0 = Instant::now();
        let at = |ms| t0 + Duration::from_millis(ms);
        // Chrome finished activating and covered the sidebar again: raise again.
        assert!(hold_up(Some(t0), None, true, at(900)));
        assert!(hold_up(
            Some(t0),
            Some(at(0) - Duration::from_millis(1)),
            true,
            at(900)
        ));
        // Not covered, held too long, or the user clicked since: leave it.
        assert!(!hold_up(Some(t0), None, false, at(900)));
        assert!(!hold_up(Some(t0), None, true, at(3000)));
        assert!(!hold_up(Some(t0), Some(at(500)), true, at(900)));
        assert!(!hold_up(None, None, true, at(900)));
    }

    #[test]
    fn raise_rules() {
        let chrome_behind = snap(Some(5), &[]);
        let chrome_front = snap(Some(1), &[1]);
        // First poll.
        assert!(!should_raise(None, &chrome_front, false));
        // 1. Chrome jumps from behind to the front (open), no click.
        assert!(should_raise(Some(&chrome_behind), &chrome_front, false));
        // 2. Chrome keeps covering, the user clicks Terminal: front changes to 5.
        assert!(should_raise(
            Some(&chrome_front),
            &snap(Some(5), &[1]),
            true
        ));
        // 3. The user clicks Chrome itself.
        assert!(!should_raise(Some(&chrome_behind), &chrome_front, true));
        assert!(!should_raise(
            Some(&snap(Some(5), &[1])),
            &chrome_front,
            true
        ));
        // 4. Cmd-Tab to Chrome, no click.
        assert!(should_raise(
            Some(&snap(Some(5), &[1])),
            &chrome_front,
            false
        ));
        // Nothing covers: never.
        assert!(!should_raise(
            Some(&chrome_front),
            &snap(Some(5), &[]),
            false
        ));
        // No event: no repeat.
        assert!(!should_raise(Some(&chrome_front), &chrome_front, false));
        assert!(!should_raise(
            Some(&snap(Some(5), &[1])),
            &snap(Some(5), &[1]),
            false
        ));
    }
}
