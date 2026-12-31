mod agents;
use agents::installation_summary;
pub(super) use agents::show_terminal;
mod indexing;

use crate::design::{ViewStyle, WindowScope};
use crate::screens::extensions::ui::{ButtonStyle, IconButtonLabel};
use crate::screens::settings::open_settings;
use gpui_kit::component::switch::Switch;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::design::theme::Theme;

use super::catalog::{self, Extension, Kind, State, abbreviate_home_dir};
use super::managed_tool_state::{Index, Request};
use super::ui::{self, Tone, Variant, labeled_value};
use super::{ExtensionsScreen, ManagedToolKind, run_host_command};

fn setting_row(label: &'static str, text: Option<SharedString>, control: impl IntoElement, theme: &Theme) -> Div {
    div()
        .flex()
        .items_center()
        .gap(px(16.))
        .min_h(theme.control.lg)
        .px(px(12.))
        .py(px(8.))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .child(label)
                .children(text.map(|text| ui::line(text, theme.subtle, theme))),
        )
        .child(div().flex().flex_shrink_0().items_center().gap(px(8.)).child(control))
}

fn boxed(theme: &Theme) -> Div {
    div().flex().flex_col().rounded(theme.radius).border_1().border_color(theme.line_subtle)
}

fn state_name(state: &str, locale: &str) -> &'static str {
    match state {
        "absent" => pick(locale, "Não instalado", "Not installed"),
        "installing" => pick(locale, "Instalando…", "Installing…"),
        "ready" => pick(locale, "Pronto", "Ready"),
        "unsupported" => pick(locale, "Sem suporte", "Not supported"),
        _ => pick(locale, "Erro", "Error"),
    }
}

fn state_tone(state: &str) -> Tone {
    match state {
        "installing" | "indexing" => Tone::Info,
        "ready" => Tone::Success,
        "unsupported" | "error" => Tone::Warning,
        _ => Tone::Neutral,
    }
}

fn error_text(which: ManagedToolKind, code: &str, locale: &str) -> &'static str {
    let graph = which == ManagedToolKind::Graph;
    match code {
        "unsupported" if graph => pick(
            locale,
            "A instalação automática do CodeGraph não está disponível neste sistema.",
            "Automatic CodeGraph installation is not available on this system.",
        ),
        "unsupported" if which == ManagedToolKind::Rtk => pick(
            locale,
            "A instalação automática do RTK não está disponível neste sistema.",
            "Automatic RTK installation is not available on this system.",
        ),
        "unsupported" => pick(
            locale,
            "Não há binário oficial para este sistema. No Windows, instale o Lightpanda dentro do WSL.",
            "There is no official binary for this system. On Windows, install Lightpanda inside WSL.",
        ),
        "network" => pick(locale, "Não foi possível concluir o download. Tente de novo.", "The download could not be completed. Try again."),
        "release" => pick(
            locale,
            "Não foi possível validar a versão publicada para este sistema.",
            "The published release could not be validated for this system.",
        ),
        "no-digest" => pick(
            locale,
            "A versão publicada não informa o SHA-256. Nada foi instalado.",
            "The published release has no SHA-256. Nothing was installed.",
        ),
        "checksum" => pick(
            locale,
            "O SHA-256 do arquivo baixado não confere. Nada foi instalado.",
            "The downloaded file does not match its SHA-256. Nothing was installed.",
        ),
        "archive" => pick(
            locale,
            "Não foi possível extrair o arquivo baixado. Tente de novo.",
            "The downloaded archive could not be extracted. Try again.",
        ),
        "version" if graph => pick(
            locale,
            "O executável do CodeGraph não funcionou neste sistema.",
            "The CodeGraph executable did not run on this system.",
        ),
        "version" if which == ManagedToolKind::Rtk => pick(
            locale,
            "O executável do RTK não funcionou neste sistema.",
            "The RTK executable did not run on this system.",
        ),
        "version" => pick(
            locale,
            "O binário baixado não executou neste sistema (Linux precisa de glibc).",
            "The downloaded binary did not run on this system (Linux needs glibc).",
        ),
        "cancelled" if graph => pick(locale, "Operação cancelada.", "Operation cancelled."),
        "cancelled" => pick(locale, "Instalação cancelada.", "Installation cancelled."),
        "disk" if graph => pick(
            locale,
            "Não foi possível gravar os arquivos. Verifique o espaço e as permissões.",
            "The files could not be written. Check disk space and permissions.",
        ),
        "disk" => pick(locale, "Não foi possível gravar o arquivo.", "The file could not be written."),
        "root" => pick(
            locale,
            "Esta pasta ou seu índice não pode ser usado. Confira os detalhes ou selecione outra pasta do projeto.",
            "This folder or its index cannot be used. Check the details or select another project folder.",
        ),
        "not-installed" => pick(locale, "Instale o CodeGraph antes de indexar esta pasta.", "Install CodeGraph before indexing this folder."),
        _ => pick(locale, "Não foi possível indexar esta pasta. Tente de novo.", "This folder could not be indexed. Try again."),
    }
}

struct AgentLogin<'a> {
    engine: &'a str,
    name: &'a str,
    can_sign_in: bool,
}

struct IndexAction<'a> {
    state: &'a str,
    project: Option<&'a Value>,
    rebuild: bool,
}

struct SessionAvailability<'a> {
    which: ManagedToolKind,
    status: &'a Value,
    busy: bool,
}

impl ExtensionsScreen {
    pub(super) fn plugin(&self, engine: &str) -> Option<Value> {
        self.shown.plugins.as_array()?.iter().find(|plugin| plugin["id"] == engine).cloned()
    }

    pub(super) fn settings(&mut self, extension: &Extension, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let theme = &theme;
        match (extension.kind, extension.id.as_str()) {
            (Kind::Agent, _) => {
                let engine = extension.engine.clone().unwrap_or_default();
                match self.plugin(&engine) {
                    Some(plugin) => self.agent_settings(&engine, &plugin, theme, cx),
                    None => div(),
                }
            }
            (_, "tool:lightpanda") => self.lightpanda(theme, cx),
            (_, "tool:codegraph") => self.codegraph(theme, cx),
            (_, "tool:rtk") => self.rtk(theme, cx),
            (Kind::Mcp, _) => self.mcp_settings(extension, theme, cx),
            (Kind::Theme | Kind::Icons, _) => {
                let locale = &self.shown.locale;
                let model = self.model.clone();
                div()
                    .flex()
                    .flex_col()
                    .gap(px(12.))
                    .child(div().text_color(theme.muted).child(catalog::state_label(extension, locale)))
                    .child(div().flex().child(ui::button(
                        "appearance",
                        pick(locale, "Abrir Aparência", "Open Appearance"),
                        ButtonStyle { variant: Variant::Secondary, is_small: true, is_disabled: false, theme },
                        move |_, _, cx| open_settings(&model, "appearance", cx),
                    )))
            }
            _ => self.feature_settings(extension, theme, window, cx),
        }
    }

    fn feature_settings(&mut self, extension: &Extension, theme: &Theme, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let locale = self.shown.locale.clone();
        let note = |text| div().text_color(theme.muted).child(text);
        if extension.state != State::Enabled {
            return note(pick(&locale, "Instale para configurar.", "Install it to configure."));
        }
        let id = extension.feature_id().to_owned();
        if !extension.contributes.iter().any(|part| part == "settings") {
            return note(pick(&locale, "Sem configurações.", "No settings."));
        }
        if self.feature.as_ref().is_none_or(|(mounted_feature_id, _)| *mounted_feature_id != id) {
            let view = crate::screens::settings::plugins::build_extension(&id, self.model.clone(), window, cx);
            self.feature = view.map(|view| (id, view));
        }
        div().children(self.feature.as_ref().map(|(_, view)| view.clone()))
    }

    fn failure(&self, which: ManagedToolKind, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        let locale = &self.shown.locale;
        let tool = self.tool(which);
        if tool.failure.is_empty() {
            return None;
        }
        let retry = tool.status.is_none() || tool.state() == "ready";
        let busy = tool.pending.is_some() || tool.index_pending.is_some();
        Some(
            div()
                .flex()
                .items_center()
                .gap(px(12.))
                .child(div().flex_1().min_w_0().text_color(theme.error).child(tool.failure.clone()))
                .when(retry, |this| {
                    this.child(ui::button(
                        "retry",
                        pick(locale, "Tentar de novo", "Try again"),
                        ButtonStyle { variant: Variant::Secondary, is_small: false, is_disabled: busy, theme },
                        cx.listener(move |this, _, _, cx| this.refresh_tool(which, false, cx)),
                    ))
                }),
        )
    }

    fn installation(&self, which: ManagedToolKind, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        let locale = self.shown.locale.clone();
        let graph = which == ManagedToolKind::Graph;
        let tool = self.tool(which);
        let status = tool.status.clone()?;
        let state = tool.state().to_owned();
        let busy = tool.pending.is_some() || tool.index_pending.is_some();
        let text = installation_summary(&status, &state, which, &locale);
        let name = match which {
            ManagedToolKind::Browser => "Lightpanda",
            ManagedToolKind::Graph => "CodeGraph",
            ManagedToolKind::Rtk => "RTK",
        };
        let control = div()
            .flex()
            .items_center()
            .gap(px(8.))
            .child(ui::badge(state_name(&state, &locale), state_tone(&state), theme))
            .when(state == "ready" && (graph || tool.failure.is_empty()), |this| {
                this.child(ui::icon_button(
                    "tool-refresh",
                    IconButtonLabel {
                        name: "RefreshCw",
                        label: format!("{} {name}", pick(&locale, "Verificar", "Check")),
                        is_disabled: busy,
                        theme,
                    },
                    cx.listener(move |this, _, _, cx| this.refresh_tool(which, false, cx)),
                ))
            });
        let mut rows = boxed(theme).child(setting_row(pick(&locale, "Instalação", "Installation"), Some(text.into()), control, theme));
        if state == "ready" {
            let toggle_row = self.use_in_sessions_row(SessionAvailability { which, status: &status, busy }, theme, cx);
            rows = rows.child(div().border_t_1().border_color(theme.line_subtle).child(toggle_row));
        }
        Some(rows)
    }

    fn use_in_sessions_row(
        &self,
        SessionAvailability { which, status, busy }: SessionAvailability<'_>,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let locale = self.shown.locale.clone();
        let hint = match which {
            ManagedToolKind::Graph => pick(
                &locale,
                "Vale para novas sessões em pastas indexadas. Um servidor CodeGraph já configurado tem precedência.",
                "Applies to new sessions in indexed folders. A CodeGraph server you already set up takes precedence.",
            ),
            ManagedToolKind::Browser => pick(
                &locale,
                "Vale para as próximas sessões. Um servidor lightpanda que você já configurou tem precedência.",
                "Applies to new sessions. A lightpanda server you already set up takes precedence.",
            ),
            ManagedToolKind::Rtk => pick(
                &locale,
                "Vale para novas sessões. Configurar os hooks do agente requer o RTK no PATH do usuário.",
                "Applies to new sessions. Configuring agent hooks requires RTK on your PATH.",
            ),
        };
        let toggle = Switch::new("tool-use")
            .accessibility_label(pick(&locale, "Usar nas sessões", "Use in sessions"))
            .checked(status["enabled"] == true)
            .on_change(cx.listener(move |this, on: &bool, _, cx| {
                if !busy {
                    this.run_tool_request(which, Request::Enable, *on, cx);
                }
            }));
        setting_row(
                pick(&locale, "Usar nas sessões", "Use in sessions"),
                None,
                div().flex().items_center().gap(px(8.)).child(ui::info_hint("tool-use-hint", hint, theme)).child(toggle),
                theme,
        )
    }

    fn rtk(&mut self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let which = ManagedToolKind::Rtk;
        let locale = self.shown.locale.clone();
        let mut body = div().flex().flex_col().gap(px(12.)).children(self.failure(which, theme, cx));
        match self.installation(which, theme, cx) {
            Some(rows) => body = body.child(rows),
            None if self.rtk.failure.is_empty() => return body.child(ui::skeleton(None, 64.)),
            None => return body,
        }
        let mut status = self.rtk.status.clone().unwrap_or_default();
        if self.rtk.state() == "ready" {
            if let Some(code) = status.pointer("/error/code").and_then(Value::as_str) {
                body = body.child(ui::line(error_text(which, code, &locale), theme.error, theme));
            }
            if let Some(engines) = self.shown.rtk.get("engines") {
                status["engines"] = engines.clone();
            }
            body = body.child(self.rtk_savings_and_engines(&status, &locale, theme));
        }
        body.children(status.pointer("/error/detail").and_then(Value::as_str).map(|detail| {
            ui::line(detail.to_owned(), theme.subtle, theme).font_family(theme.mono.clone())
        }))
    }

    fn rtk_savings_and_engines(&self, status: &Value, locale: &str, theme: &Theme) -> Div {
        let plugins = self.shown.plugins.as_array().into_iter().flatten();
        let rows = plugins.enumerate().map(|(position, plugin)| {
            rtk_engine_row(EnginePlugin { position, plugin, rtk: status }, &self.model, locale, theme)
        });
        let savings = status.pointer("/savings/tokens").and_then(Value::as_f64).map(|tokens| {
            let percent = status.pointer("/savings/percent").and_then(Value::as_f64).unwrap_or(0.);
            let tail = pick(locale, "neste computador", "on this computer");
            format!("{} tokens ({percent}%) {tail}", catalog::compact_with_regular_spaces(tokens, locale))
        });
        div().flex().flex_col().gap(px(12.))
            .child(div().flex().flex_col().children(rows))
            .children(savings.map(|savings| labeled_value(pick(locale, "Economia", "Savings"), savings, theme)))
    }
}

struct EnginePlugin<'a> {
    position: usize,
    plugin: &'a Value,
    rtk: &'a Value,
}

fn rtk_engine_row(
    EnginePlugin { position, plugin, rtk }: EnginePlugin<'_>,
    model: &Entity<crate::host::model::Model>,
    locale: &str,
    theme: &Theme,
) -> Div {
    let enabled = rtk["enabled"] == true;
    let id = plugin["id"].as_str().unwrap_or_default().to_owned();
    let name = plugin["name"].as_str().unwrap_or(&id).to_owned();
    let configured = rtk.pointer(&format!("/engines/{id}/configured")) == Some(&Value::Bool(true));
    let (model, engine) = (model.clone(), id.clone());
    div()
        .flex()
        .items_center()
        .gap(px(8.))
        .min_h(theme.control.sm)
        .child(ui::engine_mark(&id, f32::from(theme.icon.sm), theme))
        .child(div().w(px(96.)).flex_shrink_0().truncate().child(name))
        .child(div().size(px(6.)).flex_shrink_0().rounded_full().bg(if configured || enabled {
            theme.success
        } else {
            theme.subtle
        }))
        .child(div().flex_1().min_w_0().child(ui::line(catalog::rtk_agent_status_text(rtk, &id, locale), theme.muted, theme)))
        .when(!configured && id != "opencode" && !id.starts_with("acp:") && rtk["source"] != "managed", |this| {
            this.child(ui::button(
                ("rtk-configure", position),
                pick(locale, "Configurar", "Configure"),
                ButtonStyle { variant: Variant::Secondary, is_small: true, is_disabled: false, theme },
                move |_, window, cx| {
                    let done = run_host_command(&model, "rtkConfigure", json!({ "engine": engine }), WindowScope { window, cx });
                    let model = model.clone();
                    cx.spawn(async move |cx| {
                        if let Some(terminal) = done.await.filter(Value::is_object) {
                            cx.update(|cx| show_terminal(&model, terminal["id"].as_str(), cx));
                        }
                    })
                    .detach();
                },
            ))
        })
}
