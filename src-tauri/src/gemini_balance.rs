//! Gemini (opencode / Zen) balance line: one extra row in the quota block.
//!
//! The numbers come from the user's own helper, `~/.claude/tools/gemini.py 余额 --json`, which
//! prints one JSON line (estimated balance, spend this month, low-balance threshold, and a reason
//! when something is unknown). This module only runs it and parses the line; it never reads any
//! opencode credential itself.
//!
//! Like relays, Gemini has no 5-hour / weekly windows, so it stays out of the provider registry
//! (tray capsules, focus attribution). It is read at most every [`GEMINI_INTERVAL`]; a failed read
//! keeps the last numbers, marked stale. When the helper script does not exist the row is hidden.

use std::{
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};

use chrono::Utc;
use serde::Serialize;
use serde_json::Value;

pub const GEMINI_INTERVAL: Duration = Duration::from_secs(10 * 60);
const GEMINI_RETRY: Duration = Duration::from_secs(5 * 60);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_STALE_SECONDS: i64 = 24 * 60 * 60;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GeminiBalance {
    /// Estimated remaining balance in USD; `None` when it cannot be known.
    pub balance: Option<f64>,
    pub month_spent: Option<f64>,
    pub low_threshold: Option<f64>,
    /// Balance is known and under the threshold, or the helper itself says it is low.
    pub low: bool,
    /// Why a number is missing (the helper's own words), shown as a tooltip.
    pub reason: Option<String>,
    /// `ok` | `stale`
    pub status: String,
    pub updated_at: String,
}

fn number(value: &Value, key: &str) -> Option<f64> {
    value
        .get(key)
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())
}

/// Parses the helper's one-line JSON. `None` when it is not a JSON object.
pub fn parse(output: &str) -> Option<GeminiBalance> {
    let line = output.lines().rev().find(|line| !line.trim().is_empty())?;
    let value: Value = serde_json::from_str(line.trim()).ok()?;
    value.as_object()?;
    let balance = number(&value, "余额");
    let low_threshold = number(&value, "低余额阈值");
    let low = match (balance, low_threshold) {
        (Some(balance), Some(threshold)) => balance < threshold,
        _ => value.get("低").and_then(Value::as_bool).unwrap_or(false) && balance.is_some(),
    };
    let reason = value
        .get("原因")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    Some(GeminiBalance {
        balance,
        month_spent: number(&value, "本月已花"),
        low_threshold,
        low,
        reason,
        status: "ok".into(),
        updated_at: Utc::now().to_rfc3339(),
    })
}

fn script_path() -> Option<PathBuf> {
    let path = dirs::home_dir()?.join(".claude/tools/gemini.py");
    path.is_file().then_some(path)
}

enum Reading {
    Value(GeminiBalance),
    /// The helper is not installed on this machine: show nothing.
    Absent,
    Failed(String),
}

async fn read() -> Reading {
    let Some(script) = script_path() else {
        return Reading::Absent;
    };
    let mut command = tokio::process::Command::new("/usr/bin/python3");
    command
        .arg(script)
        .args(["余额", "--json"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    match tokio::time::timeout(COMMAND_TIMEOUT, command.output()).await {
        Err(_) => Reading::Failed("读取 Gemini 余额超时".into()),
        Ok(Err(_)) => Reading::Failed("无法运行 gemini.py".into()),
        Ok(Ok(output)) if !output.status.success() => Reading::Failed("gemini.py 运行失败".into()),
        Ok(Ok(output)) => match parse(&String::from_utf8_lossy(&output.stdout)) {
            Some(value) => Reading::Value(value),
            None => Reading::Failed("gemini.py 输出读不懂".into()),
        },
    }
}

/// A failed read keeps the previous numbers for a day, marked stale; with nothing earlier the
/// row shows a dash and the failure as its reason.
fn merge(
    previous: Option<&GeminiBalance>,
    failure: &str,
    now: chrono::DateTime<Utc>,
) -> GeminiBalance {
    if let Some(old) = previous {
        let age = chrono::DateTime::parse_from_rfc3339(&old.updated_at)
            .map(|at| (now - at.with_timezone(&Utc)).num_seconds())
            .unwrap_or(i64::MAX);
        if age <= MAX_STALE_SECONDS && (old.balance.is_some() || old.month_spent.is_some()) {
            return GeminiBalance {
                status: "stale".into(),
                ..old.clone()
            };
        }
    }
    GeminiBalance {
        balance: None,
        month_spent: None,
        low_threshold: None,
        low: false,
        reason: Some(failure.into()),
        status: "stale".into(),
        updated_at: now.to_rfc3339(),
    }
}

struct Cache {
    at: Instant,
    healthy: bool,
    value: Option<GeminiBalance>,
}

static CACHE: Mutex<Option<Cache>> = Mutex::new(None);
static REFRESHING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn cached() -> Option<GeminiBalance> {
    CACHE
        .lock()
        .ok()
        .and_then(|cache| cache.as_ref().and_then(|cache| cache.value.clone()))
}

fn due() -> bool {
    CACHE
        .lock()
        .map(|cache| match cache.as_ref() {
            None => true,
            Some(cache) => {
                cache.at.elapsed()
                    >= if cache.healthy {
                        GEMINI_INTERVAL
                    } else {
                        GEMINI_RETRY
                    }
            }
        })
        .unwrap_or(true)
}

/// Reads when the last read is old enough; `true` when the stored reading changed.
pub async fn refresh_if_due() -> bool {
    let Ok(_guard) = REFRESHING.try_lock() else {
        return false;
    };
    if !due() {
        return false;
    }
    let previous = cached();
    let (value, healthy) = match read().await {
        Reading::Value(value) => (Some(value), true),
        Reading::Absent => (None, true),
        Reading::Failed(message) => (Some(merge(previous.as_ref(), &message, Utc::now())), false),
    };
    if let Ok(mut cache) = CACHE.lock() {
        *cache = Some(Cache {
            at: Instant::now(),
            healthy,
            value,
        });
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"{"来源": "估", "本月已花": 0.179148, "今日已花": 0.179148, "日上限": 3.0, "低余额阈值": 3.0, "余额": null, "低": false, "原因": "没填充值总额", "更新": "2026-11-24 22:21"}"#;

    #[test]
    fn parses_a_balance_and_month_spend() {
        let parsed = parse(
            r#"{"本月已花": 1.5, "低余额阈值": 3.0, "余额": 12.34, "低": false, "原因": null}"#,
        )
        .unwrap();
        assert_eq!(parsed.balance, Some(12.34));
        assert_eq!(parsed.month_spent, Some(1.5));
        assert!(!parsed.low);
        assert_eq!(parsed.reason, None);
    }

    #[test]
    fn null_balance_keeps_the_reason_and_spend() {
        let parsed = parse(SAMPLE).unwrap();
        assert_eq!(parsed.balance, None);
        assert_eq!(parsed.month_spent, Some(0.179148));
        assert!(!parsed.low);
        assert_eq!(parsed.reason.as_deref(), Some("没填充值总额"));
    }

    #[test]
    fn a_balance_under_the_threshold_is_low() {
        let parsed = parse(r#"{"本月已花": 9.0, "低余额阈值": 3.0, "余额": 2.5}"#).unwrap();
        assert!(parsed.low);
    }

    #[test]
    fn unreadable_spend_is_none_and_garbage_is_rejected() {
        let parsed =
            parse(r#"{"本月已花": null, "余额": null, "原因": "读不到 opencode 库"}"#).unwrap();
        assert_eq!(parsed.month_spent, None);
        assert_eq!(parsed.reason.as_deref(), Some("读不到 opencode 库"));
        assert!(parse("Traceback (most recent call last)").is_none());
        assert!(parse("").is_none());
        assert!(parse("[1,2]").is_none());
    }

    #[test]
    fn a_failure_keeps_old_numbers_stale_or_shows_the_reason() {
        let now = Utc::now();
        let old = parse(r#"{"本月已花": 1.0, "余额": 5.0}"#).unwrap();
        let kept = merge(Some(&old), "超时", now);
        assert_eq!(kept.balance, Some(5.0));
        assert_eq!(kept.status, "stale");
        let fresh = merge(None, "超时", now);
        assert_eq!(fresh.balance, None);
        assert_eq!(fresh.reason.as_deref(), Some("超时"));
        let ancient = merge(Some(&old), "超时", now + chrono::Duration::days(2));
        assert_eq!(ancient.balance, None);
    }
}
