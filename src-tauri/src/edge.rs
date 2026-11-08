//! Right sidebar ("dispatch desk").
//!
//! A full-height panel flush with the right side of the display's work area (below the menu bar,
//! beside the Dock). Two modes:
//! - **Unpinned** (default): slides in when the cursor rests on the right edge of the display it
//!   is on for 0.3 s (no mouse button held, so dragging a window to the edge never triggers it),
//!   or with the global shortcut ⌃⌥⌘T. Hides 0.4 s after the cursor leaves it, on Esc (a hotkey
//!   registered only while the panel is up) or after a row was clicked. When opened by the
//!   shortcut and never entered, it gives up after 8 s so the temporary Esc hotkey cannot linger.
//! - **Pinned** (📌 in the header, persisted): always shown, raised to `NSStatusWindowLevel` (25)
//!   so it stays above normal windows (0), floating/utility windows and other apps' "always on
//!   top" windows (3), modal panels (8), the Dock (20) and the main menu (24), while pop-up and
//!   context menus (101), the screen saver and system alerts still cover it. Leaving, Esc and row
//!   clicks never hide it; Esc is not claimed at all. ⌃⌥⌘T moves it to the display under the
//!   cursor.
//! - **Window** (user 10-14, persisted): shown all the time like Pinned, but on the normal window
//!   level, so a report page or any other window can cover it; clicking it brings it back to the
//!   front (it never becomes key, so the page reports the press through `edge_bring_front`).
//!   In this mode, when a window (any app but Terminal, which dock.rs moves aside) starts covering
//!   the panel without a click in the last 1.5 s (a new window, or Chrome raised by `open`), the
//!   panel jumps back to the front once; windows the user raised themselves are left alone.
//!
//! The width (220–520 pt) is dragged from the panel's left edge and persisted by the caller.
//! The window cannot become key, so appearing never steals focus from the app being typed in.
//!
//! Cursor timing piggybacks on the click-through loop in `hit_test.rs` (`tick` is called on every
//! pass with the CoreGraphics cursor position and button state).

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager};

pub use crate::models::{EDGE_DEFAULT_WIDTH, EDGE_MAX_WIDTH, EDGE_MIN_WIDTH};

pub const EDGE_LABEL: &str = "edge";
const DWELL: Duration = Duration::from_millis(300);
const LEAVE_GRACE: Duration = Duration::from_millis(400);
const SHORTCUT_TIMEOUT: Duration = Duration::from_secs(8);
const HIDE_ANIMATION: Duration = Duration::from_millis(170);
const MONITOR_REFRESH: Duration = Duration::from_secs(2);
/// The cursor counts as "at the edge" within this many points of a display's left or right side.
const EDGE_SLOP: f64 = 1.5;
/// AppKit window levels (`NSWindowLevel`, see the module doc for why 25).
const LEVEL_FLOATING: isize = 3;
const LEVEL_PINNED: isize = 25;
const LEVEL_NORMAL: isize = 0;

static TOGGLE_REQUEST: AtomicBool = AtomicBool::new(false);
static ESC_REQUEST: AtomicBool = AtomicBool::new(false);
static CLOSE_REQUEST: AtomicBool = AtomicBool::new(false);
static PINNED: AtomicBool = AtomicBool::new(false);
static PIN_CHANGED: AtomicBool = AtomicBool::new(false);
/// Pinned on the normal window level (Window mode); only meaningful while `PINNED`.
static WINDOWED: AtomicBool = AtomicBool::new(false);
static PANEL_WIDTH: AtomicU32 = AtomicU32::new(EDGE_DEFAULT_WIDTH);
/// Which side the panel lives on (user 10-14): whichever edge the cursor last opened it from.
/// Pinned locks it there; the shortcut uses it too.
static LEFT: AtomicBool = AtomicBool::new(false);

pub fn is_left() -> bool {
    LEFT.load(Ordering::SeqCst)
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && x <= self.x + self.width && y >= self.y && y <= self.y + self.height
    }
}

/// A display's full bounds (edge detection) and its work area (panel placement), in points.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Display {
    pub bounds: Rect,
    pub work: Rect,
}

/// The display whose left or right edge the cursor rests on, if any, and whether it is the left.
pub fn edge_display(displays: &[Display], x: f64, y: f64) -> Option<(Display, bool)> {
    displays.iter().copied().find_map(|display| {
        let b = display.bounds;
        if y < b.y || y >= b.y + b.height {
            return None;
        }
        if x <= b.x + b.width && x >= b.x + b.width - EDGE_SLOP {
            Some((display, false))
        } else if x >= b.x && x <= b.x + EDGE_SLOP {
            Some((display, true))
        } else {
            None
        }
    })
}

pub fn display_at(displays: &[Display], x: f64, y: f64) -> Option<Display> {
    displays
        .iter()
        .copied()
        .find(|display| display.bounds.contains(x, y))
        .or_else(|| displays.first().copied())
}

pub fn clamp_width(width: f64) -> u32 {
    if !width.is_finite() {
        return EDGE_DEFAULT_WIDTH;
    }
    (width.round() as i64).clamp(EDGE_MIN_WIDTH as i64, EDGE_MAX_WIDTH as i64) as u32
}

/// Full height of the work area, flush with its left or right side; never wider than the work area.
pub fn sidebar_rect(work: Rect, width: f64, left: bool) -> Rect {
    let width = width.min(work.width).max(1.0);
    let x = if left {
        work.x
    } else {
        work.x + work.width - width
    };
    Rect {
        x,
        y: work.y,
        width,
        height: work.height,
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Opened {
    Hover,
    Shortcut,
    Pinned,
}

pub struct EdgeState {
    displays: Vec<Display>,
    displays_at: Option<Instant>,
    dwell_since: Option<Instant>,
    /// After a hide the cursor must leave the edge before it can trigger again.
    rearm_needed: bool,
    open: Option<Opened>,
    opened_at: Instant,
    entered: bool,
    outside_since: Option<Instant>,
    /// A point on the display the panel belongs to (the cursor when it opened).
    anchor: (f64, f64),
    rect: Option<Rect>,
    hide_at: Option<Instant>,
    dock: crate::dock::DockState,
}

impl EdgeState {
    pub fn new() -> Self {
        Self {
            displays: Vec::new(),
            displays_at: None,
            dwell_since: None,
            rearm_needed: false,
            open: None,
            opened_at: Instant::now(),
            entered: false,
            outside_since: None,
            anchor: (0.0, 0.0),
            rect: None,
            hide_at: None,
            dock: crate::dock::DockState::new(),
        }
    }
}

fn refresh_displays(app: &AppHandle, state: &mut EdgeState) {
    if state
        .displays_at
        .is_some_and(|at| at.elapsed() < MONITOR_REFRESH)
    {
        return;
    }
    state.displays_at = Some(Instant::now());
    if let Ok(monitors) = app.available_monitors() {
        state.displays = monitors
            .iter()
            .map(|monitor| {
                let scale = monitor.scale_factor().max(0.1);
                let bounds = Rect {
                    x: monitor.position().x as f64 / scale,
                    y: monitor.position().y as f64 / scale,
                    width: monitor.size().width as f64 / scale,
                    height: monitor.size().height as f64 / scale,
                };
                let area = monitor.work_area();
                let work = Rect {
                    x: area.position.x as f64 / scale,
                    y: area.position.y as f64 / scale,
                    width: area.size.width as f64 / scale,
                    height: area.size.height as f64 / scale,
                };
                // A zero work area (never seen, but cheap to guard) falls back to the bounds.
                let work = if work.width >= 100.0 && work.height >= 100.0 {
                    work
                } else {
                    bounds
                };
                Display { bounds, work }
            })
            .collect();
    }
}

fn target_rect(state: &EdgeState) -> Option<Rect> {
    let display = display_at(&state.displays, state.anchor.0, state.anchor.1)?;
    Some(sidebar_rect(
        display.work,
        PANEL_WIDTH.load(Ordering::SeqCst) as f64,
        is_left(),
    ))
}

fn apply_rect(app: &AppHandle, rect: Rect) {
    if let Some(window) = app.get_webview_window(EDGE_LABEL) {
        // Right-anchored: when growing, move first so the right side never pokes off screen;
        // when shrinking, resize first. Left-anchored keeps its x, so the order is the same.
        let grows = window
            .inner_size()
            .ok()
            .zip(window.scale_factor().ok())
            .is_none_or(|(size, scale)| rect.width >= size.width as f64 / scale);
        if grows {
            let _ = window.set_position(LogicalPosition::new(rect.x, rect.y));
            let _ = window.set_size(LogicalSize::new(rect.width, rect.height));
        } else {
            let _ = window.set_size(LogicalSize::new(rect.width, rect.height));
            let _ = window.set_position(LogicalPosition::new(rect.x, rect.y));
        }
    }
}

/// The orb steps aside while the panel is out (user 10-14): the panel already shows everything
/// the orb does. Only an orb this module hid comes back, so a tray "hide" in between sticks.
static ORB_HIDDEN: AtomicBool = AtomicBool::new(false);

fn hide_orb(app: &AppHandle) {
    let Some(orb) = app.get_webview_window("widget") else {
        return;
    };
    if orb.is_visible().unwrap_or(false) && orb.hide().is_ok() {
        ORB_HIDDEN.store(true, Ordering::SeqCst);
    }
}

fn restore_orb(app: &AppHandle) {
    if ORB_HIDDEN.swap(false, Ordering::SeqCst) {
        if let Some(orb) = app.get_webview_window("widget") {
            let _ = orb.show();
        }
    }
}

/// The user changed the orb's visibility themselves: that wins over a pending restore.
pub fn forget_hidden_orb() {
    ORB_HIDDEN.store(false, Ordering::SeqCst);
}

fn show(app: &AppHandle, state: &mut EdgeState, how: Opened, cursor: (f64, f64), left: bool) {
    let Some(window) = app.get_webview_window(EDGE_LABEL) else {
        return;
    };
    if LEFT.swap(left, Ordering::SeqCst) != left {
        crate::remember_edge_side(app, left);
    }
    let _ = app.emit_to(EDGE_LABEL, "edge-side", left);
    state.anchor = cursor;
    let Some(rect) = target_rect(state) else {
        return;
    };
    apply_rect(app, rect);
    // The window was built non-focusable: ordering it front never makes it key, so the user's
    // typing stays where it was.
    let _ = window.show();
    hide_orb(app);
    let _ = app.emit_to(EDGE_LABEL, "edge-show", ());
    state.open = Some(how);
    state.opened_at = Instant::now();
    state.entered = how == Opened::Hover && rect.contains(cursor.0, cursor.1);
    state.outside_since = None;
    state.rect = Some(rect);
    state.hide_at = None;
    set_escape_hotkey(app, how != Opened::Pinned);
}

fn begin_hide(app: &AppHandle, state: &mut EdgeState) {
    if state.open.is_none() {
        return;
    }
    state.open = None;
    state.rect = None;
    state.rearm_needed = true;
    state.dwell_since = None;
    state.hide_at = Some(Instant::now() + HIDE_ANIMATION);
    let _ = app.emit_to(EDGE_LABEL, "edge-hide", ());
    restore_orb(app);
    set_escape_hotkey(app, false);
}

/// One pass of the cursor loop. `cursor` is in global points (top-left of the main display).
pub fn tick(app: &AppHandle, state: &mut EdgeState, cursor: Option<(f64, f64)>, button_down: bool) {
    if button_down {
        state.dock.note_press();
    }
    if let Some(at) = state.hide_at {
        if Instant::now() >= at {
            state.hide_at = None;
            if state.open.is_none() {
                if let Some(window) = app.get_webview_window(EDGE_LABEL) {
                    let _ = window.hide();
                }
            }
        }
    }
    let Some(cursor) = cursor else { return };
    refresh_displays(app, state);
    let pinned = PINNED.load(Ordering::SeqCst);

    if PIN_CHANGED.swap(false, Ordering::SeqCst) {
        apply_level(app, pinned, pinned && WINDOWED.load(Ordering::SeqCst));
        if pinned {
            if state.open.is_some() {
                state.open = Some(Opened::Pinned);
                set_escape_hotkey(app, false);
            }
        } else if state.open.is_some() {
            // Unpinning from the panel's own button: the cursor is inside, so it now hides as soon
            // as the cursor leaves, like a hover-opened panel.
            state.open = Some(Opened::Hover);
            state.entered = state
                .rect
                .is_some_and(|rect| rect.contains(cursor.0, cursor.1));
            state.outside_since = None;
            set_escape_hotkey(app, true);
        }
    }

    if TOGGLE_REQUEST.swap(false, Ordering::SeqCst) {
        if pinned {
            // Pinned never hides; the shortcut brings it to the display under the cursor.
            if state.open.is_some() {
                state.anchor = cursor;
            }
        } else if state.open.is_some() {
            begin_hide(app, state);
            return;
        } else {
            show(app, state, Opened::Shortcut, cursor, is_left());
            return;
        }
    }
    let esc = ESC_REQUEST.swap(false, Ordering::SeqCst);
    let close = CLOSE_REQUEST.swap(false, Ordering::SeqCst);
    if (esc || close) && !pinned {
        begin_hide(app, state);
        return;
    }
    if pinned && state.open.is_none() {
        show(app, state, Opened::Pinned, cursor, is_left());
        return;
    }

    if let Some(how) = state.open {
        // Follows width drags, Dock / resolution changes and ⌃⌥⌘T moves while open.
        if let Some(next) = target_rect(state) {
            if state.rect != Some(next) {
                apply_rect(app, next);
                state.rect = Some(next);
            }
        }
        if how == Opened::Pinned {
            // Always shown: Terminal windows fill the rest of the display (see dock.rs).
            if let (Some(rect), Some(display)) = (
                state.rect,
                display_at(&state.displays, state.anchor.0, state.anchor.1),
            ) {
                if crate::dock::tick(
                    &mut state.dock,
                    crate::dock::rest_area(display.work, rect, is_left()),
                    display.bounds,
                    rect,
                    WINDOWED.load(Ordering::SeqCst),
                ) {
                    // A new window landed on the panel (e.g. a report page opened full width).
                    raise_panel(app);
                }
            }
            return;
        }
        state.dock.reset();
        let inside = state
            .rect
            .is_some_and(|rect| rect.contains(cursor.0, cursor.1));
        if inside {
            state.entered = true;
            state.outside_since = None;
        } else if state.entered || how == Opened::Hover {
            // Holding the button (e.g. selecting text, dragging the width) never counts as leaving.
            if !button_down {
                let since = *state.outside_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= LEAVE_GRACE {
                    begin_hide(app, state);
                }
            } else {
                state.outside_since = None;
            }
        } else if state.opened_at.elapsed() >= SHORTCUT_TIMEOUT {
            begin_hide(app, state);
        }
        return;
    }

    let Some((_, left)) = edge_display(&state.displays, cursor.0, cursor.1) else {
        state.rearm_needed = false;
        state.dwell_since = None;
        return;
    };
    if button_down || state.rearm_needed {
        state.dwell_since = None;
        return;
    }
    let since = *state.dwell_since.get_or_insert_with(Instant::now);
    if since.elapsed() >= DWELL {
        state.dwell_since = None;
        show(app, state, Opened::Hover, cursor, left);
    }
}

/// Startup values from the preferences; call before `create_window`.
pub fn init(pinned: bool, windowed: bool, width: u32, left: bool) {
    PANEL_WIDTH.store(clamp_width(width as f64), Ordering::SeqCst);
    LEFT.store(left, Ordering::SeqCst);
    set_mode(pinned, windowed);
}

/// `pinned` = always shown; `windowed` puts the always-shown panel on the normal window level.
pub fn set_mode(pinned: bool, windowed: bool) {
    WINDOWED.store(windowed, Ordering::SeqCst);
    PINNED.store(pinned, Ordering::SeqCst);
    PIN_CHANGED.store(true, Ordering::SeqCst);
}

/// Sidebar text size: page zoom of the panel's webview, `percent` of the default.
pub fn apply_font(app: &AppHandle, percent: u32) {
    if let Some(window) = app.get_webview_window(EDGE_LABEL) {
        let _ = window.set_zoom(percent as f64 / 100.0);
    }
}

/// Applied by the cursor loop on its next pass (≤ 30 ms), live while dragging.
pub fn set_width(width: f64) -> u32 {
    let width = clamp_width(width);
    PANEL_WIDTH.store(width, Ordering::SeqCst);
    width
}

/// A row was clicked (or the panel asked to close itself). Ignored while pinned.
#[tauri::command]
pub fn edge_panel_close() {
    CLOSE_REQUEST.store(true, Ordering::SeqCst);
}

/// Raises the pinned panel above every app window, puts the Window-mode panel among ordinary
/// windows, or puts it back on the floating level.
fn apply_level(app: &AppHandle, pinned: bool, windowed: bool) {
    #[cfg(target_os = "macos")]
    {
        let Some(window) = app.get_webview_window(EDGE_LABEL) else {
            return;
        };
        let _ = app.run_on_main_thread(move || {
            let Ok(ns_window) = window.ns_window() else {
                return;
            };
            if ns_window.is_null() {
                return;
            }
            let level = if windowed {
                LEVEL_NORMAL
            } else if pinned {
                LEVEL_PINNED
            } else {
                LEVEL_FLOATING
            };
            // SAFETY: `ns_window` is this window's live NSWindow, messaged on the main thread.
            unsafe {
                let object = &*(ns_window as *mut objc2::runtime::AnyObject);
                let _: () = objc2::msg_send![object, setLevel: level];
                if windowed {
                    let _: () = objc2::msg_send![object, orderFrontRegardless];
                }
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, pinned, windowed);
}

/// Window mode: a press on the panel (only reaches it where it is not covered) brings it above the
/// windows covering the rest of it, without taking focus from the app being typed in.
#[tauri::command]
pub fn edge_bring_front(app: AppHandle) {
    if !(PINNED.load(Ordering::SeqCst) && WINDOWED.load(Ordering::SeqCst)) {
        return;
    }
    raise_panel(&app);
}

/// The sidebar is built non-focusable so it never steals typing. The manual-subscription editor
/// is the one place that needs a keyboard, so it asks for key focus while it is open and gives it
/// back on close.
#[tauri::command]
pub fn edge_set_typing(app: AppHandle, on: bool) {
    let Some(window) = app.get_webview_window(EDGE_LABEL) else {
        return;
    };
    let _ = window.set_focusable(on);
    if on {
        let _ = window.set_focus();
    }
}

/// `orderFrontRegardless` on the panel (no key focus). Callers check the mode.
pub(crate) fn raise_panel(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let Some(window) = app.get_webview_window(EDGE_LABEL) else {
            return;
        };
        let _ = app.run_on_main_thread(move || {
            let Ok(ns_window) = window.ns_window() else {
                return;
            };
            if ns_window.is_null() {
                return;
            }
            // SAFETY: live NSWindow, main thread.
            unsafe {
                let object = &*(ns_window as *mut objc2::runtime::AnyObject);
                let _: () = objc2::msg_send![object, orderFrontRegardless];
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

/// Builds the hidden panel window. Called once from `setup`.
pub fn create_window(app: &tauri::App) -> tauri::Result<()> {
    let window = tauri::WebviewWindowBuilder::new(
        app,
        EDGE_LABEL,
        tauri::WebviewUrl::App("index.html".into()),
    )
    .title("CC Quota Windows")
    .inner_size(EDGE_DEFAULT_WIDTH as f64, 600.0)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(false)
    .resizable(false)
    .focusable(false)
    .focused(false)
    .visible(false)
    .accept_first_mouse(true)
    .visible_on_all_workspaces(true)
    .build()?;
    let _ = window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
    // Said explicitly, AppKit hit-tests the whole frame; left unset, clicks on the see-through panel
    // background fall to whatever is below (10-14: the wallpaper → macOS "reveal desktop").
    let _ = window.set_ignore_cursor_events(false);
    #[cfg(target_os = "macos")]
    {
        // Also show beside full-screen apps (NSWindowCollectionBehaviorFullScreenAuxiliary).
        let handle = window.clone();
        let _ = app.run_on_main_thread(move || {
            let Ok(ns_window) = handle.ns_window() else {
                return;
            };
            if ns_window.is_null() {
                return;
            }
            // SAFETY: live NSWindow, main thread; NSWindowCollectionBehavior is an NSUInteger.
            unsafe {
                let object = &*(ns_window as *mut objc2::runtime::AnyObject);
                let current: usize = objc2::msg_send![object, collectionBehavior];
                let _: () =
                    objc2::msg_send![object, setCollectionBehavior: current | (1usize << 8)];
            }
        });
    }
    Ok(())
}

// ---- Global hotkeys (Carbon `RegisterEventHotKey`: no Accessibility permission needed). ----

/// ⌃⌥⌘T. `kVK_ANSI_T` = 17; Carbon modifier bits: cmd 0x100, option 0x800, control 0x1000.
pub const SHORTCUT_LABEL: &str = "⌃⌥⌘T";
const SHORTCUT_KEY: u32 = 17;
const SHORTCUT_MODIFIERS: u32 = 0x1000 | 0x0800 | 0x0100;
const ESCAPE_KEY: u32 = 53;
const HOTKEY_TOGGLE: u32 = 1;
const HOTKEY_ESCAPE: u32 = 2;
static ESCAPE_REF: AtomicUsize = AtomicUsize::new(0);

#[cfg(target_os = "macos")]
mod carbon {
    use std::ffi::c_void;

    pub type OSStatus = i32;
    pub const SIGNATURE: u32 = u32::from_be_bytes(*b"ccqt");
    pub const EVENT_CLASS_KEYBOARD: u32 = u32::from_be_bytes(*b"keyb");
    pub const EVENT_HOTKEY_PRESSED: u32 = 5;
    pub const PARAM_DIRECT_OBJECT: u32 = u32::from_be_bytes(*b"----");
    pub const TYPE_HOTKEY_ID: u32 = u32::from_be_bytes(*b"hkid");

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    pub struct EventHotKeyID {
        pub signature: u32,
        pub id: u32,
    }

    #[repr(C)]
    pub struct EventTypeSpec {
        pub event_class: u32,
        pub event_kind: u32,
    }

    pub type Handler = extern "C" fn(*mut c_void, *mut c_void, *mut c_void) -> OSStatus;

    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        pub fn GetApplicationEventTarget() -> *mut c_void;
        pub fn InstallEventHandler(
            target: *mut c_void,
            handler: Handler,
            num_types: usize,
            list: *const EventTypeSpec,
            user_data: *mut c_void,
            out_ref: *mut *mut c_void,
        ) -> OSStatus;
        pub fn RegisterEventHotKey(
            key_code: u32,
            modifiers: u32,
            id: EventHotKeyID,
            target: *mut c_void,
            options: u32,
            out_ref: *mut *mut c_void,
        ) -> OSStatus;
        pub fn UnregisterEventHotKey(hotkey: *mut c_void) -> OSStatus;
        pub fn GetEventParameter(
            event: *mut c_void,
            name: u32,
            desired_type: u32,
            actual_type: *mut u32,
            buffer_size: usize,
            actual_size: *mut usize,
            data: *mut c_void,
        ) -> OSStatus;
    }
}

#[cfg(target_os = "macos")]
extern "C" fn hotkey_handler(
    _: *mut std::ffi::c_void,
    event: *mut std::ffi::c_void,
    _: *mut std::ffi::c_void,
) -> i32 {
    let mut id = carbon::EventHotKeyID::default();
    // SAFETY: `id` is a properly sized, writable EventHotKeyID; the event comes from Carbon.
    let status = unsafe {
        carbon::GetEventParameter(
            event,
            carbon::PARAM_DIRECT_OBJECT,
            carbon::TYPE_HOTKEY_ID,
            std::ptr::null_mut(),
            std::mem::size_of::<carbon::EventHotKeyID>(),
            std::ptr::null_mut(),
            &mut id as *mut _ as *mut std::ffi::c_void,
        )
    };
    if status == 0 && id.signature == carbon::SIGNATURE {
        match id.id {
            HOTKEY_TOGGLE => TOGGLE_REQUEST.store(true, Ordering::SeqCst),
            HOTKEY_ESCAPE => ESC_REQUEST.store(true, Ordering::SeqCst),
            _ => {}
        }
    }
    0
}

/// Installs the handler and the ⌃⌥⌘T hotkey. Must run on the main thread (`setup` does).
/// Returns false when the combination is taken by another app.
#[cfg(target_os = "macos")]
pub fn install_hotkeys() -> bool {
    let spec = carbon::EventTypeSpec {
        event_class: carbon::EVENT_CLASS_KEYBOARD,
        event_kind: carbon::EVENT_HOTKEY_PRESSED,
    };
    let mut handler_ref = std::ptr::null_mut();
    let mut hotkey_ref = std::ptr::null_mut();
    // SAFETY: plain Carbon calls with valid pointers; the handler is a 'static extern fn.
    unsafe {
        let target = carbon::GetApplicationEventTarget();
        if carbon::InstallEventHandler(
            target,
            hotkey_handler,
            1,
            &spec,
            std::ptr::null_mut(),
            &mut handler_ref,
        ) != 0
        {
            return false;
        }
        carbon::RegisterEventHotKey(
            SHORTCUT_KEY,
            SHORTCUT_MODIFIERS,
            carbon::EventHotKeyID {
                signature: carbon::SIGNATURE,
                id: HOTKEY_TOGGLE,
            },
            target,
            0,
            &mut hotkey_ref,
        ) == 0
    }
}

#[cfg(not(target_os = "macos"))]
pub fn install_hotkeys() -> bool {
    false
}

/// Esc is only claimed while the panel is up, so it never shadows Esc elsewhere for long.
fn set_escape_hotkey(app: &AppHandle, on: bool) {
    #[cfg(target_os = "macos")]
    {
        let _ = app.run_on_main_thread(move || {
            let current = ESCAPE_REF.load(Ordering::SeqCst);
            // SAFETY: the stored pointer is the EventHotKeyRef returned by RegisterEventHotKey.
            unsafe {
                if on && current == 0 {
                    let mut hotkey_ref = std::ptr::null_mut();
                    let status = carbon::RegisterEventHotKey(
                        ESCAPE_KEY,
                        0,
                        carbon::EventHotKeyID {
                            signature: carbon::SIGNATURE,
                            id: HOTKEY_ESCAPE,
                        },
                        carbon::GetApplicationEventTarget(),
                        0,
                        &mut hotkey_ref,
                    );
                    if status == 0 {
                        ESCAPE_REF.store(hotkey_ref as usize, Ordering::SeqCst);
                    }
                } else if !on && current != 0 {
                    carbon::UnregisterEventHotKey(current as *mut std::ffi::c_void);
                    ESCAPE_REF.store(0, Ordering::SeqCst);
                }
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, on);
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAIN_BOUNDS: Rect = Rect {
        x: 0.0,
        y: 0.0,
        width: 1728.0,
        height: 1117.0,
    };
    /// Menu bar 33 pt, Dock at the bottom 60 pt.
    const MAIN_WORK: Rect = Rect {
        x: 0.0,
        y: 33.0,
        width: 1728.0,
        height: 1024.0,
    };
    const MAIN: Display = Display {
        bounds: MAIN_BOUNDS,
        work: MAIN_WORK,
    };
    const RIGHT_BOUNDS: Rect = Rect {
        x: 1728.0,
        y: -200.0,
        width: 2560.0,
        height: 1440.0,
    };
    const RIGHT: Display = Display {
        bounds: RIGHT_BOUNDS,
        work: Rect {
            x: 1728.0,
            y: -175.0,
            width: 2560.0,
            height: 1415.0,
        },
    };

    #[test]
    fn edge_detection_per_display() {
        assert_eq!(edge_display(&[MAIN], 1727.9, 500.0), Some((MAIN, false)));
        assert_eq!(edge_display(&[MAIN], 1720.0, 500.0), None);
        assert_eq!(
            edge_display(&[MAIN], 0.5, 500.0),
            Some((MAIN, true)),
            "left edge too"
        );
        assert_eq!(edge_display(&[MAIN], 8.0, 500.0), None);
        assert_eq!(
            edge_display(&[MAIN, RIGHT], 4287.5, 0.0),
            Some((RIGHT, false))
        );
        assert_eq!(
            edge_display(&[MAIN, RIGHT], 4287.5, 1300.0),
            None,
            "below that display"
        );
    }

    #[test]
    fn sidebar_spans_the_work_area_flush_right() {
        let rect = sidebar_rect(MAIN_WORK, 320.0, false);
        assert_eq!(rect.x + rect.width, 1728.0);
        assert_eq!(
            (rect.y, rect.height),
            (33.0, 1024.0),
            "below the menu bar, above the Dock"
        );
        assert!(
            rect.contains(1727.0, 500.0),
            "the resting cursor is inside the panel"
        );
        let other = sidebar_rect(RIGHT.work, 520.0, false);
        assert_eq!(
            (other.x, other.y, other.width, other.height),
            (4288.0 - 520.0, -175.0, 520.0, 1415.0)
        );
        let tiny = sidebar_rect(
            Rect {
                x: 0.0,
                y: 0.0,
                width: 200.0,
                height: 300.0,
            },
            320.0,
            false,
        );
        assert_eq!(tiny.width, 200.0, "never wider than the display");
        let left = sidebar_rect(MAIN_WORK, 320.0, true);
        assert_eq!((left.x, left.width), (MAIN_WORK.x, 320.0), "flush left");
        assert!(
            left.contains(0.5, 500.0),
            "the resting cursor is inside the left panel"
        );
    }

    #[test]
    fn width_is_clamped() {
        assert_eq!(clamp_width(100.0), EDGE_MIN_WIDTH);
        assert_eq!(clamp_width(900.0), EDGE_MAX_WIDTH);
        assert_eq!(clamp_width(333.4), 333);
        assert_eq!(clamp_width(f64::NAN), EDGE_DEFAULT_WIDTH);
    }

    #[test]
    fn display_lookup_falls_back_to_the_first() {
        assert_eq!(display_at(&[MAIN, RIGHT], 2000.0, 100.0), Some(RIGHT));
        assert_eq!(display_at(&[MAIN, RIGHT], -50.0, -50.0), Some(MAIN));
    }
}
