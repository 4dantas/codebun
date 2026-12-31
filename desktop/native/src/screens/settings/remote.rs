use crate::screens::extensions::ui::IconButtonLabel;
use crate::screens::settings::ui::SelectOptions;
use gpui_kit::component::{Disableable as _, Sizable as _, Size as ControlSize, WindowExt as _};
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::clipboard::Clipboard;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::ui;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;
use crate::host::model::Model;

const DIALOG_WIDTH_IN_EMS: f32 = 32.;
const MIN_LINK_WIDTH_IN_EMS: f32 = 26.;
const COMPACT_WINDOW_HEIGHT: Pixels = px(640.);
const QR_SIZE: f32 = 196.;
const PANEL_PLACEHOLDER_HEIGHT: f32 = 64.;
const DANGER_TEXT_FOREGROUND_MIX: f32 = 0.2;

enum ConnectionAction {
    Start(String),
    Stop,
}

pub struct Remote {
    model: Entity<Model>,
    connection_status: Option<Value>,
    preferred_address: Option<String>,
    qr_image: Option<std::sync::Arc<Image>>,
    is_busy: bool,
    error: Option<String>,
    is_in_dialog: bool,
    should_autostart: bool,
    _changes: Subscription,
}

pub fn open(model: &Entity<Model>, window: &mut Window, cx: &mut App) {
    let locale: &'static str = model.read(cx).store.locale();
    let model = model.clone();
    let view = cx.new(|cx| {
        let mut view = Remote::new(model, window, cx);
        (view.is_in_dialog, view.should_autostart) = (true, true);
        view
    });
    window.open_dialog(cx, move |dialog, window, cx| {
        let actions = view.update(cx, |view, cx| view.connection_actions(locale, cx));
        let theme = Theme::global(cx);
        let is_compact = window.viewport_size().height < COMPACT_WINDOW_HEIGHT;
        dialog
            .centered()
            .w(theme.font_size * DIALOG_WIDTH_IN_EMS)
            .p(if is_compact { px(12.) } else { px(20.) })
            .rounded(theme.radius_xl)
            .bg(theme.overlay)
            .border_color(theme.line)
            .text_color(theme.fg)
            .text_size(theme.text_base.size)
            .line_height(theme.text_base.line)
            .close_button(false)
            .on_ok(|_, _, cx| {
                cx.propagate();
                false
            })
            .title(dialog_heading(locale, theme))
            .child(view.clone())
            .when_some(actions, |dialog, footer| dialog.footer(footer))
    });
}

fn dialog_heading(locale: &str, theme: &Theme) -> Div {
    let title = pick(locale, "Controlar pelo celular", "Control from your phone");
    let close = kit::icon_button("remote-close", "X", pick(locale, "Fechar", "Close"), theme)
        .rounded(theme.radius_pill)
        .bg(theme.raised)
        .on_click(|_, window, cx| window.close_dialog(cx));
    div()
        .flex()
        .items_center()
        .gap(px(8.))
        .text_size(theme.text_lg.size)
        .line_height(theme.text_lg.line)
        .child(kit::icon("Smartphone", theme.icon.lg, theme.fg))
        .child(div().id("remote-title").role(Role::Heading).flex_1().child(title))
        .child(close)
}

fn visible_address(url: &str) -> &str {
    url.split_once('#').map_or(url, |(address, _)| address)
}

fn connection_badge(locale: &str, theme: &Theme) -> Div {
    ui::badge(pick(locale, "Conexão ativa", "Connection active"), theme.success, theme)
        .text_size(theme.text_sm.size)
        .px(px(8.))
        .py(px(2.))
}

fn connection_link(url: String, locale: &str, theme: &Theme) -> Div {
    let copy_label = pick(locale, "Copiar link", "Copy link");
    div()
        .w_full()
        .flex()
        .items_center()
        .gap(px(8.))
        .pl(px(12.))
        .pr(px(4.))
        .py(px(4.))
        .rounded(theme.radius)
        .border_1()
        .border_color(theme.line)
        .bg(theme.surface)
        .child(ui::mono(visible_address(&url).to_owned(), theme).flex_1().min_w_0().truncate().text_color(theme.fg))
        .child(Clipboard::new("remote-copy").with_size(ControlSize::Medium).value(url).tooltip(copy_label).accessibility_label(copy_label))
}

fn scan_instruction(locale: &str) -> &'static str {
    pick(
        locale,
        "Conecte o celular à mesma rede deste computador e escaneie o QR Code com a câmera.",
        "Connect your phone to the same network as this computer and scan the QR code with its camera.",
    )
}

fn network_warning(locale: &str, theme: &Theme) -> Div {
    let warning = pick(
        locale,
        "Use apenas em redes privadas (HTTP). Quem tem o link pode ler suas sessões e enviar pedidos.",
        "Use only on private networks (HTTP). Anyone with the link can read your sessions and send requests.",
    );
    div()
        .w_full()
        .flex()
        .items_start()
        .gap(px(8.))
        .child(kit::icon("TriangleAlert", theme.icon.md, theme.warning))
        .child(ui::note(warning, theme).flex_1().min_w_0().text_color(theme.muted))
}

fn selected_address(picked: Option<&str>, addresses: &[(SharedString, SharedString)]) -> String {
    addresses
        .iter()
        .find(|(address, _)| Some(address.as_ref()) == picked)
        .or_else(|| addresses.first())
        .map(|(address, _)| address.to_string())
        .unwrap_or_default()
}

fn decode_standard_base64(text: &str) -> Option<Vec<u8>> {
    let (mut bits, mut bit_count, mut decoded) = (0u32, 0, Vec::with_capacity(text.len() * 3 / 4));
    for byte in text.bytes().take_while(|byte| *byte != b'=') {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        bits = ((bits << 6) | u32::from(value)) & 0xffff;
        bit_count += 6;
        if bit_count >= 8 {
            bit_count -= 8;
            decoded.push((bits >> bit_count) as u8);
        }
    }
    Some(decoded)
}

impl Remote {
    pub fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let _changes = ui::redraw(&model, cx);
        let mut this =
            Self { model, connection_status: None, preferred_address: None, qr_image: None, is_busy: false, error: None, is_in_dialog: false, should_autostart: false, _changes };
        this.send_remote_command("remoteStatus", Value::Null, window, cx);
        this
    }

    fn send_remote_command(&mut self, command: &str, input: Value, window: &mut Window, cx: &mut Context<Self>) {
        self.error = None;
        let (answer, model) = (self.model.read(cx).call(command, input, cx), self.model.clone());
        cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            if let Ok(Some(enabled)) = answer.as_ref().map(|status| status["enabled"].as_bool()) {
                let _ = model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.remote = enabled));
            }
            let _ = this.update_in(cx, |this, window, cx| this.apply_answer(answer, window, cx));
        })
        .detach();
    }

    fn apply_answer(&mut self, answer: Result<Value, String>, window: &mut Window, cx: &mut Context<Self>) {
        self.is_busy = false;
        let is_first_answer_of_autostart = std::mem::take(&mut self.should_autostart);
        match answer {
            Ok(status) if status.is_object() => {
                self.qr_image = status["qr"]
                    .as_str()
                    .and_then(|url| url.strip_prefix("data:image/svg+xml;base64,"))
                    .and_then(decode_standard_base64)
                    .map(|bytes| std::sync::Arc::new(Image::from_bytes(ImageFormat::Svg, bytes)));
                let is_enabled = status["enabled"] == true;
                let first_address = status["addresses"][0]["address"].as_str().map(str::to_owned);
                self.connection_status = Some(status);
                if let (true, false, Some(address)) = (is_first_answer_of_autostart, is_enabled, first_address) {
                    self.is_busy = true;
                    self.send_remote_command("remoteStart", json!({"address": address}), window, cx);
                }
            }
            Ok(_) => {}
            Err(error) => self.error = Some(error),
        }
        cx.notify();
    }

    fn connected_details(&self, body: Div, url: String, locale: &str, theme: &Theme) -> Div {
        let code = self.qr_image.clone().map(|qr| img(qr).size(px(QR_SIZE)).rounded(theme.radius_xl).flex_shrink_0());
        let link = connection_link(url, locale, theme);
        let warning = network_warning(locale, theme);
        if self.is_in_dialog {
            return body.children(code.map(|qr| qr.self_center())).child(link).child(warning);
        }
        let details = div()
            .flex_1()
            .min_w(theme.font_size * MIN_LINK_WIDTH_IN_EMS)
            .flex()
            .flex_col()
            .gap(px(12.))
            .when(code.is_some(), |column| column.child(scan_instruction(locale)))
            .child(link)
            .child(warning);
        body.child(div().w_full().flex().flex_wrap().items_center().gap(px(20.)).children(code).child(details))
    }

    fn connection_panel(&self, locale: &str, theme: &Theme) -> Div {
        let description = pick(
            locale,
            "Acompanhe o trabalho e envie pedidos pelo navegador do celular, na mesma rede local.",
            "Follow progress and send requests from your phone browser on the same local network.",
        );
        let panel = if self.is_in_dialog {
            let instruction = if self.qr_image.is_some() { scan_instruction(locale) } else { description };
            div()
                .w_full()
                .flex()
                .flex_col()
                .gap(px(16.))
                .items_start()
                .child(div().w_full().text_color(theme.muted).child(instruction))
        } else {
            ui::panel(theme).p(px(12.)).gap(px(12.)).items_start().child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(kit::icon("Smartphone", theme.icon.md, theme.muted))
                    .child(pick(locale, "No navegador do celular", "On your phone's browser"))
                    .child(ui::info_hint("remote-about", description, theme)),
            )
        };
        panel.children(self.error.as_ref().map(|error| ui::note(error.clone(), theme).text_color(theme.error)))
    }

    fn network_picker(&self, status: &Value, locale: &str, cx: &mut Context<Self>) -> AnyElement {
        let addresses = network_options(status);
        if addresses.is_empty() {
            return div().text_color(Theme::global(cx).muted).child(pick(
                locale,
                "Nenhuma rede local disponível. Conecte o computador ao Wi-Fi ou à rede cabeada.",
                "No local network available. Connect the computer to Wi-Fi or Ethernet.",
            )).into_any_element();
        }
        let on_pick = ui::pick_handler(|view: &mut Self, selected_address: SharedString, _, cx| {
            view.preferred_address = Some(selected_address.to_string());
            cx.notify();
        });
        let address = selected_address(self.preferred_address.as_deref(), &addresses);
        ui::select(
            SelectOptions { id: "remote-address", options: addresses, selected_key: &address, is_disabled: self.is_busy },
            on_pick,
            cx,
        )
        .into_any_element()
    }

    fn is_loading(&self) -> bool {
        self.error.is_none() && self.connection_status.as_ref().is_none_or(|status| {
            self.is_in_dialog && self.is_busy && status["enabled"] != true
        })
    }

    fn connection_actions(&self, locale: &str, cx: &mut Context<Self>) -> Option<Div> {
        if self.is_loading() {
            return None;
        }
        let theme = Theme::global(cx).clone();
        let status = self.connection_status.as_ref().unwrap_or(&Value::Null);
        let row = div().w_full().flex().flex_wrap().items_center().justify_end().gap(px(8.))
            .border_t_1().border_color(theme.line).pt(px(12.));
        if status["enabled"] == true {
            return Some(row.child(connection_badge(locale, &theme)).child(div().flex_1())
                .child(self.connection_toggle(ConnectionAction::Stop, locale, cx)));
        }
        let address = selected_address(self.preferred_address.as_deref(), &network_options(status));
        let refresh = pick(locale, "Atualizar", "Refresh");
        let reload = cx.listener(|view, _, window, cx| view.send_remote_command("remoteStatus", Value::Null, window, cx));
        if address.is_empty() {
            return Some(row.child(Button::new("remote-refresh").label(refresh).h(theme.control.sm).on_click(reload)));
        }
        Some(
            row.child(ui::icon_action(
                "remote-refresh",
                IconButtonLabel { name: "RefreshCw", label: refresh, is_disabled: self.is_busy, theme: &theme },
                reload,
            ))
            .child(self.connection_toggle(ConnectionAction::Start(address), locale, cx)),
        )
    }

    fn connection_toggle(&self, action: ConnectionAction, locale: &str, cx: &mut Context<Self>) -> Button {
        let theme = Theme::global(cx);
        let toggle = Button::new("remote-toggle").h(theme.control.sm).disabled(self.is_busy);
        let toggle = match action {
            ConnectionAction::Start(_) => toggle.primary().label(pick(locale, "Ativar conexão", "Enable connection")),
            ConnectionAction::Stop => toggle.danger()
                .when(!self.is_busy, |button| button.text_color(theme.error.blend(theme.fg.opacity(DANGER_TEXT_FOREGROUND_MIX))))
                .label(pick(locale, "Encerrar conexão", "Close connection")),
        };
        toggle.on_click(cx.listener(move |view, _, window, cx| {
            if view.is_busy {
                return;
            }
            view.is_busy = true;
            match &action {
                ConnectionAction::Start(address) => view.send_remote_command("remoteStart", json!({"address": address}), window, cx),
                ConnectionAction::Stop => view.send_remote_command("remoteStop", Value::Null, window, cx),
            }
            cx.notify();
        }))
    }
}

fn network_options(status: &Value) -> Vec<(SharedString, SharedString)> {
    status["addresses"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|network| {
            let address = network["address"].as_str().unwrap_or_default();
            let network_name = network["name"].as_str().unwrap_or_default();
            (address.to_owned().into(), format!("{network_name} · {address}").into())
        })
        .collect()
}

impl Render for Remote {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale();
        let panel = self.connection_panel(locale, &theme)
            .when(self.is_in_dialog && window.viewport_size().height < COMPACT_WINDOW_HEIGHT, |panel| panel.gap(px(8.)));
        if self.is_loading() {
            let placeholder = if self.is_in_dialog {
                ui::skeleton(QR_SIZE, &theme).w(px(QR_SIZE)).rounded(theme.radius_xl).self_center()
            } else {
                ui::skeleton(PANEL_PLACEHOLDER_HEIGHT, &theme)
            };
            return panel.child(placeholder);
        }
        panel.when_some(self.connection_status.as_ref(), |panel, status| {
            if status["enabled"] == true {
                let url = status["url"].as_str().unwrap_or_default().to_owned();
                self.connected_details(panel, url, locale, &theme)
            } else {
                panel.child(self.network_picker(status, locale, cx))
            }
        }).when(!self.is_in_dialog, |panel| panel.children(self.connection_actions(locale, cx)))
    }
}

#[cfg(test)]
mod tests {
    use super::{decode_standard_base64, selected_address, visible_address};

    #[test]
    fn display_omits_the_pairing_token_and_keeps_the_address() {
        let address = "http://192.168.100.200:54321/remote.html";
        assert_eq!(visible_address(&format!("{address}#token=private")), address);
        assert_eq!(visible_address(address), address);
    }

    #[test]
    fn network_picker_falls_back_to_first_address_when_selection_disappears() {
        let addresses = [("10.0.0.2".into(), "wifi".into()), ("10.0.0.3".into(), "lan".into())];
        assert_eq!(selected_address(Some("10.0.0.3"), &addresses), "10.0.0.3");
        assert_eq!(selected_address(Some("192.168.1.9"), &addresses), "10.0.0.2");
        assert_eq!(selected_address(None, &[]), "");
    }

    #[test]
    fn decodes_the_qr_data_url_payload() {
        assert_eq!(decode_standard_base64("PHN2Zy8+").unwrap(), b"<svg/>");
        assert_eq!(decode_standard_base64("aGk=").unwrap(), b"hi");
        assert_eq!(decode_standard_base64("a b"), None);
    }
}
