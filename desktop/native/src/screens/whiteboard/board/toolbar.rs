use crate::shell::preview_controls::ToolbarTool;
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
            palette = palette.child(
                tool(ToolbarTool { id, name: icon, label, is_active: self.tool == drawing_tool, is_enabled: true }, theme)
                    .size(theme.control.sm)
                    .on_click(cx.listener(move |board, _, window, cx| {
                        board.choose_tool(drawing_tool, cx);
                        board.focus.focus(window, cx);
                    })),
            );
        }
        let repeat_label = pick(&self.locale, "Repetir formas e linhas (Q)", "Repeat shapes and lines (Q)");
        palette = palette.child(separator(theme)).child(
            tool(
                ToolbarTool { id: "wb-repeat", name: "Pin", label: repeat_label, is_active: self.keep_drawing, is_enabled: true },
                theme,
            )
            .size(theme.control.sm)
            .aria_toggled(self.keep_drawing.into())
            .on_click(cx.listener(|board, _, window, cx| {
                board.toggle_repeated_drawing(cx);
                board.focus.focus(window, cx);
            })),
        );
        Some(div().absolute().top(TOOLBAR_TOP).w_full().px(ISLAND_MARGIN).flex().justify_center().child(palette))
    }

    fn drawing_hint(&self, theme: &Theme) -> Option<Div> {
        if self.bounds.size.width < px(680.) || self.ai_activity || self.read_only {
            return None;
        }
        let hint = match self.tool {
            Tool::Rectangle | Tool::Diamond | Tool::Ellipse => pick(&self.locale, "Shift para manter a proporção", "Hold Shift for equal sides"),
            Tool::Arrow | Tool::Line => pick(&self.locale, "Shift para alinhar a cada 45°", "Hold Shift to snap to 45°"),
            _ => return None,
        };
        Some(div().absolute().bottom(px(8.)).w_full().text_center().text_size(theme.text_xs.size).text_color(theme.muted).child(hint))
    }

    fn zoom_controls(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.locale.as_str();
        let percent = format!("{}%", (self.zoom * 100.).round());
        tool_group(theme)
            .child(
                tool(
                    ToolbarTool {
                        id: "wb-out",
                        name: "Minus",
                        label: pick(locale, "Diminuir zoom", "Zoom out"),
                        is_active: false,
                        is_enabled: true,
                    },
                    theme,
                )
                .on_click(cx.listener(|this, _, _, cx| this.zoom_at(ZOOM_OUT_FACTOR, this.center(), cx))),
            )
            .child(
                div()
                    .id("wb-reset-zoom")
                    .min_w(ZOOM_LABEL_MIN_WIDTH)
                    .text_center()
                    .font_family(theme.mono.clone())
                    .role(Role::Button)
                    .tab_index(0)
                    .cursor_pointer()
                    .rounded(theme.radius_sm)
                    .aria_label(pick(locale, "Voltar a 100%", "Reset to 100%"))
                    .tooltip(crate::design::key_badge::tooltip(pick(locale, "Voltar a 100%", "Reset to 100%")))
                    .hover(|style| style.bg(theme.hover))
                    .focus_visible(|style| style.shadow(crate::design::kit::focus_ring(theme)))
                    .on_click(cx.listener(|board, _, _, cx| board.zoom_at(1. / board.zoom, board.center(), cx)))
                    .text_size(theme.text_xs.size)
                    .text_color(theme.fg)
                    .child(percent),
            )
            .child(
                tool(
                    ToolbarTool {
                        id: "wb-in",
                        name: "Plus",
                        label: pick(locale, "Aumentar zoom", "Zoom in"),
                        is_active: false,
                        is_enabled: true,
                    },
                    theme,
                )
                .on_click(cx.listener(|this, _, _, cx| this.zoom_at(ZOOM_IN_FACTOR, this.center(), cx))),
            )
            .child(separator(theme))
            .child(
                tool(
                    ToolbarTool {
                        id: "wb-fit",
                        name: "Expand",
                        label: pick(locale, "Ajustar à tela", "Fit to screen"),
                        is_active: false,
                        is_enabled: true,
                    },
                    theme,
                )
                .on_click(cx.listener(|this, _, _, cx| {
                    this.fit_to_drawing();
                    this.draw(cx);
                    cx.notify();
                })))
    }

    fn edit_controls(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.locale.as_str();
        tool_group(theme)
            .child(tool(ToolbarTool { id: "wb-undo", name: "Undo2", label: pick(locale, "Desfazer (Ctrl+Z)", "Undo (Ctrl+Z)"), is_active: false, is_enabled: !self.history.is_empty() }, theme)
                .on_click(cx.listener(|this, _, _, cx| this.undo(cx))))
            .child(tool(ToolbarTool { id: "wb-redo", name: "Redo2", label: pick(locale, "Refazer (Ctrl+Shift+Z)", "Redo (Ctrl+Shift+Z)"), is_active: false, is_enabled: !self.undone.is_empty() }, theme)
                .on_click(cx.listener(|this, _, _, cx| this.redo(cx))))
            .child(tool(ToolbarTool { id: "wb-delete", name: "Trash2", label: pick(locale, "Excluir (Delete)", "Delete (Delete)"), is_active: false, is_enabled: !self.selection.is_empty() }, theme)
                .on_click(cx.listener(|this, _, _, cx| this.delete(cx))))
            .when(self.path.is_some(), |row| row.child(separator(theme)).child(
                tool(ToolbarTool { id: "wb-save", name: "Save", label: pick(locale, "Salvar (Ctrl+S)", "Save (Ctrl+S)"), is_active: self.is_dirty(), is_enabled: !self.saving }, theme)
                    .on_click(cx.listener(|this, _, _, cx| this.save(cx).detach()))))
            .when_some(self.saved.clone(), |row, text| row.child(div().px(px(6.)).text_size(theme.text_xs.size).text_color(theme.muted).child(text)))
    }

    pub(super) fn canvas_controls(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        div().absolute().bottom(ISLAND_MARGIN).w_full().px(ISLAND_MARGIN).flex().flex_wrap()
            .justify_between().items_end().gap(px(4.))
            .children(self.drawing_hint(theme))
            .child(self.zoom_controls(theme, cx))
            .when(!self.read_only, |row| row.child(self.edit_controls(theme, cx)))
    }
}
