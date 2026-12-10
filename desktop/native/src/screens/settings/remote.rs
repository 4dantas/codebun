use gpui_kit::component::Disableable as _;
use gpui_kit::component::WindowExt as _;
use gpui_kit::component::button::ButtonVariants as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::ui;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::Model;
use crate::design::theme::Theme;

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
    let locale: &'static str = if model.read(cx).store.locale() == "pt" { "pt" } else { "en" };
    let model = model.clone();
    let view = cx.new(|cx| {
        let mut view = Remote::new(model, window, cx);
        (view.is_in_dialog, view.should_autostart) = (true, true);
        view
    });
    window.open_dialog(cx, move |dialog, _, _| {
        dialog.w(px(360.)).title(pick(locale, "Controlar pelo celular", "Control from your phone")).child(view.clone())
    });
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

    fn connected_details(&self, body: Div, url: String, locale_code: &str, theme: &Theme) -> Div {
        let url_without_token = url.split('#').next().unwrap_or_default().to_owned();
        body
            .child(ui::badge(pick(locale_code, "Conexão ativa", "Connection active"), theme.success, theme))
            .children(self.qr_image.clone().map(|qr| img(qr).size(px(232.)).rounded(theme.radius_md)))
            .when(self.is_in_dialog, |body| body.child(div().font_weight(FontWeight::MEDIUM).child(pick(locale_code,
                "Aponte a câmera do celular para o código", "Point your phone's camera at the code"))))
            .child(div().max_w(px(560.)).when(self.is_in_dialog, |warning| warning.text_center().text_size(theme.text_sm.size)).text_color(theme.muted).child(pick(locale_code,
                "Só em rede privada (HTTP): quem tem o link acessa suas sessões e envia pedidos.",
                "Private networks only (HTTP): anyone with the link can read your sessions and send requests.")))
            .child(div().flex().items_center().gap(px(8.))
                .child(ui::mono(url_without_token, theme))
                .child(ui::icon_action(
                    "remote-copy", "Copy", pick(locale_code, "Copiar link", "Copy link"), false, theme,
                    move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(url.clone())),
                )))
    }

    fn connection_panel(&self, locale: &str, theme: &Theme) -> Div {
        let description = pick(
            locale,
            "Acompanhe o trabalho e envie pedidos pelo navegador do celular, na mesma rede local.",
            "Follow progress and send requests from your phone browser on the same local network.",
        );
        let panel = if self.is_in_dialog {
            div()
                .flex()
                .flex_col()
                .gap(px(12.))
                .items_center()
                .child(div().text_center().text_color(theme.muted).child(description))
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
        panel.children(self.error.as_ref().map(|error| div().text_color(theme.error).child(error.clone())))
    }

    fn network_picker(
        &self,
        addresses: &[(SharedString, SharedString)],
        address: &str,
        locale: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if addresses.is_empty() {
            return div().text_color(theme.muted).child(pick(
                locale,
                "Nenhuma rede local disponível. Conecte o computador ao Wi-Fi ou à rede cabeada.",
                "No local network available. Connect the computer to Wi-Fi or Ethernet.",
            )).into_any_element();
        }
        let on_pick = ui::pick_handler(|view: &mut Self, selected_address: SharedString, _, cx| {
            view.preferred_address = Some(selected_address.to_string());
            cx.notify();
        });
        ui::select("remote-address", addresses.to_vec(), address, false, on_pick, cx).into_any_element()
    }

    fn connection_actions(
        &self,
        is_enabled: bool,
        has_network: bool,
        address: String,
        locale: &str,
        cx: &mut Context<Self>,
    ) -> Div {
        let theme = Theme::global(cx).clone();
        let label = if is_enabled {
            pick(locale, "Encerrar conexão", "Close connection")
        } else {
            pick(locale, "Ativar conexão", "Enable connection")
        };
        let toggle = ui::button("remote-toggle", label)
            .disabled(self.is_busy || (!is_enabled && !has_network))
            .on_click(cx.listener(move |view, _, window, cx| {
                if view.is_busy {
                    return;
                }
                view.is_busy = true;
                if is_enabled {
                    view.send_remote_command("remoteStop", Value::Null, window, cx);
                } else {
                    view.send_remote_command("remoteStart", json!({"address": address}), window, cx);
                }
                cx.notify();
            }));
        div().flex().gap(px(8.)).child(if is_enabled { toggle.danger() } else { toggle.primary() }).when(!is_enabled, |actions| {
            actions.child(
                ui::icon_action(
                    "remote-refresh", "RefreshCw", pick(locale, "Atualizar", "Refresh"), false, &theme,
                    cx.listener(|view, _, window, cx| view.send_remote_command("remoteStatus", Value::Null, window, cx)),
                ),
            )
        })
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
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale().to_owned();
        let panel = self.connection_panel(&locale, &theme);
        let is_enabled = self.connection_status.as_ref().is_some_and(|status| status["enabled"] == true);
        let is_starting = self.is_in_dialog && self.is_busy && !is_enabled && self.error.is_none();
        let Some(status) = self.connection_status.as_ref().filter(|_| !is_starting) else {
            let placeholder_height = if self.is_in_dialog { 232. } else { 64. };
            return panel.child(
                ui::skeleton(placeholder_height, &theme).when(self.is_in_dialog, |placeholder| placeholder.w(px(232.))),
            );
        };
        let addresses = network_options(status);
        let address = selected_address(self.preferred_address.as_deref(), &addresses);
        let panel = if is_enabled {
            let url = status["url"].as_str().unwrap_or_default().to_owned();
            self.connected_details(panel, url, &locale, &theme)
        } else {
            panel.child(self.network_picker(&addresses, &address, &locale, &theme, cx))
        };
        panel.child(self.connection_actions(is_enabled, !addresses.is_empty(), address, &locale, cx))
    }
}

#[cfg(test)]
mod tests {
    use super::{decode_standard_base64, selected_address};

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
