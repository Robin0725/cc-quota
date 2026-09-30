//! "外出模式" switch for the right sidebar.
//!
//! The away-inbox project (`~/Documents/外出收件箱`, driven from the terminal by `外出.sh`) treats
//! the existence of one empty marker file as "the user is away": the Mac stays quiet, the phone
//! gets pushes and permission prompts. CC only reads that marker, creates it (empty) or deletes
//! it; nothing else in that directory is touched.

use std::fs;
use std::path::{Path, PathBuf};

const INBOX_DIR: &str = "Library/Application Support/外出收件箱";
const MARKER: &str = "外出中";

fn marker_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(INBOX_DIR).join(MARKER))
}

pub fn is_away_at(marker: &Path) -> bool {
    marker.is_file()
}

/// Creates or removes only the marker. The inbox directory must already exist (the inbox project
/// installs it); CC never creates it, so a missing install surfaces as an error.
pub fn set_away_at(marker: &Path, away: bool) -> Result<bool, String> {
    if away {
        let dir = marker.parent().ok_or("bad marker path")?;
        if !dir.is_dir() {
            return Err("外出收件箱未安装".into());
        }
        if !marker.exists() {
            fs::File::create(marker).map_err(|error| format!("无法写入外出标记：{error}"))?;
        }
    } else if marker.is_file() {
        fs::remove_file(marker).map_err(|error| format!("无法删除外出标记：{error}"))?;
    }
    Ok(is_away_at(marker))
}

#[tauri::command]
pub fn get_away_mode() -> bool {
    marker_path().is_some_and(|path| is_away_at(&path))
}

#[tauri::command]
pub fn set_away_mode(away: bool) -> Result<bool, String> {
    let path = marker_path().ok_or("找不到用户目录")?;
    set_away_at(&path, away)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cc-away-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn toggles_only_the_marker() {
        let dir = scratch("toggle");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("agent.py"), "keep").unwrap();
        let marker = dir.join(MARKER);
        assert!(!is_away_at(&marker));
        assert_eq!(set_away_at(&marker, true), Ok(true));
        assert_eq!(fs::read(&marker).unwrap().len(), 0, "the marker is empty");
        assert_eq!(set_away_at(&marker, true), Ok(true), "idempotent");
        assert_eq!(set_away_at(&marker, false), Ok(false));
        assert_eq!(set_away_at(&marker, false), Ok(false), "idempotent");
        assert_eq!(fs::read_to_string(dir.join("agent.py")).unwrap(), "keep");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn never_creates_the_inbox_directory() {
        let dir = scratch("missing");
        let marker = dir.join(MARKER);
        assert!(set_away_at(&marker, true).is_err());
        assert!(!dir.exists());
        assert_eq!(set_away_at(&marker, false), Ok(false));
    }
}
