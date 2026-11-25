# CC project summary

CC Quota 0.5.15 is a Tauri 2 macOS menu bar utility that reads the sign-in state Codex Desktop, Claude Code, and Kimi Code already keep locally, and queries each provider's quota service. Providers are registered rather than hardcoded, so support for another one is a descriptor and an adapter.

## Product behavior

- The menu bar renders one provider-coloured capsule for every signed-in provider in registry order.
- The 5-hour view keeps the exact percentage visually centered, with five small bottom dots representing remaining started hours. Left-clicking the status item switches to a weekly view with a compact reset countdown; right-clicking keeps the full menu.
- Weekly capsules preserve provider-coloured fill. At 20% or less they gain alternating top-down and bottom-up graduations every 2%, with a solid full-height white marker at 10%.
- The optional floating trigger is `100 × 100`. Clicking opens a `320 × 320` provider panel below it, or above when space requires, while keeping the trigger anchored.
- The floating trigger carries a small corner badge (`U2` = two Unity editors running; red, or a red `!` with no Unity, when memory use is above 85% or the data volume has under 30 GB free). The panel ends in a read-only "This Mac" card (memory, disk, up to four Unity rows); the panel grows by that card's height and re-anchors so the trigger stays put. Polls every 10 s collapsed, 3 s expanded; failed probes keep the last reading.
- Under the collapsed orb, a "Claude windows" strip lists every live Claude Code terminal (from `ps` + the hook files in `~/.claude/窗口状态/`), most urgent first: dots mode or list mode (toggle, remembered). Clicking one brings its Terminal.app tab forward via AppleScript (needs the Automation permission). Clicks on the transparent parts of the floating window fall through: the front end reports its drawn shapes and a Rust cursor loop toggles `set_ignore_cursor_events` (see `src-tauri/src/hit_test.rs`).
- Round 5: the orb has 小/中/大 sizes (right-click menu), the windows strip is freely resizable from its corner (content scrolls), each window shows a background count (subagent marker files + long-running shells) and a purple 等外援 state for external long jobs (codex exec / Unity batchmode / kimi / model generation / budu-build), with a machine-wide "Unity N · Codex N" line. A right-edge slide-out panel (`src-tauri/src/edge.rs`, window label `edge`) opens when the cursor rests on a display's right edge for 0.3 s or with ⌃⌥⌘T.
- Round 6 (2026-09-30): the edge panel became a **right sidebar**: full work-area height, flush right, content scrolls. 📌 pins it (persisted as `edgePinned`): always shown, raised to `NSStatusWindowLevel` (25) so it stays above normal, floating and other apps' always-on-top windows, the Dock and the menu bar, but under context menus (101) and system alerts; leaving, Esc and row clicks never hide it, ⌃⌥⌘T moves it to the display under the cursor. Width 220–520 pt dragged from its left edge (`edgeWidth`). At the very top a 在家/外出 switch reads/creates/deletes only `~/Library/Application Support/外出收件箱/外出中` (polled every 3 s, so `外出.sh` changes show up).
- Whenever a weekly window exists, the original 3px `border-left` accent rail reveals its remainder bottom-up on each detail card; the compact trigger borrows the same rail geometry without turning its focus outline into data. Hovering the trigger reveals the exact weekly figure, and weekly-only providers keep the visual edge even though the central number already carries the same value.
- The compact trigger follows the focused provider window when identifiable, otherwise the last assistant the user typed to; focusing CC keeps the previous provider.
- A present 5-hour window always wins, including a real 0%. Weekly quota is used only when the 5-hour window is absent.
- Transient provider failures retain the last good value as stale data in both the tray and floating window. A signed-out state clears old values.

## Safety boundary

- Credentials are read only for the quota request and are never copied into preferences.
- Responses are limited to 1 MB, auth files to 256 KB, and HTTP redirects are disabled.
- CC includes no telemetry, prompt collection, account mutation, or reset-credit redemption.

See `README.md`, `PRIVACY.md`, and `SECURITY.md` for public documentation.
