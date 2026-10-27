//! The task board ("任务看板"): a big window that shows `看板.json`, which a separate script
//! (`工具间/看板/看板.py`) writes from the existing ledgers. This module only *calls* the script,
//! *reads* the JSON it leaves behind and opens the files the cards point to; it never edits a card.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::process::Command;

pub const BOARD_LABEL: &str = "board";
const RUN_BUDGET: Duration = Duration::from_secs(60);

fn data_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".cache/claude-tools/看板/看板.json"))
}

fn script_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join("Documents/工具间/看板/看板.py"))
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BoardResult {
    /// The parsed JSON file, or `None` when it is missing or not valid JSON.
    pub data: Option<serde_json::Value>,
    /// The collector script is not installed (the window then only re-reads the JSON).
    pub script_missing: bool,
    /// The script was asked to run but did not finish OK.
    pub run_failed: bool,
}

/// Parses the file text; anything that is not a JSON object counts as "no data".
pub fn parse_board(text: &str) -> Option<serde_json::Value> {
    serde_json::from_str::<serde_json::Value>(text)
        .ok()
        .filter(|value| value.is_object())
}

/// Runs the collector once (low priority, no stdin), killed after `RUN_BUDGET`. True when it exited 0.
async fn run_script(script: &Path) -> bool {
    let Ok(mut child) = Command::new("/usr/bin/nice")
        .args(["-n", "10", "/usr/bin/python3"])
        .arg(script)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
    else {
        return false;
    };
    matches!(
        tokio::time::timeout(RUN_BUDGET, child.wait()).await,
        Ok(Ok(status)) if status.success()
    )
}

/// Reads the board. With `refresh`, runs the collector script first (when it exists).
#[tauri::command]
pub async fn get_board(refresh: bool) -> BoardResult {
    let script = script_path().filter(|path| path.is_file());
    let script_missing = script.is_none();
    let mut run_failed = false;
    if refresh {
        if let Some(script) = &script {
            run_failed = !run_script(script).await;
        }
    }
    let data = data_path()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| parse_board(&text));
    BoardResult {
        data,
        script_missing,
        run_failed,
    }
}

/// True only when `candidate` resolves to an existing file inside `root`.
pub fn is_inside(root: &Path, candidate: &Path) -> bool {
    match (root.canonicalize(), candidate.canonicalize()) {
        (Ok(root), Ok(candidate)) => candidate.starts_with(&root) && candidate.is_file(),
        _ => false,
    }
}

/// Opens a card's file with the default program, but only inside `~/Documents/`.
#[tauri::command]
pub async fn open_board_file(path: String) -> bool {
    let Some(root) = dirs::home_dir().map(|home| home.join("Documents")) else {
        return false;
    };
    let file = PathBuf::from(&path);
    if !is_inside(&root, &file) {
        return false;
    }
    Command::new("/usr/bin/open")
        .arg(&file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .is_ok()
}

/// Shows the board window, building it on first use.
#[tauri::command]
pub async fn open_board_window(app: AppHandle) -> bool {
    if let Some(window) = app.get_webview_window(BOARD_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        return window.set_focus().is_ok();
    }
    tauri::WebviewWindowBuilder::new(
        &app,
        BOARD_LABEL,
        tauri::WebviewUrl::App("index.html".into()),
    )
    .title("任务看板")
    .inner_size(1400.0, 860.0)
    .min_inner_size(900.0, 560.0)
    .resizable(true)
    .decorations(true)
    .always_on_top(false)
    .center()
    .build()
    .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_only_objects() {
        assert!(parse_board(r#"{"卡": []}"#).is_some());
        assert!(parse_board("[1]").is_none());
        assert!(parse_board("not json").is_none());
        assert!(parse_board("").is_none());
    }

    #[test]
    fn file_must_be_inside_root() {
        let base = std::env::temp_dir().join(format!("board-test-{}", std::process::id()));
        let inside = base.join("docs");
        std::fs::create_dir_all(&inside).unwrap();
        let file = inside.join("a.md");
        let outside = base.join("o.md");
        std::fs::write(&file, "x").unwrap();
        std::fs::write(&outside, "x").unwrap();
        assert!(is_inside(&inside, &file));
        assert!(!is_inside(&inside, &outside));
        assert!(!is_inside(&inside, &inside.join("../o.md")));
        assert!(!is_inside(&inside, &inside));
        let _ = std::fs::remove_dir_all(&base);
    }
}
