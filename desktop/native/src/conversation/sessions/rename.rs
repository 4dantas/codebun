use gpui_kit::component::input::Escape;

use super::*;

const MAX_SESSION_TITLE_CHARS: usize = 60;

#[derive(Debug, PartialEq)]
pub(super) enum TitleEdit {
    Unchanged,
    Empty,
    Rename(String),
}

pub(super) fn resolve_title_edit(original: &str, typed: &str) -> TitleEdit {
    let next: String = typed.trim().chars().take(MAX_SESSION_TITLE_CHARS).collect();
    if next.is_empty() {
        TitleEdit::Empty
    } else if next == original.trim() {
        TitleEdit::Unchanged
    } else {
        TitleEdit::Rename(next)
    }
}

pub(super) struct InlineRename {
    row_key: SharedString,
    session_id: String,
    original_title: String,
    input: Entity<InputState>,
    has_input_focus: bool,
    _subscription: Subscription,
}

impl SessionsView {
    pub(super) fn start_rename(
        &mut self,
        row_key: SharedString,
        session_id: String,
        original_title: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let input = cx.new(|cx| InputState::new(window, cx).default_value(original_title.clone()));
        let _subscription = cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| match event {
            InputEvent::PressEnter { .. } => this.finish_rename(true, window, cx),
            InputEvent::Focus => {
                if let Some(rename) = this.rename.as_mut() {
                    rename.has_input_focus = true;
                }
            }
            InputEvent::Blur if this.rename.as_ref().is_some_and(|rename| rename.has_input_focus) => {
                this.finish_rename(false, window, cx)
            }
            _ => {}
        });
        self.rename = Some(InlineRename { row_key, session_id, original_title, input: input.clone(), has_input_focus: false, _subscription });
        cx.notify();
        window.defer(cx, move |window, cx| {
            input.update(cx, |input, cx| {
                input.focus(window, cx);
                input.select_all(window, cx);
            });
        });
    }

    pub fn rename_focused_session(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let focused_key = self
            .row_focus
            .iter()
            .find(|(_, focus)| focus.open.is_focused(window))
            .map(|(row_key, _)| row_key.clone());
        let target = self.rows.iter().find_map(|row| match row {
            VirtualRow::SessionRow { row_key, session } if Some(row_key) == focused_key.as_ref() => {
                Some((row_key.clone(), session.id.clone(), session.title.clone()))
            }
            _ => None,
        });
        if let Some((row_key, session_id, title)) = target {
            self.start_rename(row_key, session_id, title, window, cx);
        }
    }

    pub fn has_focused_session_row(&self, window: &Window) -> bool {
        self.rename.is_none() && self.row_focus.values().any(|focus| focus.open.is_focused(window))
    }

    pub(super) fn is_renaming(&self, row_key: &SharedString) -> bool {
        self.rename.as_ref().is_some_and(|rename| &rename.row_key == row_key)
    }

    fn finish_rename(&mut self, should_restore_focus: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(rename) = self.rename.take() else { return };
        let typed = rename.input.read(cx).value().to_string();
        match resolve_title_edit(&rename.original_title, &typed) {
            TitleEdit::Unchanged => {}
            TitleEdit::Empty => {
                let message = pick(&self.sidebar_snapshot.locale, "O título não pode ficar vazio", "Title cannot be empty");
                window.push_notification(Notification::warning(message), cx);
            }
            TitleEdit::Rename(title) => {
                self.run_change("sessionRename", json!({ "id": rename.session_id, "title": title }), window, cx);
            }
        }
        if should_restore_focus {
            if let Some(focus) = self.row_focus.get(&rename.row_key) {
                focus.open.focus(window, cx);
            }
        }
        cx.notify();
    }

    pub(super) fn cancel_rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(rename) = self.rename.take() else { return };
        if let Some(focus) = self.row_focus.get(&rename.row_key) {
            focus.open.focus(window, cx);
        }
        cx.notify();
    }

    pub(super) fn render_rename_input(&self, cx: &Context<Self>) -> Option<Div> {
        let rename = self.rename.as_ref()?;
        Some(
            div()
                .min_w_0()
                .flex_1()
                .on_action(cx.listener(|this, _: &Escape, window, cx| this.cancel_rename(window, cx)))
                .child(Input::new(&rename.input).xsmall()),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::rust_2024::test;

    #[test]
    fn a_new_title_is_trimmed_and_kept() {
        assert_eq!(resolve_title_edit("Old", "  New title \n"), TitleEdit::Rename("New title".to_owned()));
    }

    #[test]
    fn a_blank_title_is_empty_and_never_renames() {
        assert_eq!(resolve_title_edit("Old", ""), TitleEdit::Empty);
        assert_eq!(resolve_title_edit("Old", " \t "), TitleEdit::Empty);
    }

    #[test]
    fn the_same_title_changes_nothing_even_with_stray_spaces() {
        assert_eq!(resolve_title_edit("Old", "Old"), TitleEdit::Unchanged);
        assert_eq!(resolve_title_edit(" Old ", "  Old"), TitleEdit::Unchanged);
    }

    #[test]
    fn a_long_title_is_cut_to_the_limit_before_comparing() {
        let long = "é".repeat(80);
        let TitleEdit::Rename(title) = resolve_title_edit("Old", &long) else { panic!("expected a rename") };
        assert_eq!(title.chars().count(), MAX_SESSION_TITLE_CHARS);
        assert_eq!(resolve_title_edit(&title, &long), TitleEdit::Unchanged);
    }
}
