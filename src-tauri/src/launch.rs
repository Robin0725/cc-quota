//! The sidebar's "＋" (user 10-14): open a Terminal window straight into a project line with
//! Claude or Codex, the desktop twin of the phone's "开窗口".
//!
//! The menu comes from the away inbox's line list (`线表.json`, rewritten by the window hooks at
//! most every 10 minutes): projects, their folder, whether they have a window menu script, and
//! their lines. Only names from that list are accepted and the command is built here, the same
//! way the inbox agent builds it, so nothing typed by hand ever reaches the shell.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LaunchLine {
    #[serde(rename(deserialize = "名"))]
    pub name: String,
    #[serde(rename(deserialize = "暂停"), default)]
    pub paused: bool,
    #[serde(rename(deserialize = "色"), default)]
    pub color: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LaunchProject {
    pub id: String,
    #[serde(default, skip_serializing)]
    pub dir: String,
    #[serde(default)]
    pub menu: bool,
    #[serde(default)]
    pub lines: Vec<LaunchLine>,
}

#[derive(Deserialize)]
struct LineList {
    projects: Vec<LaunchProject>,
}

fn list_path() -> Option<std::path::PathBuf> {
    dirs::data_dir().map(|dir| dir.join("外出收件箱").join("线表.json"))
}

/// Projects with a usable folder (an older list without `dir` yields nothing).
pub fn parse(text: &str) -> Vec<LaunchProject> {
    serde_json::from_str::<LineList>(text)
        .map(|list| {
            list.projects
                .into_iter()
                .filter(|project| !project.dir.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn shell_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

/// The command typed into the new window; `line` empty = just chat in the project folder.
pub fn command(
    projects: &[LaunchProject],
    project: &str,
    line: &str,
    codex: bool,
) -> Result<String, String> {
    let found = projects
        .iter()
        .find(|item| item.id == project)
        .ok_or("不认这个项目")?;
    let line = line.trim();
    if !line.is_empty() && !found.lines.iter().any(|item| item.name == line) {
        return Err("不认这条线（线名单还没更新？）".into());
    }
    let dir = shell_quote(&found.dir);
    if found.menu {
        let tool = if codex { " --codex" } else { "" };
        Ok(format!(
            "cd {dir} && python3 tools/窗口菜单.py --直开 {}{tool}",
            shell_quote(if line.is_empty() { "0" } else { line })
        ))
    } else if line.is_empty() {
        // No window menu yet: chat only; Codex on 6.1 Sol by the house rule.
        Ok(format!(
            "cd {dir} && {}",
            if codex {
                "codex -m gpt-6.1-sol"
            } else {
                "claude"
            }
        ))
    } else {
        Err("这个项目还没分线，先开「只聊天」".into())
    }
}

#[tauri::command]
pub fn launch_projects() -> Vec<LaunchProject> {
    list_path()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .map(|text| parse(&text))
        .unwrap_or_default()
}

/// The launcher Terminal opens: it deletes itself (`$0`), runs the command, then stays an
/// interactive shell like a `do script` tab did.
pub fn command_file(command: &str) -> String {
    format!("#!/bin/zsh -il\n/bin/rm -f -- \"$0\"\n{command}\nexec /bin/zsh -il\n")
}

/// A fresh 0700 launcher in `dir` (never reuses or follows an existing file); also sweeps
/// launchers older than a day that Terminal never ran.
fn write_launcher(dir: &std::path::Path, body: &str) -> Result<std::path::PathBuf, String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let stale = entry
                .metadata()
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|time| time.elapsed().ok())
                .is_some_and(|age| age.as_secs() > 86_400);
            if stale {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|time| time.as_millis())
        .unwrap_or_default();
    for attempt in 0..20 {
        let file = dir.join(format!("w{stamp}-{attempt}.command"));
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o700)
            .open(&file)
        {
            Ok(mut handle) => {
                return match handle.write_all(body.as_bytes()) {
                    Ok(()) => Ok(file),
                    Err(error) => {
                        let _ = std::fs::remove_file(&file);
                        Err(error.to_string())
                    }
                };
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        }
    }
    Err("临时启动文件建不出来".into())
}

/// Opens the window; the dock layout (dock.rs) then moves it beside the sidebar.
///
/// 10-16 (错题 TJ-009/TJ-010): a tab made with osascript `do script` counts as CC Quota's, so
/// everything run in it asked macOS for Documents access in CC Quota's name, and every reinstall
/// re-prompted. Writing a `.command` and letting Terminal open it should make the tab Terminal's
/// own — the same fix the phone inbox's 开窗口 has used since 10-01 (CT-050).
#[tauri::command]
pub async fn launch_window(project: String, line: String, codex: bool) -> Result<(), String> {
    let text = list_path()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .ok_or("还没有线名单（开一次任意 Claude 窗口就会生成）")?;
    let command = command(&parse(&text), &project, &line, codex)?;
    let file = write_launcher(
        &std::env::temp_dir().join("cc-quota-launch"),
        &command_file(&command),
    )?;
    let output = tokio::process::Command::new("/usr/bin/open")
        .args(["-a", "Terminal"])
        .arg(&file)
        .output()
        .await;
    match output {
        Ok(output) if output.status.success() => Ok(()),
        other => {
            let _ = std::fs::remove_file(&file);
            let detail = match other {
                Ok(output) => String::from_utf8_lossy(&output.stderr).trim().to_string(),
                Err(error) => error.to_string(),
            };
            Err(format!("终端没打开新窗口：{}", detail.chars().take(80).collect::<String>()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIST: &str = r##"{"at": 1, "projects": [
        {"id": "不渡", "dir": "/Users/x/Documents/不渡", "menu": true, "lines": [{"名": "灵龟庄园", "现状": "…", "暂停": false, "色": "#E4FFFF"}, {"名": "皮影", "暂停": true}]},
        {"id": "九幽夜巡", "dir": "/Users/x/Documents/放置 立项", "menu": false, "lines": []},
        {"id": "旧版", "lines": []}]}"##;

    #[test]
    fn reads_the_line_list() {
        let projects = parse(LIST);
        assert_eq!(projects.len(), 2, "a project without a folder is left out");
        assert_eq!(
            projects[0].lines[1],
            LaunchLine {
                name: "皮影".into(),
                paused: true,
                color: String::new()
            }
        );
        assert!(parse("not json").is_empty());
    }

    #[test]
    fn builds_the_same_commands_as_the_phone() {
        let projects = parse(LIST);
        assert_eq!(
            command(&projects, "不渡", "灵龟庄园", false).unwrap(),
            "cd '/Users/x/Documents/不渡' && python3 tools/窗口菜单.py --直开 '灵龟庄园'"
        );
        assert_eq!(
            command(&projects, "不渡", "", true).unwrap(),
            "cd '/Users/x/Documents/不渡' && python3 tools/窗口菜单.py --直开 '0' --codex"
        );
        assert_eq!(
            command(&projects, "九幽夜巡", "", true).unwrap(),
            "cd '/Users/x/Documents/放置 立项' && codex -m gpt-6.1-sol"
        );
        assert!(
            command(&projects, "九幽夜巡", "战斗", false).is_err(),
            "no lines without a window menu"
        );
        assert!(
            command(&projects, "不渡", "'; rm -rf ~; '", false).is_err(),
            "only listed lines"
        );
        assert!(command(&projects, "别的", "", false).is_err());
    }

    #[test]
    fn launcher_removes_itself_and_keeps_a_shell() {
        assert_eq!(
            command_file("cd '/a' && claude"),
            "#!/bin/zsh -il\n/bin/rm -f -- \"$0\"\ncd '/a' && claude\nexec /bin/zsh -il\n"
        );
    }

    #[test]
    fn launcher_files_are_fresh_and_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("cc-quota-launch-test-{}", std::process::id()));
        let first = write_launcher(&dir, "echo 1").unwrap();
        let second = write_launcher(&dir, "echo 2").unwrap();
        assert_ne!(first, second, "same millisecond still gets its own file");
        assert_eq!(std::fs::read_to_string(&first).unwrap(), "echo 1");
        assert_eq!(std::fs::metadata(&second).unwrap().permissions().mode() & 0o777, 0o700);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
