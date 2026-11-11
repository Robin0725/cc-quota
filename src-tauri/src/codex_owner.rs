//! Evidence that a Codex TUI owns one loaded root thread. A shared daemon's ancestry is not
//! ownership; a direct TUI must itself hold the rollout file open.

use crate::claude_windows::{ClaudeProcess, AGENT_CODEX};
use crate::machine::run_bounded_partial;
use serde_json::Value;
use std::collections::HashMap;
use std::io::{BufRead, Read};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct DirectSession {
    pub id: String,
    pub rollout: PathBuf,
}

fn no_daemon_option(args: &str) -> bool {
    // Only CLI options before the first positional command/prompt count. A prompt mentioning
    // `--no-daemon` cannot turn a shared window into a trusted one.
    let mut words = args.split_whitespace().skip(1);
    while let Some(word) = words.next() {
        if word == "--no-daemon" {
            return true;
        }
        if matches!(
            word,
            "-m" | "--model"
                | "-c"
                | "--config"
                | "-C"
                | "--cd"
                | "-i"
                | "--image"
                | "-p"
                | "--profile"
                | "-s"
                | "--sandbox"
                | "-a"
                | "--ask-for-approval"
                | "--enable"
                | "--disable"
                | "--add-dir"
        ) {
            words.next();
            continue;
        }
        if !word.starts_with('-') || word == "--" {
            return false;
        }
    }
    false
}

fn rollout_paths(output: &str) -> HashMap<u32, Vec<PathBuf>> {
    let mut out: HashMap<u32, Vec<PathBuf>> = HashMap::new();
    let mut pid = None;
    for line in output.lines() {
        if let Some(value) = line.strip_prefix('p') {
            pid = value.parse::<u32>().ok();
        } else if let (Some(pid), Some(path)) = (pid, line.strip_prefix('n')) {
            let path = Path::new(path);
            if path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("rollout-") && n.ends_with(".jsonl"))
                && path.components().any(|part| part.as_os_str() == "sessions")
            {
                let paths = out.entry(pid).or_default();
                if !paths.iter().any(|known| known == path) {
                    paths.push(path.to_path_buf());
                }
            }
        }
    }
    out
}

fn root_session(path: &Path) -> Option<DirectSession> {
    let file = std::fs::File::open(path).ok()?;
    let mut first = String::new();
    // Session metadata contains instructions, but should not require unbounded allocation.
    std::io::BufReader::new(file)
        .take(2_097_152)
        .read_line(&mut first)
        .ok()?;
    if !first.ends_with('\n') {
        return None;
    }
    let record: Value = serde_json::from_str(&first).ok()?;
    if record.get("type")?.as_str()? != "session_meta" {
        return None;
    }
    let meta = record.get("payload")?;
    let id = meta
        .get("id")
        .or_else(|| meta.get("session_id"))?
        .as_str()?;
    if !uuid_like(id)
        || meta.get("originator")?.as_str()? != "codex-tui"
        || meta.get("thread_source").and_then(Value::as_str) != Some("user")
        || !meta.get("source").is_some_and(Value::is_string)
        || !path
            .file_name()?
            .to_string_lossy()
            .ends_with(&format!("-{id}.jsonl"))
    {
        return None;
    }
    Some(DirectSession {
        id: id.into(),
        rollout: path.to_path_buf(),
    })
}

fn uuid_like(id: &str) -> bool {
    id.len() == 36
        && id.chars().enumerate().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                c == '-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}

pub(crate) fn from_lsof(processes: &[ClaudeProcess], output: &str) -> HashMap<u32, DirectSession> {
    let paths = rollout_paths(output);
    processes
        .iter()
        .filter(|p| p.agent == AGENT_CODEX && no_daemon_option(&p.args))
        .filter_map(|p| {
            let opened = paths.get(&p.pid)?;
            // The direct TUI can also hold its child agents' rollout files open.
            let roots = opened
                .iter()
                .filter_map(|path| root_session(path))
                .collect::<Vec<_>>();
            if roots.len() != 1 {
                return None;
            }
            Some((p.pid, roots.into_iter().next()?))
        })
        .collect()
}

pub(crate) async fn collect(processes: &[ClaudeProcess]) -> HashMap<u32, DirectSession> {
    let pids = processes
        .iter()
        .filter(|p| p.agent == AGENT_CODEX && no_daemon_option(&p.args))
        .map(|p| p.pid.to_string())
        .collect::<Vec<_>>();
    if pids.is_empty() {
        return HashMap::new();
    }
    let joined = pids.join(",");
    let output = run_bounded_partial("/usr/sbin/lsof", &["-w", "-p", &joined, "-Fpn"])
        .await
        .unwrap_or_default();
    from_lsof(processes, &output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn option_must_be_real_and_not_in_prompt() {
        assert!(no_daemon_option("/x/codex -m sol --no-daemon resume abc"));
        assert!(!no_daemon_option("/x/codex 请解释 --no-daemon"));
        assert!(!no_daemon_option(
            "/x/codex -c prompt=--no-daemon resume abc"
        ));
    }

    #[test]
    fn lsof_paths_are_per_pid_and_deduplicated() {
        let output = "p1\nna/sessions/rollout-a.jsonl\nna/sessions/rollout-a.jsonl\np2\nna/sessions/rollout-b.jsonl\n";
        let paths = rollout_paths(output);
        assert_eq!(paths[&1].len(), 1);
        assert_eq!(paths[&2].len(), 1);
    }

    #[test]
    fn direct_handle_is_required_and_resume_can_open_an_old_rollout() {
        let dir = std::env::temp_dir()
            .join(format!("ccquota-owner-{}", std::process::id()))
            .join("sessions");
        std::fs::create_dir_all(&dir).unwrap();
        let id = "01a1cc71-9ea6-7872-ac4c-90db59f8eb3d";
        let path = dir.join(format!("rollout-2026-01-01T00-00-00-{id}.jsonl"));
        std::fs::write(&path, format!("{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{id}\",\"originator\":\"codex-tui\",\"thread_source\":\"user\",\"source\":\"cli\"}}}}\n")).unwrap();
        let standalone = ClaudeProcess {
            pid: 7,
            tty: "ttys009".into(),
            started: 1_800_000_000,
            args: "/x/codex --no-daemon resume old".into(),
            agent: AGENT_CODEX,
        };
        let shared = ClaudeProcess {
            pid: 8,
            tty: "ttys010".into(),
            started: 1_800_000_000,
            args: "/x/codex".into(),
            agent: AGENT_CODEX,
        };
        let output = format!("p7\nn{}\np8\nn{}\n", path.display(), path.display());
        assert_eq!(from_lsof(&[standalone.clone(), shared], &output)[&7].id, id);
        let second_id = "01a1cc77-4381-7b13-8939-33626cf645d3";
        let second = dir.join(format!("rollout-2026-01-01T00-00-01-{second_id}.jsonl"));
        std::fs::write(&second, format!("{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{second_id}\",\"originator\":\"codex-tui\",\"thread_source\":\"subagent\",\"source\":{{\"subagent\":{{}}}}}}}}\n")).unwrap();
        assert_eq!(
            from_lsof(
                &[standalone.clone()],
                &format!("{output}p7\nn{}\n", second.display())
            )[&7]
                .id,
            id,
            "an open child rollout does not make the root owner ambiguous"
        );
        std::fs::write(&second, format!("{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{second_id}\",\"originator\":\"codex-tui\",\"thread_source\":\"user\",\"source\":\"cli\"}}}}\n")).unwrap();
        assert_eq!(
            from_lsof(
                &[standalone.clone()],
                &format!("{output}p7\nn{}\n", second.display())
            )
            .len(),
            0
        );
        std::fs::write(&path, format!("{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{id}\",\"originator\":\"codex-tui\",\"thread_source\":\"subagent\",\"source\":\"cli\"}}}}\n")).unwrap();
        assert!(from_lsof(&[standalone], &output).is_empty());
        std::fs::remove_dir_all(dir.parent().unwrap()).unwrap();
    }
}
