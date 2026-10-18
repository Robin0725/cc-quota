//! Read-only "this Mac" status: memory pressure, free space on the data volume, and which Unity
//! editors are running. Every probe is a short-lived system tool with a hard time budget; a probe
//! that fails or overruns reports `None` so the front end keeps its last reading instead of
//! flashing empty. Nothing here can stop or signal a process.

use serde::Serialize;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

const PROBE_BUDGET: Duration = Duration::from_secs(2);
const MAX_PROBE_OUTPUT: usize = 4 * 1024 * 1024;
const UNITY_EXECUTABLE_SUFFIX: &str = "unity.app/contents/macos/unity";

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiskUsage {
    pub free_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UnityProcess {
    pub pid: u32,
    pub project: Option<String>,
    /// "build" | "script" | "editor"
    pub kind: &'static str,
    pub method: Option<String>,
    pub elapsed_seconds: u64,
    pub memory_bytes: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MachineStatus {
    pub memory_used_percent: Option<u8>,
    pub disk: Option<DiskUsage>,
    pub unity: Option<Vec<UnityProcess>>,
}

#[tauri::command]
pub async fn get_machine_status() -> MachineStatus {
    let data_volume = if std::path::Path::new("/System/Volumes/Data").exists() {
        "/System/Volumes/Data".to_string()
    } else {
        dirs::home_dir()
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_else(|| "/".to_string())
    };
    let df_args = ["-k", "-P", data_volume.as_str()];
    let (memory, disk, ps) = tokio::join!(
        run_bounded("/usr/bin/memory_pressure", &[]),
        run_bounded("/bin/df", &df_args),
        run_bounded("/bin/ps", &["-axo", "pid=,rss=,etime=,command="]),
    );
    MachineStatus {
        memory_used_percent: memory.as_deref().and_then(parse_memory_used_percent),
        disk: disk.as_deref().and_then(parse_df),
        unity: ps.as_deref().map(parse_unity_processes),
    }
}

/// Runs a system tool with no stdin and a hard deadline. The child is killed when the deadline
/// passes (`kill_on_drop`), so a wedged tool can never pile up across polls.
pub(crate) async fn run_bounded(program: &str, args: &[&str]) -> Option<String> {
    run_probe(program, args, false).await
}

/// `run_bounded` that keeps the output of a failed exit too: `lsof -p a,b` exits 1 as soon as one
/// of the pids is gone, yet still lists the others.
pub(crate) async fn run_bounded_partial(program: &str, args: &[&str]) -> Option<String> {
    run_probe(program, args, true).await
}

async fn run_probe(program: &str, args: &[&str], keep_failed: bool) -> Option<String> {
    let child = Command::new(program)
        .args(args)
        // A UTF-8 locale matters for ps: under "C" it escapes non-ASCII (a 不渡 project path comes
        // back as `M-dM-8...`). The tools' English output and plain numbers are unaffected.
        .env("LC_ALL", "en_US.UTF-8")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let output = tokio::time::timeout(PROBE_BUDGET, child.wait_with_output())
        .await
        .ok()?
        .ok()?;
    if !(output.status.success() || keep_failed) || output.stdout.len() > MAX_PROBE_OUTPUT {
        return None;
    }
    Some(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// `memory_pressure` prints "System-wide memory free percentage: 61%"; used = 100 - free.
pub fn parse_memory_used_percent(output: &str) -> Option<u8> {
    let line = output
        .lines()
        .find(|line| line.contains("System-wide memory free percentage"))?;
    let value = line.rsplit(':').next()?.trim().trim_end_matches('%').trim();
    let free: u8 = value.parse().ok()?;
    (free <= 100).then(|| 100 - free)
}

/// `df -k -P <path>`: the data row carries 1024-blocks, used, available, capacity%. The device
/// name and mount point may contain spaces, so the numbers are located by shape rather than by
/// column index.
pub fn parse_df(output: &str) -> Option<DiskUsage> {
    let row = output
        .lines()
        .skip(1)
        .find(|line| !line.trim().is_empty())?;
    let tokens: Vec<&str> = row.split_whitespace().collect();
    for index in 0..tokens.len().saturating_sub(3) {
        let (Ok(total), Ok(_used), Ok(available)) = (
            tokens[index].parse::<u64>(),
            tokens[index + 1].parse::<u64>(),
            tokens[index + 2].parse::<u64>(),
        ) else {
            continue;
        };
        if !tokens[index + 3].ends_with('%') || total == 0 {
            continue;
        }
        return Some(DiskUsage {
            free_bytes: available.saturating_mul(1024),
            total_bytes: total.saturating_mul(1024),
        });
    }
    None
}

/// Parses ps elapsed time `[[dd-]hh:]mm:ss` into seconds.
pub fn parse_etime(value: &str) -> Option<u64> {
    let (days, clock) = match value.split_once('-') {
        Some((days, rest)) => (days.parse::<u64>().ok()?, rest),
        None => (0, value),
    };
    let parts: Vec<u64> = clock
        .split(':')
        .map(|part| part.parse::<u64>().ok())
        .collect::<Option<Vec<_>>>()?;
    let (hours, minutes, seconds) = match parts.as_slice() {
        [m, s] => (0, *m, *s),
        [h, m, s] => (*h, *m, *s),
        _ => return None,
    };
    Some(days * 86_400 + hours * 3_600 + minutes * 60 + seconds)
}

pub fn parse_unity_processes(output: &str) -> Vec<UnityProcess> {
    output.lines().filter_map(parse_ps_line).collect()
}

/// One `ps -axo pid=,rss=,etime=,command=` row → a Unity editor process, or `None` for anything
/// else (including Unity's own AssetImportWorker children, Hub and the licensing client).
pub fn parse_ps_line(line: &str) -> Option<UnityProcess> {
    let mut rest = line.trim_start();
    let mut next_field = || {
        let end = rest.find(char::is_whitespace)?;
        let field = &rest[..end];
        rest = rest[end..].trim_start();
        Some(field)
    };
    let pid: u32 = next_field()?.parse().ok()?;
    let rss_kb: u64 = next_field()?.parse().ok()?;
    let elapsed = parse_etime(next_field()?)?;
    let command = rest.trim_end();

    // ASCII-only lowering keeps byte offsets identical to `command`, so slicing both by the same
    // index is always safe even with Chinese project paths.
    let lower = command.to_ascii_lowercase();
    // The executable path itself may contain spaces, so find where the Unity binary ends rather
    // than splitting on the first space: it must be followed by end-of-line or an argument.
    let exe_end = lower.find(UNITY_EXECUTABLE_SUFFIX)? + UNITY_EXECUTABLE_SUFFIX.len();
    if !lower[exe_end..].is_empty() && !lower[exe_end..].starts_with(char::is_whitespace) {
        return None;
    }
    let args = &command[exe_end..];
    let args_lower = &lower[exe_end..];
    if args_lower.contains("-name assetimportworker")
        || lower[..exe_end].contains("unity hub")
        || lower[..exe_end].contains("licensing")
    {
        return None;
    }

    let project = flag_value(args, args_lower, "-projectpath").and_then(|path| {
        path.trim_end_matches('/')
            .rsplit('/')
            .next()
            .filter(|name| !name.is_empty())
            .map(str::to_string)
    });
    let method_full = flag_value(args, args_lower, "-executemethod");
    let has_execute = has_flag(args_lower, "-executemethod");
    let method = method_full
        .as_deref()
        .and_then(|method| method.rsplit('.').next())
        .filter(|name| !name.is_empty())
        .map(str::to_string);
    // Judge "build" by the method's own name, not its class: `WangchuanRiverbedBuild.RunMainWalk`
    // is a walkthrough that merely lives in a build-tools class.
    let kind = if has_execute
        && method
            .as_deref()
            .is_some_and(|name| name.to_ascii_lowercase().contains("build"))
    {
        "build"
    } else if has_execute || has_flag(args_lower, "-batchmode") {
        "script"
    } else {
        "editor"
    };
    Some(UnityProcess {
        pid,
        project,
        kind,
        method,
        elapsed_seconds: elapsed,
        memory_bytes: rss_kb.saturating_mul(1024),
    })
}

/// Byte offset of a whole-word flag in the lowercased argument string.
fn flag_position(args_lower: &str, flag: &str) -> Option<usize> {
    let mut from = 0;
    while let Some(found) = args_lower[from..].find(flag) {
        let start = from + found;
        let end = start + flag.len();
        let before_ok = start == 0 || args_lower[..start].ends_with(char::is_whitespace);
        let after_ok =
            end == args_lower.len() || args_lower[end..].starts_with(char::is_whitespace);
        if before_ok && after_ok {
            return Some(end);
        }
        from = end;
    }
    None
}

fn has_flag(args_lower: &str, flag: &str) -> bool {
    flag_position(args_lower, flag).is_some()
}

/// The value after a flag, keeping its original case. ps does not quote arguments, so a value runs
/// until the next ` -` that starts another flag; that keeps project paths with spaces intact.
fn flag_value(args: &str, args_lower: &str, flag: &str) -> Option<String> {
    let end = flag_position(args_lower, flag)?;
    if args.len() != args_lower.len() || !args.is_char_boundary(end) {
        return None;
    }
    let tail = args[end..].trim_start();
    let stop = tail.find(" -").unwrap_or(tail.len());
    let value = tail[..stop].trim();
    (!value.is_empty() && !value.starts_with('-')).then(|| value.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const UNITY: &str = "/Applications/Unity/Hub/Editor/6000.3.19f1/Unity.app/Contents/MacOS/Unity";

    #[test]
    fn memory_pressure_free_percentage_becomes_used() {
        let output = "The system has 17179869184 (1048576 pages with a page size of 16384).\n\nSystem-wide memory free percentage: 61%\n";
        assert_eq!(parse_memory_used_percent(output), Some(39));
        assert_eq!(parse_memory_used_percent("garbage"), None);
    }

    #[test]
    fn df_row_parses_free_and_total() {
        let output = "Filesystem   1024-blocks      Used Available Capacity  Mounted on\n/dev/disk3s5   482797652 383978896  70017332    85%    /System/Volumes/Data\n";
        assert_eq!(
            parse_df(output),
            Some(DiskUsage {
                free_bytes: 70017332 * 1024,
                total_bytes: 482797652 * 1024
            })
        );
        assert_eq!(parse_df("Filesystem\n"), None);
    }

    #[test]
    fn etime_formats() {
        assert_eq!(parse_etime("09:59"), Some(599));
        assert_eq!(parse_etime("01:02:03"), Some(3723));
        assert_eq!(parse_etime("2-01:02:03"), Some(2 * 86_400 + 3723));
        assert_eq!(parse_etime("x"), None);
        assert_eq!(parse_etime("1:2:3:4"), None);
    }

    #[test]
    fn build_script_and_editor_are_classified() {
        let build = format!(" 1234 3250000 12:05 {UNITY} -batchmode -quit -projectPath /Users/robin/Documents/不渡 -executeMethod Budu.Editor.BuildTools.BuildMac -logFile -");
        let item = parse_ps_line(&build).unwrap();
        assert_eq!(item.pid, 1234);
        assert_eq!(item.project.as_deref(), Some("不渡"));
        assert_eq!(item.kind, "build");
        assert_eq!(item.method.as_deref(), Some("BuildMac"));
        assert_eq!(item.elapsed_seconds, 725);
        assert_eq!(item.memory_bytes, 3250000 * 1024);

        let script = format!("88 1000 03:00 {UNITY} -batchmode -projectpath /Users/robin/Documents/不渡-忘川/ -executeMethod Tools.RunChecks");
        let item = parse_ps_line(&script).unwrap();
        assert_eq!(item.project.as_deref(), Some("不渡-忘川"));
        assert_eq!(item.kind, "script");
        assert_eq!(item.method.as_deref(), Some("RunChecks"));

        let walk = format!("87 1000 01:19 {UNITY} -batchmode -projectPath /Users/robin/Documents/不渡-忘川 -executeMethod WangchuanRiverbedBuild.RunMainWalk -budu-riverbed");
        let item = parse_ps_line(&walk).unwrap();
        assert_eq!(item.kind, "script");
        assert_eq!(item.method.as_deref(), Some("RunMainWalk"));

        let batch_only = format!("89 1000 03:00 {UNITY} -batchmode -projectPath /tmp/Proj");
        assert_eq!(parse_ps_line(&batch_only).unwrap().kind, "script");

        let editor = format!(
            "90 1000 1-00:00:01 {UNITY} -projectpath /Users/robin/Documents/不渡 -useHub -hubIPC"
        );
        let item = parse_ps_line(&editor).unwrap();
        assert_eq!(item.kind, "editor");
        assert_eq!(item.method, None);
        assert_eq!(item.elapsed_seconds, 86_401);
    }

    #[test]
    fn helpers_and_non_unity_processes_are_excluded() {
        let worker = format!("91 1000 03:00 {UNITY} -adb2 -batchMode -noUpm -name AssetImportWorker0 -projectPath /Users/robin/Documents/不渡");
        assert!(parse_ps_line(&worker).is_none());
        assert!(parse_ps_line(
            "92 1000 03:00 /Applications/Unity Hub.app/Contents/MacOS/Unity Hub"
        )
        .is_none());
        assert!(parse_ps_line("93 1000 03:00 /Applications/Unity/Hub/Editor/6000.3.19f1/Unity.app/Contents/Frameworks/UnityLicensingClient_V1.app/Contents/MacOS/Unity.Licensing.Client").is_none());
        assert!(parse_ps_line("94 1000 03:00 dotnet exec /Applications/Unity/Unity-6000.3.19f1/Unity.app/Contents/Resources/Scripting/DotNetSdkRoslyn/VBCSCompiler.dll").is_none());
        assert!(parse_ps_line(
            "95 1000 03:00 /Applications/Unity.app/Contents/MacOS/UnityShaderCompiler"
        )
        .is_none());
        assert!(parse_ps_line("").is_none());
    }

    #[test]
    fn paths_with_spaces_and_bare_executable() {
        let spaced = "96 2048 00:10 /Applications/My Unity/Unity.app/Contents/MacOS/Unity -projectPath /Users/robin/My Game 2 -batchmode";
        let item = parse_ps_line(spaced).unwrap();
        assert_eq!(item.project.as_deref(), Some("My Game 2"));
        assert_eq!(item.kind, "script");

        let bare = format!("97 2048 00:10 {UNITY}");
        let item = parse_ps_line(&bare).unwrap();
        assert_eq!(item.project, None);
        assert_eq!(item.kind, "editor");
    }

    #[test]
    fn whole_output_filters_to_unity_rows() {
        let output = format!(
            "  1  100 10:00 /sbin/launchd\n 2 200 00:05 {UNITY} -projectPath /a/不渡\n 3 300 00:05 {UNITY} -name AssetImportWorker1 -projectPath /a/不渡\n"
        );
        let items = parse_unity_processes(&output);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].pid, 2);
    }

    /// Live probe of this Mac; run with `cargo test live_probe -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn live_probe() {
        let status = tauri::async_runtime::block_on(get_machine_status());
        println!("{status:#?}");
        assert!(status.memory_used_percent.is_some());
        assert!(status.disk.is_some());
        assert!(status.unity.is_some());
    }
}
