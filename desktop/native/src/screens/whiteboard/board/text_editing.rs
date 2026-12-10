use gpui_kit::component::input::{InputEvent, TextareaState};
use gpui_kit::*;

use super::{Board, BoardEvent, Target, Typing, bounds_origin};
use crate::design::i18n::pick;
use crate::screens::whiteboard::geometry::{self, ScenePoint};
use crate::screens::whiteboard::ops::locked;
use crate::screens::whiteboard::scene;

impl Board {
    pub(super) fn begin_text_edit_at(&mut self, pointer: ScenePoint, window: &mut Window, cx: &mut Context<Self>) {
        window.prevent_default();
        let hit_index = self
            .scene
            .hit(pointer.0, pointer.1, 6. / self.zoom)
            .or_else(|| self.scene.bindable_at(pointer, usize::MAX))
            .filter(|&index| !locked(&self.scene.elements[index]));
        let existing = hit_index.and_then(|index| if self.scene.elements[index]["type"] == "text" { Some(index) } else { self.scene.bound_text(index) });
        let mut font_size = self.style["fontSize"].as_f64().unwrap_or(20.);
        let (target, anchor, content) = match (existing, hit_index) {
            (Some(index), _) => {
                let element = &self.scene.elements[index];
                font_size = element["fontSize"].as_f64().unwrap_or(font_size);
                let content = element["originalText"].as_str().or(element["text"].as_str()).unwrap_or_default().to_owned();
                (Target::Existing(scene::id(element).to_owned()), bounds_origin(element), content)
            }
            (None, Some(index)) if matches!(self.scene.elements[index]["type"].as_str(), Some("rectangle" | "diamond" | "ellipse" | "arrow")) => {
                let center = geometry::center(&self.scene.elements[index]);
                (Target::Inside(scene::id(&self.scene.elements[index]).to_owned()), (center.0 - 40., center.1 - font_size * 0.625), String::new())
            }
            _ => (Target::Free, pointer, String::new()),
        };
        let placeholder = pick(&self.locale, "Texto", "Text");
        let field = cx.new(|cx| TextareaState::new(window, cx).auto_grow(1, 12).placeholder(placeholder));
        field.update(cx, |field, cx| {
            field.set_value(content, window, cx);
            field.focus(window, cx);
        });
        let _subscription = cx.subscribe(&field, |this, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Blur) {
                this.commit_text(cx);
            }
        });
        self.selection.clear();
        self.typing = Some(Typing { field, target, at: anchor, size: font_size, _subscription });
        cx.emit(BoardEvent::Changed);
        self.draw(cx);
        cx.notify();
    }
}
