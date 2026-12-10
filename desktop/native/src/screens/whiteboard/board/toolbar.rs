use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::{Board, Tool};
use crate::screens::whiteboard::separator;
use crate::design::i18n::pick;
use crate::screens::previews::tool;
use crate::design::theme::Theme;

impl Board {
    pub(super) fn island(&self, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let locale = self.locale.as_str();
        let mut tools = div()
            .flex()
            .flex_wrap()
            .justify_center()
            .items_center()
            .gap(px(2.))
            .p(px(4.))
            .rounded(theme.radius_xl)
            .border_1()
            .border_color(theme.line_subtle)
            .bg(theme.surface)
            .shadow_lg()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation());
        let edit = !self.read_only;
        for each in Tool::ALL.into_iter().filter(|_| edit) {
            let (id, icon, label) = each.look(locale);
            tools = tools.child(tool(id, icon, label, self.tool == each, true, &theme).on_click(cx.listener(move |this, _, _, cx| {
                this.commit_text(cx);
                this.tool = each;
                cx.notify();
            })));
        }
        let percent = format!("{}%", (self.zoom * 100.).round());
        tools
            .when(edit, |this| {
                this.child(separator(&theme))
                    .child(tool("wb-undo", "Undo2", pick(locale, "Desfazer (Ctrl+Z)", "Undo (Ctrl+Z)"), false, !self.history.is_empty(), &theme)
                        .on_click(cx.listener(|this, _, _, cx| this.undo(cx))))
                    .child(tool("wb-redo", "Redo2", pick(locale, "Refazer (Ctrl+Shift+Z)", "Redo (Ctrl+Shift+Z)"), false, !self.undone.is_empty(), &theme)
                        .on_click(cx.listener(|this, _, _, cx| this.redo(cx))))
                    .child(tool("wb-delete", "Trash2", pick(locale, "Excluir (Delete)", "Delete (Delete)"), false, !self.selection.is_empty(), &theme)
                        .on_click(cx.listener(|this, _, _, cx| this.delete(cx))))
            })
            .child(tool("wb-out", "ZoomOut", pick(locale, "Diminuir zoom", "Zoom out"), false, true, &theme)
                .on_click(cx.listener(|this, _, _, cx| this.zoom_at(0.8, this.center(), cx))))
            .child(div().min_w(px(40.)).text_center().font_family(theme.mono.clone()).text_size(theme.text_xs.size).text_color(theme.muted).child(percent))
            .child(tool("wb-in", "ZoomIn", pick(locale, "Aumentar zoom", "Zoom in"), false, true, &theme)
                .on_click(cx.listener(|this, _, _, cx| this.zoom_at(1.25, this.center(), cx))))
            .child(tool("wb-fit", "Expand", pick(locale, "Ajustar à tela", "Fit to screen"), false, true, &theme).on_click(cx.listener(|this, _, _, cx| {
                this.fit_to_drawing();
                this.draw(cx);
                cx.notify();
            })))
            .when(edit && self.path.is_some(), |this| {
                this.child(separator(&theme)).child(
                    tool("wb-save", "Save", pick(locale, "Salvar (Ctrl+S)", "Save (Ctrl+S)"), self.is_dirty(), !self.saving, &theme)
                        .on_click(cx.listener(|this, _, _, cx| this.save(cx).detach())),
                )
            })
            .when_some(self.saved.clone(), |this, text| this.child(div().px(px(6.)).text_size(theme.text_xs.size).text_color(theme.muted).child(text)))
    }
}
