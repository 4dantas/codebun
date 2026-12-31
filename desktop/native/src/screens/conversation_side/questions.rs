use super::{ChatSide, Section};
use crate::shell::dialogs::{Dialogs, QuestionPreview};
use gpui_kit::{AnyElement, App, Context, Empty, Entity, IntoElement as _};

pub(super) struct QuestionTab {
    dialogs: Entity<Dialogs>,
    option: usize,
    previous: Option<Section>,
    was_open: bool,
}

impl ChatSide {
    pub(crate) fn shows_question_preview(&self) -> bool {
        self.open && self.section == Some(Section::Question)
    }

    pub(super) fn on_question_preview(&mut self, dialogs: Entity<Dialogs>, event: &QuestionPreview, cx: &mut Context<Self>) {
        match event {
            QuestionPreview::Selected(option) => {
                if let Some(tab) = &mut self.question_tab && self.section == Some(Section::Question) {
                    tab.option = *option;
                } else {
                    self.question_tab = Some(QuestionTab {
                        dialogs,
                        option: *option,
                        previous: self.section,
                        was_open: self.open,
                    });
                }
                self.maximized = false;
                self.activate(Section::Question, cx);
            }
            QuestionPreview::Closed if self.question_tab.is_some() => {
                self.discard_question_preview();
                self.changed(cx);
            }
            QuestionPreview::Closed => {}
        }
    }

    pub(super) fn discard_question_preview(&mut self) {
        let Some(tab) = self.question_tab.take() else { return };
        if self.section == Some(Section::Question) {
            self.section = tab.previous;
            self.open &= tab.was_open;
            self.maximized = false;
        }
    }

    pub(super) fn render_question_preview(&self, is_compact: bool, cx: &App) -> AnyElement {
        self.question_tab.as_ref().and_then(|tab| {
            tab.dialogs.read(cx).question_preview(tab.option, &tab.dialogs.downgrade(), is_compact, cx)
        }).unwrap_or_else(|| Empty.into_any_element())
    }
}

#[cfg(test)]
mod tests {
    use super::{ChatSide, Dialogs, QuestionPreview, Section};
    use gpui_kit::{App, AppContext as _, EmptyView, Entity, WindowOptions, platform};
    use crate::conversation::composer::Composer;
    use crate::design::theme::Theme;
    use crate::host::{bridge::Bridge, model::Model};
    use crate::shell::dialogs::questions::DocumentViews;
    use serde_json::Value;
    use std::time::Duration;

    #[test]
    fn clicking_an_option_opens_the_conversation_sidebar_without_submitting() {
        use gpui_kit::{MouseButton, MouseDownEvent, MouseUpEvent, PlatformInput, point, px};
        use std::{cell::Cell, rc::Rc};

        let is_open = Rc::new(Cell::new(false));
        let observed = is_open.clone();
        Dialogs::check_list_selection_without_submission(move |model, window, cx| {
            let composer = cx.new(|cx| Composer::new(model.clone(), window, cx));
            let side = cx.new(|cx| ChatSide::new(model, composer, window, cx));
            assert!(!side.read(cx).shows_question_preview());
            let position = point(px(110.), px(92.));
            let button = MouseButton::Left;
            window.dispatch_event(PlatformInput::MouseDown(MouseDownEvent { position, button, click_count: 1, ..Default::default() }), cx);
            window.dispatch_event(PlatformInput::MouseUp(MouseUpEvent { position, button, click_count: 1, ..Default::default() }), cx);
            cx.spawn(async move |cx| {
                cx.update(|cx| {
                    let sidebar = side.read(cx);
                    observed.set(sidebar.shows_question_preview());
                    assert_eq!(sidebar.question_tab.as_ref().unwrap().option, 1);
                });
            }).detach();
        });
        assert!(is_open.get());
    }

    #[test]
    fn replacing_the_question_preview_keeps_the_file_tab_and_restores_it_on_close() {
        platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let (window, side) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                let composer = cx.new(|cx| Composer::new(model.clone(), window, cx));
                cx.new(|cx| ChatSide::new(model.clone(), composer, window, cx))
            }).unwrap();
            window.update(cx, |_, window, cx| {
                let empty = |_: &str, _: &Entity<Model>, cx: &mut App| cx.new(|_| EmptyView).into();
                let documents = DocumentViews { model, open_markdown: empty, open_html: empty };
                let dialogs = cx.new(|cx| Dialogs::new(documents, window, cx));
                side.update(cx, |side, cx| {
                    side.show("/example.rs".into(), None, window, cx);
                    for index in [0, 1] {
                        side.on_question_preview(dialogs.clone(), &QuestionPreview::Selected(index), cx);
                        assert!(side.shows_question_preview());
                        assert_eq!(side.question_tab.as_ref().unwrap().option, index);
                    }
                    side.close_section(Section::Question, window, cx);
                    assert!(side.open && side.section == Some(Section::Preview));
                    assert_eq!(side.items[side.active].path, "/example.rs");
                    side.open = false;
                    side.on_question_preview(dialogs.clone(), &QuestionPreview::Selected(0), cx);
                    side.on_question_preview(dialogs, &QuestionPreview::Closed, cx);
                    assert!(!side.open && side.question_tab.is_none());
                });
            }).unwrap();
            cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
        });
    }
}
