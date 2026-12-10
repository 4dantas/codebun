
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{Disableable as _, Icon, Sizable as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::art::{self, Art};
use crate::host::model::{Model, ModelEvent};
use crate::design::kit;
use crate::shell::{Recent, recent_entries, run_command};
use crate::design::i18n::pick;
use crate::design::theme::Theme;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Step {
    Open,
    Connect,
}

pub fn step(welcome: bool, connected: bool) -> Option<Step> {
    match (welcome, connected) {
        (true, _) => Some(Step::Open),
        (false, false) => Some(Step::Connect),
        (false, true) => None,
    }
}

pub enum WelcomeEvent {
    Done(bool),
}

pub struct Welcome {
    model: Entity<Model>,
    pub step: Step,
    recent: Vec<Recent>,
    asked: bool,
    picking: bool,
    probed: bool,
    _events: Subscription,
}

impl EventEmitter<WelcomeEvent> for Welcome {}

impl Welcome {
    pub fn new(model: Entity<Model>, step: Step, cx: &mut Context<Self>) -> Self {
        let _events = cx.subscribe(&model, |_, _, event: &ModelEvent, cx| {
            if matches!(event, ModelEvent::Changed(changed) if changed.snapshot) {
                cx.notify();
            }
        });
        let answer = model.read(cx).call("workspaces", Value::Null, cx);
        cx.spawn(async move |this, cx| {
            let recent = answer.await.ok().and_then(|value| serde_json::from_value::<Vec<String>>(value).ok());
            let _ = this.update(cx, |this, cx| {
                this.recent = recent_entries(&recent.unwrap_or_default(), &[]);
                this.asked = true;
                cx.notify();
            });
        })
        .detach();
        Self { model, step, recent: Vec::new(), asked: false, picking: false, probed: false, _events }
    }

    fn pick_folder(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.picking = true;
        cx.notify();
        let answer = self.model.read(cx).call("workspacePick", Value::Null, cx);
        cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.picking = false;
                if let Err(error) = answer {
                    use gpui_kit::component::{WindowExt as _, notification::Notification};
                    window.push_notification(Notification::error(error), cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn steps(&self, current: usize, locale: &str, theme: &Theme) -> Div {
        let labels = [pick(locale, "Abrir um workspace", "Open a workspace"), pick(locale, "Conectar agentes", "Connect agents")];
        div()
            .mb(px(20.))
            .flex()
            .items_center()
            .gap(px(12.))
            .font_family(theme.mono.clone())
            .text_size(theme.text_xs.size)
            .children(labels.into_iter().enumerate().map(|(index, label)| {
                let active = index + 1 == current;
                let ink = if active { theme.accent } else { theme.subtle };
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .text_color(ink)
                    .child(
                        div()
                            .size(theme.icon.md)
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded_full()
                            .border_1()
                            .border_color(if active { theme.chrome_line } else { theme.line })
                            .when(active, |el| el.bg(theme.chrome))
                            .map(|el| match index + 1 < current {
                                true => el.child(kit::icon("Check", theme.icon.xs, ink)),
                                false => el.child((index + 1).to_string()),
                            }),
                    )
                    .child(label)
                    .when(index == 0, |el| el.child(div().ml(px(6.)).h(px(1.)).w(px(24.)).bg(theme.line)))
            }))
    }

    fn open_workspace_button(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Button {
        Button::new("welcome-folder")
            .primary()
            .small()
            .rounded_full()
            .h(theme.control.xs)
            .mt(px(20.))
            .w_full()
            .disabled(self.picking)
            .accessibility_label(pick(locale, "Abrir workspace…", "Open workspace…"))
            .child(welcome_button_content("FolderOpen", pick(locale, "Abrir workspace…", "Open workspace…"), theme))
            .tooltip(pick(
                locale,
                "Quando um único .code-workspace corresponde à pasta, todas as suas pastas abrem.",
                "If the folder matches one .code-workspace file, all its folders open.",
            ))
            .on_click(cx.listener(|this, _, window, cx| this.pick_folder(window, cx)))
    }

    fn open_file_button(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Button {
        let model = self.model.clone();
        Button::new("welcome-file")
            .secondary()
            .small()
            .rounded_full()
            .h(theme.control.xs)
            .mt(px(8.))
            .w_full()
            .accessibility_label(pick(locale, "Abrir…", "Open…"))
            .child(welcome_button_content("FileText", pick(locale, "Abrir…", "Open…"), theme))
            .on_click(cx.listener(move |_, _, window, cx| {
                let opened = crate::screens::files::pick_and_open(&model, window, cx);
                cx.spawn(async move |this, cx| {
                    if opened.await {
                        let _ = this.update(cx, |_, cx| cx.emit(WelcomeEvent::Done(false)));
                    }
                })
                .detach();
            }))
    }

    fn open_step(&self, locale: &str, cx: &mut Context<Self>) -> Div {
        let theme = &Theme::global(cx).clone();
        let two_steps = !connected(&self.model.read(cx).store.snapshot);
        let rows = self.recent.iter().take(6).enumerate().map(|(index, recent)| {
            let (model, path) = (self.model.clone(), recent.path.clone());
            let hover = theme.hover;
            div()
                .id(("recent", index))
                .h(theme.control.sm)
                .flex()
                .items_center()
                .gap(px(12.))
                .px(px(8.))
                .rounded_full()
                .hover(move |style| style.bg(hover))
                .on_click(move |_, window, cx| run_command(&model, "workspaceOpen", json!({ "path": path }), window, cx))
                .child(div().flex_shrink_0().child(recent.name.clone()))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .truncate()
                        .text_right()
                        .font_family(theme.mono.clone())
                        .text_size(theme.text_sm.size)
                        .text_color(theme.subtle)
                        .child(recent.place.clone()),
                )
        });
        div()
            .flex()
            .flex_col()
            .when(two_steps, |el| el.child(self.steps(1, locale, theme)))
            .child(title(pick(locale, "Abra um workspace para começar", "Open a workspace to start"), theme))
            .child(self.open_workspace_button(locale, theme, cx))
            .child(self.open_file_button(locale, theme, cx))
            .child(
                div()
                    .mt(px(24.))
                    .mb(px(8.))
                    .font_weight(FontWeight::MEDIUM)
                    .child(pick(locale, "Recentes", "Recent")),
            )
            .when(self.asked && self.recent.is_empty(), |el| {
                el.child(
                    div()
                        .text_size(theme.text_sm.size)
                        .text_color(theme.subtle)
                        .child(pick(locale, "Nada aberto ainda.", "Nothing opened yet.")),
                )
            })
            .child(div().mx(px(-8.)).flex().flex_col().children(rows))
    }

    fn connect_step(&self, locale: &str, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx);
        let plugins = self.model.read(cx).store.snapshot["plugins"].as_array().cloned().unwrap_or_default();
        let count = plugins.len();
        let rows = plugins.into_iter().enumerate().map(|(index, plugin)| {
            let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
            let probe = &plugin["probe"];
            let (badge, ink) = if probe.is_null() {
                (pick(locale, "Verificando", "Checking").to_owned(), theme.subtle)
            } else if probe["available"] == true {
                (probe["version"].as_str().map_or_else(|| text(&plugin["binary"]), str::to_owned), theme.muted)
            } else {
                (pick(locale, "não instalado", "not installed").to_owned(), theme.warning)
            };
            div()
                .h(theme.control.md)
                .px(px(12.))
                .flex()
                .items_center()
                .gap(px(10.))
                .when(index + 1 < count, |el| el.border_b_1().border_color(theme.line_subtle))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .gap(px(6.))
                        .child(text(&plugin["name"]))
                        .child(div().text_size(theme.text_sm.size).text_color(theme.subtle).child(text(&plugin["vendor"]))),
                )
                .child(div().font_family(theme.mono.clone()).text_size(theme.text_xs.size).text_color(ink).child(badge))
        });
        div()
            .flex()
            .flex_col()
            .child(self.steps(2, locale, theme))
            .child(title(pick(locale, "Conecte seus agentes", "Connect your agents"), theme))
            .child(div().mt(px(4.)).text_color(theme.muted).child(pick(
                locale,
                "O CodeBun só usa os agentes que você conectar.",
                "CodeBun only uses the agents you connect.",
            )))
            .child(div().mt(px(20.)).rounded(theme.radius).border_1().border_color(theme.line).bg(theme.surface).children(rows))
            .child(
                div()
                    .mt(px(20.))
                    .flex()
                    .gap(px(8.))
                    .child(
                        Button::new("welcome-connect")
                            .primary()
                            .small()
                            .h(theme.control.xs)
                            .flex_1()
                            .label(pick(locale, "Conectar agentes", "Connect agents"))
                            .on_click(cx.listener(|_, _, _, cx| cx.emit(WelcomeEvent::Done(true)))),
                    )
                    .child(
                        Button::new("welcome-later")
                            .ghost()
                            .small()
                            .h(theme.control.xs)
                            .label(pick(locale, "Agora não", "Not now"))
                            .on_click(cx.listener(|_, _, _, cx| cx.emit(WelcomeEvent::Done(false)))),
                    ),
            )
    }
}

fn welcome_button_content(glyph: &str, label: &'static str, theme: &Theme) -> Div {
    div()
        .flex()
        .items_center()
        .gap(px(4.))
        .child(Icon::default().path(kit::icon_path(glyph)).with_size(theme.icon.md))
        .child(label)
}

fn title(text: &'static str, theme: &Theme) -> Div {
    div().text_size(theme.text_xl.size).line_height(theme.text_xl.line).font_weight(FontWeight::MEDIUM).child(text)
}

pub fn connected(snapshot: &Value) -> bool {
    snapshot["plugins"].as_array().is_some_and(|plugins| plugins.iter().any(|plugin| plugin["connected"] == true))
}

fn pitch(locale: &str, art: Art, theme: &Theme) -> Div {
    div()
        .flex_1()
        .min_w_0()
        .child(svg().path("brand/codebun-logo.svg").h(px(42.)).w(px(224.)).text_color(theme.fg))
        .child(
            div()
                .mt(px(28.))
                .text_size(theme.text_lg.size)
                .font_weight(FontWeight::MEDIUM)
                .child(pick(locale, "IDE agêntica. Leve e rápida.", "Agentic IDE. Light and fast.")),
        )
        .child(div().mt(px(4.)).max_w(px(288.)).text_color(theme.muted).child(pick(
            locale,
            "Coordene Codex, Claude Code, Antigravity e Cursor em uma só janela, com as contas que você já tem.",
            "Coordinate Codex, Claude Code, Antigravity and Cursor in one window, with the accounts you already have.",
        )))
        .child(div().mt(px(24.)).child(art::spot(art, false, theme)))
}

impl Welcome {
    fn language_option(&self, id: &'static str, name: &'static str, locale: &str, theme: &Theme) -> Stateful<Div> {
        let model = self.model.clone();
        let current = locale == id;
        div()
            .id(id)
            .h(theme.control.xs)
            .px(px(10.))
            .flex()
            .items_center()
            .rounded_full()
            .when(current, |el| el.bg(theme.active).text_color(theme.fg))
            .on_click(move |_, window, cx| run_command(&model, "setLocale", json!({ "locale": id }), window, cx))
            .child(name)
    }

    fn footer(&self, version: &str, locale: &str, theme: &Theme) -> Div {
        div()
            .h(theme.control.md)
            .flex_shrink_0()
            .px(px(16.))
            .flex()
            .items_center()
            .justify_between()
            .font_family(theme.mono.clone())
            .text_size(theme.text_xs.size)
            .text_color(theme.subtle)
            .child(format!("v{version}"))
            .child(
                div()
                    .flex()
                    .gap(px(2.))
                    .p(px(1.))
                    .rounded_full()
                    .border_1()
                    .border_color(theme.line)
                    .bg(theme.surface)
                    .child(self.language_option("pt", "Português", locale, theme))
                    .child(self.language_option("en", "English", locale, theme)),
            )
    }
}

impl Render for Welcome {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.step == Step::Connect && !std::mem::replace(&mut self.probed, true) {
            run_command(&self.model.clone(), "pluginsRefresh", Value::Null, window, cx);
        }
        let store = &self.model.read(cx).store;
        let locale = store.locale().to_owned();
        let version = store.snapshot["version"].as_str().unwrap_or_default().to_owned();
        let art = match self.step {
            Step::Open => Art::OpenFolder,
            Step::Connect => Art::ConnectAgents,
        };
        let body = match self.step {
            Step::Open => self.open_step(&locale, cx),
            Step::Connect => self.connect_step(&locale, cx),
        };
        let theme = &Theme::global(cx).clone();
        let locale = locale.as_str();
        let wide = window.viewport_size().width > px(820.);
        div()
            .size_full()
            .flex()
            .flex_col()
            .child(
                div()
                    .id("welcome")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .flex()
                    .items_center()
                    .justify_center()
                    .px(px(32.))
                    .py(px(24.))
                    .child(
                        div()
                            .w_full()
                            .max_w(px(if wide { 860. } else { 340. }))
                            .flex()
                            .items_center()
                            .gap(px(64.))
                            .when(wide, |el| el.child(pitch(locale, art, theme)))
                            .child(div().w(px(340.)).flex_shrink_0().child(body)),
                    ),
            )
            .child(self.footer(&version, locale, theme))
    }
}

#[cfg(test)]
mod tests {
    use super::{Step, step};

    #[test]
    fn the_welcome_opens_then_offers_to_connect() {
        assert_eq!(step(true, true), Some(Step::Open));
        assert_eq!(step(false, false), Some(Step::Connect));
        assert_eq!(step(false, true), None);
    }
}
