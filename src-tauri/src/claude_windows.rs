//! "Claude windows": which Claude Code terminals are alive and what each one is doing.
//!
//! A Claude Code hook (outside this app) writes, per terminal, under `~/.claude/窗口状态/`:
//! - `<tty>.json`: `{"tty":"ttys007","状态":"干活","时间":1790675835}` — the hook state;
//! - `<tty>.子代理/`: one file per running subagent (created on SubagentStart, removed on Stop);
//! - `<tty>.最后一句`: the user's last instruction, plain text.
//!
//! Codex also reads each live Terminal tab's visible footer by tty: shared app-server hooks
//! cannot identify their originating terminal. An unreadable/unknown footer is “unknown”.
//! This module only reads; it never writes under `~/.claude` or controls a Codex session.
//!
//! The live set comes from `ps`, not from the files: a file whose tty has no live `claude` is
//! ignored, and a file older than the process on its tty (a previous session's leftovers) is
//! ignored too. On top of the hook state, the process tree under each `claude` adds:
//! - a background count (subagents + long-running shells), and
//! - "后台" (state id `external`: the main window is waiting on background work — subagents,
//!   long shell commands, codex exec, Unity batchmode, kimi, model generation, budu-build — when
//!   the hook itself is not waiting on the user), with a per-job list (`jobs`) and a health flag
//!   (`bgHealth`: ok / quiet / gone) so a stuck or vanished background job is visible.
//!
//! Clicking a window brings its Terminal.app tab to the front through AppleScript.

use crate::machine::{run_bounded, run_bounded_partial};
use chrono::{Local, NaiveDateTime, TimeZone};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::process::Command;

/// One `ps -axo pid=,ppid=,tty=,lstart=,comm=,args=` row.
#[derive(Debug, Clone, PartialEq)]
pub struct ProcRow {
    pub pid: u32,
    pub ppid: u32,
    /// Bare tty name as `ps` prints it, e.g. `ttys007`, or `??`.
    pub tty: String,
    /// Process start, unix seconds.
    pub started: i64,
    pub comm: String,
    pub args: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ClaudeProcess {
    pub pid: u32,
    pub tty: String,
    pub started: i64,
    pub args: String,
    /// `AGENT_CLAUDE` or `AGENT_CODEX`: which CLI this terminal runs.
    pub agent: &'static str,
}

/// Which CLI a window runs. Codex interactive sessions write the same `窗口状态/<tty>.json`
/// through their own hook (`~/.codex/hooks.json` → `codex钩子.sh`). The live TUI footer
/// supersedes that hook state, since shared app-server hooks lack terminal identity.
pub const AGENT_CLAUDE: &str = "claude";
pub const AGENT_CODEX: &str = "codex";

/// State values the hook writes, mapped to stable ids for the front end.
pub const STATE_NEEDS_YOU: &str = "needsYou";
pub const STATE_APPROVAL: &str = "approval";
pub const STATE_EXTERNAL: &str = "external";
pub const STATE_WORKING: &str = "working";
pub const STATE_IDLE: &str = "idle";
pub const STATE_UNKNOWN: &str = "unknown";

/// 后台 detail tags, most specific first (the order decides which one a window shows).
pub const TAG_BUILD: &str = "打包";
pub const TAG_MODEL: &str = "建模";
pub const TAG_IMAGE: &str = "出图";
pub const TAG_UNITY: &str = "Unity";
pub const TAG_KIMI: &str = "Kimi";
pub const TAG_CODEX: &str = "Codex";
/// Job kinds without a specific tag: a subagent, or a plain long shell command.
pub const TAG_SUBAGENT: &str = "子代理";
pub const TAG_COMMAND: &str = "命令";
const TAG_ORDER: [&str; 8] = [
    TAG_BUILD,
    TAG_MODEL,
    TAG_IMAGE,
    TAG_UNITY,
    TAG_KIMI,
    TAG_CODEX,
    TAG_SUBAGENT,
    TAG_COMMAND,
];

fn tag_rank(tag: &str) -> usize {
    TAG_ORDER
        .iter()
        .position(|item| *item == tag)
        .unwrap_or(TAG_ORDER.len())
}

/// Health ids of a background job / window.
pub const HEALTH_OK: &str = "ok";
pub const HEALTH_QUIET: &str = "quiet";
pub const HEALTH_GONE: &str = "gone";

/// A background job with no sign of life for this many minutes is "quiet" (probably stuck).
pub const BG_QUIET_MINUTES: i64 = 15;
/// Image / model generation legitimately runs silent for long stretches, so it gets longer.
pub const BG_QUIET_SLOW_MINUTES: i64 = 30;
/// After the jobs vanish without the window being woken, wait this long before calling it "gone".
pub const BG_GONE_AFTER_SECONDS: i64 = 180;
/// How often a subagent whose transcript was not found is searched for again.
const TRANSCRIPT_RETRY_SECONDS: i64 = 30;
/// A shell subtree whose CPU time grew by at least this much since it last "moved" moves again
/// (counted cumulatively, so a slow trickle like a Codex waiting on remote generation adds up).
const CPU_MOVED_SECONDS: f64 = 0.5;
/// How often each background shell's open-for-writing files are listed again (one `lsof` each).
const WRITTEN_FILES_REFRESH_SECONDS: i64 = 30;
const WRITTEN_FILES_MAX: usize = 64;

/// A shell counts as "background" once it has run this long.
pub const BACKGROUND_SHELL_MIN_SECONDS: i64 = 10;
/// A subagent whose transcript (or, without one, marker file) is older than this is a leftover (a
/// crashed session never removed its marker).
pub const SUBAGENT_MAX_AGE_SECONDS: i64 = 3 * 3600;
pub const LAST_PROMPT_CHARS: usize = 40;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeWindow {
    pub tty: String,
    pub pid: u32,
    /// "claude" | "codex"
    pub agent: &'static str,
    pub name: String,
    /// "needsYou" | "approval" | "external" | "working" | "idle" | "unknown"
    pub state: &'static str,
    /// Unix seconds the current state began; `None` when idle was only inferred.
    pub since: Option<i64>,
    /// Running subagents + long-running shells under this window.
    pub background: u32,
    /// For "external": what it waits on (打包/建模/出图/Unity/Kimi/Codex/子代理/命令).
    pub external: Option<&'static str>,
    /// Background jobs (subagents + non-service long shells) under this window.
    pub jobs: Vec<BgJob>,
    /// While "external": "ok" | "quiet" (a job has gone silent) | "gone" (jobs vanished, window
    /// never woken). `None` otherwise.
    pub bg_health: Option<&'static str>,
    /// First 40 characters of the user's last instruction to this window, when known.
    pub last_prompt: Option<String>,
    /// Project id (线表.json) whose folder holds this window's cwd; `None` when it matches none.
    pub project: Option<String>,
    /// That project's position in 线表.json, so the front end can order groups the same way.
    pub project_rank: Option<u32>,
    /// The project's own 总指挥台 (see `is_lead_args`): listed first in its group, drawn raised.
    pub lead: bool,
}

/// One background job: a subagent or a long-running shell command.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BgJob {
    /// 子代理 | 命令 | the most specific tag in the shell's subtree.
    pub kind: &'static str,
    /// Unix seconds it started.
    pub since: i64,
    /// Unix seconds of the last sign of life, when known.
    pub last_active: Option<i64>,
    /// "ok" | "quiet"
    pub health: &'static str,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MachineJobs {
    /// Every Unity editor / batchmode process on the machine (import workers excluded).
    pub unity: u32,
    /// Every `codex exec` on the machine (a wrapper and its native child count once).
    pub codex: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeWindowsReport {
    pub windows: Vec<ClaudeWindow>,
    pub machine: MachineJobs,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct StateFile {
    #[serde(rename = "状态")]
    pub state: String,
    #[serde(rename = "时间")]
    pub time: i64,
}

/// Everything read from disk for one window, already filtered by age.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct WindowFiles {
    pub state: Option<StateFile>,
    /// Live subagents (marker files, minus leftovers).
    pub subagents: u32,
    /// Those same subagents as jobs, with health already computed.
    pub subagent_jobs: Vec<BgJob>,
    pub last_prompt: Option<String>,
    /// Count read from this Codex TUI's visible footer; it is not a health-checked job.
    pub footer_background: u32,
    /// A complete Codex footer (and, for shared TUI, complete thread inventory) proved the
    /// background count this scan. False cannot prove that earlier work disappeared.
    pub background_observed: bool,
    /// Last event from a verified hook or thread snapshot, separate from a footer redraw.
    pub main_event_time: Option<i64>,
}

pub fn map_state(value: &str) -> &'static str {
    match value.trim() {
        "等你" => STATE_NEEDS_YOU,
        "等批准" => STATE_APPROVAL,
        "干活" => STATE_WORKING,
        "未识别" => STATE_UNKNOWN,
        _ => STATE_IDLE,
    }
}

/// Only `tty` + letters/digits: the value ends up inside an AppleScript string and a file name.
pub fn valid_tty(tty: &str) -> bool {
    tty.len() > 3
        && tty.len() <= 16
        && tty.starts_with("tty")
        && tty.chars().all(|c| c.is_ascii_alphanumeric())
}

/// `LC_ALL=en_US.UTF-8` lstart, e.g. `Tue Sep 29 15:35:06 2026`, as local time.
pub fn parse_lstart(tokens: &[&str]) -> Option<i64> {
    if tokens.len() != 5 {
        return None;
    }
    let joined = tokens.join(" ");
    let naive = NaiveDateTime::parse_from_str(&joined, "%a %b %d %H:%M:%S %Y").ok()?;
    Local
        .from_local_datetime(&naive)
        .earliest()
        .map(|value| value.timestamp())
}

pub fn parse_proc_line(line: &str) -> Option<ProcRow> {
    let mut rest = line.trim_start();
    let mut tokens: Vec<&str> = Vec::with_capacity(9);
    // pid, ppid, tty, five lstart words, comm.
    for _ in 0..9 {
        let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
        if end == 0 {
            return None;
        }
        tokens.push(&rest[..end]);
        rest = rest[end..].trim_start();
    }
    Some(ProcRow {
        pid: tokens[0].parse().ok()?,
        ppid: tokens[1].parse().ok()?,
        tty: tokens[2].to_string(),
        started: parse_lstart(&tokens[3..8])?,
        comm: tokens[8].to_string(),
        args: rest.trim_end().to_string(),
    })
}

pub fn parse_procs(output: &str) -> Vec<ProcRow> {
    output.lines().filter_map(parse_proc_line).collect()
}

fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Every live Claude terminal, one per tty (the earliest-started process wins, which is the
/// interactive session rather than anything it spawned on the same terminal).
pub fn claude_processes(rows: &[ProcRow]) -> Vec<ClaudeProcess> {
    let mut by_tty: HashMap<String, ClaudeProcess> = HashMap::new();
    for row in rows {
        if basename(&row.comm) != "claude" || !valid_tty(&row.tty) {
            continue;
        }
        match by_tty.get(&row.tty) {
            Some(existing) if existing.started <= row.started => {}
            _ => {
                by_tty.insert(
                    row.tty.clone(),
                    ClaudeProcess {
                        pid: row.pid,
                        tty: row.tty.clone(),
                        started: row.started,
                        args: row.args.clone(),
                        agent: AGENT_CLAUDE,
                    },
                );
            }
        }
    }
    let mut list: Vec<ClaudeProcess> = by_tty.into_values().collect();
    list.sort_by(|a, b| a.tty.cmp(&b.tty));
    list
}

/// `ps` truncates `comm` to 16 bytes on this Mac (`/Applications/Ch`), so the program is also
/// read from the first `args` token. The zsh wrappers (`~/.local/bin/codex` → `codex-路由` →
/// `bin/codex`) all `exec`, so an interactive session is one native process; a wrapper that did
/// not exec shows up as `zsh …/codex` and is not matched.
fn is_codex_program(row: &ProcRow) -> bool {
    basename(&row.comm) == "codex" || basename(args_first(&row.args)) == "codex"
}

fn is_claude_program(row: &ProcRow) -> bool {
    basename(&row.comm) == "claude" || basename(args_first(&row.args)) == "claude"
}

/// Non-interactive Codex runs: `exec`/`e` (dispatched jobs, counted as 后台 instead) and the
/// desktop app's `app-server`/`exec-server`/`mcp-server`.
fn is_codex_background_mode(args: &str) -> bool {
    // Stop at the first positional argument: everything following an initial prompt is
    // prompt text, not CLI syntax. In particular, asking about `codex exec` must not hide
    // an interactive window. `ps` has already lost argv quoting, so never scan ahead.
    let mut words = args.split_whitespace().skip(1);
    while let Some(word) = words.next() {
        if word == "--" {
            return false;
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
                | "--local-provider"
        ) {
            words.next();
            continue;
        }
        if word.starts_with('-') {
            continue;
        }
        return matches!(
            word,
            "exec" | "e" | "app-server" | "exec-server" | "mcp-server"
        );
    }
    false
}

/// True when any ancestor of `row` is a `claude` (a Codex that Claude started is Claude's job).
fn has_claude_ancestor(row: &ProcRow, by_pid: &HashMap<u32, &ProcRow>) -> bool {
    let mut pid = row.ppid;
    for _ in 0..64 {
        if pid <= 1 {
            return false;
        }
        let Some(parent) = by_pid.get(&pid) else {
            return false;
        };
        if is_claude_program(parent) {
            return true;
        }
        if parent.ppid == pid {
            return false;
        }
        pid = parent.ppid;
    }
    false
}

/// Every interactive Codex CLI terminal the user opened, one per tty (earliest process wins, so a
/// non-exec'ing wrapper and its native child count once).
pub fn codex_processes(rows: &[ProcRow]) -> Vec<ClaudeProcess> {
    let by_pid: HashMap<u32, &ProcRow> = rows.iter().map(|row| (row.pid, row)).collect();
    let mut by_tty: HashMap<String, ClaudeProcess> = HashMap::new();
    for row in rows {
        if !is_codex_program(row)
            || !valid_tty(&row.tty)
            || is_codex_background_mode(&row.args)
            || has_claude_ancestor(row, &by_pid)
        {
            continue;
        }
        match by_tty.get(&row.tty) {
            Some(existing) if existing.started <= row.started => {}
            _ => {
                by_tty.insert(
                    row.tty.clone(),
                    ClaudeProcess {
                        pid: row.pid,
                        tty: row.tty.clone(),
                        started: row.started,
                        args: row.args.clone(),
                        agent: AGENT_CODEX,
                    },
                );
            }
        }
    }
    let mut list: Vec<ClaudeProcess> = by_tty.into_values().collect();
    list.sort_by(|a, b| a.tty.cmp(&b.tty));
    list
}

/// Claude windows plus Codex windows; a tty that already has a Claude keeps the Claude.
pub fn terminal_processes(rows: &[ProcRow]) -> Vec<ClaudeProcess> {
    let mut list = claude_processes(rows);
    let taken: std::collections::HashSet<String> =
        list.iter().map(|process| process.tty.clone()).collect();
    list.extend(
        codex_processes(rows)
            .into_iter()
            .filter(|process| !taken.contains(&process.tty)),
    );
    list.sort_by(|a, b| a.tty.cmp(&b.tty));
    list
}

/// Test helper: `parse_procs` + `claude_processes`.
#[cfg(test)]
pub fn parse_ps(output: &str) -> Vec<ClaudeProcess> {
    claude_processes(&parse_procs(output))
}

fn is_hook(args: &str) -> bool {
    args.contains(".claude/hooks/")
}

/// Token `i` (0 or 1, so `node /path/codex exec` counts but `zsh -c codex exec` does not) is a
/// program named `name`, optionally followed by `sub`.
fn runs_program(args: &str, name: &str, sub: Option<&str>) -> bool {
    let tokens: Vec<&str> = args.split_whitespace().take(3).collect();
    (0..tokens.len().min(2)).any(|i| {
        basename(tokens[i]) == name && sub.is_none_or(|sub| tokens.get(i + 1) == Some(&sub))
    })
}

pub fn is_codex_exec(args: &str) -> bool {
    runs_program(args, "codex", Some("exec"))
}

fn is_shell(row: &ProcRow) -> bool {
    let name = basename(&row.comm);
    let first = args_first(&row.args);
    matches!(name, "zsh" | "bash" | "-zsh" | "-bash") || matches!(basename(first), "zsh" | "bash")
}

fn args_first(args: &str) -> &str {
    args.split_whitespace().next().unwrap_or("")
}

/// What external long job this one process is, if any. Unit-tested against real command shapes.
pub fn classify_external(args: &str) -> Option<&'static str> {
    if is_hook(args) {
        return None;
    }
    let lower = args.to_lowercase();
    if lower.contains("budu-build") {
        return Some(TAG_BUILD);
    }
    // Reuse the "this Mac" Unity parser so import workers, Hub and licensing never count.
    if let Some(unity) = crate::machine::parse_ps_line(&format!("0 0 0:00 {args}")) {
        return match unity.kind {
            "build" => Some(TAG_BUILD),
            "script" if lower.contains("-buildtarget") => Some(TAG_BUILD),
            "script" => Some(TAG_UNITY),
            _ => None,
        };
    }
    if lower.contains("tools/模型出图") || lower.contains("tripo") || args.contains("混元") {
        return Some(TAG_MODEL);
    }
    if is_codex_exec(args) {
        let image = lower.contains("image")
            || lower.contains("png")
            || args.contains("出图")
            || args.split_whitespace().any(|token| token == "-i");
        return Some(if image { TAG_IMAGE } else { TAG_CODEX });
    }
    if runs_program(args, "kimi", None) {
        return Some(TAG_KIMI);
    }
    None
}

fn children_map(rows: &[ProcRow]) -> HashMap<u32, Vec<usize>> {
    let mut map: HashMap<u32, Vec<usize>> = HashMap::new();
    for (index, row) in rows.iter().enumerate() {
        if row.pid != row.ppid {
            map.entry(row.ppid).or_default().push(index);
        }
    }
    map
}

/// What the process tree under one `claude` says.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TreeFacts {
    /// Topmost shells (not nested in another shell), alive > 10 s, not hook scripts.
    pub background_shells: u32,
    /// Most specific external job tag and the earliest start among processes with that tag.
    pub external: Option<(&'static str, i64)>,
    /// The same top shells, one entry each, with their subtrees (for background-job health).
    pub shells: Vec<ShellInfo>,
}

/// One background shell: its subtree is what gets watched for signs of life.
#[derive(Debug, Clone, PartialEq)]
pub struct ShellInfo {
    pub pid: u32,
    pub started: i64,
    /// The shell and every descendant.
    pub pids: Vec<u32>,
    /// Most specific external tag in the subtree, if any.
    pub tag: Option<&'static str>,
    /// An `until/while … sleep` loop waiting for something else; silent by design.
    pub waits: bool,
}

/// `until …; do sleep 30; done` style loops: they only poll for another job to finish, so their
/// silence says nothing (the job they wait on is watched on its own).
pub fn is_wait_loop(args: &str) -> bool {
    let words: Vec<&str> = args
        .split(|c: char| c.is_whitespace() || matches!(c, ';' | '\'' | '"' | '(' | ')' | '{' | '}'))
        .collect();
    words.contains(&"sleep") && (words.contains(&"until") || words.contains(&"while"))
}

/// The shell at `index` plus all its descendants, and the most specific tag among them.
fn shell_subtree(rows: &[ProcRow], children: &HashMap<u32, Vec<usize>>, index: usize) -> ShellInfo {
    let mut pids = Vec::new();
    let mut tag: Option<&'static str> = None;
    let mut stack = vec![index];
    while let Some(i) = stack.pop() {
        if pids.len() >= 1024 {
            break;
        }
        let row = &rows[i];
        pids.push(row.pid);
        if let Some(found) = classify_external(&row.args) {
            if tag.is_none_or(|current| tag_rank(found) < tag_rank(current)) {
                tag = Some(found);
            }
        }
        if let Some(list) = children.get(&row.pid) {
            stack.extend(list.iter().copied());
        }
    }
    ShellInfo {
        pid: rows[index].pid,
        started: rows[index].started,
        pids,
        tag,
        waits: is_wait_loop(&rows[index].args),
    }
}

pub fn tree_facts(
    rows: &[ProcRow],
    children: &HashMap<u32, Vec<usize>>,
    root: u32,
    now: i64,
) -> TreeFacts {
    let mut facts = TreeFacts::default();
    // (row index, already under a shell)
    let mut stack: Vec<(usize, bool)> = children
        .get(&root)
        .map(|list| list.iter().map(|&i| (i, false)).collect())
        .unwrap_or_default();
    let mut visited = 0usize;
    while let Some((index, under_shell)) = stack.pop() {
        visited += 1;
        if visited > 4096 {
            break;
        }
        let row = &rows[index];
        let shell = is_shell(row);
        if shell
            && !under_shell
            && !is_hook(&row.args)
            && now - row.started > BACKGROUND_SHELL_MIN_SECONDS
        {
            facts.background_shells += 1;
            facts.shells.push(shell_subtree(rows, children, index));
        }
        if let Some(tag) = classify_external(&row.args) {
            let rank = tag_rank;
            facts.external = match facts.external {
                Some((current, since)) if rank(current) < rank(tag) => Some((current, since)),
                Some((current, since)) if current == tag => Some((current, since.min(row.started))),
                _ => Some((tag, row.started)),
            };
        }
        if let Some(list) = children.get(&row.pid) {
            stack.extend(list.iter().map(|&i| (i, under_shell || shell)));
        }
    }
    facts
}

/// Machine-wide counts, independent of who started the process.
pub fn machine_jobs(rows: &[ProcRow]) -> MachineJobs {
    let codex_pids: std::collections::HashSet<u32> = rows
        .iter()
        .filter(|row| is_codex_exec(&row.args))
        .map(|row| row.pid)
        .collect();
    MachineJobs {
        unity: rows
            .iter()
            .filter(|row| {
                crate::machine::parse_ps_line(&format!("0 0 0:00 {}", row.args)).is_some()
            })
            .count() as u32,
        codex: rows
            .iter()
            .filter(|row| codex_pids.contains(&row.pid) && !codex_pids.contains(&row.ppid))
            .count() as u32,
    }
}

/// One subagent marker file: `since` = marker mtime, `last_active` = its transcript's mtime.
#[derive(Debug, Clone, PartialEq)]
pub struct SubMark {
    pub since: i64,
    pub last_active: Option<i64>,
}

/// Minutes of silence → "quiet" (出图/建模 get the longer threshold). Without any sign of life the
/// job's start counts as its last activity.
pub fn job_health(kind: &str, since: i64, last_active: Option<i64>, now: i64) -> &'static str {
    let silent_minutes = (now - last_active.unwrap_or(since)).max(0) / 60;
    let limit = if kind == TAG_IMAGE || kind == TAG_MODEL {
        BG_QUIET_SLOW_MINUTES
    } else {
        BG_QUIET_MINUTES
    };
    if silent_minutes >= limit {
        HEALTH_QUIET
    } else {
        HEALTH_OK
    }
}

/// Subagents still alive: marker not older than the session, and the transcript (marker when no
/// transcript was found) touched within 3 h.
pub fn live_subagents(marks: &[SubMark], started: i64, now: i64) -> Vec<BgJob> {
    marks
        .iter()
        .filter(|mark| {
            mark.since >= started
                && now - mark.last_active.unwrap_or(mark.since) < SUBAGENT_MAX_AGE_SECONDS
        })
        .map(|mark| BgJob {
            kind: TAG_SUBAGENT,
            since: mark.since,
            last_active: Some(mark.last_active.unwrap_or(mark.since)),
            health: job_health(TAG_SUBAGENT, mark.since, mark.last_active, now),
        })
        .collect()
}

/// `lsof -iTCP -sTCP:LISTEN -Fp` → the pids listening on a TCP port.
pub fn parse_listening_pids(output: &str) -> std::collections::HashSet<u32> {
    output
        .lines()
        .filter_map(|line| line.strip_prefix('p')?.trim().parse().ok())
        .collect()
}

/// A shell with a listening process in its subtree is a server (dev server, report page), not a
/// job that is expected to finish.
pub fn is_service(shell: &ShellInfo, listening: &std::collections::HashSet<u32>) -> bool {
    shell.pids.iter().any(|pid| listening.contains(pid))
}

/// Job or server is decided the first time a shell is seen and kept: a job that later starts a
/// listener (headless Chrome's `--remote-debugging-port`, a test's temporary server) stays a job,
/// so it does not drop out of the jobs and get reported as "后台断了".
pub fn sticky_service(
    known: &mut HashMap<(u32, i64), bool>,
    key: (u32, i64),
    service_now: bool,
) -> bool {
    *known.entry(key).or_insert(service_now)
}

/// `ps` cputime `[D-][H:]MM:SS[.ss]` → seconds.
pub fn parse_cpu_time(text: &str) -> Option<f64> {
    let (days, rest) = match text.split_once('-') {
        Some((d, rest)) => (d.parse::<f64>().ok()?, rest),
        None => (0.0, text),
    };
    let mut total = 0.0;
    for part in rest.split(':') {
        total = total * 60.0 + part.parse::<f64>().ok()?;
    }
    Some(days * 86_400.0 + total)
}

/// `ps -axo pid=,time=` → pid → CPU seconds.
pub fn parse_cpu_times(output: &str) -> HashMap<u32, f64> {
    output
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let pid = parts.next()?.parse().ok()?;
            let secs = parse_cpu_time(parts.next()?)?;
            Some((pid, secs))
        })
        .collect()
}

/// One shell subtree's CPU total when it last moved, and when that was.
#[derive(Debug, Clone, PartialEq)]
pub struct CpuState {
    pub total: f64,
    pub moved_at: i64,
}

/// Records this poll's subtree CPU total; returns the time the subtree last "moved" (grew by at
/// least 0.5 s since the previous move, however many polls that took). A shell seen for the first
/// time counts as moving now.
pub fn update_cpu<K: std::hash::Hash + Eq>(
    states: &mut HashMap<K, CpuState>,
    key: K,
    total: f64,
    now: i64,
) -> i64 {
    match states.get_mut(&key) {
        Some(state) => {
            if total - state.total >= CPU_MOVED_SECONDS {
                state.moved_at = now;
                state.total = total;
            } else if total < state.total {
                // A child exited and took its CPU time out of the sum: count from here.
                state.total = total;
            }
            state.moved_at
        }
        None => {
            states.insert(
                key,
                CpuState {
                    total,
                    moved_at: now,
                },
            );
            now
        }
    }
}

/// A background shell as a job. `output_mtime` is the newest mtime among the files its subtree has
/// open for writing, `cpu_moved` when its subtree last burned CPU. A plain wait loop never turns
/// quiet.
pub fn shell_job(
    shell: &ShellInfo,
    output_mtime: Option<i64>,
    cpu_moved: Option<i64>,
    now: i64,
) -> BgJob {
    let kind = shell.tag.unwrap_or(TAG_COMMAND);
    let last_active = match (output_mtime, cpu_moved) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    };
    let health = if shell.waits && shell.tag.is_none() {
        HEALTH_OK
    } else {
        job_health(kind, shell.started, last_active, now)
    };
    BgJob {
        kind,
        since: shell.started,
        last_active,
        health,
    }
}

/// `lsof -Ftan` → regular files open for writing (`w` or `u` access), deduplicated.
pub fn parse_lsof_written(output: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let (mut mode, mut regular) = (' ', false);
    for line in output.lines() {
        let Some(field) = line.chars().next() else {
            continue;
        };
        let value = &line[field.len_utf8()..];
        match field {
            'p' | 'f' => (mode, regular) = (' ', false),
            'a' => mode = value.chars().next().unwrap_or(' '),
            't' => regular = value == "REG",
            'n' if regular
                && matches!(mode, 'w' | 'u')
                && value.starts_with('/')
                && out.len() < WRITTEN_FILES_MAX
                && !out.iter().any(|known| known == value) =>
            {
                out.push(value.to_string());
            }
            _ => {}
        }
    }
    out
}

/// Per-window memory of "was this window waiting on background work last poll".
#[derive(Debug, Clone, PartialEq)]
struct GoneRecord {
    pid: u32,
    started: i64,
    /// Last poll that saw the window in the background state, and its tag.
    last_external: Option<(i64, &'static str)>,
    /// The moment the jobs were last seen and the tag, once they vanished unanswered.
    gone: Option<(i64, &'static str)>,
    /// At least one poll could not tell whether background work still existed.
    suspended: bool,
}

/// Detects "后台断了": the window waited on background jobs, they vanished, and nothing woke the
/// window (its hook state file is not newer than the last time the jobs were seen) for 180 s.
#[derive(Debug, Default)]
pub struct GoneTracker {
    records: HashMap<String, GoneRecord>,
}

impl GoneTracker {
    /// One poll of one window. `external` is its current background tag when it is in the
    /// background state; `hook_idle`/`hook_time` describe its hook file. Returns the moment and tag
    /// to show while the window counts as "gone".
    #[allow(clippy::too_many_arguments)]
    pub fn step(
        &mut self,
        tty: &str,
        pid: u32,
        started: i64,
        external: Option<&'static str>,
        hook_idle: bool,
        hook_time: i64,
        now: i64,
    ) -> Option<(i64, &'static str)> {
        let record = self
            .records
            .entry(tty.to_string())
            .or_insert_with(|| GoneRecord {
                pid,
                started,
                last_external: None,
                gone: None,
                suspended: false,
            });
        if record.pid != pid || record.started != started {
            *record = GoneRecord {
                pid,
                started,
                last_external: None,
                gone: None,
                suspended: false,
            };
        }
        if record.suspended {
            if let Some((seen, tag)) = record.gone.take().or(record.last_external) {
                if hook_time > seen {
                    // A verified main-window event during the gap answered the old work.
                    record.last_external = None;
                } else {
                    // A redraw is not a new event. Start the disappearance window at the
                    // first complete observation after the gap.
                    record.last_external = Some((now, tag));
                }
            }
            record.suspended = false;
        }
        if let Some(tag) = external {
            record.last_external = Some((now, tag));
            record.gone = None;
            return None;
        }
        if let Some((seen, tag)) = record.last_external.take() {
            if hook_idle && hook_time <= seen {
                record.gone = Some((seen, tag));
            }
        }
        let (at, tag) = record.gone?;
        if hook_time > at {
            record.gone = None;
            return None;
        }
        (now - at >= BG_GONE_AFTER_SECONDS).then_some((at, tag))
    }

    /// Keep the fact that this process previously had background work, but discard a pending
    /// disappearance timer while Codex's screen or thread inventory is incomplete.
    pub fn suspend(&mut self, tty: &str, pid: u32, started: i64) {
        let record = self
            .records
            .entry(tty.to_string())
            .or_insert_with(|| GoneRecord {
                pid,
                started,
                last_external: None,
                gone: None,
                suspended: false,
            });
        if record.pid != pid || record.started != started {
            *record = GoneRecord {
                pid,
                started,
                last_external: None,
                gone: None,
                suspended: false,
            };
        }
        if let Some((seen, tag)) = record.gone.take() {
            record.last_external = Some((seen, tag));
        }
        record.suspended = true;
    }

    /// Forget windows that no longer exist.
    pub fn retain_ttys(&mut self, live: &std::collections::HashSet<String>) {
        self.records.retain(|tty, _| live.contains(tty));
    }
}

/// Whitespace collapsed, first 40 characters.
pub fn trim_prompt(text: &str) -> Option<String> {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    // Background-task notifications reach the hook as if the user had typed them; they are not
    // what the user asked for.
    if collapsed.is_empty() || collapsed.starts_with("<task-notification") {
        return None;
    }
    Some(collapsed.chars().take(LAST_PROMPT_CHARS).collect())
}

/// Hand-rolled equivalents of `开工[:：]?\s*(\S+?)线` then `开工\.sh\s+(\S+)`.
pub fn name_from_args(args: &str) -> Option<String> {
    for (index, _) in args.match_indices("开工") {
        let mut tail = &args[index + "开工".len()..];
        if let Some(stripped) = tail.strip_prefix(':').or_else(|| tail.strip_prefix('：')) {
            tail = stripped;
        }
        let tail = tail.trim_start();
        let run_end = tail.find(char::is_whitespace).unwrap_or(tail.len());
        let run = &tail[..run_end];
        // Line names may contain 线 themselves (拉线归位线。): prefer, within 12 chars, the first
        // 线 that is followed by punctuation or ends the run; otherwise fall back to lazy `\S+?线`.
        let chars: Vec<(usize, char)> = run.char_indices().collect();
        if chars.is_empty() {
            continue;
        }
        let ends_name = |i: usize| {
            chars
                .get(i + 1)
                .map_or(true, |(_, c)| "。，,；;：:！!？?」）)".contains(*c))
        };
        let found = (1..chars.len().min(13))
            .find(|&i| chars[i].1 == '线' && ends_name(i))
            .or_else(|| (1..chars.len()).find(|&i| chars[i].1 == '线'));
        if let Some(i) = found {
            return Some(run[..chars[i].0].to_string());
        }
    }
    for (index, _) in args.match_indices("开工.sh") {
        let tail = &args[index + "开工.sh".len()..];
        if !tail.starts_with(char::is_whitespace) {
            continue;
        }
        let tail = tail.trim_start();
        let run_end = tail.find(char::is_whitespace).unwrap_or(tail.len());
        if run_end > 0 {
            return Some(tail[..run_end].to_string());
        }
    }
    None
}

/// The line every project's command desk starts on (`看板/派.py 启动`).
pub const LEAD_LINE: &str = "总指挥";

/// A project's 总指挥台: started on the 总指挥 line, and not one of its split windows
/// (「…分窗·…」), relay legs (接力（…）) or single jobs it sent out (派来的单件活).
pub fn is_lead_args(args: &str) -> bool {
    let split = args.match_indices('「').any(|(at, _)| {
        let tail = &args[at..];
        let end = tail.find('」').unwrap_or(tail.len());
        tail[..end].contains("分窗·")
    });
    name_from_args(args).as_deref() == Some(LEAD_LINE)
        && !split
        && !args.contains("接力（")
        && !args.contains("派来的单件活")
}

/// Last path component of a cwd, e.g. `/Users/robin/Documents/不渡` → `不渡`.
pub fn name_from_cwd(cwd: &str) -> Option<String> {
    let trimmed = cwd.trim().trim_end_matches('/');
    let base = trimmed.rsplit('/').next()?.trim();
    (!base.is_empty()).then(|| base.to_string())
}

/// `lsof -Fn` output: the `n` line carries the path.
pub fn parse_lsof_cwd(output: &str) -> Option<String> {
    output
        .lines()
        .find_map(|line| line.strip_prefix('n'))
        .map(str::to_string)
}

/// Which project (id, position) a working directory belongs to: equal to the project folder or
/// under it (`dir/…`). A longer folder wins, so `放置-僵尸列车` never lands in `放置`.
pub fn project_of(cwd: &str, projects: &[(String, String)]) -> Option<(String, u32)> {
    let cwd = cwd.trim().trim_end_matches('/');
    projects
        .iter()
        .enumerate()
        .filter_map(|(rank, (id, dir))| {
            let dir = dir.trim().trim_end_matches('/');
            let hit = !dir.is_empty()
                && (cwd == dir
                    || cwd
                        .strip_prefix(dir)
                        .is_some_and(|rest| rest.starts_with('/')));
            hit.then(|| (dir.len(), id.clone(), rank as u32))
        })
        .max_by_key(|(len, _, _)| *len)
        .map(|(_, id, rank)| (id, rank))
}

/// (id, folder) of every project in 线表.json, re-read at most every 30 seconds.
type ProjectDirs = Vec<(String, String)>;
static PROJECT_CACHE: Mutex<Option<(i64, ProjectDirs)>> = Mutex::new(None);

fn project_dirs(now: i64) -> Vec<(String, String)> {
    if let Ok(cache) = PROJECT_CACHE.lock() {
        if let Some((at, list)) = cache.as_ref() {
            if now - at < 30 {
                return list.clone();
            }
        }
    }
    let list: Vec<(String, String)> = crate::launch::launch_projects()
        .into_iter()
        .map(|project| (project.id, project.dir))
        .collect();
    if let Ok(mut cache) = PROJECT_CACHE.lock() {
        *cache = Some((now, list.clone()));
    }
    list
}

/// Joins the live processes with their files and process trees. Absent state file, unreadable
/// file or a file older than the process all read as idle. A window that is not waiting on the user
/// turns "external" (后台) when it is idle with background jobs, or has a tagged job (codex exec,
/// Unity, …) even while it works. `shell_jobs` are the non-service background shells per window
/// pid; `gone` remembers windows whose jobs vanished unanswered.
#[allow(clippy::too_many_arguments)]
pub fn merge_windows(
    processes: &[ClaudeProcess],
    names: &HashMap<u32, String>,
    cwds: &HashMap<u32, String>,
    projects: &[(String, String)],
    files: &HashMap<String, WindowFiles>,
    trees: &HashMap<u32, TreeFacts>,
    shell_jobs: &HashMap<u32, Vec<BgJob>>,
    gone: &mut GoneTracker,
    now: i64,
) -> Vec<ClaudeWindow> {
    let live: std::collections::HashSet<String> = processes.iter().map(|p| p.tty.clone()).collect();
    gone.retain_ttys(&live);
    processes
        .iter()
        .map(|process| {
            let own = files.get(&process.tty);
            let fresh = own
                .and_then(|file| file.state.as_ref())
                .filter(|file| file.time >= process.started);
            let hook_state = fresh
                .map(|file| map_state(&file.state))
                .unwrap_or(STATE_IDLE);
            let tree = trees.get(&process.pid).cloned().unwrap_or_default();
            let waiting_on_user = hook_state == STATE_NEEDS_YOU || hook_state == STATE_APPROVAL;
            let mut jobs: Vec<BgJob> = own
                .map(|file| file.subagent_jobs.clone())
                .unwrap_or_default();
            jobs.extend(shell_jobs.get(&process.pid).cloned().unwrap_or_default());
            let labeled = jobs
                .iter()
                .any(|job| job.kind != TAG_SUBAGENT && job.kind != TAG_COMMAND);
            let background =
                !waiting_on_user && !jobs.is_empty() && (hook_state == STATE_IDLE || labeled);
            let footer_background =
                process.agent == AGENT_CODEX && own.is_some_and(|file| file.footer_background > 0);
            let footer_external =
                footer_background && !waiting_on_user && hook_state == STATE_IDLE;
            let best_tag = jobs
                .iter()
                .map(|job| job.kind)
                .min_by_key(|kind| tag_rank(kind));
            let hook_time = fresh
                .filter(|_| hook_state != STATE_UNKNOWN)
                .map(|file| file.time);
            let hook_time = if process.agent == AGENT_CODEX {
                hook_time
                    .into_iter()
                    .chain(own.and_then(|file| file.main_event_time))
                    .max()
            } else {
                hook_time
            };
            let external_tag = background
                .then_some(best_tag)
                .flatten()
                .or_else(|| footer_external.then_some(TAG_COMMAND));
            let gone_at = if process.agent == AGENT_CODEX
                && external_tag.is_none()
                && !own.is_some_and(|file| file.background_observed)
            {
                gone.suspend(&process.tty, process.pid, process.started);
                None
            } else {
                gone.step(
                    &process.tty,
                    process.pid,
                    process.started,
                    external_tag,
                    hook_state == STATE_IDLE,
                    hook_time.unwrap_or(0),
                    now,
                )
            };
            let (state, since, external, bg_health) = if hook_state == STATE_UNKNOWN {
                jobs.clear();
                (STATE_UNKNOWN, None, None, None)
            } else if background {
                let health = if jobs.iter().any(|job| job.health == HEALTH_QUIET) {
                    HEALTH_QUIET
                } else {
                    HEALTH_OK
                };
                (
                    STATE_EXTERNAL,
                    jobs.iter().map(|job| job.since).min(),
                    best_tag,
                    Some(health),
                )
            } else if footer_external {
                // The footer proves a count, but not a job identity, activity or failure.
                (STATE_EXTERNAL, hook_time, Some(TAG_COMMAND), None)
            } else if let (Some((at, tag)), false) = (gone_at, waiting_on_user) {
                jobs.clear();
                (STATE_EXTERNAL, Some(at), Some(tag), Some(HEALTH_GONE))
            } else {
                (hook_state, hook_time, None, None)
            };
            let (project, project_rank) = match cwds
                .get(&process.pid)
                .and_then(|cwd| project_of(cwd, projects))
            {
                Some((id, rank)) => (Some(id), Some(rank)),
                None => (None, None),
            };
            ClaudeWindow {
                tty: process.tty.clone(),
                pid: process.pid,
                agent: process.agent,
                name: names
                    .get(&process.pid)
                    .cloned()
                    .unwrap_or_else(|| "终端".to_string()),
                state,
                since,
                background: (own.map(|file| file.subagents).unwrap_or(0) + tree.background_shells)
                    .max(own.map(|file| file.footer_background).unwrap_or(0)),
                external,
                jobs,
                bg_health,
                last_prompt: own.and_then(|file| file.last_prompt.clone()),
                project,
                project_rank,
                lead: is_lead_args(&process.args),
            }
        })
        .collect()
}

/// Window names never change for a given process, so each (pid, start) is resolved once — the cwd
/// fallback costs an `lsof` call that should not run every two seconds.
type NameCwd = (String, Option<String>);
static NAME_CACHE: Mutex<Option<HashMap<(u32, i64), NameCwd>>> = Mutex::new(None);

async fn resolve_name(process: &ClaudeProcess) -> NameCwd {
    let key = (process.pid, process.started);
    if let Some(name) = NAME_CACHE
        .lock()
        .ok()
        .and_then(|cache| cache.as_ref().and_then(|map| map.get(&key).cloned()))
    {
        return name;
    }
    let mut name = name_from_args(&process.args);
    // The cwd is needed for the project grouping even when the args already name the window.
    let pid = process.pid.to_string();
    let output = run_bounded("/usr/sbin/lsof", &["-a", "-p", &pid, "-d", "cwd", "-Fn"]).await;
    let definitive = output.is_some();
    let cwd = output.as_deref().and_then(parse_lsof_cwd);
    if name.is_none() {
        name = cwd.as_deref().and_then(name_from_cwd);
    }
    let name = (name.unwrap_or_else(|| "终端".to_string()), cwd);
    if definitive {
        if let Ok(mut cache) = NAME_CACHE.lock() {
            let map = cache.get_or_insert_with(HashMap::new);
            if map.len() > 256 {
                map.clear();
            }
            map.insert(key, name.clone());
        }
    }
    name
}

fn modified_seconds(path: &Path) -> Option<i64> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    Some(modified.duration_since(UNIX_EPOCH).ok()?.as_secs() as i64)
}

/// `agent-<id>.jsonl` under `<projects>/<project>/<session>/subagents/`, searched two levels deep.
pub fn find_transcript(projects: &Path, id: &str) -> Option<std::path::PathBuf> {
    let file = format!("agent-{id}.jsonl");
    for project in std::fs::read_dir(projects).ok()?.flatten().take(512) {
        let Ok(sessions) = std::fs::read_dir(project.path()) else {
            continue;
        };
        for session in sessions.flatten().take(2048) {
            let candidate = session.path().join("subagents").join(&file);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Subagent id → transcript path (found) or the time of the last failed search (not found yet).
enum TranscriptSlot {
    Found(std::path::PathBuf),
    Missing(i64),
}
static TRANSCRIPTS: Mutex<Option<HashMap<String, TranscriptSlot>>> = Mutex::new(None);

/// Transcript mtime for a subagent id; the path is cached once found, and a miss is retried at
/// most every 30 s rather than globbing on every poll.
fn transcript_mtime(projects: &Path, id: &str, now: i64) -> Option<i64> {
    let cached = TRANSCRIPTS.lock().ok().and_then(|cache| {
        cache.as_ref().and_then(|map| match map.get(id) {
            Some(TranscriptSlot::Found(path)) => Some(Some(path.clone())),
            Some(TranscriptSlot::Missing(at)) if now - at < TRANSCRIPT_RETRY_SECONDS => Some(None),
            _ => None,
        })
    });
    let path = match cached {
        Some(path) => path,
        None => {
            let found = find_transcript(projects, id);
            if let Ok(mut cache) = TRANSCRIPTS.lock() {
                let map = cache.get_or_insert_with(HashMap::new);
                if map.len() > 1024 {
                    map.clear();
                }
                map.insert(
                    id.to_string(),
                    match &found {
                        Some(path) => TranscriptSlot::Found(path.clone()),
                        None => TranscriptSlot::Missing(now),
                    },
                );
            }
            found
        }
    };
    path.and_then(|path| modified_seconds(&path))
}

fn valid_agent_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

#[cfg(test)]
fn read_window_files(dir: &Path, process: &ClaudeProcess, now: i64) -> WindowFiles {
    read_window_files_owned(dir, process, None, now)
}

fn read_window_files_owned(
    dir: &Path,
    process: &ClaudeProcess,
    direct: Option<&crate::codex_owner::DirectSession>,
    now: i64,
) -> WindowFiles {
    // A shared app-server cannot identify its originating tty. Only a direct TUI with an
    // independently verified open root rollout may consume the per-tty hook files.
    if process.agent == AGENT_CODEX && direct.is_none() {
        return WindowFiles::default();
    }
    let tty = &process.tty;
    let raw = std::fs::read_to_string(dir.join(format!("{tty}.json"))).ok();
    let direct_ok = direct.is_none_or(|owner| {
        raw.as_deref()
            .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
            .is_some_and(|value| {
                let birth = value
                    .get("codex_birth")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("");
                value.get("tty").and_then(serde_json::Value::as_str) == Some(tty.as_str())
                    && value.get("会话").and_then(serde_json::Value::as_str)
                        == Some(owner.id.as_str())
                    && value.get("codex_pid").and_then(serde_json::Value::as_u64)
                        == Some(process.pid as u64)
                    && parse_lstart(&birth.split_whitespace().collect::<Vec<_>>())
                        == Some(process.started)
                    && value
                        .get("时间")
                        .and_then(serde_json::Value::as_i64)
                        .is_some_and(|at| at >= process.started)
            })
    });
    if !direct_ok {
        return WindowFiles::default();
    }
    let state = raw.and_then(|text| serde_json::from_str::<StateFile>(&text).ok());
    let main_event_time = state.as_ref().map(|state| state.time);
    let projects = dir.parent().map(|claude| claude.join("projects"));
    let marks: Vec<SubMark> = std::fs::read_dir(dir.join(format!("{tty}.子代理")))
        .map(|entries| {
            entries
                .flatten()
                .take(256)
                .filter_map(|entry| {
                    let since = modified_seconds(&entry.path())?;
                    let id = entry.file_name().to_string_lossy().into_owned();
                    if let Some(owner) = direct {
                        let marker =
                            std::fs::read_to_string(entry.path())
                                .ok()
                                .and_then(|text| {
                                    serde_json::from_str::<serde_json::Value>(&text).ok()
                                })?;
                        if marker
                            .get("parent_session_id")
                            .and_then(serde_json::Value::as_str)
                            != Some(owner.id.as_str())
                            || marker.get("agent_id").and_then(serde_json::Value::as_str)
                                != Some(id.as_str())
                            || !valid_agent_id(&id)
                        {
                            return None;
                        }
                    }
                    let last_active = if let Some(owner) = direct {
                        codex_subagent_mtime(&owner.rollout, &id, since, now)
                    } else {
                        projects
                            .as_deref()
                            .filter(|_| valid_agent_id(&id))
                            .and_then(|projects| transcript_mtime(projects, &id, now))
                    };
                    Some(SubMark { since, last_active })
                })
                .collect()
        })
        .unwrap_or_default();
    let subagent_jobs = if direct.is_some() {
        // A Codex marker proves the job belongs here. Without its transcript we cannot
        // measure activity, so do not invent a "quiet" alert from marker age alone.
        marks
            .iter()
            .filter(|mark| {
                mark.since >= process.started
                    && now - mark.last_active.unwrap_or(mark.since) < SUBAGENT_MAX_AGE_SECONDS
            })
            .map(|mark| BgJob {
                kind: TAG_SUBAGENT,
                since: mark.since,
                last_active: mark.last_active,
                health: mark.last_active.map_or(HEALTH_OK, |active| {
                    job_health(TAG_SUBAGENT, mark.since, Some(active), now)
                }),
            })
            .collect()
    } else {
        live_subagents(&marks, process.started, now)
    };
    let prompt_path = dir.join(format!("{tty}.最后一句"));
    let last_prompt = modified_seconds(&prompt_path)
        .filter(|&time| time >= process.started)
        .and_then(|_| std::fs::read(&prompt_path).ok())
        .and_then(|bytes| trim_prompt(&String::from_utf8_lossy(&bytes[..bytes.len().min(4096)])));
    WindowFiles {
        state,
        subagents: subagent_jobs.len() as u32,
        subagent_jobs,
        last_prompt,
        footer_background: 0,
        background_observed: false,
        main_event_time,
    }
}

static CODEX_TRANSCRIPTS: Mutex<Option<HashMap<String, TranscriptSlot>>> = Mutex::new(None);

fn codex_subagent_mtime(root_rollout: &Path, id: &str, since: i64, now: i64) -> Option<i64> {
    let cached = CODEX_TRANSCRIPTS.lock().ok().and_then(|cache| {
        cache.as_ref().and_then(|map| match map.get(id) {
            Some(TranscriptSlot::Found(path)) => Some(Some(path.clone())),
            Some(TranscriptSlot::Missing(at)) if now - at < TRANSCRIPT_RETRY_SECONDS => Some(None),
            _ => None,
        })
    });
    let path = match cached {
        Some(path) => path,
        None => {
            // Codex stores rollouts by calendar date. Search the marker's day and neighbors,
            // so a child spawned across midnight is still found without scanning all history.
            let sessions = root_rollout.parent()?.parent()?.parent()?.parent()?;
            let mut found = None;
            for offset in [-86_400, 0, 86_400] {
                let Some(day) = Local
                    .timestamp_opt(since.saturating_add(offset), 0)
                    .single()
                else {
                    continue;
                };
                let folder = sessions.join(day.format("%Y/%m/%d").to_string());
                if let Ok(entries) = std::fs::read_dir(folder) {
                    found = entries
                        .flatten()
                        .take(4096)
                        .map(|entry| entry.path())
                        .find(|path| {
                            path.file_name().is_some_and(|name| {
                                name.to_string_lossy().starts_with("rollout-")
                                    && name.to_string_lossy().ends_with(&format!("-{id}.jsonl"))
                            })
                        });
                }
                if found.is_some() {
                    break;
                }
            }
            if let Ok(mut cache) = CODEX_TRANSCRIPTS.lock() {
                let map = cache.get_or_insert_with(HashMap::new);
                if map.len() > 1024 {
                    map.clear();
                }
                map.insert(
                    id.into(),
                    match &found {
                        Some(path) => TranscriptSlot::Found(path.clone()),
                        None => TranscriptSlot::Missing(now),
                    },
                );
            }
            found
        }
    };
    path.and_then(|path| modified_seconds(&path))
}

fn now_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

type ShellKey = (u32, i64);
static GONE: Mutex<Option<GoneTracker>> = Mutex::new(None);

const CODEX_SNAPSHOT_SCRIPT: &str =
    "/Users/robin/Documents/工具间/共用管线/Codex窗口/session_snapshot.py";

#[derive(Deserialize)]
struct CodexSnapshotBatch {
    schema: u32,
    sessions: HashMap<String, CodexSnapshot>,
}

#[derive(Deserialize)]
struct CodexSnapshot {
    id: String,
    rollout: String,
    state: Option<StateFile>,
    last_prompt: Option<String>,
    subagents: Vec<CodexSnapshotSubagent>,
    jobs: Vec<CodexSnapshotJob>,
    #[serde(default)]
    background_observed: bool,
}

#[derive(Deserialize)]
struct CodexSnapshotSubagent {
    id: String,
    since: i64,
    last_active: Option<i64>,
}

#[derive(Deserialize)]
struct CodexSnapshotJob {
    kind: String,
    since: i64,
    last_active: Option<i64>,
    health: String,
}

fn parse_codex_snapshots(
    json: &str,
    requested: &HashSet<String>,
) -> HashMap<String, CodexSnapshot> {
    let Ok(batch) = serde_json::from_str::<CodexSnapshotBatch>(json) else {
        return HashMap::new();
    };
    if batch.schema != 1 {
        return HashMap::new();
    }
    batch
        .sessions
        .into_iter()
        .filter(|(key, snapshot)| {
            requested.contains(key)
                && snapshot.id == *key
                && Path::new(&snapshot.rollout).is_absolute()
                && Path::new(&snapshot.rollout)
                    .file_name()
                    .is_some_and(|name| {
                        let name = name.to_string_lossy();
                        name.starts_with("rollout-")
                            && (name.ends_with(&format!("-{key}.jsonl"))
                                || (name.contains(&format!("-{key}_"))
                                    && name.ends_with(".jsonl")))
                    })
        })
        .collect()
}

async fn collect_codex_snapshots(ids: &HashSet<String>) -> HashMap<String, CodexSnapshot> {
    if ids.is_empty() {
        return HashMap::new();
    }
    let mut ids = ids.iter().map(String::as_str).collect::<Vec<_>>();
    ids.sort_unstable();
    let mut args = Vec::with_capacity(ids.len() + 1);
    args.push(CODEX_SNAPSHOT_SCRIPT);
    args.extend(ids.iter().copied());
    let requested = ids.into_iter().map(str::to_owned).collect();
    // One app-server connection reads every visible shared thread. It may take longer than
    // the usual 2-second local process probe, but remains bounded and fails closed.
    let child = Command::new("/usr/bin/python3")
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn();
    let Ok(child) = child else {
        return HashMap::new();
    };
    let Ok(Ok(output)) = tokio::time::timeout(Duration::from_secs(12), child.wait_with_output()).await
    else {
        return HashMap::new();
    };
    if !output.status.success() || output.stdout.len() > 2 * 1024 * 1024 {
        return HashMap::new();
    }
    String::from_utf8(output.stdout)
        .ok()
        .map(|json| parse_codex_snapshots(&json, &requested))
        .unwrap_or_default()
}

fn codex_snapshot_identity<'a>(
    direct_id: Option<&'a str>,
    hook_missing: bool,
    footer_id: Option<&'a str>,
) -> Option<&'a str> {
    match direct_id {
        Some(id) if hook_missing => Some(id),
        Some(_) => None,
        None => footer_id,
    }
}

fn snapshot_job_kind(kind: &str) -> Option<&'static str> {
    TAG_ORDER.iter().copied().find(|tag| *tag == kind)
}

fn apply_codex_snapshot(
    own: &mut WindowFiles,
    snapshot: CodexSnapshot,
    process: &ClaudeProcess,
    now: i64,
    footer_state: &str,
) {
    own.background_observed &= snapshot.background_observed;
    if let Some(mut state) = snapshot.state {
        if matches!(state.state.as_str(), "干活" | "空闲" | "等你" | "等批准")
            && state.time > 0
            && state.time <= now + 5
        {
            // A resumed session can predate its new TUI. Use the stable process birth,
            // never this poll's time, or disappearance tracking would be erased each scan.
            state.time = state.time.max(process.started);
            own.main_event_time = Some(state.time);
            if footer_state == "未识别"
                || matches!(state.state.as_str(), "等你" | "等批准")
            {
                own.state = Some(state);
            }
        }
    }
    own.last_prompt = snapshot.last_prompt.as_deref().and_then(trim_prompt);
    let mut seen = HashSet::new();
    let subagent_jobs = snapshot
        .subagents
        .into_iter()
        .filter(|agent| {
            valid_agent_id(&agent.id)
                && seen.insert(agent.id.clone())
                && agent.since > 0
                && agent.since <= now + 5
                && agent.last_active.is_none_or(|at| at >= agent.since && at <= now + 5)
                && now - agent.last_active.unwrap_or(agent.since) < SUBAGENT_MAX_AGE_SECONDS
        })
        .map(|agent| BgJob {
            kind: TAG_SUBAGENT,
            since: agent.since,
            last_active: agent.last_active,
            health: agent.last_active.map_or(HEALTH_OK, |active| {
                job_health(TAG_SUBAGENT, agent.since, Some(active), now)
            }),
        })
        .collect::<Vec<_>>();
    own.subagents = subagent_jobs.len() as u32;
    own.subagent_jobs = subagent_jobs;
    own.subagent_jobs.extend(snapshot.jobs.into_iter().filter_map(|job| {
        let kind = snapshot_job_kind(&job.kind)?;
        let health = match job.health.as_str() {
            HEALTH_OK => HEALTH_OK,
            HEALTH_QUIET => HEALTH_QUIET,
            _ => return None,
        };
        (job.since > 0
            && job.since <= now + 5
            && job.last_active.is_none_or(|at| at >= job.since && at <= now + 5))
        .then_some(BgJob {
            kind,
            since: job.since,
            last_active: job.last_active,
            health,
        })
    }));
}
/// (shell pid, start) → subtree CPU state.
static CPU_STATES: Mutex<Option<HashMap<ShellKey, CpuState>>> = Mutex::new(None);
/// (shell pid, start) → when its subtree's written files were last listed, and that list.
type WrittenFiles = HashMap<ShellKey, (i64, Vec<String>)>;
static WRITTEN_FILES: Mutex<Option<WrittenFiles>> = Mutex::new(None);
/// (shell pid, start) → whether it was a server when first seen.
static SHELL_KINDS: Mutex<Option<HashMap<ShellKey, bool>>> = Mutex::new(None);

/// Files the shell's subtree has open for writing: its stdout, a `>> log` inside the command, a
/// log a child opened itself. Listed with `lsof` at most every 30 s; the mtimes are read each poll.
async fn written_files(shell: &ShellInfo, now: i64) -> Vec<String> {
    let key = (shell.pid, shell.started);
    let known = WRITTEN_FILES
        .lock()
        .ok()
        .and_then(|cache| cache.as_ref().and_then(|map| map.get(&key).cloned()));
    if let Some((checked, paths)) = &known {
        if now - checked < WRITTEN_FILES_REFRESH_SECONDS {
            return paths.clone();
        }
    }
    let pids = shell
        .pids
        .iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(",");
    let paths = run_bounded_partial("/usr/sbin/lsof", &["-w", "-p", &pids, "-Ftan"])
        .await
        .map(|text| parse_lsof_written(&text))
        .or_else(|| known.map(|(_, paths)| paths))
        .unwrap_or_default();
    if let Ok(mut cache) = WRITTEN_FILES.lock() {
        cache
            .get_or_insert_with(HashMap::new)
            .insert(key, (now, paths.clone()));
    }
    paths
}

/// Background shell jobs per window pid (servers excluded), with their liveness evidence.
async fn collect_shell_jobs(trees: &HashMap<u32, TreeFacts>, now: i64) -> HashMap<u32, Vec<BgJob>> {
    if trees.values().all(|tree| tree.shells.is_empty()) {
        if let Ok(mut cache) = CPU_STATES.lock() {
            *cache = None;
        }
        if let Ok(mut cache) = WRITTEN_FILES.lock() {
            *cache = None;
        }
        if let Ok(mut cache) = SHELL_KINDS.lock() {
            *cache = None;
        }
        return HashMap::new();
    }
    // No listener at all makes lsof exit 1, which reads as "nothing listening".
    let listening = run_bounded("/usr/sbin/lsof", &["-nP", "-iTCP", "-sTCP:LISTEN", "-Fp"])
        .await
        .map(|text| parse_listening_pids(&text))
        .unwrap_or_default();
    let cpu = run_bounded("/bin/ps", &["-axo", "pid=,time="])
        .await
        .map(|text| parse_cpu_times(&text))
        .unwrap_or_default();
    let mut out: HashMap<u32, Vec<BgJob>> = HashMap::new();
    let mut seen = std::collections::HashSet::new();
    let mut all_shells = std::collections::HashSet::new();
    for (&window_pid, tree) in trees {
        for shell in &tree.shells {
            let key = (shell.pid, shell.started);
            all_shells.insert(key);
            let service_now = is_service(shell, &listening);
            let service = SHELL_KINDS
                .lock()
                .ok()
                .map(|mut cache| {
                    sticky_service(cache.get_or_insert_with(HashMap::new), key, service_now)
                })
                .unwrap_or(service_now);
            if service {
                continue;
            }
            seen.insert(key);
            let total: f64 = shell.pids.iter().filter_map(|pid| cpu.get(pid)).sum();
            let cpu_moved = CPU_STATES.lock().ok().map(|mut cache| {
                update_cpu(cache.get_or_insert_with(HashMap::new), key, total, now)
            });
            let output_mtime = written_files(shell, now)
                .await
                .iter()
                .filter_map(|path| modified_seconds(Path::new(path)))
                .max();
            out.entry(window_pid)
                .or_default()
                .push(shell_job(shell, output_mtime, cpu_moved, now));
        }
    }
    if let Ok(mut cache) = CPU_STATES.lock() {
        if let Some(map) = cache.as_mut() {
            map.retain(|key, _| seen.contains(key));
        }
    }
    if let Ok(mut cache) = WRITTEN_FILES.lock() {
        if let Some(map) = cache.as_mut() {
            map.retain(|key, _| seen.contains(key));
        }
    }
    if let Ok(mut cache) = SHELL_KINDS.lock() {
        if let Some(map) = cache.as_mut() {
            map.retain(|key, _| all_shells.contains(key));
        }
    }
    for jobs in out.values_mut() {
        jobs.sort_by_key(|job| job.since);
    }
    out
}

/// Unix seconds of the last finished scan, by whoever asked (front end or the publisher below).
static LAST_SCAN: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);

#[tauri::command]
pub async fn get_claude_windows() -> Result<ClaudeWindowsReport, String> {
    let report = scan_windows().await?;
    crate::inbox_quota::publish_windows(&report, now_seconds());
    Ok(report)
}

/// Keeps the phone's `窗口.json` fresh when the front end is not polling (while away the side bar
/// is often hidden). Scans every 10 s while the away marker exists, otherwise only when nobody has
/// scanned for 30 s. A scan by the front end counts, so the two never double up; all cross-call
/// state (GONE, CPU_STATES, WRITTEN_FILES) is keyed by wall-clock times, so an extra scan only
/// makes the evidence fresher.
pub async fn run_windows_publisher() {
    use std::sync::atomic::Ordering;
    loop {
        tokio::time::sleep(Duration::from_secs(10)).await;
        let idle = now_seconds() - LAST_SCAN.load(Ordering::Relaxed);
        let due = if crate::away::get_away_mode() {
            idle >= 9
        } else {
            idle >= 30
        };
        if due {
            let _ = get_claude_windows().await;
        }
    }
}

async fn scan_windows() -> Result<ClaudeWindowsReport, String> {
    let output = run_bounded("/bin/ps", &["-axo", "pid=,ppid=,tty=,lstart=,comm=,args="])
        .await
        .ok_or_else(|| "ps failed".to_string())?;
    let now = now_seconds();
    let rows = parse_procs(&output);
    let processes = terminal_processes(&rows);
    let direct_codex = crate::codex_owner::collect(&processes).await;
    let children = children_map(&rows);
    let dir = dirs::home_dir()
        .unwrap_or_default()
        .join(".claude")
        .join("窗口状态");
    let projects = project_dirs(now);
    let mut names = HashMap::new();
    let mut cwds = HashMap::new();
    let mut files = HashMap::new();
    let mut trees = HashMap::new();
    for process in &processes {
        let (name, cwd) = resolve_name(process).await;
        names.insert(process.pid, name);
        if let Some(cwd) = cwd {
            cwds.insert(process.pid, cwd);
        }
        files.insert(
            process.tty.clone(),
            read_window_files_owned(&dir, process, direct_codex.get(&process.pid), now),
        );
        trees.insert(process.pid, tree_facts(&rows, &children, process.pid, now));
    }
    // Only the current native footer can bind a shared TUI to an app-server thread. A missing
    // or duplicate UUID has no binding this scan, including after /new or /resume.
    let readings = crate::codex_terminal::collect(&processes, now).await;
    let direct_ids: HashSet<&str> = direct_codex.values().map(|owner| owner.id.as_str()).collect();
    let mut snapshot_ids: HashSet<String> = readings
        .iter()
        .filter_map(|(tty, reading)| {
            let process = processes.iter().find(|process| process.tty == *tty)?;
            (process.agent == AGENT_CODEX && !direct_codex.contains_key(&process.pid))
                .then(|| reading.session_id.as_deref())
                .flatten()
                .filter(|id| !direct_ids.contains(id))
                .map(str::to_owned)
        })
        .collect();
    // A direct TUI already has stronger ownership proof from its open root rollout. A resumed
    // thread can have no fresh hook yet; bootstrap only that otherwise empty file set.
    for process in &processes {
        if process.agent == AGENT_CODEX
            && files.get(&process.tty).is_some_and(|file| file.state.is_none())
        {
            if let Some(owner) = direct_codex.get(&process.pid) {
                snapshot_ids.insert(owner.id.clone());
            }
        }
    }
    let mut snapshots = collect_codex_snapshots(&snapshot_ids).await;
    for (tty, reading) in readings {
        let session_id = reading.session_id.clone();
        let footer_state = reading.state.state.clone();
        if let Some(own) = files.get_mut(&tty) {
            let hook_missing = own.state.is_none();
            merge_codex_footer(own, reading);
            let process = processes
                .iter()
                .find(|process| process.tty == tty && process.agent == AGENT_CODEX);
            if let Some(process) = process {
                let direct = direct_codex.get(&process.pid);
                let snapshot_id = codex_snapshot_identity(
                    direct.map(|owner| owner.id.as_str()),
                    hook_missing,
                    session_id.as_deref().filter(|id| !direct_ids.contains(id)),
                );
                if let Some(snapshot) = snapshot_id.and_then(|id| snapshots.remove(id)) {
                    apply_codex_snapshot(own, snapshot, process, now, &footer_state);
                } else if direct.is_none() || hook_missing {
                    own.background_observed = false;
                }
            }
        }
    }
    let shell_jobs = collect_shell_jobs(&trees, now).await;
    let windows = {
        let mut guard = GONE
            .lock()
            .map_err(|_| "gone tracker poisoned".to_string())?;
        let tracker = guard.get_or_insert_with(GoneTracker::default);
        merge_windows(
            &processes,
            &names,
            &cwds,
            &projects,
            &files,
            &trees,
            &shell_jobs,
            tracker,
            now,
        )
    };
    LAST_SCAN.store(now, std::sync::atomic::Ordering::Relaxed);
    Ok(ClaudeWindowsReport {
        windows,
        machine: machine_jobs(&rows),
    })
}

/// The caller has already filtered hook files to this direct TUI's open root session and
/// process fingerprint. A readable current footer wins; a missing footer cannot disprove that
/// hook. Shared TUI rows have no hook state and therefore remain unknown when capture fails.
fn merge_codex_footer(own: &mut WindowFiles, reading: crate::codex_terminal::ScreenReading) {
    own.footer_background = reading.background;
    own.background_observed = reading.background_observed;
    if reading.state.state != "未识别" || own.state.is_none() {
        own.state = Some(reading.state);
    }
}

pub fn focus_script(tty: &str) -> String {
    format!(
        r#"if application "Terminal" is not running then return "notrunning"
tell application "Terminal"
  repeat with w in windows
    repeat with t in tabs of w
      if tty of t is "/dev/{tty}" then
        if miniaturized of w then set miniaturized of w to false
        set selected of t to true
        set index of w to 1
        activate
        return "ok"
      end if
    end repeat
  end repeat
end tell
return "notfound""#
    )
}

/// osascript's error text → a short code the front end translates. -1743 is "not authorized to
/// send Apple events" (Automation permission denied or not yet granted).
pub fn classify_osascript_error(stderr: &str) -> &'static str {
    if stderr.contains("-1743") || stderr.to_lowercase().contains("not authorized") {
        "denied"
    } else {
        "failed"
    }
}

/// Brings the Terminal.app tab on `/dev/<tty>` to the front. Returns "ok", "notfound" (not a
/// Terminal tab, e.g. another terminal app), "notrunning", "denied" or "failed". The first use
/// shows macOS's Automation prompt; osascript waits for the answer, hence the long budget.
#[tauri::command]
pub async fn focus_terminal_tab(tty: String) -> Result<String, String> {
    if !valid_tty(&tty) {
        return Err("invalid tty".into());
    }
    let child = Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(focus_script(&tty))
        .env("LC_ALL", "en_US.UTF-8")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "failed".to_string())?;
    let output = tokio::time::timeout(Duration::from_secs(90), child.wait_with_output())
        .await
        .map_err(|_| "failed".to_string())?
        .map_err(|_| "failed".to_string())?;
    if output.status.success() {
        let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
        return Ok(match text.as_str() {
            "ok" | "notfound" | "notrunning" => text,
            _ => "failed".to_string(),
        });
    }
    Ok(classify_osascript_error(&String::from_utf8_lossy(&output.stderr)).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_snapshot_requires_requested_id_and_verified_rollout_path() {
        let id = "01a1cc9c-b9fe-79a1-99f4-f3d45998f700";
        let other = "01a1cc9d-b9fe-79a1-99f4-f3d45998f701";
        let requested = HashSet::from([id.to_string()]);
        let batch = serde_json::json!({
            "schema": 1,
            "sessions": {
                (id): {"id": id, "rollout": format!("/tmp/sessions/rollout-2026-11-12-{id}_{other}.jsonl"),
                     "state": {"状态": "空闲", "时间": 100}, "last_prompt": null,
                     "subagents": [], "jobs": []},
                (other): {"id": other, "rollout": format!("/tmp/sessions/rollout-{other}.jsonl"),
                        "state": null, "last_prompt": null, "subagents": [], "jobs": []}
            }
        });
        assert_eq!(parse_codex_snapshots(&batch.to_string(), &requested).len(), 1);
        let mut wrong = batch;
        wrong["sessions"][id]["id"] = serde_json::json!(other);
        assert!(parse_codex_snapshots(&wrong.to_string(), &requested).is_empty());
        wrong["sessions"][id]["id"] = serde_json::json!(id);
        wrong["sessions"][id]["rollout"] = serde_json::json!("/tmp/sessions/rollout-unrelated.jsonl");
        assert!(parse_codex_snapshots(&wrong.to_string(), &requested).is_empty());
        wrong["schema"] = serde_json::json!(2);
        assert!(parse_codex_snapshots(&wrong.to_string(), &requested).is_empty());
    }

    #[test]
    fn direct_resume_bootstraps_only_its_verified_owner_when_hook_is_missing() {
        let owner = "01a1cc9c-b9fe-79a1-99f4-f3d45998f700";
        let other = "01a1cc9d-b9fe-79a1-99f4-f3d45998f701";
        assert_eq!(codex_snapshot_identity(Some(owner), true, Some(other)), Some(owner));
        assert_eq!(codex_snapshot_identity(Some(owner), false, Some(other)), None);
        assert_eq!(codex_snapshot_identity(None, true, None), None);
        assert_eq!(codex_snapshot_identity(None, true, Some(other)), Some(other));
        let mut process = process(9, "ttys009", 200);
        process.agent = AGENT_CODEX;
        let mut own = WindowFiles {
            state: Some(StateFile { state: "未识别".into(), time: 220 }),
            ..Default::default()
        };
        assert_eq!(own.state.as_ref().unwrap().state, "未识别");
        apply_codex_snapshot(&mut own, CodexSnapshot {
            id: owner.into(), rollout: format!("/tmp/sessions/rollout-{owner}.jsonl"),
            state: Some(StateFile { state: "空闲".into(), time: 100 }),
            last_prompt: None, subagents: vec![], jobs: vec![], background_observed: true,
        }, &process, 230, "未识别");
        assert_eq!(own.state.as_ref().unwrap().state, "空闲");
        assert_eq!(own.state.as_ref().unwrap().time, 200);
        assert!(!own.background_observed); // the missing footer still cannot prove zero
    }

    #[test]
    fn shared_snapshot_clamps_resume_time_and_prioritizes_user_waiting() {
        let id = "01a1cc9c-b9fe-79a1-99f4-f3d45998f700";
        let make = || CodexSnapshot {
            id: id.into(),
            rollout: format!("/tmp/sessions/rollout-{id}.jsonl"),
            state: Some(StateFile { state: "等你".into(), time: 100 }),
            last_prompt: Some("请继续检查".into()),
            subagents: vec![CodexSnapshotSubagent {
                id: "agent-1".into(), since: 250, last_active: Some(390),
            }],
            jobs: vec![CodexSnapshotJob {
                kind: "命令".into(), since: 250, last_active: Some(260), health: "quiet".into(),
            }],
            background_observed: true,
        };
        let mut process = process(10, "ttys002", 200);
        process.agent = AGENT_CODEX;
        let mut own = WindowFiles {
            state: Some(StateFile { state: "空闲".into(), time: 300 }),
            background_observed: true,
            ..Default::default()
        };
        apply_codex_snapshot(&mut own, make(), &process, 400, "空闲");
        assert!(own.background_observed);
        assert_eq!(own.main_event_time, Some(200));
        assert_eq!(own.state.as_ref().unwrap().state, "等你");
        assert_eq!(own.state.as_ref().unwrap().time, 200);
        assert_eq!(own.last_prompt.as_deref(), Some("请继续检查"));
        assert_eq!(own.subagents, 1);
        assert_eq!(own.subagent_jobs.len(), 2);
        assert_eq!(own.subagent_jobs[1].health, HEALTH_QUIET);
        own.state = Some(StateFile { state: "干活".into(), time: 350 });
        apply_codex_snapshot(&mut own, make(), &process, 401, "干活");
        assert_eq!(own.state.as_ref().unwrap().state, "等你");
        // A transient status parse failure is recoverable only while this scan still has UUID.
        own.state = Some(StateFile { state: "未识别".into(), time: 401 });
        apply_codex_snapshot(&mut own, make(), &process, 402, "未识别");
        assert_eq!(own.state.as_ref().unwrap().state, "等你");
        assert_eq!(own.state.as_ref().unwrap().time, 200);
        let mut incomplete = make();
        incomplete.background_observed = false;
        own.background_observed = true;
        apply_codex_snapshot(&mut own, incomplete, &process, 403, "未识别");
        assert!(!own.background_observed);
    }

    #[test]
    fn codex_does_not_inherit_claude_tty_files() {
        let dir = std::env::temp_dir().join(format!(
            "ccquota-tty-isolation-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(dir.join("ttys999.子代理")).unwrap();
        std::fs::write(dir.join("ttys999.json"), r#"{"状态":"等你","时间":1}"#).unwrap();
        std::fs::write(dir.join("ttys999.最后一句"), "another window's prompt").unwrap();
        std::fs::write(dir.join("ttys999.子代理/agent-123"), "").unwrap();
        let mut process = ClaudeProcess {
            pid: 999,
            tty: "ttys999".into(),
            started: 1,
            args: "codex".into(),
            agent: AGENT_CODEX,
        };
        assert_eq!(
            read_window_files(&dir, &process, now_seconds()),
            WindowFiles::default()
        );
        process.agent = AGENT_CLAUDE;
        let claude = read_window_files(&dir, &process, now_seconds());
        assert_eq!(claude.state.unwrap().state, "等你");
        assert_eq!(
            claude.last_prompt.as_deref(),
            Some("another window's prompt")
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn direct_codex_requires_current_session_and_scopes_subagent_markers() {
        let dir = std::env::temp_dir().join(format!("ccquota-direct-hook-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("ttys009.子代理")).unwrap();
        let started = parse_lstart(&["Tue", "Sep", "29", "15:35:06", "2026"]).unwrap();
        let process = ClaudeProcess {
            pid: 7577,
            tty: "ttys009".into(),
            started,
            args: "codex --no-daemon".into(),
            agent: AGENT_CODEX,
        };
        let owner = crate::codex_owner::DirectSession {
            id: "current".into(),
            rollout: dir.join("rollout-current.jsonl"),
        };
        let state = |session: &str, pid: u32| {
            format!(
            "{{\"tty\":\"ttys009\",\"状态\":\"空闲\",\"时间\":{},\"会话\":\"{session}\",\"codex_pid\":{pid},\"codex_birth\":\"Tue Sep 29 15:35:06 2026\"}}",
            started + 10)
        };
        std::fs::write(dir.join("ttys009.json"), state("old", 7577)).unwrap();
        std::fs::write(dir.join("ttys009.最后一句"), "old prompt").unwrap();
        std::fs::write(
            dir.join("ttys009.子代理/old"),
            r#"{"parent_session_id":"old","agent_id":"old"}"#,
        )
        .unwrap();
        assert_eq!(
            read_window_files_owned(&dir, &process, Some(&owner), now_seconds()),
            WindowFiles::default()
        );
        std::fs::write(dir.join("ttys009.json"), state("current", 999)).unwrap();
        assert_eq!(
            read_window_files_owned(&dir, &process, Some(&owner), now_seconds()),
            WindowFiles::default()
        );
        std::fs::write(dir.join("ttys009.json"), state("current", 7577)).unwrap();
        // The producer clears unscoped text on a session change before publishing this state.
        std::fs::remove_file(dir.join("ttys009.最后一句")).unwrap();
        std::fs::write(
            dir.join("ttys009.子代理/current"),
            r#"{"parent_session_id":"current","agent_id":"current"}"#,
        )
        .unwrap();
        let files = read_window_files_owned(&dir, &process, Some(&owner), now_seconds());
        assert_eq!(files.state.unwrap().state, "空闲");
        assert_eq!(files.subagents, 1);
        assert_eq!(files.last_prompt, None);
        assert_eq!(
            read_window_files_owned(&dir, &process, None, now_seconds()),
            WindowFiles::default()
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn codex_subagent_activity_uses_its_rollout_and_missing_log_stays_unmeasured() {
        let now = now_seconds();
        let day = Local.timestamp_opt(now, 0).single().unwrap();
        let base = std::env::temp_dir().join(format!("ccquota-codex-agent-{}", std::process::id()));
        let folder = base
            .join("sessions")
            .join(day.format("%Y/%m/%d").to_string());
        std::fs::create_dir_all(&folder).unwrap();
        let root = folder.join("rollout-root.jsonl");
        let child = folder.join("rollout-child-agent-123.jsonl");
        std::fs::write(&child, "activity\n").unwrap();
        assert!(codex_subagent_mtime(&root, "agent-123", now, now).is_some());
        assert_eq!(codex_subagent_mtime(&root, "missing-agent", now, now), None);
        std::fs::remove_dir_all(base).unwrap();
    }

    const START_LINE: &str = "Tue Sep 29 15:35:06 2026";

    fn started() -> i64 {
        parse_lstart(&START_LINE.split_whitespace().collect::<Vec<_>>()).unwrap()
    }

    fn process(pid: u32, tty: &str, started: i64) -> ClaudeProcess {
        ClaudeProcess {
            pid,
            tty: tty.into(),
            started,
            args: String::new(),
            agent: AGENT_CLAUDE,
        }
    }

    fn row(pid: u32, ppid: u32, started: i64, comm: &str, args: &str) -> ProcRow {
        ProcRow {
            pid,
            ppid,
            tty: "??".into(),
            started,
            comm: comm.into(),
            args: args.into(),
        }
    }

    #[test]
    fn lead_is_the_command_desk_only() {
        let desk = "claude 按规矩开工：总指挥线。你是「小游戏工厂」的总指挥台：先读 ~/Documents/工具间/看板/指挥台规矩.md";
        assert!(is_lead_args(desk));
        assert!(!is_lead_args(
            "claude 按规矩开工：总指挥线。你是总窗派来的「总指挥分窗·上架」：只办转交单"
        ));
        assert!(!is_lead_args(
            "claude 按规矩开工：总指挥线。这是派来的单件活，只办转交单"
        ));
        assert!(!is_lead_args(
            "claude 按规矩开工：总指挥线。接力（工厂-总指挥-第3棒）"
        ));
        assert!(!is_lead_args(
            "claude 按规矩开工：射箭线。你是小游戏工厂·总指挥派来的单件窗口"
        ));
        assert!(!is_lead_args("claude 按规矩开工：总装线。"));
        assert!(!is_lead_args("claude"));
    }

    #[test]
    fn name_regex_matches_start_prompts() {
        assert_eq!(
            name_from_args("claude 按规矩开工：总装线。先跑 tools/开工.sh 总装").as_deref(),
            Some("总装")
        );
        assert_eq!(
            name_from_args("claude 按规矩开工:Boss美术线").as_deref(),
            Some("Boss美术")
        );
        assert_eq!(
            name_from_args("claude 开工 灵龟庄园线").as_deref(),
            Some("灵龟庄园")
        );
        assert_eq!(
            name_from_args("claude 按规矩开工：线路线").as_deref(),
            Some("线路")
        );
        assert_eq!(
            name_from_args("claude 按规矩开工：拉线归位线。这是 总指挥 窗口派来的单件活")
                .as_deref(),
            Some("拉线归位")
        );
        assert_eq!(
            name_from_args("claude 按规矩开工：美术线接转交单").as_deref(),
            Some("美术")
        );
        assert_eq!(
            name_from_args("claude 请 开工 总装 线，然后 tools/开工.sh 夜巡").as_deref(),
            Some("夜巡")
        );
        assert_eq!(
            name_from_args("claude tools/开工.sh   特效 --x").as_deref(),
            Some("特效")
        );
        assert_eq!(name_from_args("claude tools/开工.sh").as_deref(), None);
        assert_eq!(name_from_args("claude --resume").as_deref(), None);
        assert_eq!(name_from_args("claude").as_deref(), None);
    }

    #[test]
    fn cwd_fallbacks() {
        assert_eq!(
            parse_lsof_cwd("p6349\nfcwd\nn/Users/robin/Documents/不渡\n").as_deref(),
            Some("/Users/robin/Documents/不渡")
        );
        assert_eq!(
            name_from_cwd("/Users/robin/Documents/不渡-忘川/").as_deref(),
            Some("不渡-忘川")
        );
        assert_eq!(name_from_cwd("/").as_deref(), None);
    }

    #[test]
    fn parses_ps_rows_and_keeps_only_claude_on_a_tty() {
        let sample = format!(
            " 6349     1 ttys007  {START_LINE}   claude           claude 按规矩开工：总装线。先跑 tools/开工.sh 总装\n\
             68387 6349 ??       {START_LINE}     /bin/zsh         /bin/zsh -c claude\n\
             70001 6349 ??       {START_LINE}     claude           claude -p hi\n\
             70002    1 ttys009  {START_LINE}     /opt/homebrew/bin/claude /opt/homebrew/bin/claude\n\
             70003    1 ttys010  {START_LINE}     node             node /usr/local/bin/claude\n"
        );
        let rows = parse_procs(&sample);
        assert_eq!(rows.len(), 5);
        assert_eq!(rows[1].ppid, 6349);
        let list = claude_processes(&rows);
        assert_eq!(list.len(), 2);
        assert_eq!(
            (list[0].tty.as_str(), list[0].pid, list[0].started),
            ("ttys007", 6349, started())
        );
        assert!(list[0].args.contains("总装线"));
        assert_eq!(list[1].tty, "ttys009");
    }

    #[test]
    fn one_window_per_tty_keeps_the_earliest_process() {
        let later = "Tue Sep 29 16:00:00 2026";
        let sample = format!("200 100 ttys001 {later} claude claude -p child\n100 1 ttys001 {START_LINE} claude claude 开工：战斗线\n");
        let list = parse_ps(&sample);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].pid, 100);
    }

    /// Shapes copied from `ps -axo pid=,ppid=,tty=,lstart=,comm=,args=` on this Mac (2026-09-30):
    /// `comm` is cut to 16 bytes, the wrappers exec into the native binary.
    #[test]
    fn codex_interactive_windows_are_recognised() {
        let native = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/../CodexCLI.app/Contents/MacOS/codex";
        let sample = format!(
            "  500     1 ??       {START_LINE}     /System/Applica /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal\n\
               501   500 ttys011  {START_LINE}     -zsh             -zsh\n\
               502   501 ttys011  {START_LINE}     /Applications/Ch {native}\n\
               510   500 ttys012  {START_LINE}     -zsh             -zsh\n\
               511   510 ttys012  {START_LINE}     /Applications/Ch {native} 按规矩开工：Boss美术线。先跑 tools/开工.sh Boss美术\n\
               512   511 ttys012  {START_LINE}     /bin/zsh         /bin/zsh -c sleep 100\n\
               520   500 ttys013  {START_LINE}     -zsh             -zsh\n\
               521   520 ttys013  {START_LINE}     /Applications/Ch {native} exec 审一下 diff\n\
               530   500 ttys014  {START_LINE}     -zsh             -zsh\n\
               531   530 ttys014  {START_LINE}     claude           claude 开工：总装线\n\
               532   531 ttys014  {START_LINE}     /bin/zsh         /bin/zsh -c codex\n\
               533   532 ttys014  {START_LINE}     /Applications/Ch {native}\n\
               540   500 ttys015  {START_LINE}     -zsh             -zsh\n\
               541   540 ttys015  {START_LINE}     /bin/zsh         /bin/zsh /Users/robin/.local/bin/codex\n\
               542   541 ttys015  Tue Sep 29 15:35:07 2026     /Applications/Ch {native} --yolo\n\
               946   815 ??       {START_LINE}     /Applications/Ch {native} app-server\n\
               947   815 ttys016  {START_LINE}     /Applications/Ch {native} -c features.code_mode_host=true app-server --analytics-default-enabled\n\
               948   815 ttys017  {START_LINE}     /Applications/Ch {native} e 出一张图\n\
               949   815 ??       {START_LINE}     codex            codex\n"
        );
        let rows = parse_procs(&sample);
        assert_eq!(rows.len(), 19);
        let list = codex_processes(&rows);
        let ttys: Vec<(&str, u32)> = list.iter().map(|p| (p.tty.as_str(), p.pid)).collect();
        // 011 plain; 012 with a start prompt; 015 wrapper not exec'd → only the native child.
        // Not: 013 exec, 014 under claude, 016 app-server, 017 `e`, ?? without a tty.
        assert_eq!(
            ttys,
            vec![("ttys011", 502), ("ttys012", 511), ("ttys015", 542)]
        );
        assert!(list.iter().all(|p| p.agent == AGENT_CODEX));
        assert_eq!(name_from_args(&list[1].args).as_deref(), Some("Boss美术"));

        let all = terminal_processes(&rows);
        let agents: Vec<(&str, &str)> = all.iter().map(|p| (p.tty.as_str(), p.agent)).collect();
        assert_eq!(
            agents,
            vec![
                ("ttys011", AGENT_CODEX),
                ("ttys012", AGENT_CODEX),
                ("ttys014", AGENT_CLAUDE),
                ("ttys015", AGENT_CODEX)
            ]
        );

        // Its own tree counts background shells and dispatched exec jobs like a Claude window.
        let children = children_map(&rows);
        let facts = tree_facts(&rows, &children, 511, started() + 60);
        assert_eq!(facts.background_shells, 1);
        let with_job = [
            rows.clone(),
            vec![ProcRow {
                pid: 600,
                ppid: 512,
                tty: "ttys012".into(),
                started: started(),
                comm: "/Applications/Ch".into(),
                args: format!("{native} exec review"),
            }],
        ]
        .concat();
        let facts = tree_facts(&with_job, &children_map(&with_job), 511, started() + 60);
        assert_eq!(facts.external.map(|(tag, _)| tag), Some(TAG_CODEX));
    }

    #[test]
    fn codex_background_modes() {
        assert!(!is_codex_background_mode(
            "codex -m gpt-6.1-sol 检查app-server状态"
        ));
        assert!(!is_codex_background_mode(
            "codex -m gpt-6.1-sol 帮我检查 codex exec 用法"
        ));
        assert!(!is_codex_background_mode("codex --model exec 继续"));
        assert!(!is_codex_background_mode("codex -- exec"));
        assert!(is_codex_background_mode(
            "codex --model gpt-6.1-sol exec 任务"
        ));
        assert!(is_codex_background_mode("/x/codex exec hi"));
        assert!(is_codex_background_mode("/x/codex e hi"));
        assert!(is_codex_background_mode(
            "/x/codex -c a=b app-server --listen unix://"
        ));
        assert!(is_codex_background_mode(
            "/x/codex exec-server --remote https://x"
        ));
        assert!(!is_codex_background_mode("/x/codex"));
        assert!(!is_codex_background_mode(
            "/x/codex --yolo 按规矩开工：战斗线"
        ));
        assert!(!is_codex_background_mode("/x/codex resume"));
    }

    #[test]
    fn lstart_handles_single_digit_days() {
        assert!(parse_lstart(&["Thu", "Oct", "1", "09:05:00", "2026"]).is_some());
        assert!(parse_lstart(&["二", "9月/29", "15:35:06", "2026"]).is_none());
    }

    #[test]
    fn classifies_external_jobs() {
        let unity = "/Applications/Unity/Hub/Editor/6000.3.19f1/Unity.app/Contents/MacOS/Unity";
        assert_eq!(classify_external(&format!("{unity} -batchmode -projectPath /x/不渡 -executeMethod WangchuanRiverbedBuild.RunMainWalk")), Some(TAG_UNITY));
        assert_eq!(
            classify_external(&format!(
                "{unity} -batchmode -projectPath /x -buildTarget OSXUniversal"
            )),
            Some(TAG_BUILD)
        );
        assert_eq!(
            classify_external(&format!(
                "{unity} -batchmode -executeMethod Builder.BuildOpeningSlimMac"
            )),
            Some(TAG_BUILD)
        );
        assert_eq!(
            classify_external(&format!("{unity} -projectPath /x")),
            None,
            "an open editor is not a job"
        );
        assert_eq!(
            classify_external(&format!("{unity} -batchmode -name AssetImportWorker0")),
            None
        );
        assert_eq!(
            classify_external("/bin/zsh -c tools/budu-build.sh 正式版"),
            Some(TAG_BUILD)
        );
        assert_eq!(
            classify_external("/bin/bash tools/模型出图/出图.sh 混元 M-012"),
            Some(TAG_MODEL)
        );
        assert_eq!(
            classify_external("node /usr/local/bin/codex exec 用 Tripo 生成怪物"),
            Some(TAG_MODEL)
        );
        assert_eq!(
            classify_external("codex exec -i ref.png 出一张概念图"),
            Some(TAG_IMAGE)
        );
        assert_eq!(
            classify_external("/opt/homebrew/bin/codex exec --model x make an image of a tree"),
            Some(TAG_IMAGE)
        );
        assert_eq!(
            classify_external("node /opt/homebrew/bin/codex exec review the diff"),
            Some(TAG_CODEX)
        );
        assert_eq!(
            classify_external("/bin/zsh -c codex exec review"),
            None,
            "the wrapper shell is not the job"
        );
        assert_eq!(
            classify_external("/Users/robin/.local/bin/kimi --yolo"),
            Some(TAG_KIMI)
        );
        assert_eq!(classify_external("python3 /x/kimi -p hi"), Some(TAG_KIMI));
        assert_eq!(
            classify_external("/bin/zsh /Users/robin/.claude/hooks/state.sh codex exec"),
            None
        );
        assert_eq!(classify_external("grep -r kimi docs"), None);
        assert_eq!(classify_external("/bin/zsh -c ls"), None);
    }

    #[test]
    fn tree_counts_top_shells_and_picks_the_most_specific_job() {
        let now = 10_000;
        let rows = vec![
            row(10, 1, 0, "claude", "claude"),
            row(
                11,
                10,
                now - 60,
                "/bin/zsh",
                "/bin/zsh -c source snap && npm test",
            ), // counts
            row(12, 11, now - 60, "/bin/bash", "bash scripts/x.sh"), // nested shell, not counted
            row(13, 10, now - 3, "/bin/zsh", "/bin/zsh -c ls"),      // too young
            row(
                14,
                10,
                now - 60,
                "/bin/zsh",
                "/bin/zsh /Users/r/.claude/hooks/state.sh",
            ), // hook
            row(
                15,
                11,
                now - 50,
                "node",
                "node /opt/homebrew/bin/codex exec review",
            ),
            row(
                16,
                15,
                now - 40,
                "codex",
                "/opt/homebrew/lib/codex/codex exec review",
            ),
            row(
                17,
                10,
                now - 20,
                "/bin/zsh",
                "/bin/zsh -c tools/模型出图/出图.sh 混元 A",
            ),
            row(20, 1, 0, "claude", "claude"),
        ];
        let children = children_map(&rows);
        let facts = tree_facts(&rows, &children, 10, now);
        assert_eq!(facts.background_shells, 2); // pids 11 and 17
        assert_eq!(facts.external, Some((TAG_MODEL, now - 20)));
        assert_eq!(tree_facts(&rows, &children, 20, now), TreeFacts::default());
        let jobs = machine_jobs(&rows);
        assert_eq!(jobs, MachineJobs { unity: 0, codex: 1 });
    }

    #[test]
    fn prompt_is_collapsed_and_cut_to_forty_chars() {
        assert_eq!(
            trim_prompt("  1、要更像闭眼。\n2、要画面同步。  ").as_deref(),
            Some("1、要更像闭眼。 2、要画面同步。")
        );
        assert_eq!(
            trim_prompt(&"字".repeat(60)).map(|s| s.chars().count()),
            Some(40)
        );
        assert_eq!(trim_prompt(" \n "), None);
        assert_eq!(
            trim_prompt("<task-notification> <task-id>ab3</task-id>"),
            None
        );
    }

    #[test]
    fn unknown_codex_screen_supersedes_background_and_gone_history() {
        let p = ClaudeProcess {
            agent: AGENT_CODEX,
            ..process(9, "ttys009", 100)
        };
        let mut files = HashMap::new();
        files.insert(
            "ttys009".into(),
            WindowFiles {
                state: Some(StateFile {
                    state: "未识别".into(),
                    time: 200,
                }),
                ..Default::default()
            },
        );
        let jobs = HashMap::from([(
            9,
            vec![BgJob {
                kind: TAG_CODEX,
                since: 150,
                last_active: Some(200),
                health: HEALTH_OK,
            }],
        )]);
        let mut gone = GoneTracker::default();
        for (now, shells) in [(200, &jobs), (210, &HashMap::new()), (500, &HashMap::new())] {
            let merged = merge_windows(
                &[p.clone()],
                &HashMap::new(),
                &HashMap::new(),
                &[],
                &files,
                &HashMap::new(),
                shells,
                &mut gone,
                now,
            );
            assert_eq!(merged[0].state, STATE_UNKNOWN);
            assert_eq!(merged[0].since, None);
            assert_eq!(merged[0].bg_health, None);
            assert!(merged[0].jobs.is_empty());
        }
    }

    #[test]
    fn merge_maps_states_and_drops_stale_absent_and_dead() {
        let start = 1_000;
        let processes = vec![
            process(1, "ttys001", start),
            process(2, "ttys002", start),
            process(3, "ttys003", start),
            process(4, "ttys004", start),
            process(5, "ttys005", start),
        ];
        let mut names = HashMap::new();
        names.insert(1, "总装".to_string());
        let file = |state: &str, time: i64| WindowFiles {
            state: Some(StateFile {
                state: state.into(),
                time,
            }),
            ..Default::default()
        };
        let mut files = HashMap::new();
        files.insert(
            "ttys001".into(),
            WindowFiles {
                subagents: 2,
                last_prompt: Some("做完了吗".into()),
                ..file("等你", 1_500)
            },
        );
        files.insert("ttys002".into(), file("干活", 999)); // older than the process
        files.insert("ttys003".into(), file("等批准", 1_000)); // same second counts
        files.insert("ttys005".into(), file("别的", 2_000)); // unknown value
        files.insert("ttys099".into(), file("干活", 2_000)); // dead tty
        let merged = merge_windows(
            &processes,
            &names,
            &HashMap::new(),
            &[],
            &files,
            &HashMap::new(),
            &HashMap::new(),
            &mut GoneTracker::default(),
            0,
        );
        assert_eq!(merged.len(), 5);
        assert_eq!(
            (
                merged[0].name.as_str(),
                merged[0].state,
                merged[0].since,
                merged[0].background
            ),
            ("总装", STATE_NEEDS_YOU, Some(1_500), 2)
        );
        assert_eq!(merged[0].agent, AGENT_CLAUDE);
        let codex = ClaudeProcess {
            agent: AGENT_CODEX,
            ..process(9, "ttys009", start)
        };
        let mut codex_files = HashMap::new();
        codex_files.insert("ttys009".into(), file("干活", 1_200));
        let merged_codex = merge_windows(
            &[codex],
            &HashMap::new(),
            &HashMap::new(),
            &[],
            &codex_files,
            &HashMap::new(),
            &HashMap::new(),
            &mut GoneTracker::default(),
            0,
        );
        assert_eq!(
            (merged_codex[0].agent, merged_codex[0].state),
            (AGENT_CODEX, STATE_WORKING)
        );
        assert_eq!(merged[0].last_prompt.as_deref(), Some("做完了吗"));
        assert_eq!(
            (merged[1].name.as_str(), merged[1].state, merged[1].since),
            ("终端", STATE_IDLE, None)
        );
        assert_eq!(
            (merged[2].state, merged[2].since),
            (STATE_APPROVAL, Some(1_000))
        );
        assert_eq!((merged[3].state, merged[3].since), (STATE_IDLE, None));
        assert_eq!(merged[4].state, STATE_IDLE);
        assert!(merged.iter().all(|window| window.tty != "ttys099"));
    }

    #[test]
    fn cwd_maps_to_its_project_by_folder_prefix() {
        let projects: Vec<(String, String)> = vec![
            ("放置".into(), "/Users/r/Documents/放置".into()),
            ("僵尸列车".into(), "/Users/r/Documents/放置-僵尸列车".into()),
            ("不渡".into(), "/Users/r/Documents/不渡/".into()),
        ];
        assert_eq!(
            project_of("/Users/r/Documents/放置", &projects),
            Some(("放置".into(), 0))
        );
        assert_eq!(
            project_of("/Users/r/Documents/放置/src/a", &projects),
            Some(("放置".into(), 0))
        );
        // A sibling folder that only shares the name prefix is not inside the project.
        assert_eq!(
            project_of("/Users/r/Documents/放置-僵尸列车", &projects),
            Some(("僵尸列车".into(), 1))
        );
        assert_eq!(
            project_of("/Users/r/Documents/放置-僵尸列车/tools", &projects),
            Some(("僵尸列车".into(), 1))
        );
        assert_eq!(project_of("/Users/r/Documents/放置二", &projects), None);
        assert_eq!(
            project_of("/Users/r/Documents/不渡/docs", &projects),
            Some(("不渡".into(), 2))
        );
        assert_eq!(project_of("/tmp", &projects), None);

        let processes = vec![process(1, "ttys001", 0), process(2, "ttys002", 0)];
        let cwds: HashMap<u32, String> = [(1, "/Users/r/Documents/放置-僵尸列车/x".to_string())]
            .into_iter()
            .collect();
        let merged = merge_windows(
            &processes,
            &HashMap::new(),
            &cwds,
            &projects,
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &mut GoneTracker::default(),
            0,
        );
        assert_eq!(
            (merged[0].project.as_deref(), merged[0].project_rank),
            (Some("僵尸列车"), Some(1))
        );
        assert_eq!(
            (merged[1].project.as_deref(), merged[1].project_rank),
            (None, None)
        );
    }

    fn hook(state: &str, time: i64) -> WindowFiles {
        WindowFiles {
            state: Some(StateFile {
                state: state.into(),
                time,
            }),
            ..Default::default()
        }
    }

    fn job(kind: &'static str, since: i64, health: &'static str) -> BgJob {
        BgJob {
            kind,
            since,
            last_active: Some(since),
            health,
        }
    }

    fn shell(pids: &[u32], tag: Option<&'static str>) -> ShellInfo {
        ShellInfo {
            pid: pids[0],
            started: 100,
            pids: pids.to_vec(),
            tag,
            waits: false,
        }
    }

    #[test]
    fn subagents_are_leftovers_when_their_transcript_is_old() {
        let now = 100_000;
        let start = 90_000;
        let mark = |since: i64, last: Option<i64>| SubMark {
            since,
            last_active: last,
        };
        let live = live_subagents(
            &[
                mark(now - 100, Some(now - 10)),                // active
                mark(79_999, Some(now)),                        // from before this session
                mark(now - 5 * 3600, Some(now - 60)), // old marker, transcript fresh: alive
                mark(now - 4 * 3600, Some(now - 3 * 3600 - 1)), // transcript silent 3 h: leftover
                mark(now - 3 * 3600 - 1, None),       // no transcript, marker 3 h old: leftover
                mark(now - 60, None),                 // no transcript, fresh marker
            ],
            80_000,
            now,
        );
        assert_eq!(live.len(), 3);
        assert!(live.iter().all(|job| job.kind == TAG_SUBAGENT));
        assert_eq!(live[2].last_active, Some(now - 60));
        assert!(live_subagents(&[], start, now).is_empty());
    }

    #[test]
    fn quiet_thresholds_are_15_minutes_and_30_for_generation() {
        let now = 100_000;
        assert_eq!(
            job_health(TAG_COMMAND, 0, Some(now - 14 * 60), now),
            HEALTH_OK
        );
        assert_eq!(
            job_health(TAG_COMMAND, 0, Some(now - 15 * 60), now),
            HEALTH_QUIET
        );
        assert_eq!(
            job_health(TAG_SUBAGENT, 0, Some(now - 16 * 60), now),
            HEALTH_QUIET
        );
        assert_eq!(
            job_health(TAG_IMAGE, 0, Some(now - 29 * 60), now),
            HEALTH_OK
        );
        assert_eq!(
            job_health(TAG_IMAGE, 0, Some(now - 30 * 60), now),
            HEALTH_QUIET
        );
        assert_eq!(
            job_health(TAG_MODEL, 0, Some(now - 20 * 60), now),
            HEALTH_OK
        );
        // No evidence at all: the start counts.
        assert_eq!(
            job_health(TAG_CODEX, now - 20 * 60, None, now),
            HEALTH_QUIET
        );
    }

    #[test]
    fn servers_are_not_jobs_and_shell_jobs_use_the_newest_evidence() {
        let listening = parse_listening_pids("p4242\np99\n");
        assert_eq!(listening.len(), 2);
        assert!(is_service(&shell(&[10, 11, 4242], None), &listening));
        assert!(!is_service(&shell(&[10, 11], None), &listening));

        let now = 10_000;
        let plain = shell_job(
            &shell(&[10], None),
            Some(now - 20 * 60),
            Some(now - 60),
            now,
        );
        assert_eq!(
            (plain.kind, plain.last_active, plain.health),
            (TAG_COMMAND, Some(now - 60), HEALTH_OK)
        );
        let silent = shell_job(
            &shell(&[10], Some(TAG_IMAGE)),
            Some(now - 20 * 60),
            None,
            now,
        );
        assert_eq!(
            (silent.kind, silent.health),
            (TAG_IMAGE, HEALTH_OK),
            "出图 may stay silent 20 minutes"
        );
        let stuck = shell_job(&shell(&[10], None), None, Some(now - 16 * 60), now);
        assert_eq!(stuck.health, HEALTH_QUIET);

        // A wait loop is silent by design; one with a real job inside is still watched.
        let mut waiting = shell(&[10, 11], None);
        waiting.waits = true;
        assert_eq!(
            shell_job(&waiting, None, Some(now - 60 * 60), now).health,
            HEALTH_OK
        );
        waiting.tag = Some(TAG_CODEX);
        assert_eq!(
            shell_job(&waiting, None, Some(now - 60 * 60), now).health,
            HEALTH_QUIET
        );
    }

    #[test]
    fn wait_loops_are_recognised_from_the_command() {
        let claude = "/bin/zsh -c source /Users/robin/.claude/shell-snapshots/snapshot-zsh-1.sh 2>/dev/null || true && setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL 2>/dev/null || true && { \\builtin unalias -- 'unsetenv'; \\builtin unset -f -- 'unsetenv'; } >/dev/null 2>&1 || true && eval ";
        assert!(is_wait_loop(&format!(
            "{claude}'until ! grep -q '^176b' 当前.txt; do sleep 30; done' < /dev/null && pwd -P >| /tmp/claude-8d01-cwd"
        )));
        assert!(is_wait_loop("bash -c while true;do sleep 5;done"));
        assert!(!is_wait_loop(&format!(
            "{claude}'python3 tools/队列.py >> 队列.log 2>&1' < /dev/null && pwd -P >| /tmp/x"
        )));
        assert!(!is_wait_loop("zsh -c sleep 600"));
        assert!(!is_wait_loop(
            "zsh -c python3 run.py --until-done --sleepless"
        ));
    }

    #[test]
    fn written_files_are_regular_files_open_for_writing() {
        let lsof = "p40277\nfcwd\na \ntDIR\nn/Users/robin\nftxt\na \ntREG\nn/bin/zsh\nf0\nar\ntCHR\nn/dev/null\n\
            f1\naw\ntREG\nn/private/tmp/tasks/b.output\nf2\naw\ntREG\nn/private/tmp/tasks/b.output\n\
            p40278\nf3\nar\ntREG\nn/Users/robin/当前.txt\nf4\nau\ntREG\nn/Users/robin/回执/codex-176b美术.log\n\
            f5\naw\ntPIPE\nn->0x1\n";
        assert_eq!(
            parse_lsof_written(lsof),
            vec![
                "/private/tmp/tasks/b.output".to_string(),
                "/Users/robin/回执/codex-176b美术.log".to_string()
            ]
        );
        assert!(parse_lsof_written("").is_empty());
    }

    #[test]
    fn cpu_growth_marks_a_shell_as_moving() {
        assert_eq!(parse_cpu_time("0:00.05"), Some(0.05));
        assert_eq!(parse_cpu_time("1:02:03"), Some(3723.0));
        assert_eq!(parse_cpu_time("2-01:00:00"), Some(2.0 * 86_400.0 + 3600.0));
        assert_eq!(parse_cpu_time("x"), None);
        let times = parse_cpu_times(" 10   0:01.50\n 11 12:00.00\nbad\n");
        assert_eq!(
            (times.get(&10).copied(), times.get(&11).copied()),
            (Some(1.5), Some(720.0))
        );

        let mut states = HashMap::new();
        assert_eq!(update_cpu(&mut states, (1, 0), 5.0, 100), 100); // first sight
        assert_eq!(update_cpu(&mut states, (1, 0), 5.3, 102), 100); // +0.3 s: not moving
        assert_eq!(update_cpu(&mut states, (1, 0), 6.0, 104), 104); // +0.7 s: moving
        assert_eq!(update_cpu(&mut states, (1, 0), 6.0, 500), 104);

        // 10-17 僵尸列车: Codex waiting on remote generation gains ~0.06 s a poll. That adds up.
        let mut slow = HashMap::new();
        assert_eq!(update_cpu(&mut slow, (2, 0), 1.33, 0), 0);
        let mut moved = 0;
        for poll in 1..=12 {
            moved = update_cpu(&mut slow, (2, 0), 1.33 + 0.06 * poll as f64, poll * 2);
        }
        assert_eq!(moved, 18, "+0.54 s reached on the 9th poll");
        // A child exits and its time leaves the sum; growth counts from the new, lower total.
        assert_eq!(update_cpu(&mut slow, (2, 0), 0.2, 30), 18);
        assert_eq!(update_cpu(&mut slow, (2, 0), 0.75, 32), 32);
    }

    fn merge_one(
        files: WindowFiles,
        jobs: Vec<BgJob>,
        gone: &mut GoneTracker,
        now: i64,
    ) -> ClaudeWindow {
        let files: HashMap<String, WindowFiles> = [("ttys001".to_string(), files)].into();
        let shell_jobs: HashMap<u32, Vec<BgJob>> = [(1, jobs)].into();
        merge_windows(
            &[process(1, "ttys001", 0)],
            &HashMap::new(),
            &HashMap::new(),
            &[],
            &files,
            &HashMap::new(),
            &shell_jobs,
            gone,
            now,
        )
        .remove(0)
    }

    #[test]
    fn state_rules_for_background_jobs() {
        let mut gone = GoneTracker::default();
        let command = job(TAG_COMMAND, 40, HEALTH_OK);
        let image = job(TAG_IMAGE, 30, HEALTH_OK);
        let sub = job(TAG_SUBAGENT, 50, HEALTH_QUIET);

        // idle + plain jobs → 后台, subagent beats command, earliest since
        let w = merge_one(
            hook("空闲", 20),
            vec![command.clone(), sub.clone()],
            &mut gone,
            100,
        );
        assert_eq!(
            (w.state, w.external, w.since, w.bg_health),
            (
                STATE_EXTERNAL,
                Some(TAG_SUBAGENT),
                Some(40),
                Some(HEALTH_QUIET)
            )
        );
        // working + plain jobs → still working
        let w = merge_one(hook("干活", 20), vec![command.clone()], &mut gone, 100);
        assert_eq!(
            (w.state, w.external, w.bg_health),
            (STATE_WORKING, None, None)
        );
        // working + tagged job → 后台·出图
        let w = merge_one(
            hook("干活", 20),
            vec![command.clone(), image.clone()],
            &mut gone,
            100,
        );
        assert_eq!(
            (w.state, w.external, w.since, w.bg_health),
            (STATE_EXTERNAL, Some(TAG_IMAGE), Some(30), Some(HEALTH_OK))
        );
        // waiting on the user wins
        for waiting in ["等你", "等批准"] {
            let w = merge_one(hook(waiting, 20), vec![image.clone()], &mut gone, 100);
            assert_ne!(w.state, STATE_EXTERNAL);
            assert_eq!(w.bg_health, None);
        }
        // no jobs → hook state
        let w = merge_one(hook("空闲", 20), vec![], &mut gone, 100);
        assert_eq!((w.state, w.since), (STATE_IDLE, Some(20)));
    }

    #[test]
    fn codex_footer_count_is_background_without_invented_health_or_jobs() {
        let process = ClaudeProcess {
            agent: AGENT_CODEX,
            ..process(9, "ttys009", 100)
        };
        let mut files = HashMap::from([(
            "ttys009".into(),
            WindowFiles {
                state: Some(StateFile {
                    state: "空闲".into(),
                    time: 200,
                }),
                footer_background: 2,
                background_observed: true,
                ..Default::default()
            },
        )]);
        let mut gone = GoneTracker::default();
        let merge = |files: &HashMap<String, WindowFiles>, gone: &mut GoneTracker, now| {
            merge_windows(
                &[process.clone()],
                &HashMap::new(),
                &HashMap::new(),
                &[],
                files,
                &HashMap::new(),
                &HashMap::new(),
                gone,
                now,
            )
            .remove(0)
        };
        let window = merge(&files, &mut gone, 210);
        assert_eq!(
            (
                window.state,
                window.background,
                window.external,
                window.bg_health
            ),
            (STATE_EXTERNAL, 2, Some(TAG_COMMAND), None)
        );
        assert!(window.jobs.is_empty());
        files.get_mut("ttys009").unwrap().footer_background = 0;
        let finished = merge(&files, &mut gone, 211);
        assert_eq!((finished.state, finished.bg_health), (STATE_IDLE, None));
        let missing = merge(&files, &mut gone, 391);
        assert_eq!(
            (missing.state, missing.external, missing.bg_health),
            (STATE_EXTERNAL, Some(TAG_COMMAND), Some(HEALTH_GONE))
        );
        assert!(missing.jobs.is_empty());
        files.get_mut("ttys009").unwrap().state = Some(StateFile {
            state: "干活".into(),
            time: 600,
        });
        let working = merge(&files, &mut gone, 610);
        assert_eq!((working.state, working.background, working.bg_health), (STATE_WORKING, 0, None));
        files.get_mut("ttys009").unwrap().state = Some(StateFile {
            state: "空闲".into(),
            time: 620,
        });
        let answered = merge(&files, &mut gone, 621);
        assert_eq!((answered.state, answered.bg_health), (STATE_IDLE, None));
    }

    #[test]
    fn codex_blind_gap_preserves_background_evidence_and_restarts_gone_clock() {
        for shared_job in [false, true] {
            let process = ClaudeProcess {
                agent: AGENT_CODEX,
                ..process(9, "ttys009", 100)
            };
            let mut file = WindowFiles {
                state: Some(StateFile { state: "空闲".into(), time: 200 }),
                footer_background: if shared_job { 0 } else { 1 },
                background_observed: true,
                ..Default::default()
            };
            if shared_job {
                file.subagent_jobs.push(BgJob {
                    kind: TAG_COMMAND,
                    since: 205,
                    last_active: Some(209),
                    health: HEALTH_OK,
                });
            }
            let mut gone = GoneTracker::default();
            let merge = |file: &WindowFiles, gone: &mut GoneTracker, now| {
                let files = HashMap::from([("ttys009".into(), file.clone())]);
                merge_windows(
                    &[process.clone()], &HashMap::new(), &HashMap::new(), &[], &files,
                    &HashMap::new(), &HashMap::new(), gone, now,
                ).remove(0)
            };
            assert_eq!(merge(&file, &mut gone, 210).state, STATE_EXTERNAL);
            file.footer_background = 0;
            file.subagent_jobs.clear();
            file.background_observed = false; // direct screen loss or shared inventory failure
            for now in [211, 500, 800] {
                let blind = merge(&file, &mut gone, now);
                assert_eq!((blind.state, blind.bg_health), (STATE_IDLE, None));
            }
            file.background_observed = true; // complete footer and, if shared, complete inventory
            assert_eq!(merge(&file, &mut gone, 801).state, STATE_IDLE);
            assert_eq!(merge(&file, &mut gone, 980).state, STATE_IDLE);
            let missing = merge(&file, &mut gone, 981);
            assert_eq!(
                (missing.state, missing.external, missing.bg_health),
                (STATE_EXTERNAL, Some(TAG_COMMAND), Some(HEALTH_GONE))
            );
            assert!(missing.jobs.is_empty());
            file.state = Some(StateFile { state: "干活".into(), time: 990 });
            assert_eq!(merge(&file, &mut gone, 991).state, STATE_WORKING);
            file.state = Some(StateFile { state: "空闲".into(), time: 1_000 });
            assert_eq!(merge(&file, &mut gone, 1_001).state, STATE_IDLE);
        }
    }

    #[test]
    fn verified_main_event_during_blind_gap_clears_old_background() {
        let mut gone = GoneTracker::default();
        assert_eq!(gone.step("ttys009", 9, 100, Some(TAG_COMMAND), true, 200, 210), None);
        gone.suspend("ttys009", 9, 100);
        // The hook or root snapshot changed at 600 while the footer was unreadable.
        assert_eq!(gone.step("ttys009", 9, 100, None, true, 600, 801), None);
        assert_eq!(gone.step("ttys009", 9, 100, None, true, 600, 1_100), None);
    }

    #[test]
    fn codex_footer_unknown_keeps_verified_direct_hook_but_not_shared_state() {
        let reading = |state: &str| crate::codex_terminal::ScreenReading {
            state: StateFile {
                state: state.into(),
                time: 300,
            },
            background: 0,
            background_observed: !matches!(state, "未识别" | "等批准"),
            session_id: None,
        };
        for hook in ["干活", "空闲", "等你", "等批准"] {
            let mut direct = WindowFiles {
                state: Some(StateFile {
                    state: hook.into(),
                    time: 200,
                }),
                ..Default::default()
            };
            merge_codex_footer(&mut direct, reading("未识别"));
            assert_eq!(direct.state.as_ref().unwrap().state, hook);
            merge_codex_footer(&mut direct, reading("干活"));
            assert_eq!(
                direct.state.as_ref().unwrap().state,
                "干活",
                "readable footer wins"
            );
        }
        let mut shared = WindowFiles::default();
        merge_codex_footer(&mut shared, reading("未识别"));
        assert_eq!(shared.state.as_ref().unwrap().state, "未识别");
    }

    #[test]
    fn gone_appears_after_180s_and_clears_when_the_window_is_woken() {
        let mut gone = GoneTracker::default();
        let image = job(TAG_IMAGE, 900, HEALTH_OK);
        // Poll at 1000 and 1002: the window waits on a 出图 job.
        for now in [1000, 1002] {
            let w = merge_one(hook("空闲", 800), vec![image.clone()], &mut gone, now);
            assert_eq!(w.state, STATE_EXTERNAL);
        }
        // Job vanishes; hook untouched.
        let w = merge_one(hook("空闲", 800), vec![], &mut gone, 1004);
        assert_eq!((w.state, w.bg_health), (STATE_IDLE, None));
        let w = merge_one(hook("空闲", 800), vec![], &mut gone, 1002 + 179);
        assert_eq!(w.state, STATE_IDLE, "not yet 180 s");
        let w = merge_one(hook("空闲", 800), vec![], &mut gone, 1002 + 180);
        assert_eq!(
            (w.state, w.bg_health, w.since, w.external, w.jobs.len()),
            (
                STATE_EXTERNAL,
                Some(HEALTH_GONE),
                Some(1002),
                Some(TAG_IMAGE),
                0
            )
        );
        // Still gone later.
        let w = merge_one(hook("空闲", 800), vec![], &mut gone, 5000);
        assert_eq!(w.bg_health, Some(HEALTH_GONE));
        // Window woken: hook time moves past T → cleared for good.
        let w = merge_one(hook("干活", 5001), vec![], &mut gone, 5002);
        assert_eq!((w.state, w.bg_health), (STATE_WORKING, None));
        let w = merge_one(hook("空闲", 5001), vec![], &mut gone, 9000);
        assert_eq!((w.state, w.bg_health), (STATE_IDLE, None));
    }

    #[test]
    fn a_woken_window_never_turns_gone() {
        let mut gone = GoneTracker::default();
        let image = job(TAG_IMAGE, 900, HEALTH_OK);
        merge_one(hook("空闲", 800), vec![image], &mut gone, 1000);
        // The job finished and the hook woke the window right after.
        let w = merge_one(hook("干活", 1001), vec![], &mut gone, 1002);
        assert_eq!(w.state, STATE_WORKING);
        let w = merge_one(hook("空闲", 1100), vec![], &mut gone, 1300);
        assert_eq!((w.state, w.bg_health), (STATE_IDLE, None));
        // A window that was merely working (tagged job) and finished is not gone either.
        let mut gone = GoneTracker::default();
        merge_one(
            hook("干活", 800),
            vec![job(TAG_CODEX, 900, HEALTH_OK)],
            &mut gone,
            1000,
        );
        let w = merge_one(hook("干活", 800), vec![], &mut gone, 1300);
        assert_eq!(w.state, STATE_WORKING);
    }

    #[test]
    fn state_file_parses_the_hook_format() {
        let file: StateFile =
            serde_json::from_str(r#"{"tty":"ttys007","状态":"干活","时间":1790675835,"会话":"x"}"#)
                .unwrap();
        assert_eq!(
            file,
            StateFile {
                state: "干活".into(),
                time: 1_790_675_835
            }
        );
    }

    #[test]
    fn tty_validation_guards_the_applescript() {
        assert!(valid_tty("ttys007"));
        assert!(!valid_tty("??"));
        assert!(!valid_tty("ttys0\" & do shell script \"x"));
        assert!(!valid_tty("tty"));
        assert!(focus_script("ttys007").contains("\"/dev/ttys007\""));
    }

    #[test]
    fn osascript_errors_classify() {
        assert_eq!(
            classify_osascript_error(
                "execution error: Not authorized to send Apple events to Terminal. (-1743)"
            ),
            "denied"
        );
        assert_eq!(classify_osascript_error("syntax error"), "failed");
    }

    /// Reads the real machine; run with `cargo test live_windows -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn live_windows() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let report = runtime.block_on(get_claude_windows()).unwrap();
        for window in &report.windows {
            println!("{window:?}");
        }
        println!("{:?}", report.machine);
    }

    /// Read-only ownership check; prints IDs and state metadata, never prompts or transcripts.
    #[test]
    #[ignore]
    fn live_direct_codex_evidence() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let output = run_bounded("/bin/ps", &["-axo", "pid=,ppid=,tty=,lstart=,comm=,args="])
                .await
                .unwrap();
            let processes = terminal_processes(&parse_procs(&output));
            let owners = crate::codex_owner::collect(&processes).await;
            let dir = dirs::home_dir().unwrap().join(".claude/窗口状态");
            for process in &processes {
                if let Some(owner) = owners.get(&process.pid) {
                    let files = read_window_files_owned(&dir, process, Some(owner), now_seconds());
                    println!(
                        "DIRECT pid={} tty={} session={} hook={:?} subagents={} prompt_known={}",
                        process.pid,
                        process.tty,
                        owner.id,
                        files.state.as_ref().map(|state| state.state.as_str()),
                        files.subagents,
                        files.last_prompt.is_some()
                    );
                }
            }
        });
    }

    #[test]
    fn job_shell_stays_a_job_when_a_listener_appears_later() {
        let mut known = HashMap::new();
        // First seen without a listener: a job.
        assert!(!sticky_service(&mut known, (10, 100), false));
        // Headless Chrome opens a debug port mid-run: still a job, so it never vanishes.
        assert!(!sticky_service(&mut known, (10, 100), true));
        // A shell that is a server from the start stays one after its listener blips off.
        assert!(sticky_service(&mut known, (20, 100), true));
        assert!(sticky_service(&mut known, (20, 100), false));
        // Same pid reused by a new shell (different start) is judged afresh.
        assert!(sticky_service(&mut known, (10, 200), true));
    }
}
