use std::ops::Range;
use std::rc::Rc;
use std::time::{Duration, Instant};

use gpui_kit::component::input::{EditorState, InputEvent, LineDecoration, LineDecorationCollection, LineDecorationProvider, RopeExt as _};
use gpui_kit::*;
use serde_json::{Value, json};

use super::model::{is_inside, relative};
use super::runnables::{Runnable, runnables};
use super::test_outcome::{Outcome, TestRuns, Tone, look_of, outcome_of_run, tooltip_text};
use crate::design::kit::icon_path;
use crate::design::theme::Theme;
use crate::host::model::Model;

const DETECT_PAUSE: Duration = Duration::from_millis(300);
const ICON_SIZE_OF_LINE: f32 = 0.6;

struct Marks(Vec<(usize, &'static str, Tone)>);

impl LineDecorationProvider for Marks {
    fn line_decorations(&self, rows: Range<usize>, cx: &App) -> Vec<LineDecoration> {
        self.decorations(rows, Theme::global(cx))
    }

    fn has_gutter_icons(&self) -> bool {
        true
    }
}

impl Marks {
    fn decorations(&self, rows: Range<usize>, theme: &Theme) -> Vec<LineDecoration> {
        self.0
            .iter()
            .filter(|(row, ..)| rows.contains(row))
            .map(|(row, icon, tone)| LineDecoration::new(*row).with_gutter_icon(icon_path(icon), tone.color(theme)))
            .collect()
    }
}

pub struct TestGutter {
    model: Entity<Model>,
    editor: Entity<EditorState>,
    path: String,
    language: &'static str,
    file_name: String,
    found: Vec<Runnable>,
    lines: Option<LineDecorationCollection>,
    detecting: Option<Task<()>>,
    _subscriptions: [Subscription; 2],
}

impl TestGutter {
    pub fn new(model: Entity<Model>, path: String, language: &'static str, editor: Entity<EditorState>, cx: &mut Context<Self>) -> Self {
        let text_changes = cx.subscribe(&editor, |this, _, event: &InputEvent, cx| {
            if let InputEvent::Change = event {
                this.detect_later(DETECT_PAUSE, cx);
            }
        });
        let run_changes = cx.observe_global::<TestRuns>(|this, cx| this.show_marks(cx));
        let file_name = super::model::basename(&path).to_owned();
        let mut this = Self {
            model,
            editor,
            path,
            language,
            file_name,
            found: Vec::new(),
            lines: None,
            detecting: None,
            _subscriptions: [text_changes, run_changes],
        };
        this.detect_later(Duration::ZERO, cx);
        this
    }

    fn project_folder(&self, cx: &App) -> Option<String> {
        let folders = self.model.read(cx).store.snapshot.pointer("/conversation/workspace/folders")?.as_array()?.clone();
        folders
            .iter()
            .filter_map(|folder| folder.get("path").and_then(Value::as_str))
            .map(|folder| folder.trim_end_matches('/'))
            .find(|folder| is_inside(&self.path, folder))
            .map(str::to_owned)
    }

    fn detect_later(&mut self, after: Duration, cx: &mut Context<Self>) {
        self.detecting = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(after).await;
            this.update(cx, |this, cx| {
                let text = this.editor.read(cx).text().to_string();
                this.found = if this.project_folder(cx).is_some() { runnables(this.language, &this.file_name, &text) } else { Vec::new() };
                this.show_marks(cx);
            })
            .ok();
        }));
    }

    fn show_marks(&mut self, cx: &mut Context<Self>) {
        let runs = cx.global::<TestRuns>();
        let marks = self.found.iter().map(|found| {
            let look = look_of(runs.outcome(&self.path, &found.name));
            (found.row, look.icon, look.tone)
        });
        let provider: Rc<dyn LineDecorationProvider> = Rc::new(Marks(marks.collect()));
        match &self.lines {
            Some(lines) => lines.set_provider(provider, cx),
            None => self.lines = Some(self.editor.update(cx, |editor, cx| editor.create_line_decorations_collection(provider, cx))),
        }
        cx.notify();
    }

    fn run(&mut self, index: usize, cx: &mut Context<Self>) {
        let (Some(found), Some(folder)) = (self.found.get(index).cloned(), self.project_folder(cx)) else { return };
        if matches!(cx.global::<TestRuns>().outcome(&self.path, &found.name), Some(Outcome::Running)) {
            return;
        }
        TestRuns::record(cx, &self.path, &found.name, Outcome::Running);
        let input = json!({ "mode": "single", "file": relative(&self.path, &folder), "testName": found.name });
        let request = self.model.read(cx).call("plugin", json!({ "id": "tests", "name": "run", "input": input }), cx);
        let (path, started) = (self.path.clone(), Instant::now());
        cx.spawn(async move |_, cx| {
            let reply = request.await;
            let elapsed = started.elapsed();
            cx.update(|cx| {
                let outcome = match reply {
                    Ok(state) => {
                        let result = &state["result"];
                        outcome_of_run(result["code"].as_i64().unwrap_or(1), result["output"].as_str().unwrap_or_default(), elapsed)
                    }
                    Err(message) => Outcome::Failed { elapsed, excerpt: message },
                };
                TestRuns::record(cx, &path, &found.name, outcome);
            });
        })
        .detach();
    }
}

struct Slot {
    index: usize,
    origin: Point<Pixels>,
    side: Pixels,
    tooltip: String,
}

fn visible_slots(gutter: &TestGutter, cx: &App) -> Vec<Slot> {
    let editor = gutter.editor.read(cx);
    let area = editor.input_bounds();
    let text = editor.text();
    let locale = gutter.model.read(cx).store.locale();
    let mut slots = Vec::new();
    for (index, found) in gutter.found.iter().enumerate() {
        if found.row >= text.lines_len() {
            continue;
        }
        let start = text.line_start_offset(found.row);
        let Some(line) = editor.range_to_bounds(&(start..start)) else { continue };
        if line.top() < area.top() || line.bottom() > area.bottom() {
            continue;
        }
        let side = line.size.height * ICON_SIZE_OF_LINE;
        let tooltip = tooltip_text(cx.global::<TestRuns>().outcome(&gutter.path, &found.name), found.is_suite, locale);
        slots.push(Slot { index, origin: point(area.left(), line.top() + (line.size.height - side) / 2.), side, tooltip });
    }
    slots
}

pub fn overlay(gutter: Entity<TestGutter>) -> impl IntoElement {
    canvas(
        move |_, window, cx| {
            let slots = visible_slots(gutter.read(cx), cx);
            let hover_background = Theme::global(cx).hover;
            slots
                .into_iter()
                .map(|slot| {
                    let owner = gutter.clone();
                    let index = slot.index;
                    let mut button = div()
                        .id(("run-test", index))
                        .size(slot.side)
                        .rounded(px(3.))
                        .cursor_pointer()
                        .hover(move |style| style.bg(hover_background))
                        .tooltip(crate::design::key_badge::tooltip(slot.tooltip))
                        .on_click(move |_, _, cx| owner.update(cx, |gutter, cx| gutter.run(index, cx)))
                        .into_any_element();
                    button.prepaint_as_root(slot.origin, size(slot.side, slot.side).map(AvailableSpace::Definite), window, cx);
                    button
                })
                .collect::<Vec<_>>()
        },
        move |_, mut buttons, window, cx| {
            for button in &mut buttons {
                button.paint(window, cx);
            }
        },
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full()
}

#[cfg(test)]
mod tests {
    use gpui_kit::component::input::LineDecorationProvider as _;
    use super::{Marks, Theme, Tone};

    #[test]
    fn marks_give_each_visible_row_its_icon_in_the_tone_color() {
        let theme = Theme::default();
        let marks = Marks(vec![(1, "Play", Tone::Idle), (5, "Check", Tone::Passed)]);
        for (rows, row, icon, color) in [(0..3, 1, "icons/Play.svg", theme.muted), (4..6, 5, "icons/Check.svg", theme.success)] {
            let decorations = marks.decorations(rows, &theme);
            assert_eq!(decorations.len(), 1);
            assert_eq!(decorations[0].row(), row);
            assert_eq!(decorations[0].gutter_icon().map(|(icon, color)| (icon.to_string(), color)), Some((icon.to_owned(), color)));
        }
        assert!(marks.has_gutter_icons());
    }
}
