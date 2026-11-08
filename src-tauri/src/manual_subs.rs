//! Hand-entered subscriptions (name, start day, end day or "renews monthly", note).
//!
//! Lives in `manual-subscriptions.json` beside `subscription-expiry.json`. Pure typing by the
//! user: nothing is fetched, and no account, password or card number is ever stored. It is
//! deliberately not part of the phone-facing quota export.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

pub const FILE_NAME: &str = "manual-subscriptions.json";

static PATH: OnceLock<PathBuf> = OnceLock::new();
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ManualSub {
    /// Empty when adding; filled in on save.
    #[serde(default)]
    pub id: String,
    pub name: String,
    /// `YYYY-MM-DD`
    pub start_date: String,
    /// `YYYY-MM-DD`; ignored (and cleared) when `monthly`.
    #[serde(default)]
    pub end_date: Option<String>,
    /// Renews on the start day of every month.
    #[serde(default)]
    pub monthly: bool,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Store {
    #[serde(default)]
    subscriptions: Vec<ManualSub>,
}

pub fn init(path: PathBuf) {
    let _ = PATH.set(path);
}

fn load_from(path: &Path) -> Store {
    fs::read(path)
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or_default()
}

fn write_to(path: &Path, store: &Store) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let body = serde_json::to_vec_pretty(store).map_err(|error| error.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, body).map_err(|error| error.to_string())?;
    fs::rename(&tmp, path).map_err(|error| error.to_string())
}

fn valid_day(value: &str) -> bool {
    NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok()
}

fn clean(mut item: ManualSub) -> Result<ManualSub, String> {
    item.name = item.name.trim().to_string();
    if item.name.is_empty() {
        return Err("名字不能空".into());
    }
    if !valid_day(&item.start_date) {
        return Err("开始日格式不对".into());
    }
    item.note = item
        .note
        .map(|note| note.trim().to_string())
        .filter(|note| !note.is_empty());
    if item.monthly {
        item.end_date = None;
    } else {
        match item.end_date.as_deref().map(str::trim) {
            Some(end) if valid_day(end) => item.end_date = Some(end.to_string()),
            _ => return Err("要填到期日，或勾按月续".into()),
        }
    }
    Ok(item)
}

pub fn list_in(path: &Path) -> Vec<ManualSub> {
    load_from(path).subscriptions
}

pub fn upsert_in(path: &Path, item: ManualSub) -> Result<Vec<ManualSub>, String> {
    let mut item = clean(item)?;
    let _guard = LOCK.lock().map_err(|_| "subscription store busy".to_string())?;
    let mut store = load_from(path);
    if item.id.trim().is_empty() {
        let stamp = chrono::Utc::now().timestamp_millis();
        item.id = format!("sub-{stamp}");
        while store.subscriptions.iter().any(|other| other.id == item.id) {
            item.id.push('x');
        }
        store.subscriptions.push(item);
    } else if let Some(slot) = store.subscriptions.iter_mut().find(|other| other.id == item.id) {
        *slot = item;
    } else {
        store.subscriptions.push(item);
    }
    write_to(path, &store)?;
    Ok(store.subscriptions)
}

pub fn delete_in(path: &Path, id: &str) -> Result<Vec<ManualSub>, String> {
    let _guard = LOCK.lock().map_err(|_| "subscription store busy".to_string())?;
    let mut store = load_from(path);
    store.subscriptions.retain(|item| item.id != id);
    write_to(path, &store)?;
    Ok(store.subscriptions)
}

fn path() -> Result<&'static PathBuf, String> {
    PATH.get()
        .ok_or_else(|| "subscription store not ready".to_string())
}

#[tauri::command]
pub fn list_manual_subscriptions() -> Vec<ManualSub> {
    PATH.get().map(|path| list_in(path)).unwrap_or_default()
}

#[tauri::command]
pub fn save_manual_subscription(item: ManualSub) -> Result<Vec<ManualSub>, String> {
    upsert_in(path()?, item)
}

#[tauri::command]
pub fn delete_manual_subscription(id: String) -> Result<Vec<ManualSub>, String> {
    delete_in(path()?, &id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cc-manual-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir.join(FILE_NAME)
    }

    fn sample(name: &str) -> ManualSub {
        ManualSub {
            id: String::new(),
            name: name.into(),
            start_date: "2026-11-09".into(),
            end_date: Some("2026-12-09".into()),
            monthly: false,
            note: Some(" 每月 20 次 ".into()),
        }
    }

    #[test]
    fn add_edit_and_delete_round_trip() {
        let path = scratch("roundtrip");
        let list = upsert_in(&path, sample("Suno Pro")).unwrap();
        assert_eq!(list.len(), 1);
        assert!(list[0].id.starts_with("sub-"));
        assert_eq!(list[0].note.as_deref(), Some("每月 20 次"));

        let mut edited = list[0].clone();
        edited.monthly = true;
        edited.end_date = Some("2027-01-01".into());
        let list = upsert_in(&path, edited).unwrap();
        assert_eq!(list.len(), 1);
        assert!(list[0].monthly);
        assert_eq!(list[0].end_date, None, "monthly drops the fixed end day");

        let second = upsert_in(&path, sample("即梦")).unwrap();
        assert_eq!(second.len(), 2);
        assert_ne!(second[0].id, second[1].id);
        assert_eq!(list_in(&path).len(), 2);

        let left = delete_in(&path, &second[0].id).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].name, "即梦");
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn rejects_bad_input() {
        let path = scratch("bad");
        let mut item = sample(" ");
        assert!(upsert_in(&path, item.clone()).is_err());
        item.name = "x".into();
        item.start_date = "11/09".into();
        assert!(upsert_in(&path, item.clone()).is_err());
        item.start_date = "2026-11-09".into();
        item.end_date = None;
        assert!(upsert_in(&path, item.clone()).is_err());
        item.monthly = true;
        assert!(upsert_in(&path, item).is_ok());
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn missing_or_broken_file_reads_as_empty() {
        let path = scratch("missing");
        assert!(list_in(&path).is_empty());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"not json").unwrap();
        assert!(list_in(&path).is_empty());
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }
}
