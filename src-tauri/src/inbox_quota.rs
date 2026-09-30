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

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::models::{ProviderSnapshot, ScopedWindow, UsageWindow};

const INBOX_DIR: &str = "Library/Application Support/外出收件箱";
const FILE_NAME: &str = "额度.json";
const MAX_PLAN_CHARS: usize = 24;
const MAX_LABEL_CHARS: usize = 40;

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportWindow {
    pub used_percent: f64,
    pub remaining_percent: f64,
    pub resets_at: Option<String>,
    pub window_seconds: u64,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportScoped {
    pub label: String,
    pub used_percent: f64,
    pub resets_at: Option<String>,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportProvider {
    pub id: String,
    pub name: String,
    pub plan: Option<String>,
    pub status: String,
    pub fetched_at: String,
    pub short: Option<ExportWindow>,
    pub weekly: Option<ExportWindow>,
    pub scoped: Vec<ExportScoped>,
}

#[derive(Debug, Serialize)]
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
/// nothing to show for them and a row of dashes is noise.
pub fn build_export(snapshots: &[ProviderSnapshot], updated_at: &str) -> ExportDoc {
    let providers = snapshots
        .iter()
        .filter(|item| item.short_window.is_some() || item.weekly_window.is_some())
        .map(|item| ExportProvider {
            id: item.provider.clone(),
            name: item.display_name.clone(),
            plan: safe_plan(&item.plan),
            status: item.status.clone(),
            fetched_at: item.updated_at.clone(),
            short: item.short_window.as_ref().map(export_window),
            weekly: item.weekly_window.as_ref().map(export_window),
            scoped: item.scoped_windows.iter().map(export_scoped).collect(),
        })
        .collect();
    ExportDoc {
        version: 1,
        updated_at: updated_at.into(),
        providers,
    }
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

/// Called after every refresh round. Failures are swallowed: the menu bar must never care
/// whether the phone mirror worked.
pub fn mirror(snapshots: &[ProviderSnapshot]) {
    let Some(dir) = inbox_dir() else { return };
    let doc = build_export(snapshots, &chrono::Utc::now().to_rfc3339());
    let _ = write_export_in(&dir, &doc);
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let dir = std::env::temp_dir().join(format!("cc-inbox-quota-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn exports_used_percent_and_resets() {
        let doc = build_export(&[snapshot("claude", Some("max"), None)], "2026-09-30T01:00:05Z");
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
        let doc = build_export(&[empty, snapshot("claude", None, None)], "t");
        assert_eq!(doc.providers.len(), 1);
        assert_eq!(doc.providers[0].id, "claude");
    }

    #[test]
    fn writes_atomically_and_only_into_an_existing_inbox() {
        let dir = scratch("write");
        let doc = build_export(&[snapshot("claude", None, None)], "t1");
        assert_eq!(write_export_in(&dir, &doc), Ok(false));
        assert!(!dir.exists(), "never creates the inbox directory");

        fs::create_dir_all(&dir).unwrap();
        assert_eq!(write_export_in(&dir, &doc), Ok(true));
        let doc2 = build_export(&[snapshot("codex", None, None)], "t2");
        assert_eq!(write_export_in(&dir, &doc2), Ok(true));
        let read: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.join(FILE_NAME)).unwrap()).unwrap();
        assert_eq!(read["updatedAt"], "t2");
        assert_eq!(read["providers"][0]["id"], "codex");
        assert!(!dir.join(format!("{FILE_NAME}.tmp")).exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
