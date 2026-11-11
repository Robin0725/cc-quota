//! Read-only Codex runtime sessions, deliberately separate from terminal identities.
//! A shared daemon does not expose a reliable session-to-tty relationship. Never infer one
//! from process ancestry, cwd, a title, or activity timestamps.

use serde::{Deserialize, Serialize};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum ReadStatus {
    Ok,
    Partial,
    Unavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum SessionState {
    Working,
    Idle,
    NeedsYou,
    Approval,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionJob {
    pub kind: String,
    pub name: String,
    pub state: SessionState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    pub name: String,
    pub cwd: String,
    pub state: SessionState,
    pub since: Option<i64>,
    pub last_prompt: Option<String>,
    pub jobs: Vec<SessionJob>,
    pub details_available: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionReport {
    pub status: ReadStatus,
    pub updated_at: Option<i64>,
    pub sessions: Vec<Session>,
    pub message: Option<String>,
}

fn unavailable() -> SessionReport {
    SessionReport {
        status: ReadStatus::Unavailable,
        updated_at: None,
        sessions: vec![],
        message: Some("Codex 会话状态暂时无法读取".into()),
    }
}

fn parse_report(bytes: &[u8]) -> Option<SessionReport> {
    if bytes.len() > 512 * 1024 {
        return None;
    }
    let report: SessionReport = serde_json::from_slice(bytes).ok()?;
    if report.sessions.len() > 64 || report.updated_at.is_some_and(|t| t < 0) {
        return None;
    }
    let mut ids = std::collections::HashSet::new();
    for session in &report.sessions {
        if session.id.is_empty()
            || session.id.len() > 128
            || !ids.insert(&session.id)
            || session.name.chars().count() > 160
            || session.cwd.len() > 4096
            || session
                .last_prompt
                .as_ref()
                .is_some_and(|s| s.chars().count() > 160)
            || session.since.is_some_and(|t| t < 0)
            || session.jobs.len() > 128
            || session.jobs.iter().any(|j| {
                !matches!(j.kind.as_str(), "子代理" | "执行中命令") || j.name.chars().count() > 160
            })
        {
            return None;
        }
    }
    Some(report)
}

const SCRIPT: &str = include_str!("codex_sessions.py");
static CACHE: Mutex<Option<(Instant, SessionReport)>> = Mutex::const_new(None);

async fn read_report() -> SessionReport {
    let output = tokio::time::timeout(
        Duration::from_secs(10),
        Command::new("/usr/bin/python3")
            .args(["-c", SCRIPT])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await;
    match output {
        Ok(Ok(output)) if output.status.success() => {
            parse_report(&output.stdout).unwrap_or_else(unavailable)
        }
        _ => unavailable(),
    }
}

#[tauri::command]
pub async fn get_codex_sessions() -> SessionReport {
    // Also serialize concurrent callers. Only the visible session panel asks for this data;
    // no daemon is launched and no live conversation is resumed or subscribed.
    let mut cache = CACHE.lock().await;
    if let Some((at, report)) = cache.as_ref() {
        if at.elapsed() < Duration::from_secs(4) {
            return report.clone();
        }
    }
    let report = read_report().await;
    *cache = Some((Instant::now(), report.clone()));
    report
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn validates_wire_contract_without_inventing_a_terminal() {
        let sample = json!({"status":"ok","updatedAt":100,"message":null,"sessions":[{
            "id":"root-a","name":"Tools","cwd":"/tmp/tools","state":"needsYou","since":90,
            "lastPrompt":"check","jobs":[{"kind":"子代理","name":"review","state":"working"}],"detailsAvailable":true
        }]});
        let report = parse_report(&serde_json::to_vec(&sample).unwrap()).unwrap();
        assert_eq!(report.sessions[0].state, SessionState::NeedsYou);
        assert!(serde_json::to_value(report).unwrap()["sessions"][0]
            .get("tty")
            .is_none());
        let mut duplicate = sample.clone();
        duplicate["sessions"]
            .as_array_mut()
            .unwrap()
            .push(sample["sessions"][0].clone());
        assert!(parse_report(&serde_json::to_vec(&duplicate).unwrap()).is_none());
        let mut bad = sample;
        bad["sessions"][0]["state"] = json!("mystery");
        assert!(parse_report(&serde_json::to_vec(&bad).unwrap()).is_none());
        assert!(parse_report(b"invalid or partial json").is_none());
    }

    #[test]
    fn failure_is_not_a_fresh_empty_success() {
        let report = unavailable();
        assert_eq!(report.status, ReadStatus::Unavailable);
        assert!(report.updated_at.is_none());
        assert!(report.sessions.is_empty());
    }

    #[tokio::test]
    #[ignore = "read-only integration with a running local Codex daemon"]
    async fn live_session_contract() {
        let report = read_report().await;
        assert_ne!(report.status, ReadStatus::Unavailable);
        println!("status={:?} sessions={} details={} jobs={}", report.status, report.sessions.len(),
            report.sessions.iter().filter(|s| s.details_available).count(),
            report.sessions.iter().map(|s| s.jobs.len()).sum::<usize>());
        for session in report.sessions {
            // Keep names, prompts, directories, commands and response bodies out of test logs.
            println!("state={:?} details={} jobs={}", session.state, session.details_available, session.jobs.len());
        }
    }
}
