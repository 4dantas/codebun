use super::*;

pub(super) fn attach_to_draft(
    model: &Entity<Model>,
    conversation: String,
    png: Vec<u8>,
    cx: &mut App,
) -> Task<Result<String, String>> {
    let locale = model.read(cx).store.locale();
    let prefix = pick(locale, "quadro", "whiteboard");
    let invalid_image = pick(locale, "Não foi possível anexar o desenho.", "Could not attach the drawing.");
    let name = format!("{prefix}-{}.png", chrono::Local::now().format("%Y-%m-%dT%H-%M-%S-%3f"));
    let encoded = base64::engine::general_purpose::STANDARD.encode(png);
    let image = model.read(cx).call("attachBytes", json!({ "name": name, "base64": encoded }), cx);
    let model = model.clone();
    cx.spawn(async move |cx| {
        let mut image = image.await?;
        let attachment_id = image["id"].as_str().filter(|id| !id.is_empty()).ok_or(invalid_image)?.to_owned();
        if image["kind"] != "file" || image["path"].as_str().is_none_or(str::is_empty) {
            return Err(invalid_image.to_owned());
        }
        image["source"] = json!("whiteboard");
        let payload = json!({ "conversationId": conversation, "attachments": [image] });
        cx.update(|cx| crate::conversation::agent::signal(&model, "attachments", payload, cx));
        Ok(attachment_id)
    })
}

impl Whiteboard {
    pub(super) fn can_attach(&self, cx: &App) -> bool {
        let board = self.board.read(cx);
        !self.conversation.is_empty()
            && !self.attaching.contains(&self.conversation)
            && !self.is_current_drawing_attached(cx)
            && (board.attachment_revision().is_none() || board.scene().extent().is_some())
    }

    pub(super) fn attach(&mut self, cx: &mut Context<Self>) {
        self.board.update(cx, |board, cx| board.commit_text(cx));
        if !self.can_attach(cx) {
            return;
        }
        let Some(revision) = self.board.read(cx).attachment_revision() else { return };
        let theme = Theme::global(cx);
        let (dark, background) = (theme.mode.is_dark(), hex(theme.app));
        let png = match self.board.read(cx).scene().png(dark, &background) {
            Ok(png) => png,
            Err(error) => {
                self.status = Some(error);
                return cx.notify();
            }
        };
        let conversation = self.conversation.clone();
        self.attaching.insert(conversation.clone());
        self.status = None;
        let board_id = self.board.entity_id();
        let sent = attach_to_draft(&self.model, conversation.clone(), png, cx);
        cx.spawn(async move |this, cx| {
            let sent = sent.await;
            let _ = this.update(cx, |this, cx| {
                this.attaching.remove(&conversation);
                if this.board.entity_id() != board_id {
                    return cx.notify();
                }
                match sent {
                    Ok(id) => {
                        this.attached = Some(DraftedDrawing { id, revision });
                        if this.maximized(cx) {
                            open_dock(&this.model, cx);
                        }
                    }
                    Err(error) => this.show_status(error, cx),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
}
