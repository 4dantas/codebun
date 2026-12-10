use super::Board;
use crate::design::i18n::pick;
use crate::screens::whiteboard::ops::locked;
use crate::screens::whiteboard::scene::{Scene, bounds, deleted};
use gpui_kit::*;
use serde::Deserialize;
use serde_json::{Map, Value, json};

const MAX_DRAWING_SHAPES: usize = 100;
const MAX_COORDINATE: f64 = 100_000.;
const MAX_LABEL_BYTES: usize = 2048;
const INK: &str = "#1e1e1e";

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum ShapeKind {
    Rectangle,
    Ellipse,
    Diamond,
    Line,
    Arrow,
    Text,
    Rename,
}

#[derive(Deserialize)]
struct SpokenShape {
    kind: ShapeKind,
    #[serde(default)]
    x: f64,
    #[serde(default)]
    y: f64,
    #[serde(default)]
    width: f64,
    #[serde(default)]
    height: f64,
    #[serde(default)]
    label: String,
    #[serde(default)]
    id: String,
}

impl SpokenShape {
    fn can_apply(&self, scene: &Scene) -> bool {
        if self.label.len() > MAX_LABEL_BYTES
            || [self.x, self.y, self.width, self.height]
                .iter()
                .any(|coordinate| coordinate.abs() > MAX_COORDINATE)
        {
            return false;
        }
        match self.kind {
            ShapeKind::Rename => {
                !self.label.trim().is_empty()
                    && scene.index_of(&self.id).is_some_and(|index| {
                        let element = &scene.elements[index];
                        element["type"] == "text"
                            && !deleted(element)
                            && !locked(element)
                            && !element["containerId"]
                                .as_str()
                                .and_then(|owner| scene.index_of(owner))
                                .is_some_and(|owner| locked(&scene.elements[owner]))
                    })
            }
            ShapeKind::Text => !self.label.trim().is_empty(),
            ShapeKind::Line | ShapeKind::Arrow => self.width.abs().max(self.height.abs()) >= 2.,
            _ => self.width >= 2. && self.height >= 2.,
        }
    }

    fn apply(&self, scene: &mut Scene) {
        let kind = match self.kind {
            ShapeKind::Rectangle => "rectangle",
            ShapeKind::Ellipse => "ellipse",
            ShapeKind::Diamond => "diamond",
            ShapeKind::Line => "line",
            ShapeKind::Arrow => "arrow",
            ShapeKind::Text => {
                scene.add_text(self.x, self.y, &self.label, INK);
                return;
            }
            ShapeKind::Rename => {
                if let Some(index) = scene.index_of(&self.id) {
                    scene.set_text(index, &self.label);
                }
                return;
            }
        };
        let index = scene.add(kind, self.x, self.y, INK);
        scene.stretch_to_pointer(index, self.x + self.width, self.y + self.height);
        scene.finish_drawing(index);
        if !self.label.trim().is_empty() && matches!(self.kind, ShapeKind::Rectangle | ShapeKind::Ellipse | ShapeKind::Diamond) {
            scene.add_bound_text(index, &self.label, &Map::new());
        }
    }
}

impl Board {
    pub(in crate::screens::whiteboard) fn spoken_context(&self) -> (u64, Vec<Value>) {
        let shapes = self.scene.live().map(|(_, shape)| {
            let area = bounds(shape);
            json!({"id": shape["id"], "kind": shape["type"], "x": area.x, "y": area.y, "width": area.width, "height": area.height, "label": shape["text"]})
        }).collect();
        (self.revision, shapes)
    }

    pub(in crate::screens::whiteboard) fn apply_spoken_drawing(
        &mut self,
        reply: Value,
        revision: u64,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        if revision != self.revision || self.typing.is_some() || self.drag.is_some() || self.read_only {
            return Err(pick(
                &self.locale,
                "O quadro mudou. Repita o pedido de desenho.",
                "The board changed. Repeat the drawing request.",
            )
            .into());
        }
        let invalid = pick(
            &self.locale,
            "O agente devolveu um desenho inválido.",
            "The agent returned an invalid drawing.",
        );
        let shapes: Vec<SpokenShape> = serde_json::from_value(reply).map_err(|_| invalid.to_owned())?;
        if shapes.len() > MAX_DRAWING_SHAPES || !shapes.iter().all(|shape| shape.can_apply(&self.scene)) {
            return Err(invalid.into());
        }
        if shapes.is_empty() {
            return Ok(());
        }
        let first_added = self.scene.elements.len();
        self.remember();
        for shape in shapes {
            shape.apply(&mut self.scene);
        }
        self.fit_to_drawing();
        self.changed_with_reveal(first_added, cx);
        Ok(())
    }
}

impl Board {
    pub(super) fn reveal_spoken_elements(&mut self, cx: &mut Context<Self>) {
        const REVEAL_INTERVAL_MS: u64 = 120;
        const MAX_REVEAL_STEPS: usize = 8;
        let Some(first) = self.revealed_elements else { return };
        let total = self.scene.elements.len();
        let stride = (total - first).div_ceil(MAX_REVEAL_STEPS);
        let revision = self.revision;
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(std::time::Duration::from_millis(REVEAL_INTERVAL_MS)).await;
                let continuing = this.update(cx, |board, cx| {
                    if board.revision != revision {
                        return false;
                    }
                    let Some(end) = board.revealed_elements else { return false };
                    let next = end + stride;
                    board.revealed_elements = (next < total).then_some(next);
                    board.draw(cx);
                    board.revealed_elements.is_some()
                });
                if !matches!(continuing, Ok(true)) {
                    break;
                }
            }
        })
        .detach();
    }
}
