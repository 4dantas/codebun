use super::*;

impl BrowserView {
    pub fn open(&mut self, typed: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(url) = address_url(typed) else {
            self.error = Some(
                pick(&self.locale(cx), "Só endereços http e https abrem aqui.", "Only http and https addresses open here.")
                    .into(),
            );
            return cx.notify();
        };
        self.error = None;
        self.show_address(&url, window, cx);
        match &mut self.page {
            Some(page) => page.navigate(&url),
            None => self.launch(&url, window, cx),
        }
        cx.notify();
    }

    pub(super) fn launch(&mut self, url: &str, window: &mut Window, cx: &mut Context<Self>) {
        let (mut page, mut messages) = match Page::launch(url, self.preview.as_ref().map(|preview| preview.mode)) {
            Ok(launched) => launched,
            Err(reason) => {
                let locale = self.locale(cx);
                self.error = Some(match reason.as_str() {
                    "chrome-missing" if self.preview.as_ref().is_some_and(|preview| preview.mode == PreviewMode::Media) => pick(
                        &locale,
                        "Instale o Chrome ou Chromium para reproduzir áudio e vídeo.",
                        "Install Chrome or Chromium to play audio and video.",
                    ).into(),
                    "chrome-missing" => pick(
                        &locale,
                        "O navegador do painel usa o Google Chrome ou o Chromium. Instale um deles ou abra o link no navegador do sistema.",
                        "The panel browser uses Google Chrome or Chromium. Install one of them or open the link in the system browser.",
                    )
                    .into(),
                    _ => reason.into(),
                });
                return;
            }
        };
        if self.viewport.size.width > px(0.) {
            page.resize(&self.page_viewport());
        }
        page.set_casting(self.is_shown);
        self.page = Some(page);
        self._page_events = Some(cx.spawn_in(window, async move |this, cx| {
            while let Some(message) = messages.next().await {
                if this.update_in(cx, |this, window, cx| this.received(message, window, cx)).is_err() {
                    break;
                }
            }
        }));
    }

    pub(super) fn received(&mut self, message: chrome::ChromeMessage, window: &mut Window, cx: &mut Context<Self>) {
        if let chrome::ChromeMessage::Event { method, params } = &message
            && method == "Fetch.requestPaused"
        {
            return self.serve_preview(params, cx);
        }
        let Some(change) = self.page.as_mut().and_then(|page| page.received(message)) else { return };
        match change {
            PageChange::Address(url) => self.show_address(&url, window, cx),
            PageChange::Loading(is_loading) => self.is_loading = is_loading,
            PageChange::Frame(Some(image)) => {
                if let Some(old) = self.frame.replace(image) {
                    cx.drop_image(old, Some(window));
                }
            }
            PageChange::Frame(None) => return,
            PageChange::Copied(text) => return cx.write_to_clipboard(ClipboardItem::new_string(text)),
            PageChange::History(history) => self.history = history,
            PageChange::Closed => {
                self.close_page(cx);
                self.error = Some(
                    pick(
                        &self.locale(cx),
                        "O navegador do painel fechou. Abra o endereço de novo.",
                        "The panel browser closed. Open the address again.",
                    )
                    .into(),
                );
            }
        }
        cx.notify();
    }

    pub(super) fn show_address(&mut self, url: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.current_url = Some(url.to_owned());
        let is_typing = self.address.read(cx).focus_handle(cx).is_focused(window);
        if !is_typing {
            let url = url.to_owned();
            self.address.update(cx, |address, cx| address.set_value(url, window, cx));
        }
    }

    pub(super) fn close_page(&mut self, cx: &mut Context<Self>) {
        self.held_preview_keys.clear();
        self.page = None;
        self._page_events = None;
        self.history = History::default();
        self.is_loading = false;
        if let Some(old) = self.frame.take() {
            cx.defer(move |cx| cx.drop_image(old, None));
        }
    }

    pub(super) fn step_history(&mut self, is_forward: bool, cx: &mut Context<Self>) {
        if let Some(page) = &mut self.page {
            self.error = None;
            page.step_history(is_forward);
            cx.notify();
        }
    }

    pub(super) fn page_to_restore(&self) -> Option<String> {
        self.current_url.clone().filter(|_| self.page.is_none() && self.error.is_none() && self.is_shown)
    }

    pub(super) fn reload(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.error = None;
        cx.notify();
        match (&mut self.page, self.current_url.clone()) {
            (Some(page), _) => page.reload(),
            (None, Some(url)) => self.open(&url, window, cx),
            (None, None) => {}
        }
    }

    pub(super) fn open_outside(&self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(url) = &self.current_url {
            open_external(&self.model, url, window, cx).detach();
        }
    }
}
