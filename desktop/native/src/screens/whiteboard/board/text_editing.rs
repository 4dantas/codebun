mod selection;

use gpui_kit::component::input::{InputEvent, TextareaState};
use gpui_kit::*;
use serde_json::{Map, Value, json};

use super::{Board, BoardEvent, Tool};
use crate::screens::whiteboard::geometry::{self, ScenePoint};
use crate::screens::whiteboard::ops::locked;
use crate::screens::whiteboard::scene::{Scene, bounds, id};
use crate::screens::whiteboard::text_layout::{TextLine, original_text};

pub(super) struct Typing {
    pub(super) field: Entity<TextareaState>,
    pub(super) draft: TextDraft,
    target: Target,
    selection_anchor: Option<usize>,
    _subscription: Subscription,
    _selection: Subscription,
}

enum Target {
    Existing(String),
    Free(ScenePoint),
    Inside(String),
}

pub(super) struct TextDraft {
    pub(super) scene: Scene,
    pub(super) hidden: Vec<usize>,
    lines: Vec<TextLine>,
}

impl TextDraft {
    pub(super) fn label(&self) -> &Value {
        self.scene.elements.last().expect("text draft contains a label")
    }
}

impl Target {
    fn owner(&self, scene: &Scene) -> Option<usize> {
        match self {
            Self::Existing(label) => scene.index_of(label).and_then(|index| scene.index_of(scene.elements[index]["containerId"].as_str()?)),
            Self::Inside(owner) => scene.index_of(owner),
            Self::Free(_) => None,
        }
    }

    fn draft(&self, scene: &Scene, content: &str, style: &Map<String, Value>) -> Option<TextDraft> {
        let mut preview = Scene::empty();
        let mut hidden = Vec::new();
        let owner = self.owner(scene);
        if let Some(owner) = owner {
            preview.elements.push(scene.elements[owner].clone());
        }
        if let Self::Existing(label) = self
            && let Some(index) = scene.index_of(label)
        {
            preview.elements.push(scene.elements[index].clone());
            hidden.push(index);
        }
        let (_, lines) = self.write_text(&mut preview, content, style)?;
        if let Some(owner) = owner {
            if scene.elements[owner]["type"] != "arrow" && bounds(&preview.elements[0]) == bounds(&scene.elements[owner]) {
                preview.elements.remove(0);
            } else {
                hidden.push(owner);
            }
        }
        Some(TextDraft { scene: preview, hidden, lines })
    }

    fn write_text(&self, scene: &mut Scene, content: &str, style: &Map<String, Value>) -> Option<(usize, Vec<TextLine>)> {
        let index = match self {
            Self::Existing(label) => {
                let index = scene.index_of(label)?;
                scene.elements[index]["originalText"] = json!(content);
                index
            }
            Self::Inside(owner) => scene.create_bound_text(scene.index_of(owner)?, content, style),
            Self::Free((left, top)) => {
                let index = scene.create_text(*left, *top, content, "#1e1e1e");
                scene.apply_style(index, style);
                index
            }
        };
        let lines = scene.layout_edited_text(index);
        Some((index, lines))
    }
}

impl Board {
    pub(super) fn begin_text_edit_at(&mut self, pointer: ScenePoint, window: &mut Window, cx: &mut Context<Self>) {
        let hit = self.scene.hit(pointer.0, pointer.1, 6. / self.zoom).or_else(|| self.scene.bindable_at(pointer, usize::MAX));
        self.begin_text_edit(hit, pointer, window, cx);
    }

    pub(super) fn edit_selected_text(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let [index] = self.selection_without_bound_labels()[..] else { return };
        self.begin_text_edit(Some(index), geometry::center(&self.scene.elements[index]), window, cx);
    }

    fn text_target(&self, hit: Option<usize>, pointer: ScenePoint) -> Option<Target> {
        let Some(index) = hit else { return Some(Target::Free(pointer)) };
        let element = &self.scene.elements[index];
        if locked(element) {
            return None;
        }
        let label = if element["type"] == "text" { Some(index) } else { self.scene.bound_text(index) };
        if let Some(label) = label {
            let element = &self.scene.elements[label];
            return (!locked(element)).then(|| Target::Existing(id(element).to_owned()));
        }
        match element["type"].as_str() {
            Some("rectangle" | "diamond" | "ellipse" | "arrow") => Some(Target::Inside(id(element).to_owned())),
            _ => Some(Target::Free(pointer)),
        }
    }

    fn begin_text_edit(&mut self, hit: Option<usize>, pointer: ScenePoint, window: &mut Window, cx: &mut Context<Self>) {
        let Some(target) = self.text_target(hit, pointer) else { return };
        window.prevent_default();
        let content = match &target {
            Target::Existing(label) => self.scene.index_of(label).map(|index| original_text(&self.scene.elements[index])).unwrap_or_default(),
            _ => "",
        };
        let Some(draft) = target.draft(&self.scene, content, &self.style) else { return };
        let field = cx.new(|cx| TextareaState::new(window, cx));
        field.update(cx, |field, cx| {
            field.set_value(content.to_owned(), window, cx);
            field.focus(window, cx);
            field.select_all(window, cx);
        });
        let subscription = cx.subscribe(&field, |board, field, event: &InputEvent, cx| match event {
            InputEvent::Change => board.refresh_text_draft(field.read(cx).value().as_ref(), cx),
            InputEvent::Blur => board.commit_text(cx),
            _ => {}
        });
        let selection = cx.observe(&field, |_, _, cx| cx.notify());
        self.selection.clear();
        self.tool = Tool::Select;
        self.typing = Some(Typing { field, target, draft, selection_anchor: None, _subscription: subscription, _selection: selection });
        cx.emit(BoardEvent::Changed);
        self.draw(cx);
        cx.notify();
    }

    fn refresh_text_draft(&mut self, content: &str, cx: &mut Context<Self>) {
        let Some(typing) = self.typing.as_mut() else { return };
        let Some(draft) = typing.target.draft(&self.scene, content, &self.style) else { return };
        typing.draft = draft;
        self.draw(cx);
        cx.notify();
    }

    pub(in crate::screens::whiteboard) fn commit_text(&mut self, cx: &mut Context<Self>) {
        let Some(typing) = self.typing.take() else { return };
        let content = typing.field.read(cx).value();
        if let Some(index) = self.save_label(&typing.target, &content) {
            if !content.trim().is_empty() {
                let owner = typing.target.owner(&self.scene).unwrap_or(index);
                self.selection = self.scene.indexes_moving_with(owner);
            }
            self.changed(cx);
        } else {
            cx.emit(BoardEvent::Changed);
            self.draw(cx);
        }
        cx.notify();
    }

    fn save_label(&mut self, target: &Target, content: &str) -> Option<usize> {
        if let Target::Existing(label) = target {
            let index = self.scene.index_of(label)?;
            if original_text(&self.scene.elements[index]) == content {
                return None;
            }
            if content.trim().is_empty() {
                self.remember();
                self.scene.delete(&[index]);
                return Some(index);
            }
        } else if content.trim().is_empty() {
            return None;
        }
        let owner = target.owner(&self.scene);
        let before = owner.map(|index| bounds(&self.scene.elements[index]));
        self.remember();
        let (index, _) = target.write_text(&mut self.scene, content, &self.style)?;
        if let Some(owner) = owner
            && before != Some(bounds(&self.scene.elements[owner]))
        {
            self.scene.settle_after_change(&[owner]);
        }
        Some(index)
    }
}

#[cfg(test)]
mod tests;
