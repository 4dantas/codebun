use super::{Whiteboard, board, docked, open_dock, tool};
use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::design::theme::Theme;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};
use std::collections::VecDeque;

#[derive(Default)]
pub(super) struct DrawingQueue {
    pending: VecDeque<(String, String)>,
    planner: Option<Task<()>>,
}

pub fn accept_speech(model: &Entity<Model>, payload: &Value, cx: &mut App) {
    let store = &model.read(cx).store;
    let (Some(conversation), Some(speech)) = (payload["conversationId"].as_str(), payload["speech"].as_str()) else {
        return;
    };
    if store.conversation_id() != Some(conversation) || store.snapshot.pointer("/features/excalidraw") == Some(&Value::Bool(false)) {
        return;
    }
    if store.ui.view != "excalidraw" {
        if payload["fromCall"] == true {
            open_dock(model, cx);
        } else if docked(model, cx).is_none() {
            return;
        }
    }
    board(model, cx).update(cx, |whiteboard, cx| {
        whiteboard.drawings.pending.push_back((conversation.to_owned(), speech.to_owned()));
        whiteboard.plan_next_drawing(cx);
    });
}

impl Whiteboard {
    fn plan_next_drawing(&mut self, cx: &mut Context<Self>) {
        if self.drawings.planner.is_some() {
            return;
        }
        let Some((conversation, speech)) = self.drawings.pending.pop_front() else {
            return;
        };
        if self.model.read(cx).store.conversation_id() != Some(&conversation) {
            return self.plan_next_drawing(cx);
        }
        let (revision, scene) = self.board.read(cx).spoken_context();
        let request = self.model.read(cx).call(
            "planWhiteboardDrawing",
            json!({"conversationId":conversation, "scene":scene, "speech":speech}),
            cx,
        );
        self.status = Some(pick(&self.locale, "Desenhando…", "Drawing…").into());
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

    pub(super) fn end_drawing_session(&mut self, cx: &mut Context<Self>) {
        self.drawings = DrawingQueue::default();
        self.status = None;
        self.model.read(cx).call("whiteboardCancel", Value::Null, cx).detach();
    }

    pub(super) fn recording_controls(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let snapshot = &self.model.read(cx).store.snapshot;
        let recording = snapshot.pointer("/voice/whiteboardRecording").and_then(Value::as_str);
        let can_toggle = snapshot.pointer("/voice/call").is_none()
            && snapshot.pointer("/voice/dictation").is_none()
            && !matches!(recording, Some("starting" | "transcribing"));
        let label = match recording {
            Some("starting") => pick(&self.locale, "Abrindo microfone…", "Opening microphone…"),
            Some("transcribing") => pick(&self.locale, "Transcrevendo…", "Transcribing…"),
            Some(_) => pick(&self.locale, "Gravando", "Recording"),
            None => "",
        };
        let is_active = recording.is_some();
        let hint = if is_active {
            pick(&self.locale, "Parar gravação", "Stop recording")
        } else {
            pick(&self.locale, "Desenhar por voz", "Draw by voice")
        };
        div()
            .flex()
            .items_center()
            .gap(px(4.))
            .text_size(theme.text_xs.size)
            .text_color(theme.error)
            .when(is_active, |row| row.child(label))
            .child(
                tool("wb-record", if is_active { "Square" } else { "Mic" }, hint, is_active, can_toggle, theme).when(can_toggle, |button| {
                    button.on_click(cx.listener(move |this, _, window, cx| {
                        crate::conversation::agent::run(
                            &this.model,
                            if is_active { "whiteboardStop" } else { "whiteboardRecord" },
                            Value::Null,
                            window,
                            cx,
                        );
                    }))
                }),
            )
    }
}
