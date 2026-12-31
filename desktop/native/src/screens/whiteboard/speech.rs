use super::{Whiteboard, board, open_dock, board::Board};
use crate::design::i18n::pick;
use crate::host::model::Model;
use gpui_kit::*;
use serde_json::{Value, json};
use std::collections::VecDeque;

#[derive(Default)]
pub(super) struct DrawingQueue {
    pending: VecDeque<(String, String)>,
    planner: Option<Task<()>>,
}

pub fn accept_drawing_request(model: &Entity<Model>, payload: &Value, cx: &mut App) {
    let store = &model.read(cx).store;
    let (Some(conversation), Some(request)) = (payload["conversationId"].as_str(), payload["request"].as_str()) else {
        return;
    };
    if store.conversation_id() != Some(conversation) || store.snapshot.pointer("/features/excalidraw") == Some(&Value::Bool(false)) {
        return;
    }
    if store.ui.view != "excalidraw" {
        open_dock(model, cx);
    }
    board(model, cx).update(cx, |whiteboard, cx| whiteboard.enqueue_drawing(request.to_owned(), cx));
}

impl Whiteboard {
    pub(super) fn drawing_updated(&mut self, _: Entity<Board>, cx: &mut Context<Self>) {
        self.keep_drawing(cx);
        self.plan_next_drawing(cx);
        cx.notify();
    }

    pub(super) fn enqueue_drawing(&mut self, request: String, cx: &mut Context<Self>) {
        if request.trim().is_empty() || self.conversation.is_empty() { return; }
        self.drawings.pending.push_back((self.conversation.clone(), request));
        self.plan_next_drawing(cx);
    }

    pub(super) fn is_planning(&self) -> bool {
        self.drawings.planner.is_some() || !self.drawings.pending.is_empty()
    }

    fn plan_next_drawing(&mut self, cx: &mut Context<Self>) {
        if self.drawings.planner.is_some() || self.board.read(cx).is_presenting() || self.board.read(cx).is_loading() {
            return;
        }
        let Some((conversation, request)) = self.drawings.pending.pop_front() else {
            return;
        };
        if self.model.read(cx).store.conversation_id() != Some(&conversation) {
            return self.plan_next_drawing(cx);
        }
        let (revision, scene) = self.board.read(cx).spoken_context();
        let request = self.model.read(cx).call(
            "planWhiteboardDrawing",
            json!({"conversationId":conversation, "scene":scene, "request":request}),
            cx,
        );
        self.status = None;
        self.drawings.planner = Some(cx.spawn(async move |this, cx| {
            let reply = request.await;
            let _ = this.update(cx, |this, cx| {
                let store = &this.model.read(cx).store;
                if store.conversation_id() == Some(&conversation) && store.snapshot.pointer("/features/excalidraw") != Some(&Value::Bool(false))
                {
                    let applied = reply.and_then(|shapes| this.board.update(cx, |board, cx| board.apply_spoken_drawing(shapes, revision, cx)));
                    this.status = applied.err();
                }
                this.drawings.planner = None;
                this.plan_next_drawing(cx);
                cx.notify();
            });
        }));
        cx.notify();
    }

    pub(super) fn discard_drawings(&mut self, cx: &mut Context<Self>) {
        self.drawings = DrawingQueue::default();
        self.board.update(cx, |board, cx| board.stop_playback(cx));
        self.status = None;
        cx.notify();
    }

    pub(super) fn activity_label(&self, cx: &App) -> Option<&'static str> {
        if self.board.read(cx).is_presenting() {
            Some(pick(&self.locale, "Desenhando…", "Drawing…"))
        } else if self.is_planning() {
            Some(pick(&self.locale, "Preparando desenho…", "Planning drawing…"))
        } else {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::design::theme::Theme;
    use crate::host::{bridge::Bridge, model::Model};
    use crate::screens::whiteboard::{accept_drawing_request, board, docked};
    use gpui_kit::{AppContext as _, WindowOptions, platform};
    use serde_json::{Value, json};

    #[test]
    fn a_drawing_request_opens_the_board_beside_the_chat_and_plans_only_for_its_conversation() {
        platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), std::time::Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            model.update(cx, |model, _| model.store.snapshot = json!({"conversation":{"id":"first"}}));
            let shown_model = model.clone();
            let (handle, whiteboard) = gpui_kit::open_window(WindowOptions::default(), cx, move |_, cx| board(&shown_model, cx)).unwrap();
            handle
                .update(cx, |_, _, cx| {
                    let request = |conversation: &str| json!({"conversationId":conversation,"request":"um fluxo de login"});
                    accept_drawing_request(&model, &request("another"), cx);
                    assert!(docked(&model, cx).is_none() && !whiteboard.read(cx).is_planning());
                    accept_drawing_request(&model, &request("first"), cx);
                    assert!(docked(&model, cx).is_some() && whiteboard.read(cx).is_planning());
                    assert_eq!(whiteboard.read(cx).activity_label(cx), Some("Planning drawing…"));
                    model.update(cx, |model, _| model.store.snapshot["features"] = json!({"excalidraw":false}));
                    whiteboard.update(cx, |whiteboard, cx| whiteboard.discard_drawings(cx));
                    accept_drawing_request(&model, &request("first"), cx);
                    assert!(!whiteboard.read(cx).is_planning());
                })
                .unwrap();
            cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
        });
    }
}
