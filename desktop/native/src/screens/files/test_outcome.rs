use std::collections::HashMap;
use std::time::Duration;

use gpui_kit::*;

use crate::design::i18n::pick;
use crate::design::theme::Theme;

const MAX_EXCERPT_CHARS: usize = 160;
const FAILURE_MARKERS: [&str; 8] = ["panicked", "assert", "error", "FAIL", "failed", "(fail)", "✗", "×"];

#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    Running,
    Passed { elapsed: Duration },
    Failed { elapsed: Duration, excerpt: String },
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Tone {
    Idle,
    Running,
    Passed,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Look {
    pub icon: &'static str,
    pub tone: Tone,
}

impl Tone {
    pub fn color(self, theme: &Theme) -> Hsla {
        match self {
            Tone::Idle => theme.muted,
            Tone::Running => theme.info,
            Tone::Passed => theme.success,
            Tone::Failed => theme.error,
        }
    }
}

pub fn look_of(outcome: Option<&Outcome>) -> Look {
    match outcome {
        None => Look { icon: "Play", tone: Tone::Idle },
        Some(Outcome::Running) => Look { icon: "Play", tone: Tone::Running },
        Some(Outcome::Passed { .. }) => Look { icon: "Check", tone: Tone::Passed },
        Some(Outcome::Failed { .. }) => Look { icon: "X", tone: Tone::Failed },
    }
}

pub fn outcome_of_run(exit_code: i64, output: &str, elapsed: Duration) -> Outcome {
    if exit_code == 0 {
        Outcome::Passed { elapsed }
    } else {
        Outcome::Failed { elapsed, excerpt: failure_excerpt(output) }
    }
}

pub fn failure_excerpt(output: &str) -> String {
    let lines = || output.lines().map(str::trim).filter(|line| !line.is_empty());
    let line = lines().find(|line| FAILURE_MARKERS.iter().any(|marker| line.contains(marker))).or_else(|| lines().next()).unwrap_or_default();
    let mut excerpt: String = line.chars().take(MAX_EXCERPT_CHARS).collect();
    if excerpt.len() < line.len() {
        excerpt.push('…');
    }
    excerpt
}

pub fn format_elapsed(elapsed: Duration) -> String {
    if elapsed < Duration::from_secs(1) { format!("{} ms", elapsed.as_millis()) } else { format!("{:.1} s", elapsed.as_secs_f64()) }
}

pub fn tooltip_text(outcome: Option<&Outcome>, is_suite: bool, locale: &str) -> String {
    match outcome {
        None if is_suite => pick(locale, "Executar este bloco de testes", "Run this test block").into(),
        None => pick(locale, "Executar este teste", "Run this test").into(),
        Some(Outcome::Running) => pick(locale, "Executando…", "Running…").into(),
        Some(Outcome::Passed { elapsed }) => format!("{} {}", pick(locale, "Passou em", "Passed in"), format_elapsed(*elapsed)),
        Some(Outcome::Failed { elapsed, excerpt }) => {
            format!("{} {}: {excerpt}", pick(locale, "Falhou em", "Failed in"), format_elapsed(*elapsed))
        }
    }
}

#[derive(Default)]
pub struct TestRuns {
    outcomes: HashMap<(String, String), Outcome>,
}

impl Global for TestRuns {}

impl TestRuns {
    pub fn outcome(&self, path: &str, name: &str) -> Option<&Outcome> {
        self.outcomes.get(&(path.to_owned(), name.to_owned()))
    }

    pub fn record(cx: &mut App, path: &str, name: &str, outcome: Outcome) {
        cx.global_mut::<TestRuns>().outcomes.insert((path.to_owned(), name.to_owned()), outcome);
    }

    pub fn clear(cx: &mut App) {
        cx.global_mut::<TestRuns>().outcomes.clear();
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::{MAX_EXCERPT_CHARS, Look, Outcome, Tone, failure_excerpt, look_of, outcome_of_run, tooltip_text};

    #[test]
    fn each_outcome_has_its_own_icon_and_tone() {
        let ran = Duration::from_millis(40);
        let failed = Outcome::Failed { elapsed: ran, excerpt: String::new() };
        assert_eq!(look_of(None), Look { icon: "Play", tone: Tone::Idle });
        assert_eq!(look_of(Some(&Outcome::Running)).tone, Tone::Running);
        assert_eq!(look_of(Some(&Outcome::Passed { elapsed: ran })), Look { icon: "Check", tone: Tone::Passed });
        assert_eq!(look_of(Some(&failed)), Look { icon: "X", tone: Tone::Failed });
    }

    #[test]
    fn the_exit_code_decides_pass_or_fail() {
        let ran = Duration::from_secs(2);
        assert_eq!(outcome_of_run(0, "ok", ran), Outcome::Passed { elapsed: ran });
        let output = "running 1 test\ntest adds ... FAILED\nthread 'adds' panicked at src/a.rs:3\n";
        assert_eq!(outcome_of_run(101, output, ran), Outcome::Failed { elapsed: ran, excerpt: "test adds ... FAILED".into() });
    }

    #[test]
    fn the_excerpt_falls_back_to_the_first_line_and_is_cut() {
        assert_eq!(failure_excerpt("\n  boom\nnext"), "boom");
        assert_eq!(failure_excerpt(""), "");
        let long = failure_excerpt(&"x".repeat(500));
        assert_eq!(long.chars().count(), MAX_EXCERPT_CHARS + 1);
        assert!(long.ends_with('…'));
    }

    #[test]
    fn the_tooltip_shows_duration_and_the_start_of_the_failure() {
        let passed = Outcome::Passed { elapsed: Duration::from_millis(1500) };
        let failed = Outcome::Failed { elapsed: Duration::from_millis(12), excerpt: "expected 1".into() };
        assert_eq!(tooltip_text(Some(&passed), false, "en"), "Passed in 1.5 s");
        assert_eq!(tooltip_text(Some(&failed), false, "pt"), "Falhou em 12 ms: expected 1");
        assert_eq!(tooltip_text(None, true, "en"), "Run this test block");
        assert_eq!(tooltip_text(None, false, "pt"), "Executar este teste");
    }
}
