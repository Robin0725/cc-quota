//! Relay ("中转站") balances: the two Sub2API entries the user keeps in CC Switch.
//!
//! Connection details are read from `~/.cc-switch/cc-switch.db` (via the system `sqlite3`, read
//! only) at every refresh, so switching keys in CC Switch needs no restart here. The query is the
//! one CC Switch's own `usage_script` uses: `GET {baseUrl}/v1/usage` with a bearer key, reading
//! `remaining` / `quota.remaining` / `balance`, `unit` (default USD) and `is_active`. Sub2API also
//! reports `subscription.expires_at`, which becomes the automatic subscription expiry.
//!
//! Relays have no 5-hour / weekly windows, so they never enter the provider registry (which drives
//! the tray capsules and focus attribution). They are refreshed at most every
//! [`RELAY_INTERVAL`] — never more often than the official providers — and a failed read keeps the
//! last balance for a day, marked stale, exactly like the official snapshots do.
//!
//! The key and the base URL never leave this module: not in snapshots, logs, or errors.

use std::{
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Ordinary refresh spacing. The official providers poll every five minutes; relays are a balance
/// that moves slowly, so twice that is plenty.
pub const RELAY_INTERVAL: Duration = Duration::from_secs(10 * 60);
/// After a failure, try again sooner — but still no more often than the official poll.
const RELAY_RETRY: Duration = Duration::from_secs(5 * 60);
const MAX_STALE_SECONDS: i64 = 24 * 60 * 60;
const SQLITE_TIMEOUT: Duration = Duration::from_secs(4);

pub struct RelaySource {
    pub id: &'static str,
    pub app_type: &'static str,
    pub display_name: &'static str,
    /// Key in `~/.cc-switch/settings.json` naming the provider currently selected for this app.
    pub current_key: &'static str,
}

pub static SOURCES: &[RelaySource] = &[
    RelaySource {
        id: "claude-relay",
        app_type: "claude",
        display_name: "Claude 中转",
        current_key: "currentProviderClaude",
    },
    RelaySource {
        id: "codex-relay",
        app_type: "codex",
        display_name: "Codex 中转",
        current_key: "currentProviderCodex",
    },
];

pub fn is_relay(id: &str) -> bool {
    SOURCES.iter().any(|source| source.id == id)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Balance {
    pub remaining: f64,
    pub unit: String,
}

/// A relay plan with a daily spending cap (Sub2API `subscription.daily_limit_usd`). For such a
/// plan the top-level `remaining` *is* today's remaining under the cap, so it hits 0 once the cap
/// is spent (the relay then answers requests with `DAILY_LIMIT_EXCEEDED`) and refills at the
/// daily reset.
///
/// The relay reports no reset instant. `resets_at` is inferred as the next local midnight in the
/// time zone the relay writes its own timestamps in (`+08:00` for Sub2API): observed on
/// 2026-10-02, the relay's day rolled over at 00:00 +08:00 (its `daily_usage` gained the new date
/// then). `None` when the relay gives no timestamp to take a zone from.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DailyQuota {
    pub remaining: f64,
    pub limit: f64,
    pub unit: String,
    pub resets_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelaySnapshot {
    pub id: String,
    pub display_name: String,
    /// Plan name as the relay reports it. Shown on the desktop only; never exported to the phone.
    pub plan: Option<String>,
    pub balance: Option<Balance>,
    pub is_active: Option<bool>,
    pub daily: Option<DailyQuota>,
    /// Subscription expiry reported by the relay itself (RFC 3339), if any.
    pub expires_at: Option<String>,
    /// `ok` | `stale` | `unavailable` | `not_configured`
    pub status: String,
    pub updated_at: String,
    pub message: Option<String>,
}

impl RelaySnapshot {
    fn failure(source: &RelaySource, status: &str, message: &str) -> Self {
        Self {
            id: source.id.into(),
            display_name: source.display_name.into(),
            plan: None,
            balance: None,
            is_active: None,
            daily: None,
            expires_at: None,
            status: status.into(),
            updated_at: Utc::now().to_rfc3339(),
            message: Some(message.into()),
        }
    }
}

/// Where to ask. Deliberately not `Debug`/`Serialize`: it holds the key.
struct Connection {
    base_url: String,
    api_key: String,
}

#[derive(Debug, Deserialize)]
struct Row {
    id: String,
    app_type: String,
    name: String,
    settings_config: String,
    meta: String,
}

fn cc_switch_dir() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".cc-switch"))
}

async fn read_rows(db: &Path) -> Result<Vec<Row>, String> {
    if !db.is_file() {
        return Err("CC Switch database not found".into());
    }
    let mut command = tokio::process::Command::new("/usr/bin/sqlite3");
    command
        .arg("-readonly")
        .arg("-json")
        .arg(db)
        .arg("select id, app_type, name, settings_config, meta from providers")
        .kill_on_drop(true);
    let output = tokio::time::timeout(SQLITE_TIMEOUT, command.output())
        .await
        .map_err(|_| "reading CC Switch timed out".to_string())?
        .map_err(|_| "sqlite3 unavailable".to_string())?;
    if !output.status.success() {
        return Err("reading CC Switch failed".into());
    }
    if output.stdout.iter().all(u8::is_ascii_whitespace) {
        return Ok(Vec::new());
    }
    serde_json::from_slice(&output.stdout).map_err(|_| "unexpected CC Switch data".to_string())
}

fn current_ids(settings: &Path) -> Value {
    std::fs::read(settings)
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or(Value::Null)
}

fn has_usage_script(row: &Row) -> bool {
    serde_json::from_str::<Value>(&row.meta)
        .ok()
        .is_some_and(|meta| {
            meta.get("usage_script")
                .is_some_and(|script| !script.is_null())
        })
}

fn looks_like_sub2api(row: &Row) -> bool {
    row.name.eq_ignore_ascii_case("sub2api") || row.id.to_ascii_lowercase().starts_with("sub2api")
}

/// The app's Sub2API entry: the currently selected one when it is a Sub2API entry, otherwise the
/// first Sub2API entry for that app.
fn pick_row<'a>(rows: &'a [Row], app_type: &str, current: Option<&str>) -> Option<&'a Row> {
    let candidates: Vec<&Row> = rows
        .iter()
        .filter(|row| row.app_type == app_type && looks_like_sub2api(row) && has_usage_script(row))
        .collect();
    candidates
        .iter()
        .find(|row| Some(row.id.as_str()) == current)
        .or_else(|| candidates.first())
        .copied()
}

/// The `base_url` of `[model_providers.<model_provider>]` in a Codex `config.toml`. A small
/// line scanner instead of a TOML dependency: only these two keys are needed.
fn codex_base_url(toml: &str) -> Option<String> {
    fn string_value(line: &str, key: &str) -> Option<String> {
        let rest = line.trim().strip_prefix(key)?.trim_start();
        let rest = rest.strip_prefix('=')?.trim();
        let quote = rest.chars().next().filter(|c| *c == '"' || *c == '\'')?;
        let body = &rest[1..];
        body.find(quote).map(|end| body[..end].to_string())
    }
    let mut provider = None;
    for line in toml.lines() {
        if line.trim_start().starts_with('[') {
            break;
        }
        if let Some(value) = string_value(line, "model_provider") {
            provider = Some(value);
        }
    }
    let provider = provider?;
    let headers = [
        format!("[model_providers.{provider}]"),
        format!("[model_providers.\"{provider}\"]"),
    ];
    let mut inside = false;
    for line in toml.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            inside = headers.iter().any(|header| header == trimmed);
            continue;
        }
        if inside {
            if let Some(value) = string_value(trimmed, "base_url") {
                return Some(value);
            }
        }
    }
    None
}

fn connection_for(row: &Row) -> Option<Connection> {
    let config: Value = serde_json::from_str(&row.settings_config).ok()?;
    let text = |value: Option<&Value>| {
        value
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(String::from)
    };
    let (base_url, api_key) = match row.app_type.as_str() {
        "claude" => {
            let env = config.get("env")?;
            (
                text(env.get("ANTHROPIC_BASE_URL"))?,
                text(env.get("ANTHROPIC_AUTH_TOKEN"))
                    .or_else(|| text(env.get("ANTHROPIC_API_KEY")))?,
            )
        }
        "codex" => (
            codex_base_url(config.get("config")?.as_str()?)?,
            text(
                config
                    .get("auth")
                    .and_then(|auth| auth.get("OPENAI_API_KEY")),
            )?,
        ),
        _ => return None,
    };
    Some(Connection { base_url, api_key })
}

/// `{{baseUrl}}/v1/usage`, tolerating a base URL that already ends in `/v1`.
fn usage_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    let root = trimmed.strip_suffix("/v1").unwrap_or(trimmed);
    format!("{root}/v1/usage")
}

#[derive(Debug, PartialEq)]
struct ParsedUsage {
    remaining: Option<f64>,
    unit: String,
    is_active: bool,
    expires_at: Option<String>,
    plan: Option<String>,
    daily: Option<DailyQuota>,
}

fn number(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text.trim().parse().ok(),
        _ => None,
    }
    .filter(|value: &f64| value.is_finite())
}

fn normalize_time(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|time| time.to_rfc3339())
}

/// The `usage_script` extractor, plus the expiry Sub2API reports under `subscription`.
fn parse_usage(response: &Value) -> ParsedUsage {
    let quota = response.get("quota");
    let remaining = number(response.get("remaining"))
        .or_else(|| number(quota.and_then(|quota| quota.get("remaining"))))
        .or_else(|| number(response.get("balance")));
    let unit = response
        .get("unit")
        .or_else(|| quota.and_then(|quota| quota.get("unit")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|unit| !unit.is_empty())
        .unwrap_or("USD")
        .to_string();
    let is_active = response
        .get("is_active")
        .or_else(|| response.get("isValid"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let subscription = response.get("subscription");
    let expires_at = normalize_time(subscription.and_then(|value| value.get("expires_at")))
        .or_else(|| normalize_time(subscription.and_then(|value| value.get("expiresAt"))))
        .or_else(|| normalize_time(response.get("expires_at")))
        .or_else(|| normalize_time(response.get("expiresAt")));
    let plan = response
        .get("planName")
        .or_else(|| response.get("plan_name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|plan| !plan.is_empty())
        .map(|plan| plan.chars().take(32).collect());
    let daily = parse_daily(subscription, &unit, Utc::now());
    ParsedUsage {
        remaining,
        unit,
        is_active,
        expires_at,
        plan,
        daily,
    }
}

fn parse_daily(subscription: Option<&Value>, unit: &str, now: DateTime<Utc>) -> Option<DailyQuota> {
    let subscription = subscription?;
    let limit = number(subscription.get("daily_limit_usd")).filter(|limit| *limit > 0.0)?;
    let used = number(subscription.get("daily_usage_usd")).unwrap_or(0.0);
    let offset = ["expires_at", "weekly_window_start"]
        .iter()
        .find_map(|key| {
            subscription
                .get(*key)?
                .as_str()
                .and_then(|text| DateTime::parse_from_rfc3339(text.trim()).ok())
        })
        .map(|time| *time.offset());
    let resets_at = offset.and_then(|offset| {
        let local = now.with_timezone(&offset);
        let next = local.date_naive().succ_opt()?.and_hms_opt(0, 0, 0)?;
        next.and_local_timezone(offset)
            .single()
            .map(|time| time.to_rfc3339())
    });
    Some(DailyQuota {
        remaining: (limit - used).max(0.0),
        limit,
        unit: unit.to_string(),
        resets_at,
    })
}

async fn fetch_one(
    client: &reqwest::Client,
    source: &RelaySource,
    connection: Connection,
) -> RelaySnapshot {
    let response = client
        .get(usage_url(&connection.base_url))
        .bearer_auth(&connection.api_key)
        .send()
        .await;
    let response = match response {
        Ok(response) => response,
        // reqwest errors can quote the URL; keep only the kind.
        Err(error) => {
            let kind = if error.is_timeout() {
                "timed out"
            } else {
                "network error"
            };
            return RelaySnapshot::failure(source, "unavailable", &format!("Relay request {kind}"));
        }
    };
    let status = response.status();
    if !status.is_success() {
        return RelaySnapshot::failure(
            source,
            "unavailable",
            &format!("Relay answered HTTP {}", status.as_u16()),
        );
    }
    let Ok(body) = response.json::<Value>().await else {
        return RelaySnapshot::failure(
            source,
            "unavailable",
            "Relay answered with unreadable data",
        );
    };
    let parsed = parse_usage(&body);
    RelaySnapshot {
        id: source.id.into(),
        display_name: source.display_name.into(),
        plan: parsed.plan,
        balance: parsed.remaining.map(|remaining| Balance {
            remaining,
            unit: parsed.unit,
        }),
        is_active: Some(parsed.is_active),
        daily: parsed.daily,
        expires_at: parsed.expires_at,
        status: "ok".into(),
        updated_at: Utc::now().to_rfc3339(),
        message: None,
    }
}

async fn fetch_all(client: &reqwest::Client) -> Vec<RelaySnapshot> {
    let Some(dir) = cc_switch_dir() else {
        return SOURCES
            .iter()
            .map(|source| RelaySnapshot::failure(source, "not_configured", "No home directory"))
            .collect();
    };
    let rows = match read_rows(&dir.join("cc-switch.db")).await {
        Ok(rows) => rows,
        Err(message) => {
            return SOURCES
                .iter()
                .map(|source| RelaySnapshot::failure(source, "unavailable", &message))
                .collect();
        }
    };
    let settings = current_ids(&dir.join("settings.json"));
    let jobs = SOURCES.iter().map(|source| {
        let current = settings.get(source.current_key).and_then(Value::as_str);
        let connection = pick_row(&rows, source.app_type, current).and_then(connection_for);
        async move {
            match connection {
                Some(connection) => fetch_one(client, source, connection).await,
                None => RelaySnapshot::failure(
                    source,
                    "not_configured",
                    "No Sub2API entry in CC Switch",
                ),
            }
        }
    });
    futures_util::future::join_all(jobs).await
}

fn within_stale_window(snapshot: &RelaySnapshot, now: &DateTime<Utc>) -> bool {
    DateTime::parse_from_rfc3339(&snapshot.updated_at)
        .map(|updated| (*now - updated.with_timezone(&Utc)).num_seconds() <= MAX_STALE_SECONDS)
        .unwrap_or(false)
}

/// A failed read keeps the last balance (and its expiry) for a day, marked stale.
fn merge(
    current: &[RelaySnapshot],
    incoming: Vec<RelaySnapshot>,
    now: &DateTime<Utc>,
) -> Vec<RelaySnapshot> {
    incoming
        .into_iter()
        .map(|next| {
            if next.status == "ok" || next.status == "not_configured" {
                return next;
            }
            match current
                .iter()
                .find(|item| item.id == next.id && item.balance.is_some())
                .filter(|item| within_stale_window(item, now))
            {
                Some(previous) => RelaySnapshot {
                    status: "stale".into(),
                    message: next.message,
                    ..previous.clone()
                },
                None => next,
            }
        })
        .collect()
}

struct Cache {
    at: Instant,
    values: Vec<RelaySnapshot>,
}

static CACHE: Mutex<Option<Cache>> = Mutex::new(None);
static REFRESHING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn cached() -> Vec<RelaySnapshot> {
    CACHE
        .lock()
        .ok()
        .and_then(|cache| cache.as_ref().map(|cache| cache.values.clone()))
        .unwrap_or_default()
}

fn due(cache: Option<&Cache>) -> bool {
    let Some(cache) = cache else { return true };
    let healthy = cache
        .values
        .iter()
        .all(|item| item.status == "ok" || item.status == "not_configured");
    cache.at.elapsed() >= if healthy { RELAY_INTERVAL } else { RELAY_RETRY }
}

/// Refreshes when the last read is old enough; returns `true` when a new reading was stored.
/// Concurrent callers do not queue: whoever finds a refresh running just keeps the cache.
pub async fn refresh_if_due(client: &reqwest::Client) -> bool {
    let Ok(_guard) = REFRESHING.try_lock() else {
        return false;
    };
    if !CACHE
        .lock()
        .map(|cache| due(cache.as_ref()))
        .unwrap_or(true)
    {
        return false;
    }
    let incoming = fetch_all(client).await;
    let merged = merge(&cached(), incoming, &Utc::now());
    if let Ok(mut cache) = CACHE.lock() {
        *cache = Some(Cache {
            at: Instant::now(),
            values: merged,
        });
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row(id: &str, app: &str, name: &str, config: Value, meta: Value) -> Row {
        Row {
            id: id.into(),
            app_type: app.into(),
            name: name.into(),
            settings_config: config.to_string(),
            meta: meta.to_string(),
        }
    }

    fn script() -> Value {
        json!({ "usage_script": { "enabled": true } })
    }

    #[test]
    fn parses_the_usage_script_fields_and_the_subscription_expiry() {
        let body = json!({
            "isValid": true,
            "remaining": 35.4171,
            "unit": "USD",
            "planName": "一周20x",
            "subscription": { "expires_at": "2026-10-08T00:51:55.779371+08:00" }
        });
        let parsed = parse_usage(&body);
        assert_eq!(parsed.remaining, Some(35.4171));
        assert_eq!(parsed.unit, "USD");
        assert!(parsed.is_active);
        assert_eq!(
            parsed.expires_at.as_deref(),
            Some("2026-10-08T00:51:55.779371+08:00")
        );
        assert_eq!(parsed.plan.as_deref(), Some("一周20x"));
    }

    #[test]
    fn falls_back_through_quota_and_balance_like_cc_switch() {
        let parsed = parse_usage(
            &json!({ "quota": { "remaining": "12.5", "unit": "CNY" }, "is_active": false }),
        );
        assert_eq!(parsed.remaining, Some(12.5));
        assert_eq!(parsed.unit, "CNY");
        assert!(!parsed.is_active);
        assert!(parsed.expires_at.is_none());
        let parsed = parse_usage(&json!({ "balance": 3 }));
        assert_eq!(parsed.remaining, Some(3.0));
        assert_eq!(parsed.unit, "USD");
        assert!(parsed.is_active);
        assert_eq!(parse_usage(&json!({})).remaining, None);
        // Garbage expiry is dropped, not passed on.
        assert!(parse_usage(&json!({ "expires_at": "soon" }))
            .expires_at
            .is_none());
    }

    #[test]
    fn usage_url_tolerates_trailing_slash_and_v1() {
        assert_eq!(
            usage_url("https://relay.example"),
            "https://relay.example/v1/usage"
        );
        assert_eq!(
            usage_url("https://relay.example/"),
            "https://relay.example/v1/usage"
        );
        assert_eq!(
            usage_url("https://relay.example/v1/"),
            "https://relay.example/v1/usage"
        );
    }

    #[test]
    fn reads_codex_base_url_from_the_selected_model_provider() {
        let toml = r#"model_provider = "OpenAI"
model = "gpt"
[model_providers.custom]
base_url = "https://wrong.example"
[model_providers.OpenAI]
name = "x"
base_url = "https://right.example"
[desktop]
base_url = "https://also-wrong.example"
"#;
        assert_eq!(
            codex_base_url(toml).as_deref(),
            Some("https://right.example")
        );
        assert_eq!(codex_base_url("model = \"x\"\n"), None);
    }

    #[test]
    fn picks_the_current_sub2api_entry_and_builds_connections() {
        let rows = vec![
            row(
                "claude-official",
                "claude",
                "Claude Official",
                json!({}),
                json!({}),
            ),
            row(
                "sub2api-1",
                "claude",
                "Sub2API",
                json!({ "env": { "ANTHROPIC_BASE_URL": "https://a.example", "ANTHROPIC_AUTH_TOKEN": "k1" } }),
                script(),
            ),
            row(
                "sub2api-2",
                "claude",
                "Sub2API",
                json!({ "env": { "ANTHROPIC_BASE_URL": "https://b.example", "ANTHROPIC_AUTH_TOKEN": "k2" } }),
                script(),
            ),
            row(
                "sub2api-3",
                "codex",
                "Sub2API",
                json!({ "auth": { "OPENAI_API_KEY": "k3" }, "config": "model_provider = \"custom\"\n[model_providers.custom]\nbase_url = \"https://c.example\"\n" }),
                script(),
            ),
        ];
        assert_eq!(
            pick_row(&rows, "claude", Some("sub2api-2")).unwrap().id,
            "sub2api-2"
        );
        // The current provider is the official one: fall back to the first Sub2API entry.
        assert_eq!(
            pick_row(&rows, "claude", Some("claude-official"))
                .unwrap()
                .id,
            "sub2api-1"
        );
        let codex = connection_for(pick_row(&rows, "codex", None).unwrap()).unwrap();
        assert_eq!(codex.base_url, "https://c.example");
        assert_eq!(codex.api_key, "k3");
        assert!(pick_row(&rows, "gemini", None).is_none());
    }

    fn ok(id: &str, remaining: f64, updated_at: &str) -> RelaySnapshot {
        RelaySnapshot {
            id: id.into(),
            display_name: id.into(),
            plan: None,
            balance: Some(Balance {
                remaining,
                unit: "USD".into(),
            }),
            is_active: Some(true),
            daily: None,
            expires_at: Some("2026-10-08T00:00:00+08:00".into()),
            status: "ok".into(),
            updated_at: updated_at.into(),
            message: None,
        }
    }

    #[test]
    fn a_failure_keeps_the_last_balance_as_stale_for_a_day() {
        let now = DateTime::parse_from_rfc3339("2026-10-01T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let previous = vec![ok("claude-relay", 35.0, "2026-10-01T11:00:00Z")];
        let failed = RelaySnapshot::failure(&SOURCES[0], "unavailable", "Relay answered HTTP 502");
        let merged = merge(&previous, vec![failed.clone()], &now);
        assert_eq!(merged[0].status, "stale");
        assert_eq!(merged[0].balance.as_ref().unwrap().remaining, 35.0);
        assert_eq!(
            merged[0].expires_at.as_deref(),
            Some("2026-10-08T00:00:00+08:00")
        );

        let old = vec![ok("claude-relay", 35.0, "2026-09-29T11:00:00Z")];
        assert_eq!(merge(&old, vec![failed], &now)[0].status, "unavailable");
    }

    #[test]
    fn failures_never_carry_the_key_or_url() {
        let failure = RelaySnapshot::failure(&SOURCES[1], "unavailable", "Relay request timed out");
        let text = serde_json::to_string(&failure).unwrap();
        assert!(!text.contains("http"));
        assert_eq!(failure.id, "codex-relay");
    }

    #[test]
    fn refresh_spacing_is_never_tighter_than_the_official_poll() {
        assert!(RELAY_INTERVAL >= Duration::from_secs(5 * 60));
        assert!(RELAY_RETRY >= Duration::from_secs(5 * 60));
    }

    #[test]
    fn a_daily_cap_becomes_todays_remaining_with_the_next_midnight_in_the_relays_zone() {
        let subscription = json!({
            "daily_limit_usd": 300,
            "daily_usage_usd": 316.5,
            "expires_at": "2026-10-08T00:51:55.779371+08:00"
        });
        // 2026-10-01 23:30 +08:00
        let now = DateTime::parse_from_rfc3339("2026-10-01T15:30:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let daily = parse_daily(Some(&subscription), "USD", now).unwrap();
        assert_eq!(
            daily.remaining, 0.0,
            "over the cap reads as 0, never negative"
        );
        assert_eq!(daily.limit, 300.0);
        assert_eq!(
            daily.resets_at.as_deref(),
            Some("2026-10-02T00:00:00+08:00")
        );
        // No cap (the Codex relay): no daily block at all.
        assert!(parse_daily(
            Some(&json!({ "daily_limit_usd": null, "daily_usage_usd": 28.3 })),
            "USD",
            now
        )
        .is_none());
        // A cap but no timestamp to take a zone from: no guessed reset.
        let bare = parse_daily(
            Some(&json!({ "daily_limit_usd": 300, "daily_usage_usd": 16 })),
            "USD",
            now,
        )
        .unwrap();
        assert_eq!(bare.remaining, 284.0);
        assert!(bare.resets_at.is_none());
    }
}
