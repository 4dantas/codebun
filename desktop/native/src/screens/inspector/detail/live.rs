use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use gpui_kit::component::WindowExt as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde::Deserialize as _;
use serde_json::Value;

use self::session::{ControlState, FrameAnswer, PageInput, StreamPhase, Session, keyboard_input, viewport_point};
use super::tinted_note;
use crate::conversation::chat::browser::{WHEEL_LINE_HEIGHT, bgra_frame};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;
use crate::host::model::{Model, ModelEvent};
use crate::screens::orchestrator::parts::{self, Variant, col, row, text_sm};

mod session;

const LIVE_VIEWPORT_SIZE: (u32, u32) = (1024, 640);
pub(crate) const LIVE_ASPECT_RATIO: f32 = 1024. / 640.;
const FRAME_POLL_INTERVAL: Duration = Duration::from_millis(100);
const BACKGROUND_POLL_INTERVAL: Duration = Duration::from_secs(1);
const CLOSED_POLL_INTERVAL: Duration = Duration::from_secs(5);

const DIALOG_MARGIN_PX: Pixels = px(64.);
const DIALOG_CHROME_PX: Pixels = px(180.);
const DIALOG_PADDING_PX: Pixels = px(16.);
const PREVIEW_ERROR_HEIGHT_PX: Pixels = px(58.);
const STATE_DESCRIPTION_WIDTH_PX: Pixels = px(260.);

struct ExpandedScreen {
    source: Entity<LiveView>,
    _frames: Subscription,
}

impl Render for ExpandedScreen {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let source = self.source.read(cx);
        let locale = source.model.read(cx).store.locale();
        let panel = div().size_full().relative();
        let panel = match source.frame.clone() {
            Some(frame) => panel.child(fill_with_frame(frame, &theme)),
            None => {
                let (title, description) = source.state_copy(locale);
                panel
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .gap(px(8.))
                    .child(div().font_weight(FontWeight::MEDIUM).child(title))
                    .child(div().max_w(STATE_DESCRIPTION_WIDTH_PX).text_center().text_color(theme.muted).child(description))
            }
        };
        panel.when_some(source.error.clone(), |panel, error| panel.child(error_overlay(error, &theme)))
    }
}

struct DecodedFrame {
    answer: FrameAnswer,
    image: Option<Arc<RenderImage>>,
}

fn decode_answer(answer: Value) -> Result<DecodedFrame, String> {
    let answer = FrameAnswer::deserialize(answer).map_err(|error| error.to_string())?;
    let image = answer
        .jpeg
        .as_ref()
        .and_then(|jpeg| base64::engine::general_purpose::STANDARD.decode(jpeg).ok())
        .filter(|bytes| {
            let reader = image::ImageReader::with_format(std::io::Cursor::new(bytes), image::ImageFormat::Jpeg);
            reader.into_dimensions().ok() == Some(LIVE_VIEWPORT_SIZE)
        })
        .and_then(|bytes| bgra_frame(&bytes));
    Ok(DecodedFrame { answer, image })
}

fn status_chip(
    id: &'static str,
    glyph: &str,
    color: Hsla,
    label: impl Into<SharedString>,
    theme: &Theme,
) -> Stateful<Div> {
    let label = label.into();
    parts::hinted(id, label.clone())
        .px(px(8.))
        .h(theme.control.xs)
        .rounded(theme.radius_pill)
        .bg(theme.raised)
        .child(kit::icon(glyph, theme.icon.xs, color))
        .child(
            div()
                .text_size(theme.text_xs.size)
                .line_height(theme.text_xs.line)
                .text_color(color)
                .child(label),
        )
}

fn fill_with_frame(frame: Arc<RenderImage>, theme: &Theme) -> Img {
    img(frame)
        .absolute()
        .top_0()
        .left_0()
        .size_full()
        .rounded(theme.radius_xl)
        .object_fit(ObjectFit::Contain)
}

fn error_overlay(error: String, theme: &Theme) -> Div {
    div()
        .absolute()
        .left(px(6.))
        .right(px(6.))
        .bottom(px(6.))
        .max_h(PREVIEW_ERROR_HEIGHT_PX)
        .overflow_hidden()
        .rounded(theme.radius_md)
        .bg(theme.surface)
        .child(tinted_note(error, theme.error, theme))
}

pub struct LiveView {
    model: Entity<Model>,
    session: Session,
    frame: Option<Arc<RenderImage>>,
    frame_size: Size<f32>,
    panel: Bounds<Pixels>,
    surface: FocusHandle,
    is_preview: bool,
    is_remote: bool,
    is_desktop: bool,
    error: Option<String>,
    poll: Option<Task<()>>,
    _subscriptions: [Subscription; 2],
}

impl LiveView {
    pub fn new(model: Entity<Model>, task_id: String, cx: &mut Context<Self>) -> Self {
        Self::create(model, task_id, false, cx)
    }

    pub fn preview(model: Entity<Model>, task_id: String, cx: &mut Context<Self>) -> Self {
        Self::create(model, task_id, true, cx)
    }

    fn create(model: Entity<Model>, task_id: String, is_preview: bool, cx: &mut Context<Self>) -> Self {
        let conversation_id = model.read(cx).store.conversation_id().unwrap_or_default().to_owned();
        let subscriptions = [
            cx.subscribe(&model, |this: &mut Self, _, event: &ModelEvent, cx| {
                if matches!(event, ModelEvent::Changed(changed) if changed.snapshot || changed.ui) {
                    this.sync_visibility(cx);
                }
            }),
            cx.on_release(|this: &mut Self, cx| this.stop(cx)),
        ];
        let mut this = Self {
            model,
            session: Session::new(conversation_id, task_id),
            frame: None,
            frame_size: size(0., 0.),
            panel: Bounds::default(),
            is_preview,
            is_remote: false,
            is_desktop: false,
            surface: cx.focus_handle(),
            error: None,
            poll: None,
            _subscriptions: subscriptions,
        };
        this.sync_visibility(cx);
        this
    }

    fn is_visible(&self, cx: &App) -> bool {
        let store = &self.model.read(cx).store;
        let selected = store.ui.task_id.as_deref();
        let target = (!self.is_preview).then_some(self.session.task_id.as_str());
        store.ui.inspector && store.ui.view == "agent" && selected == target
            && store.conversation_id() == Some(self.session.conversation_id.as_str())
    }

    fn sync_visibility(&mut self, cx: &mut Context<Self>) {
        match (self.is_visible(cx), self.poll.is_some()) {
            (true, false) => self.start_polling(cx),
            (false, true) => {
                self.stop(cx);
                cx.notify();
            }
            _ => {}
        }
    }

    fn start_polling(&mut self, cx: &mut Context<Self>) {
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
                let pause = if !is_preview && decoded.as_ref().is_ok_and(|frame| frame.answer.state == "live" && !frame.answer.desktop) {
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

    fn apply_frame(&mut self, decoded: Result<DecodedFrame, String>, epoch: u64, cx: &mut Context<Self>) {
        let DecodedFrame { answer, image } = match decoded {
            Ok(decoded) => decoded,
            Err(error) => return self.fail(error, cx),
        };
        if answer.jpeg.is_some() && image.is_none() {
            let locale = self.model.read(cx).store.locale();
            return self.fail(pick(locale, "Não foi possível decodificar a imagem da transmissão.", "Could not decode the live image.").into(), cx);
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
        if has_new_image || had_error || had_frame != self.frame.is_some() || previous != (self.session.phase, self.session.control) {
            cx.notify();
        }
    }

    fn show_frame(&mut self, image: Arc<RenderImage>, answer: &FrameAnswer, cx: &mut Context<Self>) {
        let pixels = image.size(0);
        self.frame_size = size(
            answer.width.unwrap_or(pixels.width.0 as f32),
            answer.height.unwrap_or(pixels.height.0 as f32),
        );
        if let Some(old) = self.frame.replace(image) {
            cx.drop_image(old, None);
        }
    }

    fn clear_frame(&mut self, cx: &mut App) {
        if let Some(old) = self.frame.take() {
            cx.defer(move |cx| cx.drop_image(old, None));
        }
    }

    fn stop(&mut self, cx: &mut App) {
        self.poll = None;
        let release = self.session.reset();
        self.send_control(release, cx);
        self.clear_frame(cx);
        self.error = None;
    }

    fn send_control(&self, request: Option<Value>, cx: &mut App) {
        if let Some(request) = request {
            self.model.read(cx).call("agentLiveControl", request, cx).detach();
        }
    }

    fn fail(&mut self, error: String, cx: &mut Context<Self>) {
        self.error = Some(error);
        cx.notify();
    }

    fn take_control(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((epoch, request)) = self.session.take_control() else { return };
        self.error = None;
        window.focus(&self.surface, cx);
        let call = self.model.read(cx).call("agentLiveControl", request, cx);
        cx.spawn(async move |this, cx| {
            let answer = call.await;
            let _ = this.update(cx, |this, cx| {
                if this.session.control_epoch != epoch {
                    return;
                }
                this.session.control_answered(epoch, answer.is_ok());
                if let Err(error) = answer {
                    this.error = Some(error);
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn return_control(&mut self, cx: &mut Context<Self>) {
        let release = self.session.release();
        self.send_control(release, cx);
        cx.notify();
    }

    fn send_input(&mut self, input: PageInput, cx: &mut Context<Self>) {
        let Some(request) = self.session.input_request(&input) else { return };
        let epoch = self.session.control_epoch;
        let call = self.model.read(cx).call("agentLiveInput", request, cx);
        cx.spawn(async move |this, cx| {
            let Err(error) = call.await else { return };
            let _ = this.update(cx, |this, cx| {
                let Some(release) = this.session.reject_input(epoch) else { return };
                this.send_control(Some(release), cx);
                this.error = Some(error);
                cx.notify();
            });
        })
        .detach();
    }

    fn forward_mouse_press(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if self.session.control != ControlState::Granted {
            return;
        }
        window.focus(&self.surface, cx);
        if let Some((x, y)) = viewport_point(self.panel, self.frame_size, event.position) {
            self.send_input(PageInput::Click { x, y }, cx);
        }
    }

    fn forward_scroll(&mut self, event: &ScrollEvent, cx: &mut Context<Self>) {
        if self.session.control != ControlState::Granted {
            return;
        }
        let Some((x, y)) = viewport_point(self.panel, self.frame_size, event.position) else { return };
        let delta = event.delta.pixel_delta(px(WHEEL_LINE_HEIGHT));
        self.send_input(PageInput::Scroll { x, y, delta_x: -f32::from(delta.x), delta_y: -f32::from(delta.y) }, cx);
        cx.stop_propagation();
    }

    fn forward_key(&mut self, event: &KeyDownEvent, cx: &mut Context<Self>) {
        if self.session.control != ControlState::Granted {
            return;
        }
        let Some(input) = keyboard_input(&event.keystroke) else { return };
        self.send_input(input, cx);
        cx.stop_propagation();
    }

    fn open_expanded_screen(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.session.control == ControlState::Granted {
            self.return_control(cx);
        }
        let locale = self.model.read(cx).store.locale();
        let title = pick(locale, "Ao vivo", "Live");
        let source = cx.entity();
        let screen = cx.new(|cx| ExpandedScreen {
            _frames: cx.observe(&source, |_, _, cx| cx.notify()),
            source,
        });
        window.open_dialog(cx, move |dialog, window, cx| {
            let theme = Theme::global(cx);
            let viewport = window.viewport_size();
            let max_content_width = (viewport.width - DIALOG_MARGIN_PX).max(px(240.));
            let max_content_height = (viewport.height - DIALOG_CHROME_PX).max(px(120.));
            let content_width = max_content_width.min(max_content_height * LIVE_ASPECT_RATIO);
            let dialog_width = (content_width + DIALOG_PADDING_PX * 2.).min(viewport.width - DIALOG_MARGIN_PX);
            dialog
                .w(dialog_width)
                .bg(theme.overlay)
                .border_color(theme.line)
                .rounded(theme.radius_xl)
                .title(title)
                .child(div().w_full().aspect_ratio(LIVE_ASPECT_RATIO).child(screen.clone()))
        });
    }

    fn expand_button(&self, locale: &str, cx: &mut Context<Self>) -> Stateful<Div> {
        kit::icon_button("live-expand", "Maximize2", pick(locale, "Maximizar", "Maximize"), Theme::global(cx))
            .on_click(cx.listener(|this, _, window, cx| {
                cx.stop_propagation();
                this.open_expanded_screen(window, cx);
            }))
    }

    fn follow_card(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let label = pick(locale, "Acompanhar ao vivo", "Follow live");
        let (hover, active) = (theme.hover, theme.active);
        div()
            .id("live-follow")
            .role(Role::Button)
            .aria_label(label)
            .tab_index(0)
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(8.))
            .h(theme.control.md)
            .px(px(14.))
            .rounded(theme.radius_xl)
            .border_1()
            .border_color(theme.line)
            .bg(theme.overlay)
            .shadow_md()
            .cursor_pointer()
            .hover(move |style| style.bg(hover))
            .active(move |style| style.bg(active))
            .focus_visible(|style| style.shadow(kit::focus_ring(theme)))
            .child(kit::icon("Play", theme.icon.sm, theme.accent))
            .child(text_sm(theme).font_weight(FontWeight::MEDIUM).text_color(theme.fg).child(label))
            .on_click(cx.listener(|this, _, window, cx| {
                cx.stop_propagation();
                this.open_expanded_screen(window, cx);
            }))
    }

    fn phase_chip(&self, locale: &str, theme: &Theme) -> Stateful<Div> {
        let (glyph, color, label) = match self.session.phase {
            StreamPhase::Live => ("Circle", theme.success, pick(locale, "Ao vivo", "Live")),
            StreamPhase::Connecting => ("RefreshCw", theme.warning, pick(locale, "Conectando…", "Connecting…")),
            StreamPhase::Waiting => ("Clock", theme.warning, pick(locale, "Aguardando a tela", "Waiting for the screen")),
            StreamPhase::Closed => ("CircleStop", theme.subtle, pick(locale, "Transmissão encerrada", "Live view ended")),
        };
        status_chip("live-phase", glyph, color, label, theme)
    }

    fn control_bar(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let (glyph, source) = match (self.is_desktop, self.is_remote) {
            (true, true) => ("Server", pick(locale, "Ambiente remoto", "Remote environment")),
            (true, false) => ("AppWindow", pick(locale, "Ambiente virtual", "Virtual environment")),
            (false, true) => ("Globe", pick(locale, "Navegador remoto", "Remote browser")),
            (false, false) => ("Globe", pick(locale, "Navegador local", "Local browser")),
        };
        let mut info = row()
            .flex_wrap()
            .min_w_0()
            .gap(px(6.))
            .child(status_chip("live-source", glyph, theme.muted, source, theme))
            .child(self.phase_chip(locale, theme));
        if self.is_desktop {
            info = info.child(status_chip(
                "live-readonly",
                "Lock",
                theme.muted,
                pick(locale, "Somente visualização", "View only"),
                theme,
            ));
        }
        let mut actions = row().gap(px(6.)).flex_shrink_0();
        if !self.is_desktop {
            let button = match self.session.control {
                ControlState::Watching => {
                    let take = cx.listener(|this, _, window, cx| this.take_control(window, cx));
                    parts::button("live-control", Some("Hand"), pick(locale, "Assumir controle", "Take control"), Variant::Secondary, true, take)
                }
                ControlState::Requesting => parts::button("live-control", Some("Hand"), pick(locale, "Aguardando…", "Waiting…"), Variant::Secondary, false, |_, _, _| {}),
                ControlState::Granted => {
                    let give_back = cx.listener(|this, _, _, cx| this.return_control(cx));
                    parts::button("live-control", Some("Hand"), pick(locale, "Devolver controle", "Return control"), Variant::Primary, true, give_back)
                }
            };
            actions = actions.child(button);
        }
        actions = actions.child(self.expand_button(locale, cx));
        row()
            .items_start()
            .justify_between()
            .gap(px(8.))
            .flex_shrink_0()
            .px(px(2.))
            .child(info.flex_1().min_w_0())
            .child(actions)
    }

    fn render_screen(&self, frame: Arc<RenderImage>, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let this = cx.entity().downgrade();
        let probe = canvas(
            move |bounds, _, cx| {
                this.update(cx, |this, _| this.panel = bounds).ok();
            },
            |_, _, _, _| {},
        )
        .absolute()
        .size_full();
        let is_controlled = self.session.control == ControlState::Granted;
        div()
            .id("live-screen")
            .track_focus(&self.surface)
            .relative()
            .w_full()
            .aspect_ratio(LIVE_ASPECT_RATIO)
            .overflow_hidden()
            .rounded(theme.radius_xl)
            .border_1()
            .border_color(if is_controlled { theme.accent } else { theme.line_subtle })
            .bg(theme.app)
            .child(probe)
            .child(fill_with_frame(frame, theme))
            .when(is_controlled, |screen| screen.cursor_pointer())
            .on_mouse_down(MouseButton::Left, cx.listener(|this, event: &MouseDownEvent, window, cx| this.forward_mouse_press(event, window, cx)))
            .on_scroll(cx.listener(|this, event: &ScrollEvent, _, cx| this.forward_scroll(event, cx)))
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, _, cx| this.forward_key(event, cx)))
    }

    fn state_copy(&self, locale: &str) -> (&'static str, &'static str) {
        match self.session.phase {
            StreamPhase::Connecting => (
                pick(locale, "Conectando…", "Connecting…"),
                pick(locale, "Procurando a tela do agente.", "Looking for the agent’s screen."),
            ),
            StreamPhase::Closed => (
                pick(locale, "Transmissão encerrada", "Live view ended"),
                pick(locale, "O agente encerrou a transmissão.", "The agent stopped sharing the screen."),
            ),
            StreamPhase::Waiting if self.is_desktop => (
                pick(locale, "Aguardando a tela", "Waiting for the screen"),
                pick(locale, "A tela aparece quando o ambiente gráfico inicia. Se não aparecer, revise a instalação em Configurar execução.", "The screen appears when the graphical environment starts. If it does not appear, check the installation in Configure execution."),
            ),
            StreamPhase::Waiting | StreamPhase::Live => (
                pick(locale, "Nada para mostrar ainda", "Nothing to show yet"),
                pick(locale, "A tela aparece quando o agente abrir o navegador.", "The screen appears when the agent opens its browser."),
            ),
        }
    }

    fn render_state_box(&self, locale: &str, theme: &Theme, is_compact: bool, cx: &mut Context<Self>) -> Div {
        let (title, description) = self.state_copy(locale);
        let mut content = col()
            .size_full()
            .items_center()
            .justify_center()
            .gap(px(if is_compact { 4. } else { 8. }))
            .p(px(if is_compact { 10. } else { 16. }))
            .text_center()
            .child(
                text_sm(theme)
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(theme.fg)
                    .child(title),
            )
            .child(
                div()
                    .max_w(STATE_DESCRIPTION_WIDTH_PX)
                    .text_size(theme.text_xs.size)
                    .line_height(theme.text_xs.line)
                    .text_color(theme.muted)
                    .line_clamp(if is_compact { 2 } else { 4 })
                    .child(description),
            );
        if !is_compact && self.session.phase == StreamPhase::Waiting && self.is_desktop {
            let configure = cx.listener(|this, _, _, cx| {
                crate::screens::orchestrator::show_execution(&this.model, cx);
            });
            content = content.child(parts::button(
                "live-configure",
                Some("Settings"),
                pick(locale, "Configurar execução", "Configure execution"),
                Variant::Secondary,
                true,
                configure,
            ));
        }
        if is_compact && self.session.phase != StreamPhase::Closed {
            content = content.child(self.follow_card(locale, theme, cx).mt(px(4.)));
        }
        div()
            .w_full()
            .aspect_ratio(LIVE_ASPECT_RATIO)
            .relative()
            .overflow_hidden()
            .rounded(theme.radius_xl)
            .border_1()
            .border_color(theme.line_subtle)
            .bg(theme.raised)
            .child(content)
    }

    fn render_preview(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let Some(frame) = self.frame.clone() else {
            let state = self.render_state_box(locale, theme, true, cx);
            return match self.error.clone() {
                Some(error) => div().relative().w_full().child(state).child(error_overlay(error, theme)),
                None => state,
            };
        };
        let is_controlled = self.session.control == ControlState::Granted;
        div()
            .w_full()
            .aspect_ratio(LIVE_ASPECT_RATIO)
            .relative()
            .flex()
            .items_center()
            .justify_center()
            .overflow_hidden()
            .rounded(theme.radius_xl)
            .border_1()
            .border_color(if is_controlled { theme.accent } else { theme.line })
            .bg(theme.app)
            .child(fill_with_frame(frame, theme))
            .child(self.follow_card(locale, theme, cx))
            .when_some(self.error.clone(), |panel, error| panel.child(error_overlay(error, theme)))
    }

    fn render_full(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let mut body = col().size_full().items_start().gap(px(8.)).text_size(theme.text_sm.size);
        match self.frame.clone() {
            Some(frame) => {
                body = body
                    .child(self.control_bar(locale, theme, cx))
                    .child(self.render_screen(frame, theme, cx));
            }
            None => {
                body = body.child(self.render_state_box(locale, theme, false, cx));
            }
        }
        if let Some(error) = self.error.clone() {
            body = body.child(tinted_note(error, theme.error, theme));
        }
        body
    }
}

impl Render for LiveView {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale().to_owned();
        match self.is_preview {
            true => self.render_preview(&locale, &theme, cx),
            false => self.render_full(&locale, &theme, cx),
        }
    }
}
