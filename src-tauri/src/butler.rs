//! Hooks the sidebar's "this Mac" card up to the disk butler (`硬盘管家/管家.py`, a separate tool).
//! This module only *calls* the script and *reads* the summary it leaves behind; it never deletes
//! anything itself. At most one butler run is alive at a time (`RUNNING`), whether it was started
//! by the hourly schedule or by the "clean now" button, and the script's own file lock backs that
//! up across processes.

use chrono::{Local, Timelike};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::process::Command;

const TICK: Duration = Duration::from_secs(60);
const FIRST_RUN_DELAY: Duration = Duration::from_secs(120);
const RUN_BUDGET: Duration = Duration::from_secs(90 * 60);
/// The scheduled check fires once per hour, from this minute on.
const SCHEDULE_MINUTE: u32 = 30;
const OUT_LOG: &str = "cc-quota.out.log";
const SUMMARY: &str = "摘要.json";

static RUNNING: AtomicBool = AtomicBool::new(false);

fn data_dir() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".cache/claude-tools/硬盘管家"))
}

fn script_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join("Documents/工具间/硬盘管家/管家.py"))
}

/// Pure schedule rule: "this hour's :30 has passed and this hour has not been called yet".
/// `hour_key` identifies the local wall-clock hour (e.g. 2026102414).
pub fn schedule_due(minute: u32, hour_key: i64, last_called: Option<i64>) -> bool {
    minute >= SCHEDULE_MINUTE && last_called != Some(hour_key)
}

fn current_hour_key() -> (u32, i64) {
    let now = Local::now();
    let key = now
        .format("%Y%m%d%H")
        .to_string()
        .parse::<i64>()
        .unwrap_or(0);
    (now.minute(), key)
}

/// Frees the single-run slot even if the task is cancelled or panics.
struct RunGuard;

impl RunGuard {
    fn acquire() -> Option<RunGuard> {
        RUNNING
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| RunGuard)
    }
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::Release);
    }
}

/// Runs the script with one verb ("自动" or "跑"), low priority, no stdin, output appended to the
/// log in the data directory, killed after `RUN_BUDGET`. Returns quietly on any failure.
async fn run_script(_guard: RunGuard, verb: &str) {
    let (Some(script), Some(dir)) = (script_path(), data_dir()) else {
        return;
    };
    if !script.is_file() {
        return;
    }
    let _ = std::fs::create_dir_all(&dir);
    let Ok(log) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(OUT_LOG))
    else {
        return;
    };
    let Ok(log_err) = log.try_clone() else {
        return;
    };
    let Ok(mut child) = Command::new("/usr/bin/nice")
        .args(["-n", "10", "/usr/bin/python3"])
        .arg(&script)
        .arg(verb)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_err))
        .kill_on_drop(true)
        .spawn()
    else {
        return;
    };
    // On timeout the future is dropped with the child, and `kill_on_drop` ends it.
    let _ = tokio::time::timeout(RUN_BUDGET, child.wait()).await;
}

/// Background loop, started once from app setup.
pub async fn run_butler_scheduler() {
    tokio::time::sleep(FIRST_RUN_DELAY).await;
    // Catch up on anything missed while the Mac was off or asleep.
    let mut last_called = Some(current_hour_key().1);
    if let Some(guard) = RunGuard::acquire() {
        run_script(guard, "自动").await;
    }
    loop {
        tokio::time::sleep(TICK).await;
        // Wall clock, not elapsed sleep time: a sleeping laptop must not skip its hour.
        let (minute, key) = current_hour_key();
        if schedule_due(minute, key, last_called) {
            last_called = Some(key);
            if let Some(guard) = RunGuard::acquire() {
                run_script(guard, "自动").await;
            }
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawSummary {
    time: Option<f64>,
    mode: Option<String>,
    tight: Option<bool>,
    free_before_g: Option<f64>,
    free_after_g: Option<f64>,
    cleanable_g: Option<f64>,
    cleaned_g: Option<f64>,
    alerts: Option<Vec<ButlerAlert>>,
    top_growth: Option<Vec<ButlerGrowth>>,
    report_path: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ButlerAlert {
    pub project: Option<String>,
    pub path: Option<String>,
    pub grow_g: Option<f64>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ButlerGrowth {
    pub path: Option<String>,
    pub size_g: Option<f64>,
    pub grow_g: Option<f64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ButlerStatus {
    pub time: Option<i64>,
    pub mode: Option<String>,
    pub tight: Option<bool>,
    pub free_before_g: Option<f64>,
    pub free_after_g: Option<f64>,
    pub cleanable_g: Option<f64>,
    pub cleaned_g: Option<f64>,
    pub alerts: Vec<ButlerAlert>,
    pub top_growth: Vec<ButlerGrowth>,
    pub report_path: Option<String>,
    pub running: bool,
    pub age_seconds: Option<i64>,
}

/// Builds the status from the summary file text. `None` when it is not parseable JSON object.
pub fn build_status(text: &str, now: i64, running: bool) -> Option<ButlerStatus> {
    let raw: RawSummary = serde_json::from_str(text).ok()?;
    let time = raw.time.map(|value| value as i64);
    Some(ButlerStatus {
        time,
        mode: raw.mode,
        tight: raw.tight,
        free_before_g: raw.free_before_g,
        free_after_g: raw.free_after_g,
        cleanable_g: raw.cleanable_g,
        cleaned_g: raw.cleaned_g,
        alerts: raw.alerts.unwrap_or_default(),
        top_growth: raw.top_growth.unwrap_or_default(),
        report_path: raw.report_path,
        running,
        age_seconds: time.map(|value| (now - value).max(0)),
    })
}

#[tauri::command]
pub async fn get_butler_status() -> Option<ButlerStatus> {
    let path = data_dir()?.join(SUMMARY);
    let text = std::fs::read_to_string(path).ok()?;
    build_status(
        &text,
        Local::now().timestamp(),
        RUNNING.load(Ordering::Acquire),
    )
}

/// Starts a full butler pass in the background unless one is already running.
#[tauri::command]
pub async fn run_butler_now() -> bool {
    match script_path() {
        Some(script) if script.is_file() => {}
        _ => return false,
    }
    let Some(guard) = RunGuard::acquire() else {
        return false;
    };
    tauri::async_runtime::spawn(run_script(guard, "跑"));
    true
}

/// True only when `candidate` resolves to a file inside `dir`.
pub fn is_inside(dir: &Path, candidate: &Path) -> bool {
    match (dir.canonicalize(), candidate.canonicalize()) {
        (Ok(dir), Ok(candidate)) => candidate.starts_with(&dir) && candidate.is_file(),
        _ => false,
    }
}

/// Opens the latest daily report, but only if it lives in the butler's data directory.
#[tauri::command]
pub async fn open_butler_report() -> bool {
    let Some(dir) = data_dir() else {
        return false;
    };
    let Ok(text) = std::fs::read_to_string(dir.join(SUMMARY)) else {
        return false;
    };
    let Ok(raw) = serde_json::from_str::<RawSummary>(&text) else {
        return false;
    };
    let Some(report) = raw.report_path.map(PathBuf::from) else {
        return false;
    };
    if !is_inside(&dir, &report) {
        return false;
    }
    Command::new("/usr/bin/open")
        .arg(&report)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const FULL: &str = r#"{"time": 1761270000, "mode": "列", "tight": true, "freeBeforeG": 28.0, "freeAfterG": 28.0,
      "cleanableG": 13.3, "cleanedG": 0, "alerts": [{"project": "永夜挽歌", "path": "~/Documents/cocos-slice-test", "growG": 6.2}],
      "topGrowth": [{"path": "~/.codex", "sizeG": 36.2, "growG": 2.1}], "icloud": {}, "reportPath": "/x/日报.md"}"#;

    #[test]
    fn parses_full_summary() {
        let status = build_status(FULL, 1761270100, true).unwrap();
        assert_eq!(status.mode.as_deref(), Some("列"));
        assert_eq!(status.cleanable_g, Some(13.3));
        assert_eq!(status.alerts[0].project.as_deref(), Some("永夜挽歌"));
        assert_eq!(status.top_growth[0].grow_g, Some(2.1));
        assert_eq!(status.age_seconds, Some(100));
        assert!(status.running);
    }

    #[test]
    fn missing_fields_are_fine() {
        let status = build_status("{}", 5, false).unwrap();
        assert_eq!(status.time, None);
        assert_eq!(status.age_seconds, None);
        assert!(status.alerts.is_empty() && status.top_growth.is_empty());
        let partial = build_status(r#"{"time": 10, "alerts": [{}]}"#, 5, false).unwrap();
        assert_eq!(partial.age_seconds, Some(0));
        assert_eq!(partial.alerts.len(), 1);
    }

    #[test]
    fn garbage_is_none() {
        assert!(build_status("not json", 1, false).is_none());
    }

    #[test]
    fn schedule_rule() {
        assert!(!schedule_due(29, 2026102414, None));
        assert!(schedule_due(30, 2026102414, None));
        assert!(schedule_due(59, 2026102414, Some(2026102413)));
        assert!(!schedule_due(45, 2026102414, Some(2026102414)));
        assert!(!schedule_due(0, 2026102415, Some(2026102414)));
    }

    #[test]
    fn report_must_be_inside_data_dir() {
        let base = std::env::temp_dir().join(format!("butler-test-{}", std::process::id()));
        let inside = base.join("data");
        std::fs::create_dir_all(&inside).unwrap();
        let report = inside.join("r.md");
        let outside = base.join("o.md");
        std::fs::write(&report, "x").unwrap();
        std::fs::write(&outside, "x").unwrap();
        assert!(is_inside(&inside, &report));
        assert!(!is_inside(&inside, &outside));
        assert!(!is_inside(&inside, &inside.join("../o.md")));
        let _ = std::fs::remove_dir_all(&base);
    }
}
