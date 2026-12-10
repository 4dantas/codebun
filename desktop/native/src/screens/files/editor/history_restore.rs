use gpui_kit::component::WindowExt as _;

use super::*;
use crate::screens::files::history::{Failure, HistoryView, Restored};
use crate::screens::files::ui::frame;

impl FileTab {
    fn restore_revision(&mut self, text: String, revision: u64, mtime: f64, window: &mut Window, cx: &mut Context<Self>) -> Restored {
        if self.dirty || self.saving || self.conflict.is_some() || self.recovery.is_some() {
            return Restored::Failed(Failure::Dirty);
        }
        if self.revision != revision || self.base.mtime_ms != mtime || self.missing {
            return Restored::Failed(Failure::Changed);
        }
        self.replace_from_history(text, window, cx)
    }

    fn restore_part(&mut self, text: String, revision: u64, window: &mut Window, cx: &mut Context<Self>) -> Restored {
        if self.saving || self.conflict.is_some() || self.recovery.is_some() || self.missing || !self.editable() {
            return Restored::Failed(Failure::Dirty);
        }
        if self.revision != revision {
            return Restored::Failed(Failure::Changed);
        }
        self.replace_from_history(text, window, cx)
    }

    fn replace_from_history(&mut self, text: String, window: &mut Window, cx: &mut Context<Self>) -> Restored {
        let text = if self.crlf { text.replace("\r\n", "\n").replace('\n', "\r\n") } else { text.replace("\r\n", "\n") };
        if let Some(editor) = &self.editor {
            editor.update(cx, |editor, cx| editor.replace_all(text, window, cx));
        }
        self.mode = Mode::Code;
        cx.notify();
        Restored::Done
    }

    pub(super) fn open_history(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(current) = self.text(cx) else { return };
        let is_portuguese = self.is_portuguese(cx);
        let blocked = self.dirty || self.recovery.is_some() || self.conflict.is_some() || self.missing;
        let (revision, mtime) = (self.revision, self.base.mtime_ms);
        let tab = cx.entity().downgrade();
        let restore = Box::new(move |text: String, window: &mut Window, cx: &mut App| {
            tab.update(cx, |tab, cx| tab.restore_revision(text, revision, mtime, window, cx))
                .unwrap_or(Restored::Failed(Failure::Changed))
        });
        let tab = cx.entity().downgrade();
        let patch = Box::new(move |text: String, window: &mut Window, cx: &mut App| {
            tab.update(cx, |tab, cx| tab.restore_part(text, revision, window, cx))
                .unwrap_or(Restored::Failed(Failure::Changed))
        });
        let model = self.model.clone();
        let path = self.path.clone();
        let view = cx.new(|cx| HistoryView::new(model, path, current, blocked, restore, patch, cx));
        let theme = Theme::global(cx).clone();
        let title = format!("{} · {}", text::history_title(is_portuguese), self.name);
        window.open_dialog(cx, move |dialog, _, _| frame(dialog, title.clone(), 720., &theme).child(view.clone()));
    }
}
