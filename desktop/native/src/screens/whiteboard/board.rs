mod spoken_drawing;
mod playback;
mod paper;
mod canvas;
mod gestures;
mod persistence;
mod text_editing;
mod toolbar;

#[cfg(test)]
mod tests;

use std::path::PathBuf;
use std::sync::Arc;

use gpui_kit::component::input::TextareaState;
use gpui_kit::component::slider::{SliderEvent, SliderState};
use gpui_kit::*;
use serde_json::{Map, Value, json};

use super::geometry::{self, Frame, Handle, ScenePoint};
use super::ops::{Order, locked};
use super::scene::{Area, Scene};
use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::design::theme::Theme;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tool {
    Hand,
    Select,
    Rectangle,
    Diamond,
    Ellipse,
    Arrow,
    Line,
    Pen,
    Text,
    Eraser,
}

impl Tool {
    const ALL: [Tool; 10] =
        [Tool::Hand, Tool::Select, Tool::Rectangle, Tool::Diamond, Tool::Ellipse, Tool::Arrow, Tool::Line, Tool::Pen, Tool::Text, Tool::Eraser];

    pub fn by_key(key: &str) -> Option<Tool> {
        Some(match key {
            "h" => Tool::Hand,
            "v" | "1" => Tool::Select,
            "r" | "2" => Tool::Rectangle,
            "d" | "3" => Tool::Diamond,
            "o" | "4" => Tool::Ellipse,
            "a" | "5" => Tool::Arrow,
            "l" | "6" => Tool::Line,
            "p" | "7" => Tool::Pen,
            "t" | "8" => Tool::Text,
            "e" | "0" => Tool::Eraser,
            _ => return None,
        })
    }

    fn element(self) -> Option<&'static str> {
        Some(match self {
            Tool::Rectangle => "rectangle",
            Tool::Diamond => "diamond",
            Tool::Ellipse => "ellipse",
            Tool::Arrow => "arrow",
            Tool::Line => "line",
            Tool::Pen => "freedraw",
            _ => return None,
        })
    }

    fn look(self, locale: &str) -> (&'static str, &'static str, &'static str) {
        match self {
            Tool::Hand => ("wb-hand", "Hand", pick(locale, "Mão (H)", "Hand (H)")),
            Tool::Select => ("wb-select", "MousePointer2", pick(locale, "Seleção (V)", "Selection (V)")),
            Tool::Rectangle => ("wb-rect", "Square", pick(locale, "Retângulo (R)", "Rectangle (R)")),
            Tool::Diamond => ("wb-diamond", "Diamond", pick(locale, "Losango (D)", "Diamond (D)")),
            Tool::Ellipse => ("wb-ellipse", "Circle", pick(locale, "Elipse (O)", "Ellipse (O)")),
            Tool::Arrow => ("wb-arrow", "MoveRight", pick(locale, "Seta (A)", "Arrow (A)")),
            Tool::Line => ("wb-line", "Minus", pick(locale, "Linha (L)", "Line (L)")),
            Tool::Pen => ("wb-pen", "Pencil", pick(locale, "Desenhar (P)", "Draw (P)")),
            Tool::Text => ("wb-text", "Type", pick(locale, "Texto (T)", "Text (T)")),
            Tool::Eraser => ("wb-eraser", "Eraser", pick(locale, "Borracha (E)", "Eraser (E)")),
        }
    }
}

fn defaults() -> Map<String, Value> {
    let Value::Object(map) = json!({
        "strokeColor": "#1e1e1e", "backgroundColor": "transparent", "fillStyle": "solid",
        "strokeWidth": 2, "strokeStyle": "solid", "roughness": 1, "opacity": 100,
        "fontSize": 20, "fontFamily": 5,
    }) else {
        unreachable!()
    };
    map
}

enum Drag {
    Pan { from: Point<Pixels>, origin: ScenePoint },
    Move { from: ScenePoint, moved: bool },
    Resize { handle: Handle, frame: Frame },
    Rotate { from: ScenePoint, frame: Frame },
    End { index: usize, end: usize },
    Marquee { from: ScenePoint, to: ScenePoint, keep: Vec<usize> },
    Create(usize),
    Erase(bool),
}

struct Typing {
    field: Entity<TextareaState>,
    target: Target,
    at: ScenePoint,
    size: f64,
    _subscription: Subscription,
}

enum Target {
    Existing(String),
    Free,
    Inside(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BoardEvent {
    Changed,
}

impl EventEmitter<BoardEvent> for Board {}

#[derive(Clone, PartialEq)]
struct StillLayer {
    moving: Vec<usize>,
    view: Area,
    scale: f32,
    background: String,
}

enum LoadState {
    Loading,
    Ready,
    Failed(String),
}

pub struct Board {
    pub(super) locale: String,
    pub(super) scene: Scene,
    history: Vec<Vec<Value>>,
    undone: Vec<Vec<Value>>,
    pub(super) tool: Tool,
    keep_drawing: bool,
    pub(super) opacity_slider: Entity<SliderState>,
    adjusting_opacity: bool,
    pub(super) style: Map<String, Value>,
    pointer: ScenePoint,
    origin: ScenePoint,
    zoom: f64,
    pub(super) bounds: Bounds<Pixels>,
    dpr: f32,
    fitted: bool,
    pub(super) selection: Vec<usize>,
    drag: Option<Drag>,
    image: Option<Arc<RenderImage>>,
    still: Option<StillLayer>,
    top: Option<Arc<RenderImage>>,
    live: bool,
    rendering: bool,
    again: bool,
    typing: Option<Typing>,
    focus: FocusHandle,
    path: Option<PathBuf>,
    model: Option<Entity<Model>>,
    load: LoadState,
    mtime: f64,
    revision: u64,
    playback: Option<playback::DrawingPlayback>,
    pub(super) ai_activity: bool,
    pub(super) style_collapsed: bool,
    pub(super) compact_style_open: bool,
    dirty: bool,
    saving: bool,
    read_only: bool,
    conflict: Option<f64>,
    saved: Option<String>,
    _render: Option<Task<()>>,
}

impl Board {
    pub fn new(scene: Scene, path: Option<PathBuf>, locale: String, cx: &mut Context<Self>) -> Self {
        let opacity_slider = cx.new(|_| SliderState::new().default_value(100.));
        cx.subscribe(&opacity_slider, |board, _, event, cx| match event {
            SliderEvent::Change(opacity) => board.adjust_opacity(opacity.end(), cx),
            SliderEvent::Release(_) => board.adjusting_opacity = false,
        }).detach();
        cx.observe_global::<Theme>(|this, cx| this.draw(cx)).detach();
        Self {
            locale,
            scene,
            history: Vec::new(),
            undone: Vec::new(),
            tool: Tool::Select,
            keep_drawing: false,
            opacity_slider,
            adjusting_opacity: false,
            style: defaults(),
            pointer: (0., 0.),
            origin: (0., 0.),
            zoom: 1.,
            bounds: Bounds::default(),
            dpr: 1.,
            fitted: false,
            selection: Vec::new(),
            drag: None,
            image: None,
            still: None,
            top: None,
            live: false,
            rendering: false,
            again: false,
            typing: None,
            focus: cx.focus_handle(),
            path,
            model: None,
            load: LoadState::Ready,
            mtime: 0.,
            revision: 0,
            playback: None,
            ai_activity: false,
            style_collapsed: false,
            compact_style_open: false,
            dirty: false,
            saving: false,
            read_only: false,
            conflict: None,
            saved: None,
            _render: None,
        }
    }

    #[cfg(test)]
    pub fn mark_dirty(&mut self) {
        self.dirty = true;
    }

    pub fn set_read_only(&mut self, read_only: bool, cx: &mut Context<Self>) {
        if self.read_only == read_only {
            return;
        }
        if read_only {
            self.commit_text(cx);
            self.selection.clear();
            self.drag = None;
            self.live = false;
        }
        self.read_only = read_only;
        self.tool = if read_only { Tool::Hand } else { Tool::Select };
        cx.notify();
    }

    pub fn is_read_only(&self) -> bool {
        self.read_only
    }

    pub fn is_dirty(&self) -> bool {
        self.dirty || self.typing.is_some()
    }

    pub fn scene(&self) -> &Scene {
        &self.scene
    }

    pub(super) fn remember(&mut self) {
        self.history.push(self.scene.elements.clone());
        if self.history.len() > 100 {
            self.history.remove(0);
        }
    }

    pub(super) fn changed(&mut self, cx: &mut Context<Self>) {
        self.playback = None;
        self.record_scene_change(cx);
    }

    fn record_scene_change(&mut self, cx: &mut Context<Self>) {
        self.undone.clear();
        self.dirty = true;
        self.revision += 1;
        self.saved = None;
        cx.emit(BoardEvent::Changed);
        self.draw(cx);
        cx.notify();
    }

    pub(super) fn undo(&mut self, cx: &mut Context<Self>) {
        self.step_history(false, cx);
    }

    fn redo(&mut self, cx: &mut Context<Self>) {
        self.step_history(true, cx);
    }

    fn step_history(&mut self, forward: bool, cx: &mut Context<Self>) {
        self.drag = None;
        self.live = false;
        self.adjusting_opacity = false;
        let Some(elements) = (if forward { self.undone.pop() } else { self.history.pop() }) else { return };
        let current = std::mem::replace(&mut self.scene.elements, elements);
        let mut undone = std::mem::take(&mut self.undone);
        if forward {
            self.history.push(current);
        } else {
            undone.push(current);
        }
        self.selection.clear();
        self.changed(cx);
        self.undone = undone;
    }

    fn erase_at(&mut self, at: ScenePoint, erased: &mut bool, cx: &mut Context<Self>) {
        let Some(index) = self.scene.hit(at.0, at.1, 6. / self.zoom).filter(|&index| !locked(&self.scene.elements[index])) else { return };
        if !std::mem::replace(erased, true) {
            self.remember();
        }
        let family = self.scene.indexes_moving_with(index);
        self.scene.delete(&family);
        self.selection.clear();
        self.changed(cx);
    }

    pub(super) fn delete(&mut self, cx: &mut Context<Self>) {
        let selection: Vec<usize> = self.selection.iter().copied().filter(|&index| !locked(&self.scene.elements[index])).collect();
        if selection.is_empty() {
            return;
        }
        self.remember();
        self.selection.clear();
        self.scene.delete(&selection);
        self.changed(cx);
    }

    fn choose_tool(&mut self, tool: Tool, cx: &mut Context<Self>) {
        self.commit_text(cx);
        if tool != Tool::Select {
            self.selection.clear();
        }
        self.tool = tool;
        self.compact_style_open = false;
        cx.notify();
    }

    fn toggle_repeated_drawing(&mut self, cx: &mut Context<Self>) {
        self.keep_drawing = !self.keep_drawing;
        cx.notify();
    }

    fn adjust_opacity(&mut self, opacity: f32, cx: &mut Context<Self>) {
        let percent = json!(opacity.round() as u32);
        if self.adjusting_opacity {
            self.apply_style("opacity", percent, cx);
        } else {
            self.set_style("opacity", percent, cx);
            self.adjusting_opacity = true;
        }
    }

    pub(super) fn set_style(&mut self, key: &str, value: Value, cx: &mut Context<Self>) {
        self.commit_text(cx);
        if !self.selection.is_empty() {
            self.remember();
        }
        self.apply_style(key, value, cx);
    }

    fn apply_style(&mut self, key: &str, value: Value, cx: &mut Context<Self>) {
        if !self.selection.is_empty() {
            self.scene.restyle(&self.selection, key, &value);
            self.changed(cx);
        }
        self.style.insert(key.to_owned(), value);
        cx.notify();
    }

    pub(super) fn toggle_lock(&mut self, cx: &mut Context<Self>) {
        if self.selection.is_empty() {
            return;
        }
        let should_lock = !self.selection.iter().all(|&index| locked(&self.scene.elements[index]));
        self.remember();
        let selection = self.selection.clone();
        self.scene.restyle(&selection, "locked", &json!(should_lock));
        self.changed(cx);
    }

    pub(super) fn reorder(&mut self, order: Order, cx: &mut Context<Self>) {
        if self.selection.is_empty() {
            return;
        }
        self.drag = None;
        self.remember();
        let ids: Vec<String> = self.selection.iter().map(|&index| super::scene::id(&self.scene.elements[index]).to_owned()).collect();
        let selection = self.selection.clone();
        self.scene.reorder(&selection, order);
        self.selection = ids.iter().filter_map(|id| self.scene.index_of(id)).collect();
        self.changed(cx);
    }

    fn copy(&mut self, cx: &mut Context<Self>) {
        if !self.selection.is_empty() {
            cx.write_to_clipboard(ClipboardItem::new_string(self.scene.copy(&self.selection)));
        }
    }

    pub(super) fn duplicate(&mut self, cx: &mut Context<Self>) {
        if self.selection.is_empty() {
            return;
        }
        let copy = self.scene.copy(&self.selection);
        self.remember();
        if let Some(pasted_indexes) = self.scene.paste(&copy, |_| (10., 10.)) {
            self.selection = pasted_indexes;
            self.changed(cx);
        }
    }

    fn paste(&mut self, cx: &mut Context<Self>) {
        let Some(clipboard) = cx.read_from_clipboard().and_then(|item| item.text()) else { return };
        if clipboard.trim().is_empty() {
            return;
        }
        self.remember();
        let pointer = self.pointer;
        let pasted_indexes = self.scene.paste(&clipboard, |area| (pointer.0 - area.x - area.width / 2., pointer.1 - area.y - area.height / 2.));
        self.selection = pasted_indexes.unwrap_or_else(|| {
            let index = self.scene.add_text(pointer.0, pointer.1, &clipboard, "#1e1e1e");
            self.scene.apply_style(index, &self.style);
            self.scene.layout_text(index);
            vec![index]
        });
        self.tool = Tool::Select;
        self.changed(cx);
    }

    fn selection_without_bound_labels(&self) -> Vec<usize> {
        let elements = &self.scene.elements;
        let primary: Vec<usize> = self
            .selection
            .iter()
            .copied()
            .filter(|&index| index < elements.len())
            .filter(|&index| elements[index]["containerId"].as_str().and_then(|container_id| self.scene.index_of(container_id)).is_none_or(|owner| !self.selection.contains(&owner)))
            .collect();
        primary
    }

    fn handles(&self) -> (Option<Frame>, Vec<(Handle, ScenePoint)>) {
        let primary = self.selection_without_bound_labels();
        let elements: Vec<&Value> = primary.iter().map(|&index| &self.scene.elements[index]).collect();
        let frame = geometry::frame(&elements);
        let can_resize = !elements.iter().any(|element| locked(element));
        match (elements.as_slice(), frame) {
            ([element], _) if geometry::endpoints(element).is_some() => {
                (None, if can_resize { geometry::endpoints(element).map(Vec::from).unwrap_or_default() } else { Vec::new() })
            }
            (_, Some(frame)) => (Some(frame), if can_resize { geometry::handles(frame, self.zoom) } else { Vec::new() }),
            _ => (None, Vec::new()),
        }
    }

    pub(super) fn commit_text(&mut self, cx: &mut Context<Self>) {
        let Some(typing) = self.typing.take() else { return };
        let content = typing.field.read(cx).value().trim_end().to_string();
        let is_empty = content.trim().is_empty();
        let target = match &typing.target {
            Target::Existing(id) => self.scene.index_of(id),
            Target::Inside(id) => self.scene.index_of(id),
            Target::Free => None,
        };
        let index = match (&typing.target, target) {
            (Target::Existing(_), Some(index)) if self.scene.elements[index]["originalText"].as_str().or(self.scene.elements[index]["text"].as_str()) != Some(&content) => {
                self.remember();
                self.scene.set_text(index, &content);
                Some(index)
            }
            (Target::Inside(_), Some(owner)) if !is_empty => {
                self.remember();
                Some(self.scene.add_bound_text(owner, &content, &self.style))
            }
            (Target::Free, _) if !is_empty => {
                self.remember();
                let index = self.scene.add_text(typing.at.0, typing.at.1, &content, "#1e1e1e");
                self.scene.apply_style(index, &self.style);
                self.scene.layout_text(index);
                Some(index)
            }
            _ => None,
        };
        self.tool = Tool::Select;
        match index {
            Some(index) => {
                if !is_empty {
                    self.selection = vec![index];
                }
                self.changed(cx);
            }
            None => {
                cx.emit(BoardEvent::Changed);
                self.draw(cx);
            }
        }
        cx.notify();
    }

}

fn bounds_origin(element: &Value) -> (f64, f64) {
    (element["x"].as_f64().unwrap_or(0.), element["y"].as_f64().unwrap_or(0.))
}
