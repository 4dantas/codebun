use crate::design::WindowScope;
use crate::design::kit;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{Sizable as _, WindowExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

use crate::design::i18n::pick;
use crate::host::model::{Model, ModelEvent};
use crate::design::theme::Theme;

const BARS: usize = 24;
const GLOW_RESTING_ALPHA: f32 = 0.1;
const GLOW_LEVEL_ALPHA: f32 = 0.25;

pub fn glow(tint: Hsla, level: f32) -> Background {
    let alpha = GLOW_RESTING_ALPHA + GLOW_LEVEL_ALPHA * level;
    linear_gradient(0., linear_color_stop(tint.opacity(alpha), 0.), linear_color_stop(tint.opacity(0.), 1.))
}

pub fn level(value: &Value) -> f32 {
    value.as_f64().map_or(0., |level| if level.is_finite() { level.clamp(0., 1.) as f32 } else { 0. })
}

pub fn bar_scale(history: &[f32; BARS], index: usize) -> f32 {
    let middle = (BARS - 1) as f32 / 2.;
    let shape = 0.42 + 0.58 * ((index as f32 / (BARS - 1) as f32 * 2. - 1.) * std::f32::consts::FRAC_PI_2).cos();
    let from = ((index as f32 - middle).abs() * 1.15).round() as usize;
    (0.16 + 0.08 * shape + history[from.min(BARS - 1)] * 0.92 * shape).min(1.)
}

pub struct Recording {
    model: Entity<Model>,
    state: Option<String>,
    history: [f32; BARS],
    since: Option<Instant>,
    clock: Option<Task<()>>,
    _events: Subscription,
}

pub struct Finish;
impl EventEmitter<Finish> for Recording {}

impl Recording {
    pub fn new(model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        let _events = cx.subscribe(&model, |this, _, event: &ModelEvent, cx| match event {
            ModelEvent::Other(name, payload) if name == "microphoneLevel" && this.state.as_deref() == Some("recording") => {
                this.history.rotate_right(1);
                this.history[0] = level(payload);
                cx.notify();
            }
            ModelEvent::Changed(changed) if changed.snapshot => this.sync(cx),
            _ => {}
        });
        let mut this = Self { model, state: None, history: [0.; BARS], since: None, clock: None, _events };
        this.sync(cx);
        this
    }

    fn sync(&mut self, cx: &mut Context<Self>) {
        let next = self.model.read(cx).store.snapshot.pointer("/voice/dictation").and_then(Value::as_str).map(str::to_owned);
        if next == self.state {
            return;
        }
        let recording = next.as_deref() == Some("recording");
        self.state = next;
        self.history = [0.; BARS];
        self.since = recording.then(Instant::now);
        self.clock = recording.then(|| {
            cx.spawn(async move |this, cx| {
                loop {
                    cx.background_executor().timer(Duration::from_secs(1)).await;
                    if this.update(cx, |_, cx| cx.notify()).is_err() {
                        break;
                    }
                }
            })
        });
        cx.notify();
    }

    pub fn active(&self) -> bool {
        self.state.is_some()
    }
}

impl Render for Recording {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(state) = self.state.clone() else { return div() };
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale().to_owned();
        let locale = locale.as_str();
        let recording = state == "recording";
        let label = match state.as_str() {
            "recording" => pick(locale, "Gravando", "Recording"),
            "starting" => pick(locale, "Abrindo microfone…", "Opening microphone…"),
            _ => pick(locale, "Transcrevendo…", "Transcribing…"),
        };
        let seconds = self.since.map_or(0, |since| since.elapsed().as_secs());
        let tint = if recording { theme.error } else { theme.accent };
        let halo = 10. + 6. * self.history[0];
        div()
            .m(px(6.))
            .flex()
            .items_center()
            .gap(px(8.))
            .rounded(theme.radius)
            .border_1()
            .border_color(tint.opacity(0.18))
            .bg(glow(tint, if recording { self.history[0] } else { 0. }))
            .pl(px(8.))
            .pr(px(4.))
            .py(px(4.))
            .child(
                div()
                    .size(px(16.))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        div()
                            .size(px(halo))
                            .rounded_full()
                            .bg(tint.opacity(if recording { 0.25 } else { 0.15 }))
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(div().size(px(8.)).rounded_full().bg(tint)),
                    ),
            )
            .when(recording, |bar| {
                bar.child(div().flex().items_center().gap(px(2.)).h(px(24.)).children((0..BARS).map(|index| {
                    let scale = bar_scale(&self.history, index);
                    div()
                        .w(px(3.))
                        .h(px((24. * scale).max(3.)))
                        .rounded(theme.radius_pill)
                        .bg(theme.accent.opacity(0.35 + 0.65 * scale))
                })))
                .child(
                    div()
                        .px(px(8.))
                        .py(px(1.))
                        .rounded(theme.radius_pill)
                        .bg(theme.hover)
                        .font_family(theme.mono.clone())
                        .text_size(theme.text_xs.size)
                        .line_height(theme.text_xs.line)
                        .text_color(theme.fg)
                        .child(format!("{:02}:{:02}", seconds / 60, seconds % 60)),
                )
            })
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .text_size(theme.text_sm.size)
                    .line_height(theme.text_sm.line)
                    .text_color(if recording { theme.fg } else { theme.muted })
                    .child(label),
            )
            .child(
                kit::icon_button(
                    "dictation-discard",
                    "X",
                    pick(locale, "Descartar gravação (Esc)", "Discard recording (Esc)"),
                    &theme,
                )
                .size(theme.control.sm)
                .rounded(theme.radius_pill)
                .on_click(cx.listener(|this, _, window, cx| {
                    super::run(&this.model, "dictationCancel", Value::Null, WindowScope { window, cx })
                })),
            )
            .when(recording, |bar| {
                let hover = theme.accent_hover;
                let tip = pick(locale, "Transcrever (Ctrl+M)", "Transcribe (Ctrl+M)");
                bar.child(
                    div()
                        .id("dictation-finish")
                        .size(theme.control.sm)
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(theme.radius_pill)
                        .bg(theme.accent)
                        .hover(move |style| style.bg(hover))
                        .tooltip(crate::design::key_badge::tooltip(tip))
                        .child(kit::icon("Check", theme.icon.sm, theme.on_accent))
                        .on_click(cx.listener(|_, _, _, cx| cx.emit(Finish))),
                )
            })
    }
}

pub(crate) fn local_voice_model(voice: &Value) -> &'static str {
    if voice["kokoro"].is_object() { "Kokoro 82M" } else { "Supertonic" }
}

fn setup_voice_names(voice: &Value) -> String {
    voice.pointer("/kokoro/speakers").and_then(Value::as_array)
        .into_iter().flatten().filter_map(Value::as_str)
        .filter(|name| !name.is_empty()).collect::<Vec<_>>().join(" · ")
}

pub(crate) fn download_action(model: &Entity<Model>, voice: &Value, locale: &str) -> Option<Button> {
    let model = model.clone();
    if voice["installing"].is_number() {
        return Some(Button::new("voice-cancel-install").small().ghost().label(pick(locale, "Cancelar", "Cancel")).on_click(
            move |_, window, cx| super::run(&model, "voiceInstall", json!({"cancel":true}), WindowScope { window, cx }),
        ));
    }
    if voice["supported"] != true || voice["installed"] == true {
        return None;
    }
    let size = super::context::file_size(voice["downloadBytes"].as_u64()? as usize, locale);
    let download = pick(locale, "Baixar", "Download");
    let engine = if voice["kokoro"].is_object() { "Kokoro" } else { "Supertonic" };
    Some(
        Button::new("voice-download")
            .small()
            .primary()
            .label(format!("{download} {engine} · {size}"))
            .on_click(move |_, window, cx| super::run(&model, "voiceInstall", Value::Null, WindowScope { window, cx })),
    )
}

struct Setup {
    model: Entity<Model>,
    _changes: Subscription,
}

pub fn open_setup(model: &Entity<Model>, window: &mut Window, cx: &mut App) {
    let model = model.clone();
    let locale: &'static str = model.read(cx).store.locale();
    let view = cx.new(|cx| {
        let _changes = cx.subscribe(&model, |_, _, _: &ModelEvent, cx| cx.notify());
        Setup { model: model.clone(), _changes }
    });
    window.open_dialog(cx, move |dialog, _, _| {
        dialog.w(px(380.)).title(pick(locale, "Voz neste computador", "Voice on this computer")).child(view.clone())
    });
}

impl Render for Setup {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let store = &self.model.read(cx).store;
        let locale = store.locale().to_owned();
        let locale = locale.as_str();
        let installed = store.snapshot.pointer("/voice/installed") == Some(&json!(true));
        let progress = store.snapshot.pointer("/voice/installing").and_then(Value::as_f64);
        let voice = &store.snapshot["voice"];
        let names = setup_voice_names(voice);
        div()
            .flex()
            .flex_col()
            .text_color(theme.muted)
            .child(pick(
                locale,
                "Reconhecimento e fala rodam neste computador: nada do que você diz sai dele. O download é feito uma vez.",
                "Recognition and speech run on this computer: nothing you say leaves it. The download happens once.",
            ))
            .when(!names.is_empty(), |body| body.child(
                div().mt(px(12.)).font_weight(FontWeight::MEDIUM).text_color(theme.fg).child(names)
            ))
            .when_some(progress, |body, progress| {
                body.child(
                    div().mt(px(12.)).h(px(6.)).w_full().rounded(theme.radius_pill).bg(theme.hover).child(
                        div().h_full().rounded(theme.radius_pill).bg(theme.accent).w(relative(progress.clamp(0., 1.) as f32)),
                    ),
                )
            })
            .child(
                div()
                    .mt(px(16.))
                    .flex()
                    .justify_end()
                    .gap(px(8.))
                    .child(
                        Button::new("voice-later")
                            .small()
                            .ghost()
                            .label(if installed || progress.is_some() {
                                pick(locale, "Fechar", "Close")
                            } else {
                                pick(locale, "Agora não", "Not now")
                            })
                            .on_click(|_, window, cx| window.close_dialog(cx)),
                    )
                    .children(download_action(&self.model, voice, locale)),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::{BARS, bar_scale, level, local_voice_model, setup_voice_names};
    use serde_json::json;

    #[test]
    fn setup_shows_the_names_before_downloading_the_default_voice() {
        let voice = json!({"installed":false,"kokoro":{"speakers":["Dora","","","","","Santa","Alex","","",""]}});
        assert_eq!(local_voice_model(&voice), "Kokoro 82M");
        assert_eq!(setup_voice_names(&voice), "Dora · Santa · Alex");
        let other_language = json!({"installed":false});
        assert_eq!(local_voice_model(&other_language), "Supertonic");
        assert!(setup_voice_names(&other_language).is_empty());
    }

    #[test]
    fn waveform_interpolates_neighboring_levels() {
        assert_eq!(level(&json!(2.0)), 1.);
        assert_eq!(level(&json!("x")), 0.);
        let mut history = [0.; BARS];
        let quiet = bar_scale(&history, BARS / 2);
        history[1] = 1.;
        history[0] = 1.;
        assert!(bar_scale(&history, BARS / 2) > quiet);
        assert_eq!(bar_scale(&history, 0), bar_scale(&[0.; BARS], 0));
        assert!((0..BARS).all(|index| bar_scale(&[1.; BARS], index) <= 1.));
    }
}
