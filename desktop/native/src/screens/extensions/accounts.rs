mod form;

use crate::screens::extensions::ui::{ButtonStyle, IconButtonLabel, IconButtonStyle};
use gpui_kit::component::WindowExt as _;
use gpui_kit::component::button::{Button, ButtonVariant, ButtonVariants as _};
use gpui_kit::component::dialog::DialogButtonProps;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::{art, i18n::pick, kit, theme::Theme};

use super::ExtensionsScreen;
use super::catalog::Verb;
use super::hub_components::text;
use super::ui::{self, Tone, Variant};

const ACCOUNT_ROW_PADDING: Pixels = px(18.);
const STATUS_DOT_SIZE: Pixels = px(7.);

impl ExtensionsScreen {
    pub(super) fn account_settings(
        &self,
        provider: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let locale = self.shown.locale.as_str();
        let add = self.render_add_account(provider, theme, cx);
        let header = div()
            .flex()
            .items_center()
            .justify_between()
            .child(
                div()
                    .text_size(theme.text_md.size)
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(pick(locale, "Contas", "Accounts")),
            )
            .child(add);
        let rows = div()
            .flex()
            .flex_col()
            .overflow_hidden()
            .bg(theme.surface)
            .border_1()
            .rounded(theme.radius)
            .border_color(theme.line)
            .children(
                self.shown
                    .plugins
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|plugin| belongs_to_provider(plugin, provider))
                    .enumerate()
                    .map(|(position, plugin)| {
                        self.account_row(plugin, provider, theme, cx)
                            .when(position > 0, |row| {
                                row.border_t_1().border_color(theme.line)
                            })
                    }),
            );
        div().flex().flex_col().gap(px(14.))
            .child(header)
            .child(rows)
            .child(render_account_hint(pick(locale,
                "A conta original pode ficar sem tag. Cada conta adicional precisa de uma tag exclusiva.",
                "The original account can remain untagged. Each additional account needs a unique tag.",
            ), theme))
            .child(self.render_account_availability(locale, theme))
    }

    fn render_add_account(&self, provider: &str, theme: &Theme, cx: &mut Context<Self>) -> Button {
        let label = pick(&self.shown.locale, "Adicionar conta", "Add account");
        let button = |on_click: Box<dyn Fn(&ClickEvent, &mut Window, &mut App)>| {
            ui::button_icon(
                "add-account",
                IconButtonStyle { glyph: "Plus", label, variant: Variant::Primary, is_disabled: self.agent_busy, theme },
                on_click,
            )
            .h(theme.control.md)
            .text_size(theme.text_sm.size)
        };
        if !is_cli_missing(&self.shown.plugins, provider) {
            return button(Box::new(self.tag_editor(provider, true)));
        }
        let provider = provider.to_owned();
        button(Box::new(cx.listener(move |screen, _, window, cx| {
            screen.install_agent(&provider, window, cx)
        })))
    }

    pub(super) fn install_agent(&mut self, engine: &str, window: &mut Window, cx: &mut Context<Self>) {
        let agent = self.list(cx).into_iter().find(|item| item.engine.as_deref() == Some(engine));
        if let Some(agent) = agent {
            self.request(&agent, Verb::Install, window, cx);
        }
    }

    fn render_remove_account(
        &self,
        engine: String,
        name: String,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Button {
        let label = pick(&self.shown.locale, "Remover conta…", "Remove account…");
        ui::button(
            SharedString::from(format!("remove-{engine}")),
            label,
            ButtonStyle { variant: Variant::Ghost,
            is_small: true,
            is_disabled: self.agent_busy,
            theme },
            cx.listener(move |screen, _, window, cx| {
                screen.confirm_account_removal(engine.clone(), name.clone(), window, cx)
            }),
        )
    }

    fn confirm_account_removal(
        &self,
        engine: String,
        name: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let locale = self.shown.locale.as_str();
        let title = pick(locale, "Remover esta conta?", "Remove this account?");
        let cancel = pick(locale, "Cancelar", "Cancel");
        let remove = pick(locale, "Remover", "Remove");
        let description = pick(
            locale,
            "A conta {name} sai do CodeBun e o login salvo é apagado. As sessões dela passam para a conta original.",
            "The {name} account leaves CodeBun and its saved sign-in is deleted. Its sessions move to the original account.",
        )
        .replace("{name}", &name);
        let screen = cx.weak_entity();
        window.open_alert_dialog(cx, move |dialog, _, _| {
            let (screen, engine) = (screen.clone(), engine.clone());
            let buttons = DialogButtonProps::default()
                .show_cancel(true)
                .cancel_text(cancel)
                .ok_text(remove)
                .ok_variant(ButtonVariant::Danger)
                .on_ok(move |_, _, cx| {
                    let _ = screen.update(cx, |screen, cx| {
                        screen.agent_act("removeAgentAccount", json!({"engine": engine}), cx)
                    });
                    true
                });
            dialog.width(px(380.)).title(title).description(description.clone()).button_props(buttons)
        });
    }

    fn account_row(
        &self,
        plugin: &Value,
        provider: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let engine = text(plugin, "id");
        let locale = self.shown.locale.as_str();
        let tag = text(plugin, "accountTag");
        let tooltip = if engine == provider && tag.is_empty() {
            pick(
                locale,
                "Adicionar tag à conta original",
                "Add a tag to the original account",
            )
        } else {
            pick(locale, "Editar tag", "Edit tag")
        };
        let edit = ui::icon_button(
            SharedString::from(format!("tag-{engine}")),
            IconButtonLabel { name: "Pencil", label: tooltip, is_disabled: self.agent_busy, theme },
            self.tag_editor(&engine, false),
        );
        div()
            .flex()
            .items_center()
            .gap(px(16.))
            .p(ACCOUNT_ROW_PADDING)
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(3.))
                    .child(render_account_title(
                        provider,
                        read_account_name(plugin),
                        &tag,
                        theme,
                    ))
                    .child(
                        ui::line(
                            format_account_description(&plugin["probe"]),
                            theme.muted,
                            theme,
                        )
                        .pl(theme.icon.md + ACCOUNT_TITLE_GAP)
                        .truncate(),
                    ),
            )
            .child(self.render_account_connection(plugin, provider, theme, cx))
            .child(edit)
            .when(engine != provider, |row| {
                let name = format!("{} · {tag}", read_account_name(plugin));
                row.child(self.render_remove_account(engine.clone(), name, theme, cx))
            })
    }

    fn render_account_connection(
        &self,
        plugin: &Value,
        provider: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let locale = self.shown.locale.as_str();
        let is_additional = plugin["id"] != provider;
        let is_disabled = !is_additional && plugin["connected"] == false;
        let connection = div().flex().items_center().gap(px(8.)).flex_shrink_0();
        if plugin["connected"] == true && plugin["probe"]["authenticated"] == true {
            return connection
                .child(div().size(STATUS_DOT_SIZE).rounded_full().bg(theme.success))
                .child(ui::line(
                    pick(locale, "Conectada", "Connected"),
                    theme.fg,
                    theme,
                ));
        }
        let (command, title) = if is_disabled {
            ("pluginConnect", pick(locale, "Conectar", "Connect"))
        } else {
            ("login", pick(locale, "Entrar", "Sign in"))
        };
        let engine = text(plugin, "id");
        let screen = cx.weak_entity();
        let busy = self.agent_busy || self.shown.logins.contains(&engine);
        let button = ui::button(
            SharedString::from(format!("connection-{engine}")),
            title,
            ButtonStyle {
                variant: Variant::Secondary,
                is_small: true,
                is_disabled: busy || (command == "login" && plugin["probe"]["available"] == false),
                theme,
            },
            move |_, _, cx| {
                let input = if command == "login" {
                    json!({"engine":engine})
                } else {
                    json!({"id":engine})
                };
                let _ = screen.update(cx, |screen, cx| screen.agent_act(command, input, cx));
            },
        );
        connection
            .when(is_additional, |row| {
                row.child(ui::line(
                    pick(locale, "Desconectada", "Disconnected"),
                    theme.muted,
                    theme,
                ))
            })
            .when(is_disabled, |row| {
                row.child(ui::line(
                    pick(locale, "Desativada", "Disabled"),
                    theme.muted,
                    theme,
                ))
            })
            .child(button)
    }

    fn render_account_availability(&self, locale: &str, theme: &Theme) -> Div {
        let model = self.model.clone();
        let label = pick(locale, "Configurar", "Configure");
        let configure = Button::new("configure-account-availability")
            .secondary()
            .h(theme.control.md)
            .border_1()
            .border_color(theme.line_strong)
            .accessibility_label(label)
            .child(label)
            .child(kit::icon("ChevronRight", theme.icon.xs, theme.muted))
            .on_click(move |_, _, cx| {
                crate::screens::orchestrator::show_space_availability(&model, cx)
            });
        div().flex().items_center().gap(px(16.)).mt(px(14.)).pt(px(20.))
            .border_t_1().border_color(theme.line)
            .child(kit::icon("Orchestrator", theme.icon.md, theme.muted))
            .child(div().flex_1().min_w_0().flex().flex_col().gap(px(4.))
                .child(div().font_weight(FontWeight::MEDIUM)
                    .child(pick(locale, "Disponibilidade por espaço", "Availability by space")))
                .child(ui::line(pick(locale,
                    "Escolha as contas que podem conversar e receber tarefas em cada espaço.",
                    "Choose which accounts can chat and receive tasks in each space.",
                ), theme.muted, theme)))
            .child(configure)
    }
}

const ACCOUNT_TITLE_GAP: Pixels = px(6.);

fn render_account_title(provider: &str, name: String, tag: &str, theme: &Theme) -> Div {
    div()
        .flex()
        .items_center()
        .gap(ACCOUNT_TITLE_GAP)
        .min_w_0()
        .child(art::engine_mark(provider, theme.icon.md.into(), theme))
        .child(div().font_weight(FontWeight::MEDIUM).truncate().child(name))
        .when(!tag.is_empty(), |row| {
            row.child(ui::badge(tag.to_owned(), Tone::Info, theme))
        })
}

fn render_account_hint(message: impl Into<SharedString>, theme: &Theme) -> Div {
    div()
        .flex()
        .items_start()
        .gap(px(8.))
        .child(kit::icon("Info", theme.icon.sm, theme.muted))
        .child(ui::line(message, theme.muted, theme).min_w_0())
}

fn belongs_to_provider(plugin: &Value, provider: &str) -> bool {
    plugin["id"] == provider || plugin["provider"] == provider
}

pub(super) fn is_cli_missing(plugins: &Value, provider: &str) -> bool {
    plugins
        .as_array()
        .into_iter()
        .flatten()
        .any(|plugin| plugin["id"] == provider && plugin["probe"]["available"] == false)
}

fn read_account_name(plugin: &Value) -> String {
    let name = plugin["name"].as_str().unwrap_or_default();
    plugin["accountTag"]
        .as_str()
        .and_then(|tag| name.strip_suffix(&format!(" · {tag}")))
        .unwrap_or(name)
        .to_owned()
}

fn format_account_description(probe: &Value) -> String {
    match (
        probe["identity"].as_str().filter(|email| !email.is_empty()),
        probe["plan"].as_str(),
    ) {
        (Some(email), Some(plan)) if !plan.is_empty() => format!("{email} · {plan}"),
        (Some(email), _) => email.to_owned(),
        _ => text(probe, "auth"),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{format_account_description, is_cli_missing};

    #[test]
    fn adding_an_account_installs_first_only_when_the_cli_is_known_to_be_missing() {
        let plugins = json!([
            {"id": "claude", "probe": {"available": true}},
            {"id": "codex", "probe": {"available": false}},
            {"id": "cursor"}
        ]);
        assert!(is_cli_missing(&plugins, "codex"));
        assert!(!is_cli_missing(&plugins, "claude") && !is_cli_missing(&plugins, "cursor"));
    }

    #[test]
    fn account_subtitles_use_identity_and_fall_back_to_the_existing_auth_label() {
        assert_eq!(
            format_account_description(&json!({"identity": "team@example.com", "plan": "Team"})),
            "team@example.com · Team"
        );
        assert_eq!(
            format_account_description(&json!({"identity": "team@example.com"})),
            "team@example.com"
        );
        assert_eq!(
            format_account_description(&json!({"plan": "Team", "auth": "Claude Code · Team"})),
            "Claude Code · Team"
        );
    }
}
