use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::{Board, Tool};
use crate::design::i18n::pick;
use crate::design::theme::Theme;
use crate::screens::previews::tool;
use crate::screens::whiteboard::{island, separator};

const ZOOM_OUT_FACTOR: f64 = 0.8;
const ZOOM_IN_FACTOR: f64 = 1.25;
const ZOOM_LABEL_MIN_WIDTH: Pixels = px(36.);
const ISLAND_MARGIN: Pixels = px(10.);
const TOOLBAR_TOP: Pixels = px(12.);

fn tool_group(theme: &Theme) -> Div {
    island(theme).flex().flex_wrap().items_center().justify_center().gap(px(2.)).p(px(4.))
}

impl Board {
    pub(super) fn drawing_tools(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        if self.read_only {
            return None;
        }
        let mut palette = tool_group(theme);
        for drawing_tool in Tool::ALL {
            if matches!(drawing_tool, Tool::Rectangle | Tool::Pen) {
                palette = palette.child(separator(theme));
            }
            let (id, icon, label) = drawing_tool.look(&self.locale);
            palette = palette.child(tool(id, icon, label, self.tool == drawing_tool, true, theme)
                .size(theme.control.sm)
                .on_click(cx.listener(move |board, _, window, cx| {
                    board.commit_text(cx);
                    board.tool = drawing_tool;
                    board.focus.focus(window, cx);
                    cx.notify();
                })));
        }
        Some(div().absolute().top(TOOLBAR_TOP).w_full().px(ISLAND_MARGIN).flex().justify_center().child(palette))
    }

    fn zoom_controls(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.locale.as_str();
        let percent = format!("{}%", (self.zoom * 100.).round());
        tool_group(theme)
            .child(tool("wb-out", "Minus", pick(locale, "Diminuir zoom", "Zoom out"), false, true, theme)
                .on_click(cx.listener(|this, _, _, cx| this.zoom_at(ZOOM_OUT_FACTOR, this.center(), cx))))
            .child(div().min_w(ZOOM_LABEL_MIN_WIDTH).text_center().font_family(theme.mono.clone())
                .text_size(theme.text_xs.size).text_color(theme.fg).child(percent))
            .child(tool("wb-in", "Plus", pick(locale, "Aumentar zoom", "Zoom in"), false, true, theme)
                .on_click(cx.listener(|this, _, _, cx| this.zoom_at(ZOOM_IN_FACTOR, this.center(), cx))))
            .child(separator(theme))
            .child(tool("wb-fit", "Expand", pick(locale, "Ajustar à tela", "Fit to screen"), false, true, theme)
                .on_click(cx.listener(|this, _, _, cx| {
                    this.fit_to_drawing();
                    this.draw(cx);
                    cx.notify();
                })))
    }

    fn edit_controls(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.locale.as_str();
        tool_group(theme)
            .child(tool("wb-undo", "Undo2", pick(locale, "Desfazer (Ctrl+Z)", "Undo (Ctrl+Z)"), false, !self.history.is_empty(), theme)
                .on_click(cx.listener(|this, _, _, cx| this.undo(cx))))
            .child(tool("wb-redo", "Redo2", pick(locale, "Refazer (Ctrl+Shift+Z)", "Redo (Ctrl+Shift+Z)"), false, !self.undone.is_empty(), theme)
                .on_click(cx.listener(|this, _, _, cx| this.redo(cx))))
            .child(tool("wb-delete", "Trash2", pick(locale, "Excluir (Delete)", "Delete (Delete)"), false, !self.selection.is_empty(), theme)
                .on_click(cx.listener(|this, _, _, cx| this.delete(cx))))
            .when(self.path.is_some(), |row| row.child(separator(theme)).child(
                tool("wb-save", "Save", pick(locale, "Salvar (Ctrl+S)", "Save (Ctrl+S)"), self.is_dirty(), !self.saving, theme)
                    .on_click(cx.listener(|this, _, _, cx| this.save(cx).detach()))))
            .when_some(self.saved.clone(), |row, text| row.child(div().px(px(6.)).text_size(theme.text_xs.size).text_color(theme.muted).child(text)))
    }

    pub(super) fn canvas_controls(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        div().absolute().bottom(ISLAND_MARGIN).w_full().px(ISLAND_MARGIN).flex().flex_wrap()
            .justify_between().items_end().gap(px(4.))
            .child(self.zoom_controls(theme, cx))
            .when(!self.read_only, |row| row.child(self.edit_controls(theme, cx)))
    }
}
