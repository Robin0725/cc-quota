//! Mirrors every quota refresh into the away-inbox (`~/Documents/外出收件箱`, see `away.rs`).
//!
//! The inbox's agent reads `额度.json` and forwards it to the phone, so the user can see how much
//! quota is left while away from the Mac. Only numbers leave CC: percentages, reset times, the
//! plan name and the fetch status. No token, account id, e-mail or error message is written — the
//! error text of a provider can quote server responses, so it is dropped wholesale.
//!
//! Like the away marker, CC never creates the inbox directory: no inbox installed → nothing
//! written. The file is replaced atomically (write `.tmp`, then rename) so a reader never sees a
//! half-written document.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::claude_windows::ClaudeWindowsReport;
use crate::expiry;
use crate::models::{ProviderSnapshot, ScopedWindow, UsageWindow};
use crate::relay::{Balance, DailyQuota, RelaySnapshot};

const INBOX_DIR: &str = "Library/Application Support/外出收件箱";
const FILE_NAME: &str = "额度.json";
const MAX_PLAN_CHARS: usize = 24;
const MAX_LABEL_CHARS: usize = 40;
/// v2 (2026-10-01): adds relays and `kind` / `balance` / `expiresAt` / `expirySource` per provider.
/// These field names are a contract with the phone side; never rename them.
pub const EXPORT_VERSION: u32 = 2;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportWindow {
    pub used_percent: f64,
    pub remaining_percent: f64,
    pub resets_at: Option<String>,
    pub window_seconds: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportScoped {
    pub label: String,
    pub used_percent: f64,
    pub resets_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportProvider {
    pub id: String,
    pub name: String,
    pub plan: Option<String>,
    pub status: String,
    pub fetched_at: String,
    pub short: Option<ExportWindow>,
    pub weekly: Option<ExportWindow>,
    #[serde(default)]
    pub scoped: Vec<ExportScoped>,
    /// `"official"` | `"relay"` (a v1 file has none: those were all official)
    #[serde(default = "official_kind")]
    pub kind: String,
    #[serde(default)]
    pub balance: Option<Balance>,
    /// Relays with a daily spending cap only: today's remaining, the cap, and the next reset.
    #[serde(default)]
    pub daily: Option<DailyQuota>,
    #[serde(default)]
    pub expires_at: Option<String>,
    /// `"manual"` | `"auto"` | `null`
    #[serde(default)]
    pub expiry_source: Option<String>,
}

fn official_kind() -> String {
    "official".into()
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportDoc {
    pub version: u32,
    pub updated_at: String,
    pub providers: Vec<ExportProvider>,
}

fn round1(value: f64) -> f64 {
    (value.clamp(0.0, 100.0) * 10.0).round() / 10.0
}

fn short_text(value: &str, max: usize) -> String {
    value.chars().take(max).collect()
}

fn export_window(window: &UsageWindow) -> ExportWindow {
    let remaining = round1(window.remaining_percent);
    ExportWindow {
        used_percent: round1(100.0 - remaining),
        remaining_percent: remaining,
        resets_at: window.resets_at.clone(),
        window_seconds: window.window_seconds,
    }
}

fn export_scoped(window: &ScopedWindow) -> ExportScoped {
    ExportScoped {
        label: short_text(&window.label, MAX_LABEL_CHARS),
        used_percent: round1(100.0 - round1(window.remaining_percent)),
        resets_at: window.resets_at.clone(),
    }
}

/// A plan name is shown on the phone; anything that looks like an identity is dropped.
fn safe_plan(plan: &Option<String>) -> Option<String> {
    plan.as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty() && !value.contains('@'))
        .map(|value| short_text(value, MAX_PLAN_CHARS))
}

/// Providers with no reading at all (signed out, never fetched) are left out: the phone has
/// nothing to show for them and a row of dashes is noise. Relays count as having a reading when
/// they have a balance or an expiry. A relay's plan name can carry the account nickname, so relays
/// export no plan.
pub fn build_export(
    snapshots: &[ProviderSnapshot],
    relays: &[RelaySnapshot],
    manual_expiry: &BTreeMap<String, String>,
    updated_at: &str,
) -> ExportDoc {
    let officials = snapshots
        .iter()
        .filter(|item| item.short_window.is_some() || item.weekly_window.is_some())
        .map(|item| {
            let expiry = expiry::resolve(manual_expiry, &item.provider, None);
            ExportProvider {
                id: item.provider.clone(),
                name: item.display_name.clone(),
                plan: safe_plan(&item.plan),
                status: item.status.clone(),
                fetched_at: item.updated_at.clone(),
                short: item.short_window.as_ref().map(export_window),
                weekly: item.weekly_window.as_ref().map(export_window),
                scoped: item.scoped_windows.iter().map(export_scoped).collect(),
                kind: "official".into(),
                balance: None,
                daily: None,
                expires_at: expiry.expires_at,
                expiry_source: expiry.source.map(Into::into),
            }
        });
    let relays = relays
        .iter()
        .filter(|item| item.balance.is_some() || item.expires_at.is_some())
        .map(|item| {
            let expiry = expiry::resolve(manual_expiry, &item.id, item.expires_at.as_deref());
            ExportProvider {
                id: item.id.clone(),
                name: item.display_name.clone(),
                plan: None,
                status: item.status.clone(),
                fetched_at: item.updated_at.clone(),
                short: None,
                weekly: None,
                scoped: Vec::new(),
                kind: "relay".into(),
                daily: item.daily.as_ref().map(|daily| DailyQuota {
                    remaining: (daily.remaining * 100.0).round() / 100.0,
                    limit: (daily.limit * 100.0).round() / 100.0,
                    unit: short_text(&daily.unit, 8),
                    resets_at: daily.resets_at.clone(),
                }),
                balance: item.balance.as_ref().map(|balance| Balance {
                    remaining: (balance.remaining * 100.0).round() / 100.0,
                    unit: short_text(&balance.unit, 8),
                }),
                expires_at: expiry.expires_at,
                expiry_source: expiry.source.map(Into::into),
            }
        });
    ExportDoc {
        version: EXPORT_VERSION,
        updated_at: updated_at.into(),
        providers: officials.chain(relays).collect(),
    }
}

/// A source that is still expected but produced no reading this time (the app just restarted
/// while its API is failing, say) keeps the entry from the previous file, marked `stale`, instead
/// of vanishing from the phone. `fetchedAt` stays the old one, so the phone can show its age.
/// Expiry is re-resolved, since the manual date may have changed meanwhile. Order follows
/// `expected`; entries nobody expects any more are dropped.
pub fn carry_missing(
    doc: &mut ExportDoc,
    expected: &[String],
    previous: Option<&ExportDoc>,
    manual_expiry: &BTreeMap<String, String>,
) {
    let mut fresh = std::mem::take(&mut doc.providers);
    let mut ordered = Vec::new();
    for id in expected {
        if let Some(index) = fresh.iter().position(|item| &item.id == id) {
            ordered.push(fresh.remove(index));
            continue;
        }
        let Some(mut old) = previous
            .and_then(|doc| doc.providers.iter().find(|item| &item.id == id))
            .cloned()
        else {
            continue;
        };
        old.status = "stale".into();
        if old.kind == "official" || old.expiry_source.as_deref() != Some("auto") {
            let expiry = expiry::resolve(manual_expiry, id, None);
            old.expires_at = expiry.expires_at;
            old.expiry_source = expiry.source.map(Into::into);
        }
        ordered.push(old);
    }
    ordered.extend(fresh);
    doc.providers = ordered;
}

fn read_previous(dir: &Path) -> Option<ExportDoc> {
    fs::read(dir.join(FILE_NAME))
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
}

/// Writes `doc` into `dir`, atomically. `Ok(false)` = inbox not installed, nothing written.
pub fn write_export_in(dir: &Path, doc: &ExportDoc) -> Result<bool, String> {
    if !dir.is_dir() {
        return Ok(false);
    }
    let body = serde_json::to_vec_pretty(doc).map_err(|error| error.to_string())?;
    let target = dir.join(FILE_NAME);
    let tmp = dir.join(format!("{FILE_NAME}.tmp"));
    fs::write(&tmp, body).map_err(|error| format!("写额度临时文件失败：{error}"))?;
    fs::rename(&tmp, &target).map_err(|error| {
        let _ = fs::remove_file(&tmp);
        format!("替换额度文件失败：{error}")
    })?;
    Ok(true)
}

fn inbox_dir() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(INBOX_DIR))
}

/// Mirrors `relayIsDead` in `src/lib/countdown.ts`: a relay with no number at all, marked inactive,
/// past its subscription date, or pay-as-you-go (no daily cap) at zero balance is hidden.
pub fn relay_alive(
    item: &RelaySnapshot,
    manual: &BTreeMap<String, String>,
    now: chrono::DateTime<chrono::Utc>,
) -> bool {
    let expiry = expiry::resolve(manual, &item.id, item.expires_at.as_deref());
    let expired = expiry
        .expires_at
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(&value).ok())
        .is_some_and(|end| end <= now);
    let broke = item.daily.is_none()
        && item
            .balance
            .as_ref()
            .is_some_and(|balance| balance.remaining <= 0.0);
    let blank = item.daily.is_none() && item.balance.is_none();
    !expired && !broke && !blank && item.is_active != Some(false)
}

/// `relay_alive` for an entry already in the phone file (e.g. carried over from the last write).
fn exported_relay_alive(item: &ExportProvider, now: chrono::DateTime<chrono::Utc>) -> bool {
    let expired = item
        .expires_at
        .as_deref()
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        .is_some_and(|end| end <= now);
    let broke = item.daily.is_none()
        && item
            .balance
            .as_ref()
            .is_some_and(|balance| balance.remaining <= 0.0);
    !expired && !broke
}

const WINDOWS_FILE: &str = "窗口.json";
/// Rewrite at least this often even when nothing changed, so the phone can tell CC is alive.
const WINDOWS_REWRITE_SECONDS: i64 = 30;
const MAX_EXPORT_JOBS: usize = 8;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportJob {
    pub kind: String,
    pub since: i64,
    pub last_active: Option<i64>,
    pub health: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportWindowState {
    pub tty: String,
    pub state: String,
    pub bg_health: Option<String>,
    pub external: Option<String>,
    pub jobs: Vec<ExportJob>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WindowsDoc {
    pub updated_at: i64,
    pub windows: Vec<ExportWindowState>,
}

/// Only tty, state and job timing leave CC: no names, prompts or paths.
pub fn build_windows_doc(report: &ClaudeWindowsReport, now: i64) -> WindowsDoc {
    WindowsDoc {
        updated_at: now,
        windows: report
            .windows
            .iter()
            .map(|window| ExportWindowState {
                tty: window.tty.clone(),
                state: window.state.into(),
                bg_health: window.bg_health.map(Into::into),
                external: window.external.map(Into::into),
                jobs: window
                    .jobs
                    .iter()
                    .take(MAX_EXPORT_JOBS)
                    .map(|job| ExportJob {
                        kind: job.kind.into(),
                        since: job.since,
                        last_active: job.last_active,
                        health: job.health.into(),
                    })
                    .collect(),
            })
            .collect(),
    }
}

/// Write when the content changed or the last write is 30 s old.
pub fn windows_write_due(
    last: Option<&(i64, Vec<ExportWindowState>)>,
    doc: &WindowsDoc,
) -> bool {
    match last {
        Some((at, windows)) => {
            *windows != doc.windows || doc.updated_at - at >= WINDOWS_REWRITE_SECONDS
        }
        None => true,
    }
}

/// Atomic like `write_export_in`. `Ok(false)` = inbox not installed.
pub fn write_windows_in(dir: &Path, doc: &WindowsDoc) -> Result<bool, String> {
    if !dir.is_dir() {
        return Ok(false);
    }
    let body = serde_json::to_vec_pretty(doc).map_err(|error| error.to_string())?;
    let tmp = dir.join(format!("{WINDOWS_FILE}.tmp"));
    fs::write(&tmp, body).map_err(|error| format!("写窗口临时文件失败：{error}"))?;
    fs::rename(&tmp, dir.join(WINDOWS_FILE)).map_err(|error| {
        let _ = fs::remove_file(&tmp);
        format!("替换窗口文件失败：{error}")
    })?;
    Ok(true)
}

static LAST_WINDOWS: Mutex<Option<(i64, Vec<ExportWindowState>)>> = Mutex::new(None);

/// Called after every window scan; failures are swallowed.
pub fn publish_windows(report: &ClaudeWindowsReport, now: i64) {
    let Some(dir) = inbox_dir() else { return };
    let doc = build_windows_doc(report, now);
    let Ok(mut last) = LAST_WINDOWS.lock() else {
        return;
    };
    if !windows_write_due(last.as_ref(), &doc) {
        return;
    }
    if write_windows_in(&dir, &doc).unwrap_or(false) {
        *last = Some((now, doc.windows));
    }
}

static LAST_OFFICIAL: Mutex<Vec<ProviderSnapshot>> = Mutex::new(Vec::new());

/// Called after every refresh round. Failures are swallowed: the menu bar must never care
/// whether the phone mirror worked.
pub fn mirror(snapshots: &[ProviderSnapshot]) {
    if let Ok(mut last) = LAST_OFFICIAL.lock() {
        *last = snapshots.to_vec();
    }
    remirror();
}

/// Rewrites the file from the last official round plus the current relays and expiry dates —
/// after a relay refresh or an expiry edit, which do not start an official round.
pub fn remirror() {
    let Some(dir) = inbox_dir() else { return };
    let officials = LAST_OFFICIAL
        .lock()
        .map(|last| last.clone())
        .unwrap_or_default();
    let manual = expiry::manual();
    let now = chrono::Utc::now();
    // Dead relays are neither exported nor expected, so `carry_missing` drops their old entry too.
    let relays: Vec<RelaySnapshot> = crate::relay::cached()
        .into_iter()
        .filter(|item| relay_alive(item, &manual, now))
        .collect();
    let mut doc = build_export(
        &officials,
        &relays,
        &manual,
        &chrono::Utc::now().to_rfc3339(),
    );
    let expected: Vec<String> = officials
        .iter()
        .map(|item| item.provider.clone())
        .chain(
            relays
                .iter()
                .filter(|item| item.status != "not_configured")
                .map(|item| item.id.clone()),
        )
        .collect();
    carry_missing(&mut doc, &expected, read_previous(&dir).as_ref(), &manual);
    // A relay that can no longer be read (subscription gone) is carried over from the old file
    // with its old date and balance: judge that old entry by the same rule, so it drops out too.
    doc.providers
        .retain(|item| item.kind != "relay" || exported_relay_alive(item, now));
    let _ = write_export_in(&dir, &doc);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_doc_throttles_and_writes_atomically() {
        use crate::claude_windows::{BgJob, ClaudeWindow};
        let window = ClaudeWindow {
            tty: "ttys001".into(),
            pid: 1,
            agent: "claude",
            name: "n".into(),
            state: "external",
            since: Some(1),
            background: 1,
            external: Some("打包"),
            jobs: vec![BgJob {
                kind: "命令",
                since: 5,
                last_active: Some(6),
                health: "quiet",
            }],
            bg_health: Some("quiet"),
            last_prompt: Some("secret".into()),
            project: None,
            project_rank: None,
            lead: false,
        };
        let report = ClaudeWindowsReport {
            windows: vec![window],
            machine: Default::default(),
        };
        let doc = build_windows_doc(&report, 100);
        let text = serde_json::to_string(&doc).unwrap();
        assert!(text.contains("\"bgHealth\":\"quiet\"") && !text.contains("secret"));
        assert!(windows_write_due(None, &doc));
        let last = (100, doc.windows.clone());
        let mut later = doc.clone();
        later.updated_at = 110;
        assert!(!windows_write_due(Some(&last), &later));
        later.updated_at = 130;
        assert!(windows_write_due(Some(&last), &later));
        later.updated_at = 110;
        later.windows[0].state = "idle".into();
        assert!(windows_write_due(Some(&last), &later));
        let dir = std::env::temp_dir().join(format!("ccq-win-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        assert!(write_windows_in(&dir, &doc).unwrap());
        assert!(dir.join(WINDOWS_FILE).is_file() && !dir.join("窗口.json.tmp").exists());
        let _ = fs::remove_dir_all(&dir);
        assert!(!write_windows_in(&dir, &doc).unwrap());
    }

    fn window(remaining: f64, reset: &str) -> UsageWindow {
        UsageWindow {
            remaining_percent: remaining,
            resets_at: Some(reset.into()),
            window_seconds: 18_000,
        }
    }

    fn snapshot(provider: &str, plan: Option<&str>, message: Option<&str>) -> ProviderSnapshot {
        ProviderSnapshot {
            provider: provider.into(),
            display_name: provider.to_uppercase(),
            plan: plan.map(Into::into),
            short_window: Some(window(12.34, "2026-09-30T05:00:00Z")),
            weekly_window: Some(window(60.0, "2026-10-03T00:00:00Z")),
            scoped_windows: vec![ScopedWindow {
                label: "Fable".into(),
                remaining_percent: 95.0,
                resets_at: None,
            }],
            reset_credits: Some(3),
            reset_credit_expires_at: vec!["2026-10-01T00:00:00Z".into()],
            updated_at: "2026-09-30T01:00:00Z".into(),
            status: "ok".into(),
            message: message.map(Into::into),
        }
    }

    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("cc-inbox-quota-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn exports_used_percent_and_resets() {
        let doc = build_export(
            &[snapshot("claude", Some("max"), None)],
            &[],
            &BTreeMap::new(),
            "2026-09-30T01:00:05Z",
        );
        let item = &doc.providers[0];
        let short = item.short.as_ref().unwrap();
        assert_eq!(short.remaining_percent, 12.3);
        assert_eq!(short.used_percent, 87.7);
        assert_eq!(short.resets_at.as_deref(), Some("2026-09-30T05:00:00Z"));
        assert_eq!(item.weekly.as_ref().unwrap().used_percent, 40.0);
        assert_eq!(item.scoped[0].used_percent, 5.0);
        assert_eq!(item.plan.as_deref(), Some("max"));
        assert_eq!(doc.updated_at, "2026-09-30T01:00:05Z");
    }

    #[test]
    fn never_exports_messages_or_identities() {
        let secret = "token sk-ant-SECRET for someone@example.com";
        let doc = build_export(
            &[snapshot("codex", Some("user@example.com"), Some(secret))],
            &[],
            &BTreeMap::new(),
            "2026-09-30T01:00:05Z",
        );
        let text = serde_json::to_string(&doc).unwrap();
        assert!(!text.contains("SECRET"));
        assert!(!text.contains('@'));
        assert!(!text.contains("resetCredit"));
        assert!(doc.providers[0].plan.is_none());
    }

    #[test]
    fn skips_providers_without_any_reading() {
        let empty = ProviderSnapshot::failure_for("kimi", "KIMI", "signed_out", "log in");
        let doc = build_export(
            &[empty, snapshot("claude", None, None)],
            &[],
            &BTreeMap::new(),
            "t",
        );
        assert_eq!(doc.providers.len(), 1);
        assert_eq!(doc.providers[0].id, "claude");
    }

    #[test]
    fn writes_atomically_and_only_into_an_existing_inbox() {
        let dir = scratch("write");
        let doc = build_export(
            &[snapshot("claude", None, None)],
            &[],
            &BTreeMap::new(),
            "t1",
        );
        assert_eq!(write_export_in(&dir, &doc), Ok(false));
        assert!(!dir.exists(), "never creates the inbox directory");

        fs::create_dir_all(&dir).unwrap();
        assert_eq!(write_export_in(&dir, &doc), Ok(true));
        let doc2 = build_export(
            &[snapshot("codex", None, None)],
            &[],
            &BTreeMap::new(),
            "t2",
        );
        assert_eq!(write_export_in(&dir, &doc2), Ok(true));
        let read: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.join(FILE_NAME)).unwrap()).unwrap();
        assert_eq!(read["updatedAt"], "t2");
        assert_eq!(read["providers"][0]["id"], "codex");
        assert!(!dir.join(format!("{FILE_NAME}.tmp")).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    fn relay(id: &str, remaining: Option<f64>, expires: Option<&str>) -> RelaySnapshot {
        RelaySnapshot {
            id: id.into(),
            display_name: "Claude 中转".into(),
            plan: Some("nickname（一周20x）".into()),
            balance: remaining.map(|remaining| Balance {
                remaining,
                unit: "USD".into(),
            }),
            is_active: Some(true),
            daily: None,
            expires_at: expires.map(Into::into),
            status: "ok".into(),
            updated_at: "2026-10-01T01:00:00Z".into(),
            message: Some("secret https://relay.example".into()),
        }
    }

    /// The phone side reads these exact keys (contract of 2026-10-01); renaming one breaks it.
    #[test]
    fn dead_relays_are_not_alive() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-10-14T12:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let none = BTreeMap::new();
        assert!(relay_alive(
            &relay("a", Some(5.0), Some("2026-12-01T00:00:00Z")),
            &none,
            now
        ));
        assert!(
            !relay_alive(
                &relay("a", Some(5.0), Some("2026-10-08T00:51:55+08:00")),
                &none,
                now
            ),
            "expired"
        );
        assert!(
            !relay_alive(&relay("a", Some(0.0), None), &none, now),
            "no daily cap and nothing left"
        );
        let mut capped = relay("a", Some(0.0), None);
        capped.daily = Some(DailyQuota {
            remaining: 0.0,
            limit: 300.0,
            unit: "USD".into(),
            resets_at: None,
        });
        assert!(
            relay_alive(&capped, &none, now),
            "a daily cap refills tomorrow"
        );
        let mut manual = BTreeMap::new();
        manual.insert("a".to_string(), "2026-10-01T00:00:00Z".to_string());
        assert!(
            !relay_alive(&relay("a", Some(5.0), None), &manual, now),
            "manual date passed"
        );
        assert!(
            !relay_alive(&relay("a", None, None), &none, now),
            "no number at all"
        );
        let mut inactive = relay("a", Some(5.0), None);
        inactive.is_active = Some(false);
        assert!(!relay_alive(&inactive, &none, now), "relay says inactive");
    }

    #[test]
    fn a_carried_over_dead_relay_is_dropped() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-10-14T12:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let doc = build_export(
            &[],
            &[
                relay("claude-relay", Some(0.0), Some("2026-10-08T00:51:55+08:00")),
                relay("codex-relay", Some(9.0), Some("2026-12-01T00:00:00Z")),
            ],
            &BTreeMap::new(),
            "t",
        );
        let alive: Vec<_> = doc
            .providers
            .iter()
            .filter(|item| exported_relay_alive(item, now))
            .map(|item| item.id.as_str())
            .collect();
        assert_eq!(alive, ["codex-relay"]);
    }

    #[test]
    fn v2_contract_fields_for_officials_and_relays() {
        let mut manual = BTreeMap::new();
        manual.insert(
            "claude".to_string(),
            "2026-10-24T23:59:59+08:00".to_string(),
        );
        manual.insert(
            "claude-relay".to_string(),
            "2026-12-01T00:00:00Z".to_string(),
        );
        let doc = build_export(
            &[
                snapshot("claude", Some("max"), None),
                snapshot("codex", None, None),
            ],
            &[
                relay(
                    "claude-relay",
                    Some(35.41714),
                    Some("2026-10-08T00:51:55+08:00"),
                ),
                relay("codex-relay", None, None),
            ],
            &manual,
            "t",
        );
        let value = serde_json::to_value(&doc).unwrap();
        assert_eq!(value["version"], 2);
        let providers = value["providers"].as_array().unwrap();
        assert_eq!(
            providers.len(),
            3,
            "a relay with neither balance nor expiry is skipped"
        );

        let claude = &providers[0];
        assert_eq!(claude["id"], "claude");
        assert_eq!(claude["kind"], "official");
        assert!(claude["balance"].is_null());
        assert_eq!(claude["expiresAt"], "2026-10-24T23:59:59+08:00");
        assert_eq!(claude["expirySource"], "manual");
        let codex = &providers[1];
        assert!(codex["expiresAt"].is_null());
        assert!(codex["expirySource"].is_null());

        let relay = &providers[2];
        assert_eq!(relay["id"], "claude-relay");
        assert_eq!(relay["kind"], "relay");
        assert_eq!(relay["balance"]["remaining"], 35.42);
        assert_eq!(relay["balance"]["unit"], "USD");
        assert_eq!(relay["expiresAt"], "2026-10-08T00:51:55+08:00");
        assert_eq!(relay["expirySource"], "auto");
        assert!(relay["short"].is_null());
        assert!(relay["weekly"].is_null());
        assert!(relay["plan"].is_null());
        let text = serde_json::to_string(&doc).unwrap();
        assert!(!text.contains("nickname"));
        assert!(!text.contains("secret"));
        assert!(!text.contains("http"));
    }

    #[test]
    fn an_official_without_a_new_reading_keeps_its_last_export_as_stale() {
        let mut manual = BTreeMap::new();
        let previous = build_export(
            &[
                snapshot("claude", Some("max"), None),
                snapshot("codex", None, None),
            ],
            &[],
            &manual,
            "t0",
        );
        // Restarted app: Claude is rate limited, so this round has no reading for it at all.
        let failed =
            ProviderSnapshot::failure_for("claude", "CLAUDE", "unavailable", "rate limited");
        manual.insert(
            "claude".to_string(),
            "2026-10-24T23:59:59+08:00".to_string(),
        );
        let mut doc = build_export(
            &[snapshot("codex", None, None), failed.clone()],
            &[],
            &manual,
            "t1",
        );
        assert_eq!(doc.providers.len(), 1);
        let expected = vec![
            "codex".to_string(),
            "claude".to_string(),
            "kimicode".to_string(),
        ];
        carry_missing(&mut doc, &expected, Some(&previous), &manual);
        let ids: Vec<&str> = doc.providers.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(ids, ["codex", "claude"]);
        let claude = &doc.providers[1];
        assert_eq!(claude.status, "stale");
        assert_eq!(claude.fetched_at, "2026-09-30T01:00:00Z");
        assert_eq!(claude.short.as_ref().unwrap().used_percent, 87.7);
        assert_eq!(claude.expiry_source.as_deref(), Some("manual"));
        // A fresh reading always wins over the carried one.
        assert_eq!(doc.providers[0].status, "ok");
    }

    #[test]
    fn a_v1_file_still_reads_as_previous_data() {
        let v1 = r#"{"version":1,"updatedAt":"t","providers":[{"id":"claude","name":"CLAUDE","plan":null,"status":"ok","fetchedAt":"f","short":null,"weekly":{"usedPercent":40.0,"remainingPercent":60.0,"resetsAt":null,"windowSeconds":604800},"scoped":[]}]}"#;
        let doc: ExportDoc = serde_json::from_str(v1).unwrap();
        assert_eq!(doc.providers[0].kind, "official");
        assert!(doc.providers[0].balance.is_none());
    }
}
