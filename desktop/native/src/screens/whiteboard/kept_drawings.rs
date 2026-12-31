use std::collections::HashSet;

use gpui_kit::*;
use serde_json::json;

use super::{Whiteboard, scene};

#[derive(Default)]
pub(super) struct KeptDrawings {
    kept_revision: u64,
    unsaved: HashSet<String>,
    writing: Option<Task<()>>,
}

impl KeptDrawings {
    pub(super) fn start_drawing(&mut self) {
        self.kept_revision = 0;
    }
}

impl Whiteboard {
    pub(super) fn restore_drawing(&mut self, cx: &mut Context<Self>) {
        if self.conversation.is_empty() {
            return;
        }
        self.board.update(cx, |board, cx| board.wait_for_scene(cx));
        let reply = self.model.read(cx).call("readWhiteboardDrawing", json!({"conversationId": self.conversation}), cx);
        let board = self.board.downgrade();
        cx.spawn(async move |_, cx| {
            let drawing = reply.await.and_then(|drawing| drawing.as_str().map(scene::parse).transpose());
            let _ = board.update(cx, |board, cx| board.finish_loading(drawing, cx));
        })
        .detach();
    }

    pub(super) fn keep_drawing(&mut self, cx: &mut Context<Self>) {
        let revision = self.board.read(cx).revision();
        if revision == self.kept_drawings.kept_revision || self.conversation.is_empty() {
            return;
        }
        self.kept_drawings.kept_revision = revision;
        self.kept_drawings.unsaved.insert(self.conversation.clone());
        self.write_next_drawing(cx);
    }

    fn write_next_drawing(&mut self, cx: &mut Context<Self>) {
        if self.kept_drawings.writing.is_some() {
            return;
        }
        let Some(conversation) = self.kept_drawings.unsaved.iter().next().cloned() else { return };
        self.kept_drawings.unsaved.remove(&conversation);
        let drawing = self.drawing_of(&conversation, cx).filter(|scene| scene.live().next().is_some()).map(scene::Scene::to_json);
        let saved = self.model.read(cx).call("saveWhiteboardDrawing", json!({"conversationId": conversation, "drawing": drawing}), cx);
        self.kept_drawings.writing = Some(cx.spawn(async move |this, cx| {
            let saved = saved.await;
            let _ = this.update(cx, |this, cx| {
                this.kept_drawings.writing = None;
                if let Err(error) = saved {
                    this.show_status(error, cx);
                }
                this.write_next_drawing(cx);
            });
        }));
    }

    fn drawing_of<'app>(&'app self, conversation: &str, cx: &'app App) -> Option<&'app scene::Scene> {
        if conversation == self.conversation { Some(self.board.read(cx).scene()) } else { self.scenes.get(conversation) }
    }
}

#[cfg(test)]
mod tests {
    use crate::design::theme::Theme;
    use crate::host::{bridge::Bridge, model::Model};
    use crate::screens::whiteboard::board;
    use gpui_kit::AppContext as _;
    use serde_json::json;

    #[test]
    fn a_drawing_kept_for_the_conversation_comes_back_after_a_restart() {
        gpui_kit::platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let stored = json!({"type": "excalidraw", "elements": [{"id": "kept", "type": "rectangle", "x": 0, "y": 0, "width": 40, "height": 20}]}).to_string();
            let (bridge, _) = Bridge::replay(json!({"answers": {"readWhiteboardDrawing": stored}}), Vec::new(), std::time::Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            model.update(cx, |model, _| model.store.snapshot = json!({"conversation": {"id": "first"}}));
            let whiteboard = board(&model, cx);
            cx.spawn(async move |cx| {
                for _ in 0..100 {
                    if cx.update(|cx| !whiteboard.read(cx).board.read(cx).scene().elements.is_empty()) {
                        break;
                    }
                    cx.background_executor().timer(std::time::Duration::from_millis(10)).await;
                }
                cx.update(|cx| {
                    assert_eq!(whiteboard.read(cx).board.read(cx).scene().elements[0]["id"], "kept");
                    assert!(whiteboard.read(cx).kept_drawings.unsaved.is_empty());
                    cx.quit();
                });
            })
            .detach();
        });
    }
}
