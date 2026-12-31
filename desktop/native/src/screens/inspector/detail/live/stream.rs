use super::*;

impl LiveView {
    pub(super) fn start_polling(&mut self, cx: &mut Context<Self>) {
        let is_preview = self.is_preview;
        self.poll = Some(cx.spawn(async move |this, cx| {
            loop {
                let Ok((epoch, request)) = this.update(cx, |this, cx| {
                    let request = this.session.frame_request();
                    (this.session.control_epoch, this.model.read(cx).call("agentLiveFrame", request, cx))
                }) else {
                    return;
                };
                let decoded = match request.await {
                    Ok(answer) => cx.background_spawn(async move { decode_answer(answer) }).await,
                    Err(error) => Err(error),
                };
                let pause =
                    if !is_preview && decoded.as_ref().is_ok_and(|frame| frame.answer.state == "live" && !frame.answer.desktop) {
                        FRAME_POLL_INTERVAL
                    } else if decoded.as_ref().is_ok_and(|frame| frame.answer.state == "closed") {
                        CLOSED_POLL_INTERVAL
                    } else {
                        BACKGROUND_POLL_INTERVAL
                    };
                if this.update(cx, |this, cx| this.apply_frame(decoded, epoch, cx)).is_err() {
                    return;
                }
                cx.background_executor().timer(pause).await;
            }
        }));
    }

    pub(super) fn apply_frame(&mut self, decoded: Result<DecodedFrame, String>, epoch: u64, cx: &mut Context<Self>) {
        let DecodedFrame { answer, image } = match decoded {
            Ok(decoded) => decoded,
            Err(error) => return self.fail(error, cx),
        };
        if answer.jpeg.is_some() && image.is_none() {
            let locale = self.model.read(cx).store.locale();
            return self.fail(
                pick(locale, "Não foi possível decodificar a imagem da transmissão.", "Could not decode the live image.").into(),
                cx,
            );
        }
        self.is_remote = answer.remote;
        self.is_desktop = answer.desktop;
        let had_error = self.error.take().is_some();
        let had_frame = self.frame.is_some();
        let previous = (self.session.phase, self.session.control);
        let applied = self.session.apply(&answer, epoch);
        self.send_control(applied.release, cx);
        if applied.should_clear_frame {
            self.clear_frame(cx);
        }
        let has_new_image = image.is_some() && self.session.phase == StreamPhase::Live;
        if let Some(image) = image.filter(|_| has_new_image) {
            self.show_frame(image, &answer, cx);
        }
        if has_new_image
            || had_error
            || had_frame != self.frame.is_some()
            || previous != (self.session.phase, self.session.control)
        {
            cx.notify();
        }
    }

    pub(super) fn show_frame(&mut self, image: Arc<RenderImage>, answer: &FrameAnswer, cx: &mut Context<Self>) {
        let pixels = image.size(0);
        self.frame_size = size(answer.width.unwrap_or(pixels.width.0 as f32), answer.height.unwrap_or(pixels.height.0 as f32));
        if let Some(old) = self.frame.replace(image) {
            cx.drop_image(old, None);
        }
    }

    pub(super) fn clear_frame(&mut self, cx: &mut App) {
        if let Some(old) = self.frame.take() {
            cx.defer(move |cx| cx.drop_image(old, None));
        }
    }

    pub(super) fn stop(&mut self, cx: &mut App) {
        self.poll = None;
        let release = self.session.reset();
        self.send_control(release, cx);
        self.clear_frame(cx);
        self.error = None;
    }
}
