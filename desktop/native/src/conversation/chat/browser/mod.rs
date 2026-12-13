mod chrome;
mod input;
mod page;

use std::sync::Arc;

use futures::StreamExt as _;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::design::theme::Theme;
use input::{PageKey, address_url, modifier_flags, page_key};
use page::{Page, PageChange, Viewport};

const WHEEL_LINE_HEIGHT: f32 = 20.;

pub struct BrowserView {
    model: Entity<Model>,
    address: Entity<InputState>,
    surface: FocusHandle,
    page: Option<Page>,
    frame: Option<Arc<RenderImage>>,
    viewport: Bounds<Pixels>,
    scale: f32,
    current_url: Option<String>,
    is_loading: bool,
    is_shown: bool,
    error: Option<SharedString>,
    _page_events: Option<Task<()>>,
    _address_events: Subscription,
    _locale_events: Subscription,
}

fn address_placeholder(locale: &str) -> &'static str {
    pick(locale, "Endereço ou busca", "Address or search")
}

fn mouse_button_name(button: MouseButton) -> Option<&'static str> {
    match button {
        MouseButton::Left => Some("left"),
        MouseButton::Right => Some("right"),
        MouseButton::Middle => Some("middle"),
        _ => None,
    }
}

impl BrowserView {
    pub fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let locale = model.read(cx).store.locale().to_owned();
        let placeholder = address_placeholder(&locale);
        let address = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
        let _address_events = cx.subscribe_in(&address, window, |this, address, event: &InputEvent, window, cx| {
            if let InputEvent::PressEnter { .. } = event {
                let typed = address.read(cx).value().to_string();
                this.open(&typed, window, cx);
            }
        });
        let _locale_events = cx.subscribe_in(&model, window, |this, _, event: &ModelEvent, window, cx| {
            if matches!(event, ModelEvent::Changed(changed) if changed.snapshot) {
                this.update_address_placeholder(window, cx);
            }
        });
        Self {
            model,
            address,
            surface: cx.focus_handle(),
            page: None,
            frame: None,
            viewport: Bounds::default(),
            scale: 1.,
            current_url: None,
            is_loading: false,
            is_shown: false,
            error: None,
            _page_events: None,
            _address_events,
            _locale_events,
        }
    }

    fn locale(&self, cx: &App) -> String {
        self.model.read(cx).store.locale().to_owned()
    }

    fn update_address_placeholder(&self, window: &mut Window, cx: &mut Context<Self>) {
        let placeholder = address_placeholder(&self.locale(cx));
        if self.address.read(cx).presentation().placeholder().as_ref() != placeholder {
            self.address.update(cx, |address, cx| address.set_placeholder(placeholder, window, cx));
        }
    }

    pub fn open(&mut self, typed: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(url) = address_url(typed) else {
            self.error = Some(pick(&self.locale(cx), "Só endereços http e https abrem aqui.", "Only http and https addresses open here.").into());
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

    fn launch(&mut self, url: &str, window: &mut Window, cx: &mut Context<Self>) {
        let (mut page, mut messages) = match Page::launch(url) {
            Ok(launched) => launched,
            Err(reason) => {
                let locale = self.locale(cx);
                self.error = Some(match reason.as_str() {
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

    fn received(&mut self, message: chrome::ChromeMessage, window: &mut Window, cx: &mut Context<Self>) {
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
            PageChange::Closed => {
                self.close_page(cx);
                self.error = Some(pick(&self.locale(cx), "O navegador do painel fechou. Abra o endereço de novo.", "The panel browser closed. Open the address again.").into());
            }
        }
        cx.notify();
    }

    fn show_address(&mut self, url: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.current_url = Some(url.to_owned());
        let is_typing = self.address.read(cx).focus_handle(cx).is_focused(window);
        if !is_typing {
            let url = url.to_owned();
            self.address.update(cx, |address, cx| address.set_value(url, window, cx));
        }
    }

    fn close_page(&mut self, cx: &mut Context<Self>) {
        self.page = None;
        self._page_events = None;
        self.is_loading = false;
        if let Some(old) = self.frame.take() {
            cx.defer(move |cx| cx.drop_image(old, None));
        }
    }

    pub(crate) fn reset(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.close_page(cx);
        self.current_url = None;
        self.error = None;
        self.address.update(cx, |address, cx| address.set_value("", window, cx));
        cx.notify();
    }

    pub fn set_shown(&mut self, is_shown: bool, keeps_page: bool, cx: &mut Context<Self>) {
        self.is_shown = is_shown;
        if !keeps_page {
            return self.close_page(cx);
        }
        if let Some(page) = &mut self.page {
            page.set_casting(is_shown);
        }
    }

    fn page_viewport(&self) -> Viewport {
        Viewport { width: f32::from(self.viewport.size.width), height: f32::from(self.viewport.size.height), scale: self.scale }
    }

    fn measured(&mut self, bounds: Bounds<Pixels>, scale: f32) {
        let has_resized = bounds.size != self.viewport.size || scale != self.scale;
        self.viewport = bounds;
        self.scale = scale;
        let viewport = self.page_viewport();
        if has_resized && let Some(page) = &mut self.page {
            page.resize(&viewport);
        }
    }

    fn send_mouse(&mut self, kind: &str, position: Point<Pixels>, details: Value) {
        let Some(page) = &mut self.page else { return };
        let mut params = json!({ "type": kind, "x": f32::from(position.x - self.viewport.origin.x), "y": f32::from(position.y - self.viewport.origin.y) });
        if let (Value::Object(params), Value::Object(details)) = (&mut params, details) {
            params.extend(details);
        }
        page.send("Input.dispatchMouseEvent", params);
    }

    fn pressed(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        window.focus(&self.surface, cx);
        let Some(button) = mouse_button_name(event.button) else { return };
        let details = json!({ "button": button, "clickCount": event.click_count, "modifiers": modifier_flags(&event.modifiers) });
        self.send_mouse("mousePressed", event.position, details);
    }

    fn released(&mut self, event: &MouseUpEvent) {
        let Some(button) = mouse_button_name(event.button) else { return };
        let details = json!({ "button": button, "clickCount": event.click_count, "modifiers": modifier_flags(&event.modifiers) });
        self.send_mouse("mouseReleased", event.position, details);
    }

    fn moved(&mut self, event: &MouseMoveEvent) {
        let button = event.pressed_button.and_then(mouse_button_name);
        let details = json!({ "button": button.unwrap_or("none"), "buttons": u8::from(button == Some("left")), "modifiers": modifier_flags(&event.modifiers) });
        self.send_mouse("mouseMoved", event.position, details);
    }

    fn scrolled(&mut self, event: &ScrollEvent) {
        let delta = event.delta.pixel_delta(px(WHEEL_LINE_HEIGHT));
        let details = json!({ "deltaX": -f32::from(delta.x), "deltaY": -f32::from(delta.y), "modifiers": modifier_flags(&event.modifiers) });
        self.send_mouse("mouseWheel", event.position, details);
    }

    fn typed(&mut self, event: &KeyDownEvent, cx: &mut Context<Self>) {
        let keystroke = &event.keystroke;
        let Some(page_key) = page_key(&keystroke.key, keystroke.key_char.as_deref(), &keystroke.modifiers) else { return };
        let Some(page) = &mut self.page else { return };
        match page_key {
            PageKey::Press(events) => events.into_iter().for_each(|key_event| {
                page.send("Input.dispatchKeyEvent", key_event);
            }),
            PageKey::Copy => page.copy_selection(),
            PageKey::Paste => {
                if let Some(text) = cx.read_from_clipboard().and_then(|clipboard| clipboard.text()) {
                    page.send("Input.insertText", json!({ "text": text }));
                }
            }
        }
        cx.stop_propagation();
    }

    fn step_history(&mut self, is_forward: bool) {
        if let Some(page) = &mut self.page {
            page.step_history(is_forward);
        }
    }

    fn reload(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match (&mut self.page, self.current_url.clone()) {
            (Some(page), _) => page.reload(),
            (None, Some(url)) => self.open(&url, window, cx),
            (None, None) => {}
        }
    }

    fn open_outside(&self, cx: &mut Context<Self>) {
        if let Some(url) = &self.current_url {
            self.model.read(cx).call("openExternal", json!({ "url": url }), cx).detach();
        }
    }

    fn toolbar(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let has_page = self.page.is_some();
        let address = Input::new(&self.address)
            .prefix(kit::icon("Globe", theme.icon.sm, if self.is_loading { theme.accent } else { theme.subtle }))
            .cleanable(false);
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(2.))
            .h(theme.control.lg)
            .px(px(8.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(
                kit::icon_button("browser-back", "ArrowLeft", pick(locale, "Voltar", "Back"), theme)
                    .when(has_page, |button| button.on_click(cx.listener(|this, _, _, _| this.step_history(false)))),
            )
            .child(
                kit::icon_button("browser-forward", "ArrowRight", pick(locale, "Avançar", "Forward"), theme)
                    .when(has_page, |button| button.on_click(cx.listener(|this, _, _, _| this.step_history(true)))),
            )
            .child(
                kit::icon_button("browser-reload", "RefreshCw", pick(locale, "Recarregar", "Reload"), theme)
                    .on_click(cx.listener(|this, _, window, cx| this.reload(window, cx))),
            )
            .child(div().flex_1().min_w_0().px(px(4.)).child(address))
            .child(
                kit::icon_button("browser-outside", "ExternalLink", pick(locale, "Abrir no navegador do sistema", "Open in the system browser"), theme)
                    .when(self.current_url.is_some(), |button| button.on_click(cx.listener(|this, _, _, cx| this.open_outside(cx)))),
            )
    }

    fn surface(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let this = cx.entity().downgrade();
        let probe = canvas(
            move |bounds, window, cx| {
                let scale = window.scale_factor();
                this.update(cx, |this, _| this.measured(bounds, scale)).ok();
            },
            |_, _, _, _| {},
        )
        .absolute()
        .size_full();
        div()
            .id("browser-page")
            .track_focus(&self.surface)
            .relative()
            .flex_1()
            .min_h_0()
            .overflow_hidden()
            .bg(gpui_kit::white())
            .child(probe)
            .when_some(self.frame.clone(), |surface, frame| surface.child(img(frame).absolute().top_0().left_0().size_full().object_fit(ObjectFit::Fill)))
            .on_any_mouse_down(cx.listener(|this, event: &MouseDownEvent, window, cx| this.pressed(event, window, cx)))
            .on_mouse_up(MouseButton::Left, cx.listener(|this, event: &MouseUpEvent, _, _| this.released(event)))
            .on_mouse_up(MouseButton::Right, cx.listener(|this, event: &MouseUpEvent, _, _| this.released(event)))
            .on_mouse_up(MouseButton::Middle, cx.listener(|this, event: &MouseUpEvent, _, _| this.released(event)))
            .on_mouse_up_out(MouseButton::Left, cx.listener(|this, event: &MouseUpEvent, _, _| this.released(event)))
            .on_mouse_move(cx.listener(|this, event: &MouseMoveEvent, _, _| this.moved(event)))
            .on_scroll(cx.listener(|this, event: &ScrollEvent, _, _| this.scrolled(event)))
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, _, cx| this.typed(event, cx)))
    }
}

impl Render for BrowserView {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.locale(cx);
        let locale = locale.as_str();
        let note = |text: SharedString, color: Hsla| div().p(px(16.)).text_size(theme.text_sm.size).text_color(color).child(text);
        let body = match (&self.page, &self.error) {
            (_, Some(error)) => note(error.clone(), theme.error).into_any_element(),
            (Some(_), None) => self.surface(cx).into_any_element(),
            (None, None) => note(
                pick(
                    locale,
                    "Digite um endereço, como localhost:3000, ou uma busca. Links da conversa também abrem aqui.",
                    "Type an address, such as localhost:3000, or a search. Links in the conversation open here too.",
                )
                .into(),
                theme.muted,
            )
            .into_any_element(),
        };
        div().size_full().flex().flex_col().child(self.toolbar(locale, &theme, cx)).child(body)
    }
}


#[cfg(test)]
mod tests {
    use super::BrowserView;
    use crate::design::theme::Theme;
    use crate::host::{bridge::Bridge, model::{Model, ModelEvent}};
    use gpui_kit::{AppContext as _, WindowOptions, platform};
    use serde_json::{Value, json};
    use std::time::Duration;

    #[test]
    fn a_browser_created_before_ready_adopts_the_snapshot_locale() {
        platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let (_, browser) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx|
                cx.new(|cx| BrowserView::new(model.clone(), window, cx))).unwrap();
            let placeholder_before_ready = super::address_placeholder(model.read(cx).store.locale());
            assert_eq!(browser.read(cx).address.read(cx).presentation().placeholder().as_ref(), placeholder_before_ready);
            model.update(cx, |model, cx| {
                let changed = model.store.ready(json!({"snapshot": {"version": "1", "locale": "pt"}})).unwrap();
                cx.emit(ModelEvent::Changed(changed));
            });
            cx.spawn(async move |cx| cx.update(|cx| {
                cx.quit();
                assert_eq!(browser.read(cx).address.read(cx).presentation().placeholder().as_ref(), "Endereço ou busca");
            })).detach();
        });
    }
}
