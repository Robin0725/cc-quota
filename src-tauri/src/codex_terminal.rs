//! Read-only, per-tty Codex TUI status. Shared app-server hooks have no terminal identity.
//! Only the current visible footer is evidence; never search terminal scrollback or a daemon's
//! ancestors. No activation, keystrokes, session RPCs, or user configuration changes.

use crate::claude_windows::{valid_tty, ClaudeProcess, StateFile, AGENT_CODEX};
use crate::machine::run_bounded;
use std::collections::HashMap;
use std::sync::Mutex;

const SCREEN_SCRIPT: &str = r#"if application "Terminal" is not running then return ""
tell application "Terminal"
  set resultText to ""
  repeat with w in windows
    repeat with t in tabs of w
      if busy of t then
        set screenText to (get «property pcnt» of (contents of t))
        set resultText to resultText & (tty of t) & (ASCII character 31) & screenText & (ASCII character 30)
      end if
    end repeat
  end repeat
  return resultText
end tell"#;

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ScreenState {
    pub state: &'static str,
    pub elapsed: Option<i64>,
    pub background: u32,
}

fn has_native_model(line: &str) -> bool {
    line.split(" · ")
        .take(2)
        .any(|part| part.starts_with("GPT-") || part.starts_with("gpt-"))
}

fn working_line(line: &str) -> bool {
    (line.starts_with("• ") || line.starts_with("◦ "))
        && line.contains("esc to interrupt)")
}

/// Approval replaces the composer and status line with a native, full-screen choice panel.
/// Require its complete terminal-end confirmation sequence; historical text followed by a
/// composer, a partial draw, or a quoted fragment is not a live approval.
fn approval_overlay(screen: &str) -> bool {
    let lines: Vec<&str> = screen.lines().map(str::trim).filter(|line| !line.is_empty()).collect();
    let Some(confirm) = lines.last() else {
        return false;
    };
    if *confirm != "Press enter to confirm or esc to cancel" || lines.len() < 8 {
        return false;
    }
    let choices = &lines[lines.len() - 4..lines.len() - 1];
    let selected = choices.iter().filter(|line| line.starts_with("› ")).count();
    if selected != 1 {
        return false;
    }
    let plain = choices
        .iter()
        .map(|line| line.strip_prefix("› ").unwrap_or(line))
        .collect::<Vec<_>>();
    if plain[0] != "1. Yes, proceed (y)"
        || !plain[1].starts_with("2. Yes, and don't ask again for commands that start with `")
        || !plain[1].ends_with("` (p)")
        || plain[2] != "3. No, and tell Codex what to do differently (esc)"
    {
        return false;
    }
    let before = &lines[..lines.len() - 4];
    let Some(heading) = before
        .iter()
        .rposition(|line| *line == "Would you like to run the following command?")
    else {
        return false;
    };
    let Some(running) = before[..heading].last().and_then(|line| {
        line.strip_prefix("• Running ")
            .or_else(|| line.strip_prefix("◦ Running "))
    }) else {
        return false;
    };
    let panel = &before[heading + 1..];
    if panel.len() < 3 || panel.len() > 16 || panel[0] != "Environment: local" {
        return false;
    }
    let Some(reason) = panel.iter().position(|line| line.starts_with("Reason: ")) else {
        return false;
    };
    let Some(command) = panel.iter().rposition(|line| line.starts_with("$ ")) else {
        return false;
    };
    reason > 0
        && command > reason
        && panel[reason].len() > "Reason: ".len()
        && panel[command].strip_prefix("$ ") == Some(running)
}

/// The current Codex TUI places one pending async question between the main turn status and
/// composer. Only this complete, observed three-line suffix is a decoration of that status.
fn strip_one_queued_question<'a, 'b>(status: &'a [&'b str]) -> &'a [&'b str] {
    let end = status
        .iter()
        .rposition(|line| !line.is_empty())
        .map_or(0, |i| i + 1);
    if end >= 3
        && status[end - 3] == "• Queued follow-up inputs"
        && status[end - 2] == "? 1 question"
        && status[end - 1] == "⇧← to answer"
    {
        &status[..end - 3]
    } else {
        status
    }
}

/// After a completed turn, Codex can append its own Recap and Next block above the composer.
/// Strip only a complete block directly following Worked for; arbitrary reply text stays put.
fn strip_completed_recap<'a, 'b>(status: &'a [&'b str], raw_status: &[&str]) -> &'a [&'b str] {
    let end = status
        .iter()
        .rposition(|line| !line.is_empty())
        .map_or(0, |i| i + 1);
    let Some(next) = status[..end]
        .iter()
        .rposition(|line| line.starts_with("Next: ")) else {
            return status;
        };
    // Native wrapping indents continuation lines. A separate unindented response after Next
    // must not be swallowed, and a clipped or unusually long block supplies no state evidence.
    if end < 3
        || status[next].len() == "Next: ".len()
        || end - next > 3
        || !status[next + 1..end].iter().enumerate().all(|(offset, line)| {
            raw_status[next + 1 + offset].starts_with("  ")
                && !line.is_empty()
                && !line.starts_with('›')
                && !line.starts_with("• ")
                && !line.starts_with("◦ ")
                && !line.starts_with("Worked for ")
                && !line.starts_with("↳ Recap: ")
                && !line.starts_with("Next: ")
        }) {
        return status;
    }
    let Some(recap) = status[..next]
        .iter()
        .rposition(|line| line.starts_with("↳ Recap: "))
    else {
        return status;
    };
    if status[recap].len() == "↳ Recap: ".len()
        || !status[recap + 1..next].iter().all(|line| {
            !line.is_empty()
                && !line.starts_with('›')
                && !line.starts_with("• ")
                && !line.starts_with("◦ ")
                && !line.starts_with("Worked for ")
                && !line.starts_with("Next: ")
        })
    {
        return status;
    }
    let before = &status[..recap];
    let Some(worked) = before.iter().rposition(|line| line.starts_with("Worked for ")) else {
        return status;
    };
    if !before[worked + 1..].iter().all(|line| line.is_empty()) {
        return status;
    }
    before
}

/// Codex's footer owns the interrupt hint. Quoted output farther up the screen is not status.
/// A missing/truncated footer, /help overlay, or an unknown layout supplies no evidence.
pub(crate) fn screen_state(screen: &str) -> Option<ScreenState> {
    if approval_overlay(screen) {
        return Some(ScreenState {
            state: "等批准",
            elapsed: None,
            background: 0,
        });
    }
    let raw_lines: Vec<&str> = screen.lines().collect();
    let lines: Vec<&str> = raw_lines.iter().map(|line| line.trim()).collect();
    let prompt = lines.iter().rposition(|line| line.starts_with('›'))?;
    let footer = &lines[prompt + 1..];
    // The shortcut hint can be absent while a warning count remains visible. The composer
    // and model footer are stable anchors for the current TUI.
    let Some(model) = footer
        .iter()
        .position(|line| has_native_model(line) && line.contains(" · "))
    else {
        return None;
    };
    if !footer[..model].iter().all(|line| line.is_empty())
        || !footer[model + 1..]
        .iter()
        .all(|line| line.is_empty() || line.starts_with('←') || line.starts_with('⚠'))
    {
        return None;
    }
    // Only the footer's short status area immediately above the input can be active.
    let start = prompt.saturating_sub(12);
    let status = strip_one_queued_question(&lines[start..prompt]);
    let status = strip_completed_recap(status, &raw_lines[start..start + status.len()]);
    // The tip is a footer decoration and may wrap onto several plain lines.
    // Ignore its whole suffix, while keeping the status immediately before it.
    let tip = status
        .iter()
        .rposition(|line| line.starts_with("└ Tip:"))
        .filter(|&tip| {
            !status[tip + 1..].iter().any(|line| {
                line.starts_with("Worked for ")
                    || working_line(line)
            })
        });
    let status = match tip {
        Some(tip) => &status[..tip],
        None => status,
    };
    let background = footer_background_count(status);
    let current = status.iter().rev().find(|line| {
        !line.is_empty()
            && !(line.as_bytes().first().is_some_and(u8::is_ascii_digit)
                && line.contains("background terminal")
                && line.contains("/ps to view"))
    });
    if let Some(line) = current.filter(|line| working_line(line))
    {
        let elapsed = line
            .split_once(" (")
            .and_then(|(_, rest)| rest.split_once(" • "))
            .and_then(|(clock, _)| elapsed_seconds(clock));
        return Some(ScreenState {
            state: "干活",
            elapsed,
            background,
        });
    }
    if !current.is_some_and(|line| line.starts_with("Worked for ")) {
        return None;
    }
    // Waiting for an approval has a different UI, hence no match here. Finished responses
    // have the ordinary input footer. Keep an explicit final request visible as “等你”.
    let previous_prompt = lines[..prompt]
        .iter()
        .rposition(|line| line.starts_with('›'));
    let response = &lines[previous_prompt.map_or(0, |i| i + 1)..prompt];
    let worked = response
        .iter()
        .rposition(|line| line.starts_with("Worked for "))?;
    // A bell quoted earlier in this turn is not a pending request. It must be
    // the final substantive response line, directly before the worked marker.
    let bell = response[..worked]
        .iter()
        .rev()
        .find(|line| !line.is_empty())
        .is_some_and(|line| line.starts_with("🔔") || line.starts_with("• 🔔"));
    Some(ScreenState {
        state: if bell { "等你" } else { "空闲" },
        elapsed: None,
        background,
    })
}

fn footer_background_count(status: &[&str]) -> u32 {
    let Some(main) = status.iter().rposition(|line| {
        line.starts_with("Worked for ") || working_line(line)
    }) else {
        return 0;
    };
    status[main..]
        .iter()
        .filter_map(|line| {
            let prefix = line.split("background terminal").next()?;
            let number = prefix.split_whitespace().last()?.parse::<u32>().ok()?;
            (line.contains("/ps to view") || line.contains("background terminal running"))
                .then_some(number)
        })
        .last()
        .unwrap_or(0)
}

fn elapsed_seconds(clock: &str) -> Option<i64> {
    let mut seconds = 0i64;
    let mut any = false;
    for part in clock.split_whitespace() {
        let multiplier = match part.as_bytes().last()? {
            b'h' => 3600,
            b'm' => 60,
            b's' => 1,
            _ => return None,
        };
        let n: i64 = part[..part.len() - 1].parse().ok()?;
        if n < 0 {
            return None;
        }
        seconds = seconds.checked_add(n.checked_mul(multiplier)?)?;
        any = true;
    }
    any.then_some(seconds)
}

pub(crate) fn parse_screens(output: &str) -> HashMap<String, ScreenState> {
    let mut screens: HashMap<String, Vec<&str>> = HashMap::new();
    for record in output.split('\u{1e}') {
        let Some((tty, screen)) = record.split_once('\u{1f}') else {
            continue;
        };
        let tty = tty.trim().strip_prefix("/dev/").unwrap_or(tty.trim());
        if valid_tty(tty) {
            screens.entry(tty.into()).or_default().push(screen);
        }
    }
    screens
        .into_iter()
        .filter_map(|(tty, screens)| {
            // Terminal can retain/reuse a tty on ended tabs. Duplicates are ambiguous.
            (screens.len() == 1)
                .then(|| screen_state(screens[0]))
                .flatten()
                .map(|state| (tty, state))
        })
        .collect()
}

/// Read only the native status line attached to the last visible composer. An ID in the
/// transcript, a modal overlay, a clipped UUID, or a reused tty is not ownership evidence.
fn footer_session_id(screen: &str) -> Option<String> {
    let lines: Vec<&str> = screen.lines().map(str::trim).collect();
    let composer = lines.iter().rposition(|line| line.starts_with('›'))?;
    let footer = &lines[composer + 1..];
    let models: Vec<usize> = footer
        .iter()
        .enumerate()
        .filter_map(|(i, line)| {
            (has_native_model(line) && line.contains(" · "))
                .then_some(i)
        })
        .collect();
    let [model] = models.as_slice() else {
        return None;
    };
    if !footer[..*model].iter().all(|line| line.is_empty())
        || !footer[model + 1..].iter().all(|line| {
        line.is_empty() || line.starts_with('←') || line.starts_with('⚠')
    }) {
        return None;
    }
    let ids: Vec<&str> = footer[*model]
        .split(" · ")
        .filter_map(|part| part.split_whitespace().next())
        .filter(|part| full_uuid(part))
        .collect();
    let [id] = ids.as_slice() else {
        return None;
    };
    Some((*id).to_ascii_lowercase())
}

fn full_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                *b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

fn parse_session_ids(output: &str) -> HashMap<String, String> {
    let mut records: HashMap<String, Vec<Option<String>>> = HashMap::new();
    for record in output.split('\u{1e}') {
        let Some((tty, screen)) = record.split_once('\u{1f}') else {
            continue;
        };
        let tty = tty.trim().strip_prefix("/dev/").unwrap_or(tty.trim());
        if valid_tty(tty) {
            records
                .entry(tty.into())
                .or_default()
                .push(footer_session_id(screen));
        }
    }
    let mut ids: HashMap<String, String> = records
        .into_iter()
        .filter_map(|(tty, values)| {
            let [Some(id)] = values.as_slice() else {
                return None;
            };
            Some((tty, id.clone()))
        })
        .collect();
    let mut counts: HashMap<String, usize> = HashMap::new();
    for id in ids.values() {
        *counts.entry(id.clone()).or_default() += 1;
    }
    ids.retain(|_, id| counts.get(id) == Some(&1));
    ids
}

#[derive(Default)]
pub(crate) struct ScreenTracker {
    entries: HashMap<(u32, i64), StateFile>,
}

pub(crate) struct ScreenReading {
    pub state: StateFile,
    pub background: u32,
    /// A complete ordinary footer can prove zero background terminals; a missing footer or
    /// approval panel cannot.
    pub background_observed: bool,
    /// Current thread printed by this TUI after its live composer, if visible in full.
    pub session_id: Option<String>,
}

impl ScreenTracker {
    pub fn apply(
        &mut self,
        processes: &[ClaudeProcess],
        screens: &HashMap<String, ScreenState>,
        now: i64,
    ) -> HashMap<String, ScreenReading> {
        self.entries.retain(|&(pid, started), _| {
            processes
                .iter()
                .any(|p| p.agent == AGENT_CODEX && p.pid == pid && p.started == started)
        });
        processes
            .iter()
            .filter(|p| p.agent == AGENT_CODEX)
            .filter_map(|p| {
                let unknown = ScreenState {
                    state: "未识别",
                    elapsed: None,
                    background: 0,
                };
                let screen = screens.get(&p.tty).unwrap_or(&unknown);
                let entry = self
                    .entries
                    .entry((p.pid, p.started))
                    .or_insert_with(|| StateFile {
                        state: screen.state.into(),
                        time: screen
                            .elapsed
                            .map_or(now, |n| now.saturating_sub(n))
                            .max(p.started),
                    });
                if entry.state != screen.state {
                    let unobserved_transition = screen.state == "未识别"
                        || (entry.state == "未识别" && screen.state == "空闲");
                    entry.state = screen.state.into();
                    if !unobserved_transition {
                        entry.time = screen
                            .elapsed
                            .map_or(now, |n| now.saturating_sub(n))
                            .max(p.started);
                    }
                } else if let Some(elapsed) = screen.elapsed {
                    // A new turn can start between polls, without an observed idle sample.
                    let candidate = now.saturating_sub(elapsed).max(p.started);
                    if (entry.time - candidate).abs() > 2 {
                        entry.time = candidate;
                    }
                }
                Some((
                    p.tty.clone(),
                    ScreenReading {
                        state: entry.clone(),
                        background: screen.background,
                        background_observed: !matches!(screen.state, "未识别" | "等批准"),
                        session_id: None,
                    },
                ))
            })
            .collect()
    }
}

static TRACKER: Mutex<Option<ScreenTracker>> = Mutex::new(None);

pub(crate) async fn collect(
    processes: &[ClaudeProcess],
    now: i64,
) -> HashMap<String, ScreenReading> {
    if !processes.iter().any(|p| p.agent == AGENT_CODEX) {
        return HashMap::new();
    }
    let output = run_bounded("/usr/bin/osascript", &["-e", SCREEN_SCRIPT])
        .await
        .unwrap_or_default();
    let screens = parse_screens(&output);
    let session_ids = parse_session_ids(&output);
    TRACKER
        .lock()
        .ok()
        .map(|mut tracker| {
            let mut readings = tracker
                .get_or_insert_with(ScreenTracker::default)
                .apply(processes, &screens, now);
            for (tty, id) in session_ids {
                if let Some(reading) = readings.get_mut(&tty) {
                    reading.session_id = Some(id);
                }
            }
            readings
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screen(body: &str) -> String {
        format!("{body}\n\n› Ask Codex to do anything\n\n GPT-6.1-Sol high · ~/Documents/工具间 · Main [default]\n ← for agents · ? for shortcuts\n")
    }
    fn process(pid: u32, tty: &str, started: i64) -> ClaudeProcess {
        ClaudeProcess {
            pid,
            tty: tty.into(),
            started,
            args: "codex".into(),
            agent: AGENT_CODEX,
        }
    }

    /// Parser metadata only; never prints terminal text, prompts or conversation contents.
    #[test]
    #[ignore]
    fn live_footer_metadata() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let output = runtime
            .block_on(run_bounded("/usr/bin/osascript", &["-e", SCREEN_SCRIPT]))
            .unwrap_or_default();
        for record in output.split('\u{1e}') {
            let Some((tty, text)) = record.split_once('\u{1f}') else {
                continue;
            };
            let lines: Vec<_> = text.lines().map(str::trim).collect();
            let Some(prompt) = lines.iter().rposition(|line| line.starts_with('›')) else {
                continue;
            };
            let statuses: Vec<_> = lines[..prompt]
                .iter()
                .rev()
                .take(12)
                .map(|line| {
                    (
                        line.is_empty(),
                        line.starts_with("• "),
                        line.contains("Working"),
                        line.contains("esc to interrupt"),
                        line.starts_with("Worked for "),
                        line.starts_with("└ Tip:"),
                        line.contains("background terminal"),
                        line.chars().next().map(|c| c as u32),
                    )
                })
                .collect();
            println!(
                "FOOTER_META {tty} {statuses:?} parsed={:?}",
                screen_state(text)
            );
        }
    }

    #[test]
    fn current_busy_footer_and_finished_response() {
        assert_eq!(screen_state(&screen("• Working (10m 53s • esc to interrupt) · 1 background terminal running\n └ Tip: use /hooks")), Some(ScreenState { state: "干活", elapsed: Some(653), background: 1 }));
        assert_eq!(screen_state(&screen("• Working (10m 53s • esc to interrupt)\n └ Tip: Keep your prompt short\n and include the relevant files\n when asking for changes")), Some(ScreenState { state: "干活", elapsed: Some(653), background: 0 }));
        assert_eq!(
            screen_state(&screen(
                "└ Tip: an old quoted tip\n› 继续\n• Working (5s • esc to interrupt)"
            )),
            Some(ScreenState {
                state: "干活",
                elapsed: Some(5),
                background: 0
            })
        );
        assert_eq!(screen_state(&screen("• 完成。\n\n Worked for 7m 12s • 3:23 AM\n\n 2 background terminals running · /ps to view")), Some(ScreenState { state: "空闲", elapsed: None, background: 2 }));
        assert_eq!(screen_state(&screen("• 完成。\n Worked for 7m 12s • 3:23 AM\n └ Tip: use /hooks\n and see available commands")), Some(ScreenState { state: "空闲", elapsed: None, background: 0 }));
        assert_eq!(screen_state(&screen("• Working (5s • esc to interrupt)\n 1 background terminal running · /ps to view · /stop to close")).unwrap().state, "干活");
        assert_eq!(elapsed_seconds("1h 2m 3s"), Some(3723));
        assert_eq!(elapsed_seconds("-1s"), None);
    }

    #[test]
    fn native_hollow_working_bullet_keeps_busy_and_background_count() {
        let text = screen("◦ Working (2m 7s • esc to interrupt) · 1 background terminal running · /ps to view\n└ Tip: try /statusline");
        assert_eq!(
            screen_state(&text),
            Some(ScreenState { state: "干活", elapsed: Some(127), background: 1 })
        );
        assert!(screen_state("◦ Working (2m 7s • esc to interrupt)").is_none());
    }

    #[test]
    fn complete_native_queued_question_keeps_the_main_turn_working() {
        // tty007, 11-12: the async question is a footer pane below an ongoing turn.
        let body = "• Running /usr/bin/python3 /private/tmp/codex-full-alignment/probe_current_status.py\n\n• Working (41m 24s • esc to interrupt) · 1 background terminal running · /ps to view\n\n• Queued follow-up inputs\n? 1 question\n⇧← to answer";
        assert_eq!(
            screen_state(&screen(body)),
            Some(ScreenState { state: "干活", elapsed: Some(2484), background: 1 })
        );
        assert!(screen_state(&screen(&body.replace("? 1 question", "? 2 questions"))).is_none());
        assert!(screen_state(&screen(&body.replace("⇧← to answer", "⇧← to answer later"))).is_none());
        assert!(screen_state(&screen(&body.replace("• Queued follow-up inputs\n", ""))).is_none());
        assert!(screen_state(&screen(&(body.to_owned() + "\nUnexpected panel text"))).is_none());
    }

    #[test]
    fn complete_native_recap_next_block_keeps_finished_turn_idle() {
        // tty000, 11-12: text is shortened, preserving the observed wrap and footer structure.
        let body = "• 角色资料已核验，当前数值校准继续。\n\nWorked for 1m 26s • 6:13 AM\n\n↳ Recap: 当前重点是数值校准与测试收红。两项旧红仍待处理，独立复核尚未完成；原暂停项\n保持不动。\nNext: 继续处理旧红与数值校准，再交测试线独立复核。";
        assert_eq!(
            screen_state(&screen(body)),
            Some(ScreenState { state: "空闲", elapsed: None, background: 0 })
        );
        let waiting = body.replace("• 角色资料已核验，当前数值校准继续。", "🔔 要你：验收资料");
        assert_eq!(screen_state(&screen(&waiting)).unwrap().state, "等你");
        assert!(screen_state(&screen(&body.replace("Next: 继续处理旧红与数值校准，再交测试线独立复核。", ""))).is_none());
        assert!(screen_state(&screen(&body.replace("Next: 继续处理旧红与数值校准，再交测试线独立复核。", "Next: "))).is_none());
        assert!(screen_state(&screen(&body.replace("保持不动。", "› 新指令\n保持不动。"))).is_none());
        assert!(screen_state(&screen(&(body.to_owned() + "\n另一段正文"))).is_none());
        assert!(screen_state(&screen(&body.replace("保持不动。", "• 另一条状态\n保持不动。"))).is_none());
    }

    #[test]
    fn native_next_wrap_after_recap_keeps_current_finished_state() {
        // tty000, 11-12: the native Next decoration wraps one indented line before composer.
        let body = "• 已处理完当前回合。\n\nWorked for 2m 7s • 11:49 AM\n\n↳ Recap: 当前事项已汇总，后续事项仍需处理。\n延续这一段摘要。\nNext: 按现有顺序推进后续事项，完成后再交独立复核。\n  先核对上一轮结果。";
        assert_eq!(screen_state(&screen(body)).unwrap().state, "空闲");
        assert!(screen_state(&screen(&body.replace("  先核对", "先核对"))).is_none());
        assert!(screen_state(&screen(&body.replace("  先核对", "\n  先核对"))).is_none());
        assert!(screen_state(&screen(&body.replace("  先核对", "  • Working (5s • esc to interrupt)\n  先核对"))).is_none());
        assert!(screen_state(&screen(&body.replace("  先核对", "  › 新指令\n  先核对"))).is_none());
        assert!(screen_state(&screen(&body.replace("Next: 按现有顺序推进后续事项，完成后再交独立复核。", ""))).is_none());
        assert!(screen_state(&screen(&body.replace("Next: 按现有顺序推进后续事项，完成后再交独立复核。", "Next: "))).is_none());
    }

    #[test]
    fn complete_native_approval_panel_is_current_tty_only() {
        let panel = "• Running /usr/bin/true\n\n  Would you like to run the following command?\n\n  Environment: local\n  Reason: 请确认这条无副作用的命令\n\n  $ /usr/bin/true\n\n› 1. Yes, proceed (y)\n  2. Yes, and don't ask again for commands that start with `/usr/bin/true` (p)\n  3. No, and tell Codex what to do differently (esc)\n\nPress enter to confirm or esc to cancel\n";
        assert_eq!(
            screen_state(panel),
            Some(ScreenState { state: "等批准", elapsed: None, background: 0 })
        );
        assert!(footer_session_id(panel).is_none());
        let capture = format!("/dev/ttys009\x1f{panel}\x1e");
        assert!(parse_session_ids(&capture).is_empty());
        let mut tracker = ScreenTracker::default();
        let readings = tracker.apply(&[process(9, "ttys009", 100)], &parse_screens(&capture), 200);
        assert_eq!(readings["ttys009"].state.state, "等批准");
        assert!(!readings["ttys009"].background_observed);
        assert!(readings["ttys009"].session_id.is_none());
        assert!(screen_state(&panel.replace("  2. Yes,", "› 2. Yes,")).is_none());
        assert!(screen_state(&panel.replace("3. No, and tell Codex what to do differently (esc)", "3. No")).is_none());
        assert!(screen_state(&panel.replace("Press enter to confirm or esc to cancel", "Press enter to confirm")).is_none());
        assert!(screen_state(&(panel.to_owned() + "\n› Ask Codex to do anything\nGPT-6 high · /tmp/project")).is_none());
        assert!(screen_state(&(panel.to_owned() + "\n• Quoted history after the panel")).is_none());
        let second_selected = panel.replace("› 1. Yes,", "  1. Yes,").replace("  2. Yes,", "› 2. Yes,");
        assert_eq!(screen_state(&second_selected).unwrap().state, "等批准");
    }

    #[test]
    fn warning_only_footer_still_recognizes_current_busy_and_idle() {
        let warning = |body: &str| {
            screen(body).replace(
                "← for agents · ? for shortcuts",
                "⚠ 3 warnings · f2 to view",
            )
        };
        assert_eq!(
            screen_state(&warning("• Working (7s • esc to interrupt)")),
            Some(ScreenState {
                state: "干活",
                elapsed: Some(7),
                background: 0
            })
        );
        assert_eq!(
            screen_state(&warning("• 已完成。\nWorked for 1m 19s • 5:42 AM")),
            Some(ScreenState {
                state: "空闲",
                elapsed: None,
                background: 0
            })
        );
        // Shared tty000 supplied this model/footer/status shape in 13 captured samples.
        // Response text is omitted from the regression fixture.
        let captured = "• 已完成。\nWorked for 1m 19s • 5:42 AM\n\n› Ask Codex to do anything\n\nGPT-6.1-Sol high · ~/Documents/cocos-slice-test · 执行永夜挽歌总指挥单 · Main [default]\n⚠ 3 warnings · f2 to view\n";
        assert_eq!(screen_state(captured).unwrap().state, "空闲");
        assert!(screen_state(&warning(
            "Worked for 1m 19s • 5:42 AM\nWould you like to run this command?\n1. Yes\n2. No"
        ))
        .is_none());
    }

    #[test]
    fn current_native_footer_binds_full_uuid_independent_of_busy_idle() {
        let first = "01a1cc9c-b9fe-79a1-99f4-f3d45998f700";
        let second = "01a1cc9d-b9fe-79a1-99f4-f3d45998f701";
        let native = |id: &str, body: &str| format!(
            "{body}\n\n› Ask Codex to do anything\n\nGPT-6-Luna high · /private/tmp/codex-full-alignment · {id}    Pursuing goal (7m)\n⚠ 4 warnings · f2 to view\n"
        );
        let busy = native(first, "• Working (5s • esc to interrupt)");
        let idle = native(first, "Worked for 5s • 5:56 AM");
        let no_state = native(first, "• A footer capture during a state transition");
        assert_eq!(footer_session_id(&busy).as_deref(), Some(first));
        assert_eq!(footer_session_id(&idle).as_deref(), Some(first));
        assert_eq!(footer_session_id(&no_state).as_deref(), Some(first));
        assert!(screen_state(&no_state).is_none());
        let id_first = format!("Worked for 5s • 5:56 AM\n\n› Ask Codex to do anything\n\n{first} · GPT-6-Luna high · /tmp/project\n⚠ 4 warnings · f2 to view");
        assert_eq!(footer_session_id(&id_first).as_deref(), Some(first));
        assert_eq!(screen_state(&id_first).unwrap().state, "空闲");
        let prior = format!("/dev/ttys002\x1f{busy}\x1e");
        let resumed = format!("/dev/ttys002\x1f{}\x1e", native(second, "Worked for 1s • 5:57 AM"));
        assert_eq!(parse_session_ids(&prior)["ttys002"], first);
        assert_eq!(parse_session_ids(&resumed)["ttys002"], second);
    }

    #[test]
    fn missing_clipped_quoted_or_ambiguous_footer_uuid_has_no_binding() {
        let id = "01a1cc9c-b9fe-79a1-99f4-f3d45998f700";
        let valid = format!("Worked for 5s • 5:56 AM\n\n› Ask Codex to do anything\nGPT-6-Luna high · /tmp/project · {id}\n← for agents");
        assert_eq!(footer_session_id(&valid).as_deref(), Some(id));
        assert!(footer_session_id(&valid.replace(id, &id[..35])).is_none());
        assert!(footer_session_id(&format!("GPT-6-Luna high · /tmp/project · {id}\n› Ask Codex to do anything")).is_none());
        assert!(footer_session_id(&(valid.clone() + "\nWould you like to run this command?\n1. Yes")).is_none());
        let same_id = format!("/dev/ttys001\x1f{valid}\x1e/dev/ttys002\x1f{valid}\x1e");
        assert!(parse_session_ids(&same_id).is_empty());
        let same_tty = format!("/dev/ttys001\x1f{valid}\x1e/dev/ttys001\x1f{valid}\x1e");
        assert!(parse_session_ids(&same_tty).is_empty());
    }

    #[test]
    fn quoted_historical_footer_does_not_make_idle_window_busy() {
        let text = screen("› 上次为什么卡住\n• Working (2m 15s • esc to interrupt)\n old line\n old line\n old line\n old line\n old line\n• 已查完。\n Worked for 3m • 3:23 AM");
        assert_eq!(screen_state(&text).unwrap().state, "空闲");
        assert!(screen_state("• Working (2m • esc to interrupt)").is_none());
        assert!(screen_state("› /help\n GPT-6 high · ~/project").is_none());
        assert!(screen_state(&screen(
            "Worked for 1m • 3:23 AM\nWould you like to run this command?\n 1. Yes\n 2. No"
        ))
        .is_none());
        assert!(screen_state(&screen(
            "Would you like to run this command?\n  1. Yes\n  2. No"
        ))
        .is_none());
        assert!(screen_state(&screen(
            "• Working (2m • esc to interrupt)\n• New assistant output"
        ))
        .is_none());
    }

    #[test]
    fn final_request_and_next_user_turn() {
        assert_eq!(
            screen_state(&screen(
                "› 开工\n• 请验收\n 🔔 要你：验收\n Worked for 1m • 3:23 AM"
            ))
            .unwrap()
            .state,
            "等你"
        );
        assert_eq!(
            screen_state(&screen(
                "🔔 要你：验收\n› 好了\n• 已接回。\n Worked for 1m • 3:23 AM"
            ))
            .unwrap()
            .state,
            "空闲"
        );
        assert_eq!(
            screen_state(&screen(
                "› 开工\n• 请验收\n• 🔔 要你：验收\n Worked for 1m • 3:23 AM"
            ))
            .unwrap()
            .state,
            "等你"
        );
        assert_eq!(
            screen_state(&screen(
                "› 开工\n🔔 要你：验收\n• 这只是上一段输出的引用。\n Worked for 1m • 3:23 AM"
            ))
            .unwrap()
            .state,
            "空闲"
        );
        assert_eq!(screen_state(&screen("› 开工\n• Working (2m • esc to interrupt)\n• 我已检查历史记录。\n Worked for 1m • 3:23 AM")).unwrap().state, "空闲");
        assert!(screen_state("› 开工\n• 🔔 要你：验收\n Worked for 1m • 3:23 AM").is_none());
    }

    #[test]
    fn shared_daemon_two_ttys_are_independent_and_duplicates_rejected() {
        let working = screen("• Working (5s • esc to interrupt)");
        let idle = screen("• 已完成。\n Worked for 5s • 3:23 AM");
        let output = format!("/dev/ttys001\x1f{working}\x1e/dev/ttys002\x1f{idle}\x1e");
        let parsed = parse_screens(&output);
        assert_eq!(parsed["ttys001"].state, "干活");
        assert_eq!(parsed["ttys002"].state, "空闲");
        assert!(
            parse_screens(&(output.clone() + &format!("/dev/ttys001\x1f{idle}\x1e")))
                .get("ttys001")
                .is_none()
        );
        let mut tracker = ScreenTracker::default();
        let processes = vec![process(10, "ttys001", 100), process(20, "ttys002", 100)];
        let files = tracker.apply(&processes, &parsed, 200);
        assert_eq!(files["ttys001"].state.time, 195);
        assert_eq!(
            tracker.apply(&processes, &parsed, 202)["ttys002"]
                .state
                .time,
            200
        );
        let replacement = vec![process(30, "ttys002", 210)];
        assert_eq!(
            tracker.apply(&replacement, &parsed, 220)["ttys002"]
                .state
                .time,
            220
        );
        assert_eq!(tracker.entries.len(), 1);
        let missing = tracker.apply(&replacement, &HashMap::new(), 230);
        assert_eq!(missing["ttys002"].state.state, "未识别");
        assert!(!missing["ttys002"].background_observed);
        let restored = tracker.apply(&replacement, &parsed, 240);
        assert_eq!(restored["ttys002"].state.state, "空闲");
        assert_eq!(restored["ttys002"].state.time, 220);
    }
}
