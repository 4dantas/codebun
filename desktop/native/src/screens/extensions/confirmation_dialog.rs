use crate::design::WindowScope;
use crate::screens::extensions::ui::ButtonStyle;
use gpui_kit::component::WindowExt as _;
use gpui_kit::component::switch::Switch;
use gpui_kit::*;

use crate::design::i18n::pick;
use crate::design::theme::Theme;

use super::catalog::{self, Extension, Kind, Verb};
use super::ui::{self, Variant};
use super::{ExtensionsScreen, dialog, footer};

impl ExtensionsScreen {
    pub(super) fn request(&mut self, item: &Extension, verb: Verb, window: &mut Window, cx: &mut Context<Self>) {
        if !catalog::needs_confirmation(item.kind, verb) {
            return self.run_verb(item, verb, false, WindowScope { window, cx });
        }
        let locale = self.shown.locale.clone();
        let command = match &item.language {
            Some(server) => server.install_command.clone(),
            None => item.engine.as_ref().and_then(|engine| {
                let plugin = self.shown.plugins.as_array()?.iter().find(|plugin| plugin["id"] == engine.as_str())?;
                plugin["install"].as_str().map(str::to_owned)
            }),
        };
        let name = &item.name;
        let title: SharedString = match verb {
            Verb::Disable => pick(&locale, "Desconectar", "Disconnect").into(),
            Verb::Install => format!("{} {name}?", pick(&locale, "Instalar", "Install")).into(),
            _ => format!("{} {name}?", catalog::verb_label(item.kind, verb, &locale)).into(),
        };
        let confirm = ConfirmationDialog { screen: cx.weak_entity(), item: item.clone(), verb, locale: locale, command, purge: false };
        dialog(title, 420., cx.new(|_| confirm).into(), WindowScope { window, cx });
    }
}

struct ConfirmationDialog {
    screen: WeakEntity<ExtensionsScreen>,
    item: Extension,
    verb: Verb,
    locale: String,
    command: Option<String>,
    purge: bool,
}

impl ConfirmationDialog {
    fn confirmation_body(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let name = &self.item.name;
        match self.verb {
            Verb::Install => self.installation_notice(theme),
            Verb::Disable => div().text_color(theme.muted).child(match self.locale.as_str() {
                "pt" => format!("Desconectar {name}? A CLI e a conta serão mantidas."),
                "es" => format!("¿Desconectar {name}? Se conservarán la CLI y la cuenta."),
                "fr" => format!("Déconnecter {name} ? La CLI et le compte seront conservés."),
                "de" => format!("Verbindung zu {name} trennen? Die CLI und das Konto bleiben erhalten."),
                _ => format!("Disconnect {name}? The CLI and account will be kept."),
            }),
            Verb::Uninstall if self.item.kind == Kind::Mcp => div().text_color(theme.muted).child(pick(
                &self.locale,
                "Remove a configuração, os segredos guardados e a conexão OAuth deste servidor.",
                "Removes this server's configuration, stored secrets, and OAuth connection.",
            )),
            _ => self.purge_option(theme, cx),
        }
    }

    fn installation_notice(&self, theme: &Theme) -> Div {
        let locale = &self.locale;
        match &self.command {
            Some(command) => div()
                .flex()
                .flex_col()
                .gap(px(8.))
                .child(div().text_color(theme.muted).child(match self.item.kind {
                    Kind::Language => pick(locale, "Vai rodar:", "Will run:"),
                    _ => pick(locale, "Vai rodar no terminal:", "Runs in the terminal:"),
                }))
                .child(
                    div()
                        .px(px(12.))
                        .py(px(8.))
                        .rounded(theme.radius_md)
                        .border_1()
                        .border_color(theme.line_subtle)
                        .bg(theme.raised)
                        .font_family(theme.mono.clone())
                        .text_size(theme.text_code.size)
                        .child(command.clone()),
                ),
            None => div().text_color(theme.muted).child(pick(
                &locale,
                "Sem instalador por comando: abre o site do fornecedor.",
                "No command installer: opens the vendor's website.",
            )),
        }
    }

    fn purge_option(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = &self.locale;
        div()
        .flex()
        .items_start()
        .gap(px(12.))
        .child(
            div()
                .flex_1()
                .child(pick(locale, "Apagar ajustes", "Delete its settings"))
                .child(ui::line(
                    pick(locale, "Remove as preferências desta funcionalidade.", "Removes this feature's preferences."),
                    theme.subtle,
                    theme,
                )),
        )
        .child(Switch::new("extension-purge").checked(self.purge).on_change(cx.listener(
            |this, checked: &bool, _, cx| {
                this.purge = *checked;
                cx.notify();
            },
        )))
    }
}

impl Render for ConfirmationDialog {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.locale.clone();
        let body = self.confirmation_body(&theme, cx);
        let action = catalog::verb_label(self.item.kind, self.verb, &locale);
        let primary = if self.verb == Verb::Install { Variant::Primary } else { Variant::Danger };
        div().flex().flex_col().gap(px(12.)).child(body).child(
            footer()
                .child(ui::button(
                    "confirm-cancel",
                    pick(&locale, "Cancelar", "Cancel"),
                    ButtonStyle { variant: Variant::Secondary, is_small: false, is_disabled: false, theme: &theme },
                    |_, window, cx| window.close_dialog(cx),
                ))
                .child(ui::button(
                    "confirm-ok",
                    action,
                    ButtonStyle { variant: primary, is_small: false, is_disabled: false, theme: &theme },
                    cx.listener(|this, _, window, cx| {
                        window.close_dialog(cx);
                        let (item, verb, purge) = (this.item.clone(), this.verb, this.purge);
                        let _ =
                            this.screen.update(cx, |screen, cx| screen.run_verb(&item, verb, purge, WindowScope { window, cx }));
                    }),
                )),
        )
    }
}
