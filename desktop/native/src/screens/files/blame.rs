use std::collections::{BTreeMap, HashMap};
use std::ops::Range;
use std::sync::Arc;
use std::time::{Duration, Instant};

use gpui_kit::component::input::{
    EditorState, GutterDecoration, GutterDecorationCollection, InputEvent, Rope, RopeExt as _,
};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde::Deserialize;
use serde_json::{Value, json};
use similar::{Algorithm, DiffOp, capture_diff_slices_deadline};

use super::{EditorPreferences, set_editor_preferences};
use super::error_lens;
use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::design::theme::Theme;

const DIFF_PAUSE: Duration = Duration::from_millis(200);
const BLAME_PAUSE: Duration = Duration::from_millis(600);
const MAX_SUMMARY_CHARS: usize = 72;
const INLINE_LABEL_GAP: Pixels = px(32.);

pub fn toggle(cx: &mut App) {
    set_editor_preferences(cx, |preferences| preferences.hide_blame = !preferences.hide_blame);
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Added,
    Modified,
    Deleted,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Origin {
    Head(usize),
    Edited,
    Past,
}

fn line_diff(old: &str, new: &str) -> Vec<DiffOp> {
    let lines = |text| -> Vec<&str> { str::trim_start_matches(text, '\u{feff}').lines().collect() };
    let deadline = Instant::now() + Duration::from_millis(500);
    capture_diff_slices_deadline(Algorithm::Myers, &lines(old), &lines(new), Some(deadline))
}

fn changes(operations: &[DiffOp]) -> Vec<(usize, usize, Kind)> {
    operations.iter()
        .filter_map(|operation| match *operation {
            DiffOp::Equal { .. } => None,
            DiffOp::Insert { new_index, new_len, .. } => Some((new_index, new_len, Kind::Added)),
            DiffOp::Replace { new_index, new_len, .. } => Some((new_index, new_len, Kind::Modified)),
            DiffOp::Delete { new_index, .. } => Some((new_index.saturating_sub(1), 1, Kind::Deleted)),
        })
        .collect()
}

fn origin(operations: &[DiffOp], row: usize) -> Origin {
    for operation in operations {
        if operation.new_range().contains(&row) {
            return match *operation {
                DiffOp::Equal { old_index, new_index, .. } => Origin::Head(old_index + row - new_index),
                _ => Origin::Edited,
            };
        }
    }
    Origin::Past
}

fn mark_ranges(text: &Rope, changes: &[(usize, usize, Kind)]) -> Vec<(Range<usize>, Kind)> {
    let lines = text.lines_len();
    changes
        .iter()
        .filter(|(line, ..)| *line < lines)
        .map(|&(line, count, kind)| {
            if kind == Kind::Deleted {
                let end = text.line_end_offset(line);
                return (end..end, kind);
            }
            let last = (line + count.max(1) - 1).min(lines - 1);
            (text.line_start_offset(line)..text.line_end_offset(last), kind)
        })
        .collect()
}

#[derive(Deserialize)]
struct Head {
    head: String,
    text: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
struct Blame {
    #[serde(default)]
    hash: String,
    author: String,
    #[serde(default)]
    mail: String,
    time: i64,
    summary: String,
    #[serde(default)]
    message: String,
}

fn label(blame: Option<&Blame>, now: i64, locale: &str) -> String {
    let Some(blame) = blame else {
        return pick(locale, "Você · não commitado", "You · uncommitted").into();
    };
    let mut summary: String = blame.summary.chars().take(MAX_SUMMARY_CHARS).collect();
    if summary.len() < blame.summary.len() {
        summary.push('…');
    }
    let ago = crate::design::format::format_past_age(now - blame.time, locale);
    format!("{}, {ago} · {summary}", blame.author)
}

pub struct GitLines {
    model: Entity<Model>,
    editor: Entity<EditorState>,
    path: String,
    base: Option<Arc<Head>>,
    revision: u64,
    diff: Option<(u64, Vec<DiffOp>)>,
    marks: Option<GutterDecorationCollection>,
    pub ruler: Vec<(std::ops::Range<usize>, Hsla)>,
    blame_by_head_line: HashMap<usize, Blame>,
    row: usize,
    label: Option<String>,
    labeled_commit: Option<Blame>,
    hovered_label_bounds: Option<Bounds<Pixels>>,
    fetching: Option<Task<()>>,
    diffing: Option<Task<()>>,
    blaming: Option<Task<()>>,
    _subscriptions: [Subscription; 3],
}

impl GitLines {
    pub fn new(model: Entity<Model>, path: String, editor: Entity<EditorState>, cx: &mut Context<Self>) -> Self {
        let text_changes = cx.subscribe(&editor, |this, _, event: &InputEvent, cx| {
            if let InputEvent::Change = event {
                this.revision += 1;
                this.diff_later(DIFF_PAUSE, cx);
                this.blame_later(cx);
            }
        });
        let caret_moves = cx.observe(&editor, |this, editor, cx| {
            if editor.read(cx).cursor_position().line as usize != this.row {
                this.blame_later(cx);
            }
        });
        let preference_changes = cx.observe_global::<EditorPreferences>(|this, cx| this.blame_later(cx));
        Self {
            model,
            editor,
            path,
            base: None,
            revision: 0,
            diff: None,
            marks: None,
            ruler: Vec::new(),
            blame_by_head_line: HashMap::new(),
            row: 0,
            label: None,
            labeled_commit: None,
            hovered_label_bounds: None,
            fetching: None,
            diffing: None,
            blaming: None,
            _subscriptions: [text_changes, caret_moves, preference_changes],
        }
    }

    fn call(&self, name: &str, input: Value, cx: &App) -> Task<Result<Value, String>> {
        self.model.read(cx).call("plugin", json!({ "id": "git", "name": name, "input": input }), cx)
    }

    pub fn refresh(&mut self, path: &str, cx: &mut Context<Self>) {
        self.path = path.to_owned();
        self.revision += 1;
        self.blame_later(cx);
        let head_request = self.call("gitHeadText", json!({ "file": self.path }), cx);
        self.fetching = Some(cx.spawn(async move |this, cx| {
            let head = head_request.await.ok().and_then(|head_json| serde_json::from_value::<Head>(head_json).ok());
            this.update(cx, |this, cx| {
                if this.base.as_ref().map(|base| &base.head) != head.as_ref().map(|head| &head.head) {
                    this.blame_by_head_line.clear();
                }
                this.base = head.map(Arc::new);
                this.diff_later(Duration::ZERO, cx);
            })
            .ok();
        }));
    }

    fn diff_later(&mut self, after: Duration, cx: &mut Context<Self>) {
        let Some(base) = self.base.clone() else {
            self.diff = None;
            self.diffing = None;
            if let Some(marks) = &self.marks {
                marks.set(Vec::new(), cx);
            }
            return;
        };
        let revision = self.revision;
        self.diffing = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(after).await;
            let Ok(text) = this.update(cx, |this, cx| this.editor.read(cx).text().clone()) else { return };
            let operations = cx.background_executor().spawn(async move { line_diff(&base.text, &text.to_string()) }).await;
            this.update(cx, |this, cx| {
                if this.revision == revision {
                    this.show_marks(&operations, cx);
                    this.diff = Some((revision, operations));
                    this.blame_later(cx);
                }
            })
            .ok();
        }));
    }

    fn show_marks(&mut self, operations: &[DiffOp], cx: &mut Context<Self>) {
        let theme = Theme::global(cx);
        let (added, modified, deleted) = (theme.success, theme.info, theme.error);
        self.ruler = mark_ranges(self.editor.read(cx).text(), &changes(operations))
            .into_iter()
            .map(|(range, kind)| {
                let color = match kind {
                    Kind::Added => added,
                    Kind::Modified => modified,
                    Kind::Deleted => deleted,
                };
                (range, color)
            })
            .collect();
        let decorations: Vec<GutterDecoration> =
            self.ruler.iter().map(|(range, color)| GutterDecoration::new(range.clone()).with_color(*color)).collect();
        cx.notify();
        match &self.marks {
            Some(marks) => marks.set(decorations, cx),
            None => {
                self.marks = Some(self.editor.update(cx, |editor, cx| editor.create_gutter_decorations_collection(decorations, cx)))
            }
        }
    }

    fn blame_later(&mut self, cx: &mut Context<Self>) {
        self.row = self.editor.read(cx).cursor_position().line as usize;
        self.labeled_commit = None;
        self.hovered_label_bounds = None;
        if self.label.take().is_some() {
            cx.notify();
        }
        self.blaming = None;
        let is_blame_hidden = cx.try_global::<EditorPreferences>().is_some_and(|preferences| preferences.hide_blame);
        if is_blame_hidden || self.base.is_none() {
            return;
        }
        self.blaming = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(BLAME_PAUSE).await;
            this.update(cx, |this, cx| this.blame(cx)).ok();
        }));
    }

    fn blame(&mut self, cx: &mut Context<Self>) {
        let (Some(base), Some((revision, operations))) = (self.base.clone(), &self.diff) else { return };
        if *revision != self.revision {
            return;
        }
        let line = match origin(operations, self.row) {
            Origin::Past => return,
            Origin::Edited => return self.show_label(None, cx),
            Origin::Head(line) => line,
        };
        if let Some(blame) = self.blame_by_head_line.get(&line).cloned() {
            return self.show_label(Some(&blame), cx);
        }
        self.request_blame(json!({ "file": self.path, "head": base.head, "line": line + 1 }), line, cx);
    }

    fn request_blame(&mut self, input: Value, line: usize, cx: &mut Context<Self>) {
        let blame_request = self.call("gitBlameLine", input, cx);
        self.blaming = Some(cx.spawn(async move |this, cx| {
            let Some(blame) = blame_request.await.ok().and_then(|blame_json| serde_json::from_value::<Blame>(blame_json).ok()) else { return };
            this.update(cx, |this, cx| {
                this.show_label(Some(&blame), cx);
                this.blame_by_head_line.insert(line, blame);
            })
            .ok();
        }));
    }

    fn show_label(&mut self, blame: Option<&Blame>, cx: &mut Context<Self>) {
        let locale = self.model.read(cx).store.locale().to_owned();
        self.label = Some(label(blame, chrono::Utc::now().timestamp(), &locale));
        self.labeled_commit = blame.cloned();
        cx.notify();
    }
}

struct InlineLabelPosition {
    origin: Point<Pixels>,
    height: Pixels,
}

struct InlineLabel {
    line: ShapedLine,
    position: InlineLabelPosition,
}

impl InlineLabel {
    fn paint(&self, window: &mut Window, cx: &mut App) {
        let _ = self.line.paint(self.position.origin, self.position.height, TextAlign::Left, None, window, cx);
    }

    fn end(&self) -> Pixels {
        self.position.origin.x + self.line.width()
    }
}

impl InlineLabelPosition {
    fn for_row(editor: &EditorState, row: usize) -> Option<Self> {
        let text = editor.text();
        if row >= text.lines_len() {
            return None;
        }
        let end = text.line_end_offset(row);
        let caret = editor.range_to_bounds(&(end..end))?;
        let area = editor.input_bounds();
        let height = caret.size.height;
        let origin = point(caret.right() + INLINE_LABEL_GAP, caret.top());
        (origin.y >= area.top() && origin.y + height <= area.bottom() && origin.x < area.right())
            .then_some(Self { origin, height })
    }

    fn diagnostic_width(&self, editor: &EditorState, row: usize) -> Option<Pixels> {
        let start = editor.text().line_start_offset(row);
        let first_column = editor.range_to_bounds(&(start..start))?.left() - editor.scroll_offset().x;
        (self.origin.x >= first_column).then(|| editor.input_bounds().right() - self.origin.x)
    }
}

fn shape_inline_label(label: &str, color: Hsla, theme: &Theme, window: &Window) -> ShapedLine {
    let run = TextRun {
        len: label.len(),
        font: font(theme.mono.clone()),
        color,
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    window.text_system().shape_line(label.to_owned().into(), theme.text_xs.size, &[run], None)
}

fn layout_diagnostic_label(
    editor: &EditorState,
    diagnostic: (usize, &error_lens::LineDiagnostic<'_>),
    theme: &Theme,
    window: &Window,
) -> Option<InlineLabel> {
    let (row, diagnostic) = diagnostic;
    let position = InlineLabelPosition::for_row(editor, row)?;
    let available_width = position.diagnostic_width(editor, row)?;
    let color = diagnostic.color(theme);
    let shape = |label: &str| shape_inline_label(label, color, theme, window);
    let label = diagnostic.label(|candidate| shape(candidate).width() <= available_width)?;
    Some(InlineLabel { line: shape(&label), position })
}

fn layout_blame_label(
    (row, label): (usize, &str),
    editor: &EditorState,
    theme: &Theme,
    window: &mut Window,
) -> Option<(InlineLabel, Hitbox)> {
    let position = InlineLabelPosition::for_row(editor, row)?;
    let line = shape_inline_label(label, theme.muted, theme, window);
    let bounds = Bounds::new(position.origin, size(line.width(), position.height)).intersect(&editor.input_bounds());
    let hitbox = window.insert_hitbox(bounds, HitboxBehavior::Normal);
    Some((InlineLabel { line, position }, hitbox))
}

pub(crate) struct InlineFeatures<'a> {
    pub(crate) git: Option<&'a GitLines>,
    pub(crate) show_diagnostics: bool,
}

pub(super) fn inline_label_ends(
    editor: &EditorState,
    InlineFeatures { git, show_diagnostics }: InlineFeatures<'_>,
    window: &Window,
    cx: &App,
) -> BTreeMap<usize, Pixels> {
    let theme = Theme::global(cx);
    let diagnostics = error_lens::visible_diagnostics(editor, show_diagnostics);
    let mut label_ends: BTreeMap<usize, Pixels> = diagnostics
        .iter()
        .filter_map(|(&row, diagnostic)| Some((row, layout_diagnostic_label(editor, (row, diagnostic), theme, window)?.end())))
        .collect();
    let blame = git.and_then(|git| Some((git.row, error_lens::blame_label(git.label.as_deref(), diagnostics.contains_key(&git.row))?)));
    if let Some((row, label)) = blame
        && let Some(position) = InlineLabelPosition::for_row(editor, row)
    {
        let line = shape_inline_label(label, theme.muted, theme, window);
        label_ends.insert(row, InlineLabel { line, position }.end());
    }
    label_ends
}

pub fn overlay(editor: Entity<EditorState>, git: Option<Entity<GitLines>>, show_diagnostics: bool) -> impl IntoElement {
    let painter = git.clone();
    canvas(
        move |_, window, cx| {
            let editor = editor.read(cx);
            let area = editor.input_bounds();
            let theme = Theme::global(cx);
            let diagnostics = error_lens::visible_diagnostics(editor, show_diagnostics);
            let diagnostic_labels: Vec<_> = diagnostics.iter().filter_map(|(&row, diagnostic)| {
                layout_diagnostic_label(editor, (row, diagnostic), theme, window)
            }).collect();
            let blame = git.as_ref().and_then(|git| {
                let git = git.read(cx);
                let label = error_lens::blame_label(git.label.as_deref(), diagnostics.contains_key(&git.row))?;
                layout_blame_label((git.row, label), editor, theme, window)
            });
            (area, diagnostic_labels, blame)
        },
        move |_, (area, diagnostics, blame), window, cx| {
            let hovered = blame.as_ref().map(|(.., hitbox)| hitbox).filter(|hitbox| hitbox.is_hovered(window)).map(|hitbox| hitbox.bounds);
            if let Some(painter) = painter.filter(|painter| painter.read(cx).hovered_label_bounds != hovered) {
                cx.defer(move |cx| {
                    painter.update(cx, |git, cx| {
                        git.hovered_label_bounds = hovered;
                        cx.notify();
                    });
                });
            }
            window.with_content_mask(Some(ContentMask { bounds: area }), |window| {
                for label in &diagnostics {
                    label.paint(window, cx);
                }
                if let Some((label, _)) = &blame {
                    label.paint(window, cx);
                }
            });
            let Some((_, hitbox)) = blame else { return };
            window.on_mouse_event(move |_: &MouseMoveEvent, phase, window, _| {
                if phase == DispatchPhase::Bubble && hitbox.is_hovered(window) != hovered.is_some() {
                    window.refresh();
                }
            });
        },
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full()
}

pub fn card(git: &Entity<GitLines>, cx: &App) -> Option<AnyElement> {
    let git = git.read(cx);
    let (Some(at), Some(blame)) = (git.hovered_label_bounds, git.labeled_commit.as_ref()) else { return None };
    let theme = Theme::global(cx);
    let locale = git.model.read(cx).store.locale();
    let when = chrono::DateTime::from_timestamp(blame.time, 0)
        .map(|at| at.with_timezone(&chrono::Local).format(pick(locale, "%d/%m/%Y %H:%M", "%Y-%m-%d %H:%M")).to_string())
        .unwrap_or_default();
    let ago = crate::design::format::format_past_age(chrono::Utc::now().timestamp() - blame.time, locale);
    let message = if blame.message.is_empty() { &blame.summary } else { &blame.message };
    let card = div()
        .max_w(px(480.))
        .max_h(px(320.))
        .overflow_hidden()
        .flex()
        .flex_col()
        .gap(px(6.))
        .p(px(12.))
        .rounded(theme.radius_xl)
        .border_1()
        .border_color(theme.line)
        .bg(theme.overlay)
        .shadow_lg()
        .text_size(theme.text_xs.size)
        .line_height(theme.text_xs.line)
        .text_color(theme.muted)
        .child(
            div()
                .flex()
                .items_baseline()
                .gap(px(6.))
                .child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.fg).font_weight(FontWeight::MEDIUM).child(blame.author.clone()))
                .when(!blame.mail.is_empty(), |row| row.child(blame.mail.clone())),
        )
        .child(
            div()
                .flex()
                .gap(px(6.))
                .font_family(theme.mono.clone())
                .when(!blame.hash.is_empty(), |row| {
                    row.child(blame.hash.chars().take(8).collect::<String>()).child("·")
                })
                .child(format!("{when} ({ago})")),
        )
        .child(
            div()
                .pt(px(6.))
                .border_t_1()
                .border_color(theme.line_subtle)
                .text_size(theme.text_sm.size)
                .line_height(theme.text_sm.line)
                .text_color(theme.fg)
                .child(message.clone()),
        );
    Some(deferred(anchored().attach(at, Anchor::BottomLeft).offset(point(px(0.), px(4.))).child(card)).with_priority(1).into_any_element())
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use gpui_kit::component::input::{Editor, EditorState, Position, Rope};
    use gpui_kit::{
        AppContext as _, Context, Entity, IntoElement, ParentElement as _, Render, Styled as _, Window, WindowOptions, div,
        platform,
    };
    use serde_json::json;

    use super::{Blame, GitLines, Kind, Origin, card, changes, label, line_diff, mark_ranges, origin, overlay};
    use crate::host::bridge::Bridge;
    use crate::host::model::Model;
    use crate::design::theme::Theme;

    struct Harness(Entity<EditorState>, Entity<GitLines>);

    impl Render for Harness {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div().relative().size_full().child(Editor::new(&self.0).h_full()).child(overlay(self.0.clone(), Some(self.1.clone()), true))
        }
    }

    #[test]
    fn the_caret_line_is_blamed_once_it_rests() {
        let replay_answers = json!({"answers": {
            "plugin:git.gitHeadText": {"head": "h", "text": "a\nb\n"},
            "plugin:git.gitBlameLine": {"author": "Ana", "time": 0, "summary": "first"},
        }});
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let mut editor_and_blame = None;
            let (window, _) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                let editor = cx.new(|cx| EditorState::new(window, cx).default_value("a\nb\n"));
                let git = cx.new(|cx| GitLines::new(model.clone(), "/r/a".into(), editor.clone(), cx));
                editor_and_blame = Some((editor.clone(), git.clone()));
                cx.new(|_| Harness(editor, git))
            })
            .unwrap();
            let (editor, git) = editor_and_blame.unwrap();
            cx.spawn(async move |cx| {
                let rest = Duration::from_millis(1000);
                cx.update(|cx| git.update(cx, |git, cx| git.refresh("/r/a", cx)));
                cx.background_executor().timer(rest).await;
                cx.update(|cx| {
                    let _ = window.update(cx, |_, window, cx| window.draw(cx).clear(cx));
                    let blame_label = git.read(cx).label.clone().expect("a label");
                    assert!(blame_label.starts_with("Ana, ") && blame_label.ends_with(" · first"), "{blame_label}");
                    git.update(cx, |git, _| git.hovered_label_bounds = Some(Default::default()));
                    assert!(card(&git, cx).is_some(), "the pointer on the label opens the card");
                    let _ = window.update(cx, |_, window, cx| {
                        editor.update(cx, |editor, cx| {
                            editor.set_cursor_position(Position::new(1, 0), window, cx);
                            editor.insert("new ", window, cx);
                        })
                    });
                });
                cx.update(|cx| {
                    assert_eq!(git.read(cx).label, None, "typing hides it");
                    assert!(card(&git, cx).is_none(), "and its card");
                });
                cx.background_executor().timer(rest).await;
                cx.update(|cx| {
                    let blame_label = git.read(cx).label.clone().expect("a label");
                    assert!(blame_label.ends_with("uncommitted") || blame_label.ends_with("não commitado"), "{blame_label}");
                });
                done.send(()).unwrap();
                cx.update(|cx| cx.quit());
            })
            .detach();
        });
        finished.try_recv().expect("the test ran to its end");
    }

    #[test]
    fn unsaved_edits_are_marked_by_line() {
        let operations = line_diff("a\nb\nc\nd\ne\n", "new\na\nB\nc\ne\n");
        assert_eq!(changes(&operations), [(0, 1, Kind::Added), (2, 1, Kind::Modified), (3, 1, Kind::Deleted)]);
        assert_eq!(origin(&operations, 0), Origin::Edited);
        assert_eq!(origin(&operations, 1), Origin::Head(0));
        assert_eq!(origin(&operations, 4), Origin::Head(4));
        assert_eq!(origin(&operations, 5), Origin::Past);
        assert_eq!(changes(&line_diff("x\na\n", "a\n")), [(0, 1, Kind::Deleted)]);
    }

    #[test]
    fn line_endings_and_a_bom_are_not_changes() {
        assert_eq!(changes(&line_diff("\u{feff}a\r\nb\r\n", "a\nb")), []);
        assert_eq!(changes(&line_diff("", "a\nb\n")), [(0, 2, Kind::Added)]);
    }

    #[test]
    fn marks_cover_their_lines() {
        let text = Rope::from("one\ntwo\nthree\n");
        let marks = mark_ranges(&text, &[(0, 2, Kind::Added), (1, 1, Kind::Deleted), (98, 1, Kind::Modified)]);
        assert_eq!(marks, [(0..7, Kind::Added), (7..7, Kind::Deleted)]);
    }

    #[test]
    fn blame_label_formats_author_age_and_truncated_summary() {
        let blame = Blame { author: "Ana".into(), time: 0, summary: "fix: x".into(), ..Blame::default() };
        assert_eq!(label(Some(&blame), 3 * 86_400, "pt"), "Ana, há 3 dias · fix: x");
        assert_eq!(label(None, 0, "pt"), "Você · não commitado");
        let long = Blame { summary: "é".repeat(80), ..blame };
        assert!(label(Some(&long), 0, "en").ends_with(&format!("{}…", "é".repeat(72))));
    }
}
