//! Subscription expiry per quota source.
//!
//! Manual dates live in `subscription-expiry.json` next to `preferences.json` (a separate file, so
//! the widget's whole-object preference writes can never wipe them). A relay that reports its own
//! expiry wins over the manual date and is marked `auto`.

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

use chrono::DateTime;
use serde::Serialize;

pub const FILE_NAME: &str = "subscription-expiry.json";

static PATH: OnceLock<PathBuf> = OnceLock::new();
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExpiryInfo {
    pub expires_at: Option<String>,
    /// `"manual"` | `"auto"` | `null`
    pub source: Option<&'static str>,
}

pub fn init(path: PathBuf) {
    let _ = PATH.set(path);
}

fn load_from(path: &Path) -> BTreeMap<String, String> {
    fs::read(path)
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or_default()
}

pub fn manual() -> BTreeMap<String, String> {
    PATH.get().map(|path| load_from(path)).unwrap_or_default()
}

/// Sets (or with `None`, clears) the manual date for `id`. The value must be RFC 3339.
pub fn set_in(path: &Path, id: &str, value: Option<&str>) -> Result<(), String> {
    let _guard = LOCK.lock().map_err(|_| "expiry store busy".to_string())?;
    let mut map = load_from(path);
    match value.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => {
            let parsed =
                DateTime::parse_from_rfc3339(value).map_err(|_| "日期格式不对".to_string())?;
            map.insert(id.to_string(), parsed.to_rfc3339());
        }
        None => {
            map.remove(id);
        }
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let body = serde_json::to_vec_pretty(&map).map_err(|error| error.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, body).map_err(|error| error.to_string())?;
    fs::rename(&tmp, path).map_err(|error| error.to_string())
}

pub fn set(id: &str, value: Option<&str>) -> Result<(), String> {
    let path = PATH
        .get()
        .ok_or_else(|| "expiry store not ready".to_string())?;
    set_in(path, id, value)
}

/// The relay's own date wins; otherwise the manual one; otherwise nothing.
pub fn resolve(manual: &BTreeMap<String, String>, id: &str, auto: Option<&str>) -> ExpiryInfo {
    if let Some(auto) = auto {
        return ExpiryInfo {
            expires_at: Some(auto.to_string()),
            source: Some("auto"),
        };
    }
    match manual.get(id) {
        Some(value) => ExpiryInfo {
            expires_at: Some(value.clone()),
            source: Some("manual"),
        },
        None => ExpiryInfo {
            expires_at: None,
            source: None,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cc-expiry-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir.join(FILE_NAME)
    }

    #[test]
    fn manual_dates_round_trip_and_clear() {
        let path = scratch("roundtrip");
        set_in(&path, "claude", Some("2026-10-24T23:59:59+08:00")).unwrap();
        set_in(&path, "codex-relay", Some("2026-11-01T15:59:59Z")).unwrap();
        let map = load_from(&path);
        assert_eq!(
            map.get("claude").map(String::as_str),
            Some("2026-10-24T23:59:59+08:00")
        );
        assert_eq!(map.len(), 2);
        set_in(&path, "claude", None).unwrap();
        assert!(!load_from(&path).contains_key("claude"));
        assert!(set_in(&path, "codex", Some("next tuesday")).is_err());
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn the_relays_own_date_wins_and_is_marked_auto() {
        let mut map = BTreeMap::new();
        map.insert(
            "claude-relay".to_string(),
            "2026-12-01T00:00:00Z".to_string(),
        );
        map.insert("claude".to_string(), "2026-10-24T00:00:00Z".to_string());
        let auto = resolve(&map, "claude-relay", Some("2026-10-08T00:51:55+08:00"));
        assert_eq!(auto.source, Some("auto"));
        assert_eq!(
            auto.expires_at.as_deref(),
            Some("2026-10-08T00:51:55+08:00")
        );
        assert_eq!(resolve(&map, "claude-relay", None).source, Some("manual"));
        assert_eq!(
            resolve(&map, "claude", None).expires_at.as_deref(),
            Some("2026-10-24T00:00:00Z")
        );
        assert_eq!(
            resolve(&map, "codex", None),
            ExpiryInfo {
                expires_at: None,
                source: None
            }
        );
    }
}
