use crate::screens::files::ui::ButtonStyle;
use std::ops::Range;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use gpui_kit::component::input::{InputEditsEvent, LineDecoration, LineDecorationProvider, Spacer, SpacerProvider};
use gpui_kit::*;

use super::patch::{Hunk, adjacent_hunk, base_keeping_touched_hunks, base_with_hunk_kept, hunk_at_row, hunks, track_edited_rows};
use super::round::{Round, RoundFile, Tabs, locale};
use super::{KeepHunk, NextHunk, PreviousHunk, UndoHunk, open_here};
use crate::design::i18n::pick;
use crate::screens::files::editor::FileTab;
use crate::screens::files::ui::{Tone, bar, button};
use crate::design::theme::Theme;

#[derive(Default)]
pub(in crate::screens::files) struct TabReview {
    base: Option<(Arc<str>, u64)>,
    pub hunks: Rc<Vec<Hunk>>,
    text_version: u64,
    computed: u64,
    edited_rows: Vec<usize>,
    own_edits_pending: usize,
    lines: Option<gpui_kit::component::input::LineDecorationCollection>,
    spacers: Vec<Spacer>,
    task: Option<Task<()>>,
    _subscriptions: Vec<Subscription>,
}

pub(in crate::screens::files) fn register(tab: &mut FileTab, cx: &mut Context<FileTab>) {
    let weak_tab = cx.entity().downgrade();
    if cx.has_global::<Tabs>() {
        let tabs = &mut cx.global_mut::<Tabs>().0;
        tabs.retain(|_, tab| tab.upgrade().is_some());
        tabs.insert(tab.path.clone(), weak_tab);
    }
    let round_changes = cx.observe_global::<Round>(|tab, cx| {
        let base = cx.global::<Round>().file(&tab.path).and_then(RoundFile::versioned_base);
        if base.as_ref().map(|(_, version)| *version) != tab.review.base.as_ref().map(|(_, version)| *version) {
            tab.review.base = base;
            tab.review.edited_rows.clear();
            refresh(tab, Duration::ZERO, cx);
        }
    });
    tab.review._subscriptions.push(round_changes);
    tab.review.base = cx.try_global::<Round>().and_then(|round| round.file(&tab.path)).and_then(RoundFile::versioned_base);
}

pub(in crate::screens::files) fn attach(tab: &mut FileTab, editor: &Entity<gpui_kit::component::input::EditorState>, cx: &mut Context<FileTab>) {
    let edits = cx.subscribe(editor, |tab, _, event: &InputEditsEvent, _| {
        if tab.review.base.is_none() {
            return;
        }
        if tab.review.own_edits_pending > 0 {
            tab.review.own_edits_pending -= 1;
            return;
        }
        for (edit, text) in event.edits() {
            if edit.start_byte == 0 && edit.new_end_byte == text.len() {
                continue;
            }
            let rows = &mut tab.review.edited_rows;
            track_edited_rows(rows, edit.start_position.row, edit.old_end_position.row, edit.new_end_position.row);
        }
    });
    tab.review._subscriptions.push(edits);
    tab.review.spacers.clear();
    changed(tab, cx);
}

pub(in crate::screens::files) fn changed(tab: &mut FileTab, cx: &mut Context<FileTab>) {
    tab.review.text_version += 1;
    if tab.review.base.is_some() || !tab.review.hunks.is_empty() {
        refresh(tab, Duration::from_millis(150), cx);
    }
}

fn refresh(tab: &mut FileTab, after: Duration, cx: &mut Context<FileTab>) {
    let Some(editor) = tab.editor.clone() else { return };
    let Some((base, _)) = tab.review.base.clone() else {
        tab.review.task = None;
        tab.review.hunks = Rc::default();
        decorate(tab, cx);
        return;
    };
    let version = tab.review.text_version;
    tab.review.task = Some(cx.spawn(async move |this, cx| {
        if !after.is_zero() {
            cx.background_executor().timer(after).await;
        }
        let Ok((text, touched)) = this.update(cx, |tab, cx| (editor.read(cx).value(), tab.review.edited_rows.clone())) else { return };
        let work = cx.background_executor().spawn(async move {
            let absorbed = base_keeping_touched_hunks(&base, &text, &touched);
            let found_hunks = hunks(absorbed.as_deref().unwrap_or(&base), &text);
            (absorbed, found_hunks)
        });
        let (absorbed, found_hunks) = work.await;
        let _ = this.update(cx, |tab, cx| {
            if tab.review.text_version != version {
                return;
            }
            tab.review.edited_rows.clear();
            if let Some(base) = absorbed {
                set_review_base(tab, base, cx);
            }
            tab.review.hunks = Rc::new(found_hunks);
            tab.review.computed = version;
            decorate(tab, cx);
            cx.notify();
        });
    }));
}

fn set_review_base(tab: &mut FileTab, base: String, cx: &mut Context<FileTab>) {
    let path = tab.path.clone();
    let shared: Arc<str> = base.as_str().into();
    let version = cx.global_mut::<Round>().set_review_base(&path, base);
    tab.review.base = Some((shared, version));
}

pub(super) fn up_to_date_hunks(tab: &mut FileTab, cx: &mut Context<FileTab>) -> Rc<Vec<Hunk>> {
    if tab.review.computed == tab.review.text_version {
        return tab.review.hunks.clone();
    }
    let (Some(editor), Some((base, _))) = (tab.editor.clone(), tab.review.base.clone()) else { return Rc::default() };
    let text = editor.read(cx).value();
    let touched = std::mem::take(&mut tab.review.edited_rows);
    let absorbed = base_keeping_touched_hunks(&base, &text, &touched);
    let found_hunks = hunks(absorbed.as_deref().unwrap_or(&base), &text);
    if let Some(base) = absorbed {
        set_review_base(tab, base, cx);
    }
    tab.review.hunks = Rc::new(found_hunks);
    tab.review.computed = tab.review.text_version;
    decorate(tab, cx);
    tab.review.hunks.clone()
}

struct Added(Vec<Range<usize>>);

impl LineDecorationProvider for Added {
    fn line_decorations(&self, rows: Range<usize>, cx: &App) -> Vec<LineDecoration> {
        let color = Theme::global(cx).success.opacity(0.12);
        let first = self.0.partition_point(|lines| lines.end <= rows.start);
        self.0[first..]
            .iter()
            .take_while(|lines| lines.start < rows.end)
            .flat_map(|lines| lines.start.max(rows.start)..lines.end.min(rows.end))
            .map(|row| LineDecoration::new(row).with_background(color))
            .collect()
    }
}

struct Gaps(Vec<Spacer>);

impl SpacerProvider for Gaps {
    fn spacers(&self, lines: Range<usize>, _: &App) -> Vec<Spacer> {
        self.0.iter().filter(|spacer| lines.contains(&spacer.line())).cloned().collect()
    }
}

pub(super) fn hunk_spacer(hunk: &Hunk, rows: usize) -> Spacer {
    let size = 1 + hunk.old.len();
    if hunk.new.start < rows { Spacer::above(hunk.new.start, size) } else { Spacer::below(rows.saturating_sub(1), size) }
}

fn decorate(tab: &mut FileTab, cx: &mut Context<FileTab>) {
    let Some(editor) = tab.editor.clone() else { return };
    let hunks = tab.review.hunks.clone();
    tab.set_agent_marks(hunks.iter().map(|hunk| hunk.new_bytes.clone()).collect(), cx);
    let added = Rc::new(Added(hunks.iter().filter(|hunk| !hunk.new.is_empty()).map(|hunk| hunk.new.clone()).collect()));
    match &tab.review.lines {
        Some(lines) => lines.set_provider(added, cx),
        None => tab.review.lines = Some(editor.update(cx, |editor, cx| editor.create_line_decorations_collection(added, cx))),
    }
    refresh_spacers(tab, cx);
}

pub(in crate::screens::files) fn refresh_spacers(tab: &mut FileTab, cx: &mut Context<FileTab>) {
    use gpui_kit::component::input::RopeExt as _;

    let Some(editor) = tab.editor.clone() else { return };
    let rows = editor.read(cx).text().lines_len();
    let gaps: Vec<_> = tab.review.hunks.iter().map(|hunk| hunk_spacer(hunk, rows))
        .chain(tab.code_lens_rows().map(|row| Spacer::above(row, 1)))
        .collect();
    if gaps == tab.review.spacers { return; }
    tab.review.spacers = gaps.clone();
    let provider: Option<Rc<dyn SpacerProvider>> = (!gaps.is_empty()).then(|| Rc::new(Gaps(gaps)) as _);
    editor.update(cx, |editor, cx| editor.set_spacer_provider(provider, cx));
}

pub(super) fn keep_hunk(tab: &mut FileTab, index: usize, cx: &mut Context<FileTab>) {
    let hunks = up_to_date_hunks(tab, cx);
    let (Some(hunk), Some(editor), Some((base, _))) = (hunks.get(index), tab.editor.clone(), tab.review.base.clone()) else { return };
    let text = editor.read(cx).value();
    set_review_base(tab, base_with_hunk_kept(&base, &text, hunk), cx);
    refresh(tab, Duration::ZERO, cx);
}

pub(super) fn undo_hunks(tab: &mut FileTab, range: Range<usize>, window: &mut Window, cx: &mut Context<FileTab>) {
    let hunks = up_to_date_hunks(tab, cx);
    let (Some(first), Some(last), Some(editor), Some((base, _))) =
        (hunks.get(range.start), hunks.get(range.end.saturating_sub(1)), tab.editor.clone(), tab.review.base.clone())
    else {
        return;
    };
    if !editor.read(cx).is_editable() {
        return;
    }
    let bytes = first.new_bytes.start..last.new_bytes.end;
    let old = base[first.old_bytes.start..last.old_bytes.end].to_owned();
    let was_saved = !tab.dirty;
    tab.review.own_edits_pending += 1;
    editor.update(cx, |editor, cx| {
        editor.set_selected_range(bytes, cx);
        editor.replace(old, window, cx);
    });
    if cx.try_global::<Round>().is_some_and(|round| round.is_latin1_origin(&tab.path)) {
        tab.restore_latin1_after_undo(cx);
    }
    if was_saved {
        cx.defer_in(window, |tab, window, cx| tab.save(None, window, cx).detach());
    }
}

fn caret_row(tab: &FileTab, cx: &App) -> usize {
    tab.editor.as_ref().map(|editor| editor.read(cx).cursor_position().line as usize).unwrap_or(0)
}

pub(in crate::screens::files) fn keep_action(tab: &mut FileTab, _: &KeepHunk, _: &mut Window, cx: &mut Context<FileTab>) {
    let hunks = up_to_date_hunks(tab, cx);
    if let Some(index) = hunk_at_row(&hunks, caret_row(tab, cx)) {
        keep_hunk(tab, index, cx);
    }
}

pub(in crate::screens::files) fn undo_action(tab: &mut FileTab, _: &UndoHunk, window: &mut Window, cx: &mut Context<FileTab>) {
    let hunks = up_to_date_hunks(tab, cx);
    if let Some(index) = hunk_at_row(&hunks, caret_row(tab, cx)) {
        undo_hunks(tab, index..index + 1, window, cx);
    }
}

fn jump(tab: &mut FileTab, forward: bool, window: &mut Window, cx: &mut Context<FileTab>) {
    let hunks = up_to_date_hunks(tab, cx);
    if let Some(hunk) = adjacent_hunk(&hunks, caret_row(tab, cx), forward).and_then(|index| hunks.get(index)) {
        tab.go_to(hunk.new.start as u32 + 1, 1, window, cx);
    }
}

pub(in crate::screens::files) fn next_action(tab: &mut FileTab, _: &NextHunk, window: &mut Window, cx: &mut Context<FileTab>) {
    jump(tab, true, window, cx);
}

pub(in crate::screens::files) fn previous_action(tab: &mut FileTab, _: &PreviousHunk, window: &mut Window, cx: &mut Context<FileTab>) {
    jump(tab, false, window, cx);
}

fn keep_all(tab: &mut FileTab, cx: &mut Context<FileTab>) {
    let (Some(editor), true) = (tab.editor.clone(), tab.review.base.is_some()) else { return };
    let text = editor.read(cx).value().to_string();
    set_review_base(tab, text, cx);
    refresh(tab, Duration::ZERO, cx);
}

pub(in crate::screens::files) fn band(tab: &FileTab, theme: &Theme, cx: &mut Context<FileTab>) -> Option<AnyElement> {
    let count = tab.review.hunks.len();
    if count == 0 {
        return None;
    }
    let locale_code = locale(cx);
    let title = cx.global::<Round>().title(locale_code, theme);
    let hunk_count = match (locale_code, count) {
        ("pt", 1) => "1 trecho".to_owned(),
        ("es", 1) => "1 fragmento".to_owned(),
        ("fr", 1) => "1 bloc".to_owned(),
        ("de", 1) => "1 Abschnitt".to_owned(),
        ("pt", count) => format!("{count} trechos"),
        ("es", count) => format!("{count} fragmentos"),
        ("fr", count) => format!("{count} blocs"),
        ("de", count) => format!("{count} Abschnitte"),
        (_, 1) => "1 hunk".to_owned(),
        (_, count) => format!("{count} hunks"),
    };
    let actions = vec![
        button(
            "round-keep-all",
            pick(locale_code, "Manter tudo", "Keep all"),
            ButtonStyle { tone: Tone::Ghost, is_compact: true, theme },
        )
        .on_click(cx.listener(|tab, _, _, cx| keep_all(tab, cx)))
        .into_any_element(),
        button(
            "round-undo-all",
            pick(locale_code, "Desfazer tudo", "Undo all"),
            ButtonStyle { tone: Tone::Ghost, is_compact: true, theme },
        )
        .on_click(cx.listener(|tab, _, window, cx| {
            let count = up_to_date_hunks(tab, cx).len();
            undo_hunks(tab, 0..count, window, cx);
        }))
        .into_any_element(),
        button(
            "round-open",
            pick(locale_code, "Abrir revisão", "Open review"),
            ButtonStyle { tone: Tone::Default, is_compact: true, theme },
        )
        .on_click(|_, window, cx| open_here(window, cx))
        .into_any_element(),
    ];
    Some(bar(false, format!("{title}: {hunk_count}"), actions, theme).into_any_element())
}
