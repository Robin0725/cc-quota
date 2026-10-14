//! Click-through for the transparent parts of the floating window.
//!
//! macOS decides per window, not per pixel, whether a click lands: a transparent webview still
//! swallows every click inside its rectangle. So the front end reports the rounded rectangles it
//! actually draws (orb, badge, windows strip, panel), and a small background loop watches the
//! global cursor: outside every shape the window ignores the mouse (clicks fall through to
//! whatever is underneath), inside one it takes the mouse again. The loop flips the NSWindow flag
//! only when the answer changes.
//!
//! The user's "lock" preference (full click-through) always wins: while locked the loop stands
//! still and never re-enables the mouse.

use serde::Deserialize;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// One drawn shape in window coordinates (CSS px = logical points).
#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
pub struct HitRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub radius: f64,
}

/// Extra reach around each shape, in points. Small enough that "near but not on" still passes
/// through; large enough to absorb the ±0.5pt rounding of the window origin.
pub const TOLERANCE: f64 = 1.0;
const POLL: Duration = Duration::from_millis(30);

static REGIONS: Mutex<Vec<HitRect>> = Mutex::new(Vec::new());
static LOCKED: AtomicBool = AtomicBool::new(false);
/// Bumped whenever something else sets the ignore flag, so the loop re-applies its own answer.
static EPOCH: AtomicU64 = AtomicU64::new(0);

/// Is (px, py) inside the rounded rectangle, grown by `tolerance` on every side?
pub fn hit_rect(rect: &HitRect, px: f64, py: f64, tolerance: f64) -> bool {
    if !(rect.width > 0.0 && rect.height > 0.0) {
        return false;
    }
    let left = rect.x - tolerance;
    let top = rect.y - tolerance;
    let right = rect.x + rect.width + tolerance;
    let bottom = rect.y + rect.height + tolerance;
    if px < left || px > right || py < top || py > bottom {
        return false;
    }
    let radius = rect
        .radius
        .max(0.0)
        .min(rect.width / 2.0)
        .min(rect.height / 2.0);
    if radius <= 0.0 {
        return true;
    }
    let dx = (rect.x + radius - px)
        .max(px - (rect.x + rect.width - radius))
        .max(0.0);
    let dy = (rect.y + radius - py)
        .max(py - (rect.y + rect.height - radius))
        .max(0.0);
    dx * dx + dy * dy <= (radius + tolerance) * (radius + tolerance)
}

pub fn hit_any(rects: &[HitRect], px: f64, py: f64, tolerance: f64) -> bool {
    rects.iter().any(|rect| hit_rect(rect, px, py, tolerance))
}

/// Called by `apply_lock`: records the lock and tells the loop its last answer is stale.
pub fn note_lock(locked: bool) {
    LOCKED.store(locked, Ordering::SeqCst);
    EPOCH.fetch_add(1, Ordering::SeqCst);
}

#[tauri::command]
pub fn set_hit_regions(regions: Vec<HitRect>) {
    let clean: Vec<HitRect> = regions
        .into_iter()
        .filter(|rect| {
            [rect.x, rect.y, rect.width, rect.height, rect.radius]
                .iter()
                .all(|v| v.is_finite())
        })
        .take(32)
        .collect();
    if let Ok(mut current) = REGIONS.lock() {
        *current = clean;
    }
}

/// Global cursor in points, top-left of the main display — the same space tao reports window
/// origins in (after dividing by the window's scale). Read straight from CoreGraphics, which is
/// safe off the main thread, so an idle cursor costs the UI thread nothing.
#[cfg(target_os = "macos")]
fn cursor_points() -> Option<(f64, f64)> {
    use std::ffi::c_void;
    #[repr(C)]
    struct CGPoint {
        x: f64,
        y: f64,
    }
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventCreate(source: *const c_void) -> *mut c_void;
        fn CGEventGetLocation(event: *mut c_void) -> CGPoint;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(value: *const c_void);
    }
    // SAFETY: a NULL source is documented; the event is released exactly once.
    unsafe {
        let event = CGEventCreate(std::ptr::null());
        if event.is_null() {
            return None;
        }
        let point = CGEventGetLocation(event);
        CFRelease(event as *const c_void);
        Some((point.x, point.y))
    }
}

#[cfg(not(target_os = "macos"))]
fn cursor_points() -> Option<(f64, f64)> {
    None
}

/// Is the left mouse button held right now (any app)? Safe off the main thread.
#[cfg(target_os = "macos")]
fn left_button_down() -> bool {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceButtonState(state: i32, button: u32) -> bool;
    }
    // kCGEventSourceStateCombinedSessionState = 0, kCGMouseButtonLeft = 0.
    // SAFETY: plain query, no pointers.
    unsafe { CGEventSourceButtonState(0, 0) }
}

#[cfg(not(target_os = "macos"))]
fn left_button_down() -> bool {
    false
}

/// Starts the cursor loop (30 ms). Each pass: feed the right-edge panel, then decide the widget's
/// click-through. The widget is only asked for its origin when the cursor moved or its shapes
/// changed (and every half second, to catch programmatic moves), for visibility every quarter
/// second. While the left button is held the widget never switches to click-through, so a drag
/// or a resize that outruns the window cannot lose the mouse halfway.
pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        let mut applied: Option<bool> = None;
        let mut seen_epoch = EPOCH.load(Ordering::SeqCst);
        let mut last_cursor: Option<(f64, f64)> = None;
        let mut origin: Option<(f64, f64)> = None;
        let mut visible = false;
        let mut last_regions: Vec<HitRect> = Vec::new();
        let mut edge_state = crate::edge::EdgeState::new();
        let mut tick: u64 = 0;
        loop {
            std::thread::sleep(POLL);
            tick = tick.wrapping_add(1);
            let cursor = cursor_points();
            let button_down = left_button_down();
            crate::edge::tick(&app, &mut edge_state, cursor, button_down);

            let epoch = EPOCH.load(Ordering::SeqCst);
            let mut force = false;
            if epoch != seen_epoch {
                seen_epoch = epoch;
                applied = None;
                force = true;
            }
            let Some(window) = app.get_webview_window("widget") else {
                continue;
            };
            if force || tick % 8 == 1 {
                visible = window.is_visible().unwrap_or(false);
            }
            if LOCKED.load(Ordering::SeqCst) || !visible {
                applied = None;
                last_cursor = None;
                continue;
            }
            let regions = REGIONS
                .lock()
                .map(|value| value.clone())
                .unwrap_or_default();
            let moved = cursor != last_cursor;
            let reshaped = regions != last_regions;
            if !(moved || reshaped || force || applied.is_none() || tick.is_multiple_of(16)) {
                continue;
            }
            last_cursor = cursor;
            last_regions.clone_from(&regions);
            let inside = if regions.is_empty() {
                // Nothing reported yet: behave like before (whole window clickable).
                true
            } else {
                if let (Ok(position), Ok(scale)) = (window.outer_position(), window.scale_factor())
                {
                    if scale > 0.0 {
                        origin = Some((position.x as f64 / scale, position.y as f64 / scale));
                    }
                }
                match (cursor, origin) {
                    (Some((cx, cy)), Some((ox, oy))) => {
                        hit_any(&regions, cx - ox, cy - oy, TOLERANCE)
                    }
                    // Unknown cursor or window: never leave the orb unclickable.
                    _ => true,
                }
            };
            let ignore = !(inside || button_down && applied == Some(false));
            if applied != Some(ignore) && window.set_ignore_cursor_events(ignore).is_ok() {
                applied = Some(ignore);
                let _ = app.emit_to("widget", "pointer-region", !ignore);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn orb() -> HitRect {
        HitRect {
            x: 10.0,
            y: 10.0,
            width: 80.0,
            height: 80.0,
            radius: 28.0,
        }
    }

    #[test]
    fn inside_edges_and_margin() {
        assert!(hit_rect(&orb(), 50.0, 50.0, TOLERANCE));
        assert!(hit_rect(&orb(), 10.0, 50.0, TOLERANCE));
        assert!(hit_rect(&orb(), 9.2, 50.0, TOLERANCE));
        assert!(!hit_rect(&orb(), 8.5, 50.0, TOLERANCE));
        assert!(!hit_rect(&orb(), 3.0, 3.0, TOLERANCE));
        assert!(!hit_rect(&orb(), 95.0, 50.0, TOLERANCE));
    }

    #[test]
    fn rounded_corners_pass_through() {
        // Bounding-box corner of the orb: inside the square, outside the rounded shape.
        assert!(!hit_rect(&orb(), 12.0, 12.0, TOLERANCE));
        // Just inside the arc along the diagonal.
        let inset = 28.0 - 28.0 / 2f64.sqrt() + 0.5;
        assert!(hit_rect(&orb(), 10.0 + inset, 10.0 + inset, TOLERANCE));
    }

    #[test]
    fn radius_is_clamped_to_half_the_shorter_side() {
        let pill = HitRect {
            x: 0.0,
            y: 0.0,
            width: 20.0,
            height: 10.0,
            radius: 999.0,
        };
        assert!(hit_rect(&pill, 10.0, 5.0, 0.0));
        assert!(hit_rect(&pill, 5.0, 5.0, 0.0));
        assert!(!hit_rect(&pill, 0.5, 0.5, 0.0));
    }

    #[test]
    fn empty_and_degenerate() {
        assert!(!hit_any(&[], 1.0, 1.0, TOLERANCE));
        assert!(!hit_rect(
            &HitRect {
                x: 0.0,
                y: 0.0,
                width: 0.0,
                height: 10.0,
                radius: 0.0
            },
            0.0,
            5.0,
            TOLERANCE
        ));
        assert!(hit_any(
            &[
                orb(),
                HitRect {
                    x: 2.0,
                    y: 94.0,
                    width: 96.0,
                    height: 30.0,
                    radius: 12.0
                }
            ],
            50.0,
            100.0,
            TOLERANCE
        ));
    }
}
