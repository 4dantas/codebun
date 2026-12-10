use std::path::Path;
use std::time::Duration;

use gpui_kit::*;
use serde::{Deserialize, Serialize};

use super::recent::Recent;
use super::{Files, model};

pub const SAME_PLACE_LINE_DISTANCE: u32 = 10;
const MAX_HISTORY_ENTRIES: usize = 100;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Location {
    pub path: String,
    pub line: u32,
    pub column: u32,
}

impl Location {
    pub fn is_near(&self, other: &Location) -> bool {
        self.path == other.path && self.line.abs_diff(other.line) <= SAME_PLACE_LINE_DISTANCE
    }
}

#[derive(Default)]
pub struct History {
    entries: Vec<Location>,
    index: usize,
}

impl History {
    pub fn record(&mut self, at: Location) {
        match self.entries.get_mut(self.index) {
            Some(current) if current.is_near(&at) => *current = at,
            Some(_) => {
                self.entries.truncate(self.index + 1);
                self.entries.push(at);
                if self.entries.len() > MAX_HISTORY_ENTRIES {
                    self.entries.remove(0);
                }
                self.index = self.entries.len() - 1;
            }
            None => {
                self.entries.push(at);
                self.index = 0;
            }
        }
    }

    pub fn step(&mut self, by: isize, exists: impl Fn(&str) -> bool) -> Option<Location> {
        loop {
            let next = self.index.checked_add_signed(by).filter(|next| *next < self.entries.len())?;
            if exists(&self.entries[next].path) && !self.entries[next].is_near(&self.entries[self.index]) {
                self.index = next;
                return Some(self.entries[next].clone());
            }
            self.entries.remove(next);
            if next < self.index {
                self.index -= 1;
            }
        }
    }

    pub fn renamed(&mut self, from: &str, to: &str) {
        for location in &mut self.entries {
            location.path = model::path_after_move(&location.path, from, to);
        }
    }
}

#[derive(Default)]
pub struct Navigation {
    pub history: History,
    pub recent: Recent,
}

impl Files {
    pub(super) fn current_location(&self, cx: &App) -> Option<Location> {
        let path = self.panes.active_tab()?;
        let (line, column) = self.tabs.get(path)?.read(cx).cursor_location(cx)?;
        Some(Location { path: path.to_owned(), line, column })
    }

    pub(super) fn record_cursor(&mut self, edited: bool, cx: &mut Context<Self>) {
        let has_new_recent_file = self.panes.active_tab().is_some_and(|path| self.navigation.recent.record_file(path));
        let has_new_edit_location = self.current_location(cx).is_some_and(|location| {
            self.navigation.history.record(location.clone());
            self.navigation.recent.record_place(location, edited)
        });
        if has_new_recent_file || has_new_edit_location {
            self.save_recent();
        }
    }

    pub(super) fn exists(&self, path: &str) -> bool {
        self.tabs.contains_key(path) || Path::new(path).exists()
    }

    pub(super) fn travel_history(&mut self, by: isize, window: &mut Window, cx: &mut Context<Self>) {
        let mut history = std::mem::take(&mut self.navigation.history);
        let destination = history.step(by, |path| self.exists(path));
        self.navigation.history = history;
        if let Some(location) = destination {
            self.jump(location.path, Some((location.line, location.column)), window, cx);
        }
    }

    pub(super) fn jump(&mut self, path: String, at: Option<(u32, u32)>, window: &mut Window, cx: &mut Context<Self>) {
        let Some((line, column)) = at else { return self.open(vec![path], false, window, cx) };
        let mark_jump_pending = |this: &Self, cx: &mut Context<Self>| {
            if let Some(tab) = this.tabs.get(&path) {
                tab.update(cx, |tab, _| tab.is_jump_pending = true);
            }
        };
        mark_jump_pending(self, cx);
        self.open(vec![path.clone()], false, window, cx);
        mark_jump_pending(self, cx);
        let Some(tab) = self.tabs.get(&path).cloned() else { return };
        cx.spawn_in(window, async move |this, cx| {
            for _ in 0..50 {
                if cx.update(|_, cx| tab.read(cx).text(cx).is_some()).unwrap_or(false) {
                    tab.update_in(cx, |tab, window, cx| {
                        tab.is_jump_pending = false;
                        tab.go_to(line, column, window, cx);
                        tab.focus(window, cx);
                    })
                    .ok();
                    this.update(cx, |this, cx| this.record_cursor(false, cx)).ok();
                    return;
                }
                cx.background_executor().timer(Duration::from_millis(100)).await;
            }
            tab.update(cx, |tab, _| tab.is_jump_pending = false);
        })
        .detach();
    }
}

#[cfg(test)]
mod tests {
    use super::{History, MAX_HISTORY_ENTRIES, Location};

    fn at(path: &str, line: u32) -> Location {
        Location { path: path.into(), line, column: 1 }
    }

    fn back(history: &mut History) -> Option<(String, u32)> {
        history.step(-1, |_| true).map(|to| (to.path, to.line))
    }

    #[test]
    fn jumps_are_recorded_and_neighbours_merge() {
        let mut history = History::default();
        for line in [1, 5, 11, 40, 45] {
            history.record(at("a", line));
        }
        history.record(at("b", 45));
        assert_eq!(back(&mut history), Some(("a".into(), 45)));
        assert_eq!(back(&mut history), Some(("a".into(), 11)));
        assert_eq!(back(&mut history), None);
        assert_eq!(history.step(1, |_| true), Some(at("a", 45)));
        history.record(at("a", 44));
        assert_eq!(history.step(1, |_| true), Some(at("b", 45)));
        back(&mut history);
        history.record(at("a", 200));
        assert_eq!(history.step(1, |_| true), None);
    }

    #[test]
    fn gone_files_are_skipped_and_the_stack_is_bounded() {
        let mut history = History::default();
        for place in [at("a", 1), at("gone", 1), at("a", 3), at("c", 1)] {
            history.record(place);
        }
        assert_eq!(history.step(-1, |path| path != "gone"), Some(at("a", 3)));
        assert_eq!(history.step(-1, |path| path != "gone"), None);
        assert_eq!(history.step(1, |_| true), Some(at("c", 1)));
        for index in 0..MAX_HISTORY_ENTRIES as u32 + 20 {
            history.record(at("d", index * 100));
        }
        assert_eq!(history.entries.len(), MAX_HISTORY_ENTRIES);
        assert_eq!(history.index, MAX_HISTORY_ENTRIES - 1);
        history.renamed("d", "e");
        assert_eq!(history.entries[0].path, "e");
    }
}

#[cfg(test)]
mod window_tests {
    use std::time::Duration;

    use gpui_kit::component::WindowExt as _;
    use gpui_kit::{AppContext as _, Keystroke, WindowOptions, platform};
    use serde_json::json;

    use crate::host::bridge::Bridge;
    use crate::host::model::Model;
    use crate::screens::files::Files;
    use crate::design::theme::Theme;

    #[test]
    fn back_forward_and_recent_files_by_keyboard() {
        let dir = std::env::temp_dir().join(format!("codebun-nav-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let text = "line\n".repeat(80);
        let [first_file, second_file] = ["a.txt", "b.txt"].map(|name| {
            let path = dir.join(name);
            std::fs::write(&path, &text).unwrap();
            path.to_string_lossy().into_owned()
        });
        let replay_answers = json!({"answers": {"fileRead": {"size": text.len(), "mtimeMs": 1, "binary": false, "truncated": false, "text": text}}});
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            crate::screens::files::init(cx);
            let (window, files) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                cx.new(|cx| Files::new(model.clone(), window, cx))
            })
            .unwrap();
            cx.spawn(async move |cx| {
                let pause = || cx.background_executor().timer(Duration::from_millis(300));
                let draw = || {
                    cx.update(|cx| {
                        window.update(cx, |_, window, cx| window.draw(cx).clear(cx)).unwrap();
                    })
                };
                let press = |keys: &'static str| {
                    cx.update(|cx| {
                        window
                            .update(cx, |_, window, cx| {
                                window.dispatch_keystroke(Keystroke::parse(keys).unwrap(), cx);
                            })
                            .unwrap()
                    })
                };
                let current_path_and_line = || cx.update(|cx| files.read(cx).current_location(cx).map(|at| (at.path, at.line)));
                let jump = |path: &str, line: u32| {
                    cx.update(|cx| {
                        window.update(cx, |_, window, cx| files.update(cx, |files, cx| files.jump(path.to_owned(), Some((line, 1)), window, cx))).unwrap()
                    })
                };
                for (path, line) in [(&first_file, 1), (&first_file, 50), (&second_file, 30)] {
                    jump(path, line);
                    pause().await;
                    draw();
                    pause().await;
                }
                assert_eq!(current_path_and_line(), Some((second_file.clone(), 30)));
                press("ctrl-w");
                pause().await;
                draw();
                for expected in [(&second_file, 30), (&first_file, 50), (&first_file, 1)] {
                    press("ctrl-alt--");
                    pause().await;
                    draw();
                    assert_eq!(current_path_and_line(), Some((expected.0.clone(), expected.1)));
                }
                for expected in [(&first_file, 50), (&second_file, 30)] {
                    press("ctrl-shift--");
                    pause().await;
                    draw();
                    pause().await;
                    assert_eq!(current_path_and_line(), Some((expected.0.clone(), expected.1)), "forward");
                }
                press("ctrl-e");
                draw();
                pause().await;
                draw();
                cx.update(|cx| window.update(cx, |_, window, cx| assert!(window.has_active_dialog(cx), "Ctrl+E from the editor")).unwrap());
                press("enter");
                pause().await;
                draw();
                pause().await;
                assert_eq!(current_path_and_line().map(|at| at.0), Some(first_file.clone()));
                press("ctrl-shift-e");
                draw();
                pause().await;
                draw();
                press("escape");
                pause().await;
                draw();
                press("ctrl-e");
                draw();
                cx.update(|cx| window.update(cx, |_, window, cx| assert!(window.has_active_dialog(cx), "focus came back")).unwrap());
                done.send(()).unwrap();
                cx.update(|cx| cx.quit());
            })
            .detach();
        });
        finished.try_recv().expect("the test ran to its end");
        let _ = std::fs::remove_dir_all(dir);
    }
}
