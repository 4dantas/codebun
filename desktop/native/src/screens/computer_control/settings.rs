use crate::screens::settings::ui::SettingsRequest;
use gpui_kit::component::Disableable as _;
use gpui_kit::component::switch::Switch;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;
use crate::host::model::Model;
use crate::screens::settings::ui;

#[derive(Clone, Copy, Debug, PartialEq)]
enum ControlMode {
    Ask,
    Automatic,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct ControlSettings {
    mode: ControlMode,
    shares_desktop: bool,
    is_supported: bool,
}

impl ControlMode {
    fn id(self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::Automatic => "auto",
        }
    }

    fn label(self, locale: &str) -> &'static str {
        match self {
            Self::Ask => pick(locale, "Perguntar", "Ask"),
            Self::Automatic => pick(locale, "Automático", "Automatic"),
        }
    }

    fn description(self, locale: &str) -> &'static str {
        match self {
            Self::Ask => pick(
                locale,
                "O agente pede sua permissão antes de cada uso.",
                "The agent asks for your permission before each use.",
            ),
            Self::Automatic => pick(
                locale,
                "O agente avisa por 3 segundos e começa sem perguntar. Use Encerrar para cancelar.",
                "The agent shows a 3-second notice and starts without asking. Select Stop to cancel.",
            ),
        }
    }
}

fn read_settings(answer: &Value) -> Option<ControlSettings> {
    let mode = match answer["mode"].as_str()? {
        "auto" => ControlMode::Automatic,
        _ => ControlMode::Ask,
    };
    Some(ControlSettings {
        mode,
        shares_desktop: answer["sharesDesktop"].as_bool()?,
        is_supported: answer["isSupported"].as_bool()?,
    })
}

pub fn view(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| ComputerControlSettings::new(model, window, cx)).into()
}

struct ComputerControlSettings {
    model: Entity<Model>,
    settings: Option<ControlSettings>,
    is_waiting_for_host: bool,
}

impl ComputerControlSettings {
    fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut this = Self { model, settings: None, is_waiting_for_host: false };
        this.request(json!({ "id": "computer-control", "name": "settings" }), window, cx);
        this
    }

    fn request(&mut self, input: Value, window: &mut Window, cx: &mut Context<Self>) {
        self.is_waiting_for_host = true;
        ui::request(
            SettingsRequest { model: &self.model, command: "plugin", input },
            window,
            cx,
            move |this, answer, window, cx| {
                this.is_waiting_for_host = false;
                match answer {
                    Ok(answer) => this.settings = read_settings(&answer).or(this.settings),
                    Err(error) => ui::toast_error(error, window, cx),
                }
            },
        );
    }

    fn choose(&mut self, mode: ControlMode, window: &mut Window, cx: &mut Context<Self>) {
        if self.is_waiting_for_host {
            return;
        }
        let input = json!({ "id": "computer-control", "name": "setMode", "input": { "mode": mode.id() } });
        self.request(input, window, cx);
    }

    fn share(&mut self, shares_desktop: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.is_waiting_for_host {
            return;
        }
        let input = json!({ "id": "computer-control", "name": "setSharing", "input": { "sharesDesktop": shares_desktop } });
        self.request(input, window, cx);
    }

    fn sharing_row(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let description = pick(
            locale,
            "O agente trabalha nas suas pausas, e clica e rola sem mexer no seu mouse. Desligado, ele pausa enquanto você usa o mouse ou o teclado.",
            "The agent works in your pauses, and clicks and scrolls without moving your mouse. When off, it pauses while you use the mouse or keyboard.",
        );
        let switch = Switch::new("computer-control-sharing")
            .checked(self.settings.is_some_and(|settings| settings.shares_desktop))
            .disabled(!self.settings.is_some_and(|settings| settings.is_supported))
            .on_click(cx.listener(|this, shares_desktop: &bool, window, cx| this.share(*shares_desktop, window, cx)));
        let title = pick(locale, "Usar o computador ao mesmo tempo", "Use the computer at the same time");
        ui::row(title, Some(description.into()), theme).child(switch)
    }

    fn mode_row(&self, mode: ControlMode, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let is_selected = self.settings.is_some_and(|settings| settings.mode == mode);
        let is_supported = self.settings.is_some_and(|settings| settings.is_supported);
        let radio = div()
            .size(theme.icon.md)
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_center()
            .rounded_full()
            .border_1()
            .border_color(if is_selected { theme.accent } else { theme.line_strong })
            .when(is_selected, |radio| radio.bg(theme.accent).child(kit::icon("Check", theme.icon.xs, theme.on_accent)));
        let text = div()
            .flex_1()
            .min_w_0()
            .child(div().font_weight(FontWeight::MEDIUM).child(mode.label(locale)))
            .child(ui::note(mode.description(locale), theme));
        let row = div()
            .id(("computer-control-mode", mode as usize))
            .flex()
            .items_center()
            .gap(px(12.))
            .px(px(16.))
            .py(px(12.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(radio)
            .child(text);
        if !is_supported {
            return row.opacity(kit::DISABLED_ICON_BUTTON_OPACITY);
        }
        let hover = theme.hover;
        kit::focusable_choice(row, mode.label(locale), is_selected, theme)
            .cursor_pointer()
            .hover(move |row| row.bg(hover))
            .on_click(cx.listener(move |this, _, window, cx| this.choose(mode, window, cx)))
    }
}

impl Render for ComputerControlSettings {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale();
        let is_unsupported = self.settings.is_some_and(|settings| !settings.is_supported);
        let example = pick(
            locale,
            "Na conversa, experimente “@Copiloto me mostre onde mudar o idioma neste aplicativo”.",
            "In chat, try “@Copiloto show me where to change the language in this app”.",
        );
        let safety = pick(
            locale,
            "O agente vê todas as telas e usa o mouse e o teclado. Ele pede confirmação para excluir, enviar, comprar ou instalar, a menos que você ative o Bypass no controle atual.",
            "The agent sees every screen and uses the mouse and keyboard. It asks before deleting, sending, buying or installing unless you enable Bypass for the current control session.",
        );
        let privacy = pick(
            locale,
            "As capturas de tela são enviadas ao provedor do agente em uso.",
            "Screenshots are sent to the provider of the agent in use.",
        );
        let unsupported = pick(
            locale,
            "O Copiloto requer GNOME com Wayland e XWayland no Linux.",
            "Copiloto requires GNOME with Wayland and XWayland on Linux.",
        );
        let notes = div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .px(px(16.))
            .py(px(12.))
            .when(is_unsupported, |notes| notes.child(ui::note_with_icon("TriangleAlert", unsupported, theme.warning, &theme)))
            .when(!is_unsupported, |notes| notes.child(ui::note_with_icon("MousePointer2", example, theme.muted, &theme)))
            .child(ui::note_with_icon("ShieldQuestion", safety, theme.muted, &theme))
            .child(ui::note_with_icon("Info", privacy, theme.muted, &theme));
        ui::panel(&theme)
            .children([ControlMode::Ask, ControlMode::Automatic].map(|mode| self.mode_row(mode, locale, &theme, cx)))
            .child(self.sharing_row(locale, &theme, cx))
            .child(notes)
    }
}

#[cfg(test)]
mod tests {
    use super::{ControlMode, ControlSettings, read_settings};
    use serde_json::json;

    #[test]
    fn reads_the_mode_and_the_support_from_the_service() {
        let supported = read_settings(&json!({"mode": "auto", "sharesDesktop": true, "isSupported": true}));
        assert_eq!(supported, Some(ControlSettings { mode: ControlMode::Automatic, shares_desktop: true, is_supported: true }));
        let unsupported = read_settings(&json!({"mode": "ask", "sharesDesktop": false, "isSupported": false}));
        assert_eq!(unsupported, Some(ControlSettings { mode: ControlMode::Ask, shares_desktop: false, is_supported: false }));
        for unreadable in [json!(null), json!({}), json!({"mode": "auto"}), json!({"mode": "auto", "isSupported": true})] {
            assert_eq!(read_settings(&unreadable), None);
        }
    }
}
