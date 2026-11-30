//! The task board ("任务看板"): the sidebar's task tab shows `看板.json`, which a separate script
//! (`工具间/看板/看板.py`) writes from the existing ledgers. This module *calls* that script, *reads*
//! the JSON it leaves behind and runs the whitelisted buttons of `派.py`; it never edits a card.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

const RUN_BUDGET: Duration = Duration::from_secs(60);
/// The launch button may start several command-desk windows and write a hand-off note; give it up to 90 s.
const ACTION_BUDGET: Duration = Duration::from_secs(90);
/// The only sub-commands the sidebar may pass to `派.py`.
pub const ACTIONS: [&str; 2] = ["启动", "知道了"];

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

fn dispatch_script_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join("Documents/工具间/看板/派.py"))
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct BoardActionResult {
    pub ok: bool,
    pub msg: String,
}

fn action_failed(msg: &str) -> BoardActionResult {
    BoardActionResult { ok: false, msg: msg.to_string() }
}

/// The last non-empty stdout line that is a JSON object with `ok` (bool) and `msg` (string).
pub fn parse_action_output(stdout: &str) -> Option<BoardActionResult> {
    let line = stdout.lines().rev().find(|line| !line.trim().is_empty())?;
    let value: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    let ok = value.get("ok")?.as_bool()?;
    let msg = value.get("msg").and_then(|msg| msg.as_str()).unwrap_or("").to_string();
    Some(BoardActionResult { ok, msg })
}

/// Runs `python3 派.py <action> <args…>` (no shell, one argv entry per argument), killed after 90 s.
async fn run_dispatch(script: &Path, action: &str, args: &[String]) -> BoardActionResult {
    let Ok(child) = Command::new("python3")
        .arg(script)
        .arg(action)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
    else {
        return action_failed("没能启动派活脚本");
    };
    match tokio::time::timeout(ACTION_BUDGET, child.wait_with_output()).await {
        Ok(Ok(output)) => parse_action_output(&String::from_utf8_lossy(&output.stdout))
            .unwrap_or_else(|| action_failed("派活脚本没有返回结果")),
        Ok(Err(_)) => action_failed("派活脚本跑失败了"),
        Err(_) => action_failed("派活脚本超过 90 秒没回应，已停掉"),
    }
}

/// Sidebar buttons: only the whitelisted `派.py` sub-commands, then the collector re-runs so
/// the next read of the JSON already shows the change.
#[tauri::command]
pub async fn run_board_action(action: String, args: Vec<String>) -> BoardActionResult {
    if !ACTIONS.contains(&action.as_str()) {
        return action_failed("不支持这个操作");
    }
    let Some(script) = dispatch_script_path().filter(|path| path.is_file()) else {
        return action_failed("派活脚本还没装");
    };
    let result = run_dispatch(&script, &action, &args).await;
    if let Some(collector) = script_path().filter(|path| path.is_file()) {
        let _ = run_script(&collector).await;
    }
    result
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
    fn action_output_uses_the_last_json_line() {
        let out = "some log\n{\"ok\": true, \"msg\": \"已派\"}\n\n";
        assert_eq!(parse_action_output(out), Some(BoardActionResult { ok: true, msg: "已派".into() }));
        assert_eq!(parse_action_output("{\"ok\": false}").map(|r| (r.ok, r.msg)), Some((false, String::new())));
        assert!(parse_action_output("not json").is_none());
        assert!(parse_action_output("").is_none());
        assert!(parse_action_output("{\"msg\": \"x\"}").is_none());
    }

    #[test]
    fn only_whitelisted_actions_are_known() {
        assert!(ACTIONS.contains(&"启动"));
        assert!(ACTIONS.contains(&"知道了"));
        assert!(!ACTIONS.contains(&"给指挥台"));
        assert!(!ACTIONS.contains(&"收件"));
        assert!(!ACTIONS.contains(&"rm"));
    }
}
