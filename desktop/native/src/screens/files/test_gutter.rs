use crate::screens::files::ui::ButtonStyle;
use std::ops::Range;
use std::rc::Rc;
use std::time::{Duration, Instant};

use gpui_kit::component::input::{EditorState, InputEvent, LineDecoration, LineDecorationCollection, LineDecorationProvider, RopeExt as _};
use gpui_kit::component::WindowExt as _;
use gpui_kit::component::dialog::DialogFooter;
use gpui_kit::component::notification::Notification;
use gpui_kit::*;
use serde_json::{Value, json};

use super::editor::FileTab;
use super::ui::{button, Tone as ButtonTone};
use crate::design::i18n::pick;
use super::model::{is_inside, relative};
use super::runnables::{Runnable, runnables};
use super::test_outcome::{Outcome, TestRuns, Tone, look_of, outcome_of_reply, tooltip_text};
use crate::design::kit;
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
            .map(|(row, icon, tone)| LineDecoration::new(*row).with_gutter_icon(kit::icon_path(icon), tone.color(theme)))
            .collect()
    }
}

fn owning_project(path: &str, folders: &[Value]) -> Option<(String, String)> {
    folders.iter().filter_map(|folder| {
        let root = folder["path"].as_str()?.trim_end_matches(['/', '\\']);
        let root_id = folder["id"].as_str()?;
        is_inside(path, root).then_some((root_id, root))
    }).max_by_key(|(_, root)| root.len()).map(|(root_id, root)| (root_id.to_owned(), root.to_owned()))
}

pub struct TestGutter {
    tab: WeakEntity<FileTab>,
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

pub(crate) struct TestDocument {
    pub(crate) path: String,
    pub(crate) language: &'static str,
    pub(crate) editor: Entity<EditorState>,
}

impl TestGutter {
    pub fn new(
        tab: WeakEntity<FileTab>,
        model: Entity<Model>,
        TestDocument { path, language, editor }: TestDocument,
        cx: &mut Context<Self>,
    ) -> Self {
        TestRuns::invalidate(cx, &path);
        let text_changes = cx.subscribe(&editor, |this, _, event: &InputEvent, cx| {
            if let InputEvent::Change = event {
                TestRuns::invalidate(cx, &this.path);
                if !this.found.is_empty() {
                    this.found.clear();
                    this.show_marks(cx);
                }
                this.detect_later(DETECT_PAUSE, cx);
            }
        });
        let run_changes = cx.observe_global::<TestRuns>(|this, cx| this.show_marks(cx));
        let file_name = super::model::basename(&path).to_owned();
        let mut this = Self {
            tab,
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

    fn project_folder(&self, cx: &App) -> Option<(String, String)> {
        let folders = self.model.read(cx).store.snapshot.pointer("/conversation/workspace/folders")?.as_array()?;
        owning_project(&self.path, folders)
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

    fn request_test(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let (Some(found), Some(tab)) = (self.found.get(index).cloned(), self.tab.upgrade()) else { return };
        if !tab.read(cx).dirty {
            return self.run_saved_test(found, window, cx);
        }
        let locale = self.model.read(cx).store.locale().to_owned();
        let gutter = cx.weak_entity();
        let file_name = self.file_name.clone();
        let save_focus = cx.focus_handle();
        let save = Rc::new(move |window: &mut Window, cx: &mut App| {
            gutter.update(cx, |gutter, cx| gutter.save_and_run(found.clone(), window, cx)).ok();
        });
        window.open_alert_dialog(cx, move |alert, _, cx| {
            let theme = Theme::global(cx);
            let confirm = save.clone();
            let cancel = button(
                "cancel-test",
                pick(&locale, "Cancelar", "Cancel"),
                ButtonStyle { tone: ButtonTone::Ghost, is_compact: false, theme },
            )
            .on_click(|_, window, cx| window.close_dialog(cx));
            let run = button(
                "save-test",
                pick(&locale, "Salvar e executar", "Save and run"),
                ButtonStyle { tone: ButtonTone::Primary, is_compact: false, theme },
            )
            .track_focus(&save_focus)
            .on_click(move |_, window, cx| {
                window.close_dialog(cx);
                confirm(window, cx);
            });
            let save_focus = save_focus.clone();
            let save = save.clone();
            alert.width(px(420.)).centered()
                .title(pick(&locale, "Salvar antes de executar?", "Save before running?"))
                .description(pick(&locale, "O teste usará a versão salva de {file}.", "The test will use the saved version of {file}.").replace("{file}", &file_name))
                .footer(DialogFooter::new().child(cancel).child(run))
                .on_ok(move |_, window, cx| {
                    if save_focus.is_focused(window) {
                        save(window, cx);
                    }
                    true
                })
        });
    }

    fn save_and_run(&mut self, found: Runnable, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.tab.upgrade() else { return };
        let save = tab.update(cx, |tab, cx| tab.save(None, window, cx));
        cx.spawn_in(window, async move |this, cx| {
            if save.await {
                this.update_in(cx, |this, window, cx| this.run_saved_test(found, window, cx)).ok();
            }
        }).detach();
    }

    fn run_saved_test(&mut self, found: Runnable, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.tab.upgrade() else { return };
        if !tab.read(cx).can_test_saved_file(&self.path) {
            let locale = self.model.read(cx).store.locale();
            window.push_notification(Notification::info(pick(locale, "Verifique e salve o arquivo antes de executar o teste.", "Check and save the file before running the test.")), cx);
            return;
        }
        let Some((root_id, folder)) = self.project_folder(cx) else { return };
        if matches!(cx.global::<TestRuns>().outcome(&self.path, &found.name), Some(Outcome::Running)) {
            return;
        }
        let run = cx.global_mut::<TestRuns>().start(&self.path, &found.name);
        let input = json!({ "mode": "single", "rootId": root_id, "file": relative(&self.path, &folder), "testName": found.name });
        let request = self.model.read(cx).call("plugin", json!({ "id": "tests", "name": "run", "input": input }), cx);
        let (path, started) = (self.path.clone(), Instant::now());
        cx.spawn_in(window, async move |_, cx| {
            let outcome = outcome_of_reply(request.await, started.elapsed());
            cx.update(|window, cx| {
                if let Outcome::NotRun { reason } = &outcome {
                    window.push_notification(Notification::error(reason.clone()), cx);
                }
                cx.global_mut::<TestRuns>().finish(&path, &found.name, run, outcome);
            })
            .ok();
        })
        .detach();
    }
}

struct Slot {
    index: usize,
    origin: Point<Pixels>,
    side: Pixels,
    icon_name: &'static str,
    icon_color: Hsla,
    tooltip: String,
}

fn visible_slots(gutter: &TestGutter, cx: &App) -> Vec<Slot> {
    let editor = gutter.editor.read(cx);
    let area = editor.input_bounds();
    let text = editor.text();
    let locale = gutter.model.read(cx).store.locale();
    let theme = Theme::global(cx);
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
        let outcome = cx.global::<TestRuns>().outcome(&gutter.path, &found.name);
        let look = look_of(outcome);
        let tooltip = tooltip_text(outcome, found.is_suite, locale);
        let origin = point(area.left(), line.top() + (line.size.height - side) / 2.);
        slots.push(Slot { index, origin, side, icon_name: look.icon, icon_color: look.tone.color(theme), tooltip });
    }
    slots
}

pub fn overlay(gutter: Entity<TestGutter>) -> impl IntoElement {
    canvas(
        move |_, window, cx| {
            let slots = visible_slots(gutter.read(cx), cx);
            let theme = Theme::global(cx);
            let (hover_background, pressed_background, radius) = (theme.hover, theme.active, theme.radius_sm);
            slots
                .into_iter()
                .map(|slot| {
                    let owner = gutter.clone();
                    let index = slot.index;
                    let group = SharedString::from(format!("run-test-{index}"));
                    let glyph = kit::icon(slot.icon_name, slot.side, slot.icon_color)
                        .invisible()
                        .group_hover(group.clone(), |style| style.visible());
                    let mut button = div()
                        .id(("run-test", index))
                        .group(group)
                        .size(slot.side)
                        .rounded(radius)
                        .cursor_pointer()
                        .hover(move |style| style.bg(hover_background))
                        .active(move |style| style.bg(pressed_background))
                        .tooltip(crate::design::key_badge::tooltip(slot.tooltip))
                        .child(glyph)
                        .on_click(move |_, window, cx| owner.update(cx, |gutter, cx| gutter.request_test(index, window, cx)))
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
    use super::{Marks, Theme, Tone, owning_project};
    use serde_json::json;

    #[test]
    fn the_innermost_project_owns_the_test_even_when_listed_last() {
        let folders = [json!({"id":"parent","path":"/app"}), json!({"id":"child","path":"/app/lib/"})];
        assert_eq!(owning_project("/app/lib/a.test.ts", &folders), Some(("child".into(), "/app/lib".into())));
        assert_eq!(owning_project("/app/library/a.test.ts", &folders), Some(("parent".into(), "/app".into())));
        assert_eq!(owning_project("/other/a.test.ts", &folders), None);
    }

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
