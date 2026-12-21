use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{Disableable as _, Sizable as _};

use super::*;
use crate::design::raster::hex;
use crate::screens::whiteboard::annotation::{AnnotationBase, decode_base, scene_over_image};

pub(super) struct ImageAnnotation {
    attachment_id: String,
    pub(super) name: String,
    board: Entity<Board>,
    base: AnnotationBase,
    save_request: Option<u64>,
}

impl ImageAnnotation {
    fn from_attachment(attachment: &Value, locale: String, cx: &mut App) -> Result<Self, String> {
        let bytes = std::fs::read(field(attachment, "path")).map_err(|error| error.to_string())?;
        let base = decode_base(&bytes)?;
        let board = cx.new(|cx| {
            let mut board = Board::new(scene_over_image(&base), None, locale, cx);
            board.start_drawing_with(hex(Theme::global(cx).error), cx);
            board
        });
        Ok(Self {
            attachment_id: field(attachment, "id").to_owned(),
            name: field(attachment, "name").to_owned(),
            board,
            base,
            save_request: None,
        })
    }

    pub(super) fn section(&self) -> Section {
        Section::Annotation(self.board.entity_id())
    }
}

impl ChatSide {
    pub(super) fn open_annotation(&mut self, attachment_id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let board = match self.annotations.iter().find(|editor| editor.attachment_id == attachment_id) {
            Some(editor) => editor.board.clone(),
            None => {
                let Some(attachment) = self.composer.read(cx).attachment(attachment_id).cloned() else { return };
                let locale = self.model.read(cx).store.locale().to_owned();
                let editor = match ImageAnnotation::from_attachment(&attachment, locale, cx) {
                    Ok(editor) => editor,
                    Err(error) => return crate::conversation::agent::toast(error, window, cx),
                };
                let board = editor.board.clone();
                self.annotations.push(editor);
                board
            }
        };
        board.read(cx).focus_handle(cx).focus(window, cx);
        self.maximized = false;
        self.activate(Section::Annotation(board.entity_id()), cx);
    }

    pub(super) fn sync_annotations(&mut self, cx: &mut Context<Self>) {
        let draft = self.composer.clone();
        whiteboard::forget_sent_attachments(&self.model.clone(), |id, cx| draft.read(cx).attachment(id).is_some(), cx);
        let composer = self.composer.read(cx);
        let mut did_finish_save = false;
        let count = self.annotations.len();
        self.annotations.retain_mut(|editor| {
            if editor.save_request.is_some_and(|request_id| !composer.is_attachment_pending(request_id)) {
                editor.save_request = None;
                did_finish_save = true;
            }
            composer.attachment(&editor.attachment_id).is_some()
        });
        if did_finish_save || self.annotations.len() != count {
            self.changed(cx);
        }
    }

    fn apply_annotation(&mut self, board_id: EntityId, window: &mut Window, cx: &mut Context<Self>) {
        let Some(editor) = self.annotations.iter_mut().find(|editor| editor.board.entity_id() == board_id) else { return };
        if editor.save_request.is_some() {
            return;
        }
        let dark = Theme::global(cx).mode.is_dark();
        let png = match editor.board.update(cx, |board, cx| board.export_annotation(&editor.base, dark, cx)) {
            Ok(png) => png,
            Err(error) => return crate::conversation::agent::toast(error, window, cx),
        };
        editor.save_request = self.composer.update(cx, |composer, cx| composer.save_image_annotation(editor.attachment_id.clone(), png, window, cx));
        cx.notify();
    }

    pub(super) fn show_saved_annotation(&mut self, attachment_id: &str, path: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(index) = self.annotations.iter().position(|editor| editor.attachment_id == attachment_id) else { return };
        let editor = self.annotations.remove(index);
        if self.open && self.section == Some(editor.section()) {
            self.show(path.to_owned(), None, window, cx);
        } else {
            self.changed(cx);
        }
    }

    pub(super) fn annotation_panel(&self, board_id: EntityId, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let Some(editor) = self.annotations.iter().find(|editor| editor.board.entity_id() == board_id) else { return div() };
        let is_saving = editor.save_request.is_some();
        let swatches = [theme.error, theme.accent, theme.warning, theme.success].into_iter().enumerate().map(|(index, color)| {
            let board = editor.board.clone();
            div().id(("annotation-color", index)).size(theme.icon.lg).rounded_full().bg(color)
                .border_1().border_color(theme.line).cursor_pointer()
                .on_click(move |_, _, cx| board.update(cx, |board, cx| board.choose_stroke_color(hex(color), cx)))
        });
        let actions = div().flex().flex_shrink_0().flex_wrap().items_center().justify_between().gap(px(8.))
            .px(px(8.)).py(px(8.)).border_t_1().border_color(theme.line_subtle)
            .child(div().flex().items_center().gap(px(6.)).children(swatches))
            .child(div().flex().items_center().gap(px(6.))
                .child(Button::new("annotation-cancel").small().ghost().disabled(is_saving)
                    .label(pick(locale, "Cancelar", "Cancel"))
                    .on_click(cx.listener(move |side, _, window, cx| side.close_section(Section::Annotation(board_id), window, cx))))
                .child(Button::new("annotation-apply").small().primary().disabled(is_saving)
                    .label(if is_saving { pick(locale, "Aplicando…", "Applying…") } else { pick(locale, "Aplicar", "Apply") })
                    .on_click(cx.listener(move |side, _, window, cx| side.apply_annotation(board_id, window, cx)))));
        div().relative().size_full().flex().flex_col()
            .child(div().relative().flex_1().min_h_0().overflow_hidden().child(editor.board.clone()))
            .child(actions)
            .when(is_saving, |panel| panel.child(div().absolute().size_full().occlude()))
    }
}

#[cfg(test)]
mod tests {
    use super::{ChatSide, Composer, Model, Section, Theme};
    use gpui_kit::{AppContext as _, WindowOptions, platform};
    use serde_json::{Value, json};
    use std::time::Duration;
    use crate::host::bridge::Bridge;
    use gpui_kit::component::WindowExt as _;

    #[test]
    fn reopening_an_attachment_resumes_its_side_tab_and_cancel_keeps_the_original() {
        platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("photo.png");
            image::RgbaImage::new(40, 30).save(&path).unwrap();
            let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let photo = json!({"id": "photo", "name": "photo.png", "kind": "file", "path": path});
            model.update(cx, |model, _| model.store.snapshot = json!({
                "conversation": {"id": "first"}, "draft": {"attachments": [photo]},
            }));
            let (handle, side) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                let composer = cx.new(|cx| Composer::new(model.clone(), window, cx));
                cx.new(|cx| ChatSide::new(model, composer, window, cx))
            }).unwrap();
            handle.update(cx, |_, window, cx| side.update(cx, |side, cx| {
                side.open_annotation("photo", window, cx);
                let section = side.annotations[0].section();
                assert!(side.open && side.section == Some(section));
                assert!(!window.has_active_dialog(cx));
                side.activate(Section::Resources, cx);
                side.open_annotation("photo", window, cx);
                assert_eq!(side.annotations.len(), 1);
                assert!(side.section == Some(section));
                side.close_section(section, window, cx);
                assert!(side.annotations.is_empty());
                assert_eq!(side.composer.read(cx).attachment("photo"), Some(&photo));
            })).unwrap();
            cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
        });
    }
}
