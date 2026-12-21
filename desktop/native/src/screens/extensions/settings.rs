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
                        Variant::Secondary,
                        true,
                        false,
                        theme,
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

    fn agent_settings(&self, engine: &str, plugin: &Value, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let probe = &plugin["probe"];
        if !probe.is_object() {
            return div().child(ui::skeleton(Some(256.), 12.));
        }
        let locale = &self.shown.locale;
        let name = plugin["name"].as_str().unwrap_or(engine);
        let binary = plugin["binary"].as_str().unwrap_or(engine);
        let is_available = probe["available"] == true;
        let is_signed_out = is_available && probe["authenticated"] == false;
        let is_authenticated = probe["authenticated"] == true;
        let supports_accounts = matches!(engine, "claude" | "codex");
        let login_request = self.pending_login_message(engine);
        let can_sign_in = !supports_accounts && is_available && !is_authenticated && (login_request.is_some() || is_signed_out);
        let refresh = ui::icon_button(
            "agent-refresh", "RefreshCw", pick(locale, "Atualizar", "Refresh"), self.agent_busy, theme,
            agent_button(engine, "pluginsRefresh", cx),
        );
        let mut body = div().flex().flex_col().gap(px(16.));
        if let Some(message) = login_request.filter(|_| !is_authenticated) {
            body = body.child(self.login_request_banner(engine, message, theme, cx));
        }
        if is_available {
            if let Some(login_row) = self.agent_login_row(engine, name, can_sign_in, theme, cx) {
                body = body.child(login_row);
            }
            let facts = agent_facts(probe, binary, !supports_accounts && !is_signed_out, locale, theme);
            body = body.child(div().flex().items_start().gap(px(12.)).child(facts).child(refresh));
        } else {
            let message = unavailable_agent_message(binary, name, plugin["connected"] == true, locale);
            body = body.child(agent_message_row(message, refresh, theme));
        }
        if let Some(error) = probe["error"].as_str().filter(|_| is_available && !is_signed_out) {
            body = body.child(ui::line(error.to_owned(), theme.error, theme));
        }
        if supports_accounts {
            body = body.child(self.account_settings(engine, theme, cx));
        }
        body.when(!self.agent_error.is_empty(), |body| {
            body.child(ui::line(self.agent_error.clone(), theme.error, theme))
        })
    }

    fn pending_login_message(&self, engine: &str) -> Option<String> {
        self.shown.login_requests.as_array()?
            .iter()
            .find(|request| request["engine"] == engine)
            .map(|request| request["message"].as_str().unwrap_or_default().to_owned())
    }

    fn agent_login_row(
        &self, engine: &str, name: &str, can_sign_in: bool, theme: &Theme, cx: &mut Context<Self>,
    ) -> Option<Div> {
        let locale = &self.shown.locale;
        if self.shown.logins.iter().any(|open_engine| open_engine == engine) {
            let model = self.model.clone();
            let open_terminal = ui::button(
                "show-terminal", pick(locale, "Abrir terminal", "Open terminal"), Variant::Secondary,
                false, false, theme, move |_, _, cx| show_terminal(&model, None, cx),
            );
            let message = pick(locale, "Login aberto no terminal.", "Sign-in open in the terminal.").to_owned();
            return Some(agent_message_row(message, open_terminal, theme));
        }
        if !can_sign_in {
            return None;
        }
        let message = match locale.as_str() {
            "pt" => format!("Entre em {name} pelo terminal."),
            "es" => format!("Inicia sesión en {name} desde la terminal."),
            "fr" => format!("Connectez-vous à {name} dans le terminal."),
            "de" => format!("Melde dich im Terminal bei {name} an."),
            _ => format!("Sign in to {name} in the terminal."),
        };
        let sign_in = ui::button(
            "sign-in", pick(locale, "Entrar", "Sign in"), Variant::Primary, false, self.agent_busy,
            theme, agent_button(engine, "login", cx),
        );
        Some(agent_message_row(message, sign_in, theme))
    }

    fn login_request_banner(&self, engine: &str, message: String, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.shown.locale.as_str();
        let busy = self.agent_busy;
    div()
        .flex()
        .items_start()
        .gap(px(12.))
        .px(px(12.))
        .py(px(8.))
        .rounded(theme.radius_md)
        .border_1()
        .border_color(theme.warning.opacity(0.25))
        .bg(theme.warning.opacity(0.1))
        .child(div().flex_1().min_w_0().text_color(theme.warning).child(message))
        .child(ui::icon_button(
            "login-dismiss",
            "X",
            pick(locale, "Dispensar", "Dismiss"),
            busy,
            theme,
            agent_button(engine, "loginDismiss", cx),
        ))
    }

    pub(super) fn agent_act(&mut self, command: &'static str, input: Value, cx: &mut Context<Self>) {
        if self.agent_busy {
            return;
        }
        self.agent_busy = true;
        self.agent_error.clear();
        let model = self.model.clone();
        let answer = model.read(cx).call(command, input, cx);
        cx.spawn(async move |this, cx| {
            let answer = answer.await;
            let _ = this.update(cx, |this, cx| {
                this.agent_busy = false;
                match answer {
                    Ok(terminal) if command == "login" => show_terminal(&model, terminal["id"].as_str(), cx),
                    Ok(_) => {}
                    Err(error) => this.agent_error = error,
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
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
                        Variant::Secondary,
                        false,
                        busy,
                        theme,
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
                    "RefreshCw",
                    format!("{} {name}", pick(&locale, "Verificar", "Check")),
                    busy,
                    theme,
                    cx.listener(move |this, _, _, cx| this.refresh_tool(which, false, cx)),
                ))
            });
        let mut rows = boxed(theme).child(setting_row(pick(&locale, "Instalação", "Installation"), Some(text.into()), control, theme));
        if state == "ready" {
            let toggle_row = self.use_in_sessions_row(which, &status, busy, theme, cx);
            rows = rows.child(div().border_t_1().border_color(theme.line_subtle).child(toggle_row));
        }
        Some(rows)
    }

    fn use_in_sessions_row(&self, which: ManagedToolKind, status: &Value, busy: bool, theme: &Theme, cx: &mut Context<Self>) -> Div {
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

    fn lightpanda(&mut self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.shown.locale.clone();
        let mut body = div().flex().flex_col().gap(px(12.)).children(self.failure(ManagedToolKind::Browser, theme, cx));
        match self.installation(ManagedToolKind::Browser, theme, cx) {
            Some(rows) => body = body.child(rows),
            None if self.browser.failure.is_empty() => body = body.child(ui::skeleton(None, 64.)),
            None => {}
        }
        let status = self.browser.status.clone().unwrap_or_default();
        if self.browser.state() == "ready" {
            body = body.child(div().flex().items_center().gap(px(6.))
                .child(ui::line(pick(&locale, "Telemetria desligada", "Telemetry off"), theme.subtle, theme))
                .child(ui::info_hint("lightpanda-telemetry", pick(
                    &locale,
                    "A telemetria do Lightpanda fica desligada nas sessões do CodeBun.",
                    "Lightpanda telemetry stays off in CodeBun sessions.",
                ), theme)));
            if let Some(code) = status.pointer("/error/code").and_then(Value::as_str) {
                body = body.child(ui::line(error_text(ManagedToolKind::Browser, code, &locale), theme.error, theme));
            }
        }
        body.children(status.pointer("/error/detail").and_then(Value::as_str).map(|detail| {
            ui::line(detail.to_owned(), theme.subtle, theme).font_family(theme.mono.clone())
        }))
    }

    fn codegraph(&mut self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.shown.locale.clone();
        let mut body = div().flex().flex_col().gap(px(12.)).children(self.failure(ManagedToolKind::Graph, theme, cx));
        match self.installation(ManagedToolKind::Graph, theme, cx) {
            Some(rows) => body = body.child(rows),
            None if self.graph.failure.is_empty() => body = body.child(ui::skeleton(None, 64.)),
            None => {}
        }
        let status = self.graph.status.clone();
        body = body.children(status.as_ref().and_then(|status| graph_issue(&status["error"], &locale, theme)));

        body.child(self.folder_index(status, theme, cx))
    }

    fn folder_index(&self, status: Option<Value>, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.shown.locale.clone();
        let mut index = div()
            .mt(px(4.))
            .pt(px(16.))
            .border_t_1()
            .border_color(theme.line_subtle)
            .flex()
            .flex_col()
            .gap(px(8.))
            .child(div().font_weight(FontWeight::MEDIUM).child(pick(&locale, "Índice da pasta ativa", "Active folder index")));
        let note = |text: &'static str, color: Hsla| div().text_color(color).child(text);
        let root = self.shown.root.clone();
        if let Some((_, path, _)) = &root {
            index = index.child(ui::line(abbreviate_home_dir(path), theme.muted, theme).font_family(theme.mono.clone()));
        }
        match &root {
            None => index.child(note(
                pick(&locale, "Abra um projeto para indexar uma pasta.", "Open a project to index a folder."),
                theme.muted,
            )),
            Some((_, _, false)) => index.child(note(
                pick(
                    &locale,
                    "Esta pasta está indisponível. Selecione uma pasta acessível no projeto.",
                    "This folder is unavailable. Select an accessible folder in the project.",
                ),
                theme.warning,
            )),
            _ if self.graph.state() != "ready" => index.child(note(
                match status {
                    Some(_) => {
                        pick(&locale, "Instale o CodeGraph para indexar esta pasta.", "Install CodeGraph to index this folder.")
                    }
                    None => pick(&locale, "Verificando…", "Checking…"),
                },
                theme.muted,
            )),
            _ => self.append_ready_index(index, status, theme, cx),
        }
    }

    fn append_ready_index(&self, index: Div, status: Option<Value>, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.shown.locale.clone();
        let project = status.as_ref().map(|status| status["project"].clone()).filter(Value::is_object);
        let state = self.graph.index_state().to_owned();
        let rebuild = project.as_ref().is_some_and(|project| !project["rebuild"].is_null() && project["rebuild"] != false);
        let (label, tone) = match state.as_str() {
            _ if rebuild && state != "indexing" => {
                (pick(&locale, "Índice incompleto", "Incomplete index"), Tone::Warning)
            }
            "absent" => (pick(&locale, "Não indexada", "Not indexed"), Tone::Neutral),
            "indexing" => (pick(&locale, "Indexando…", "Indexing…"), Tone::Info),
            "ready" => (pick(&locale, "Índice pronto", "Index ready"), Tone::Success),
            "error" => (pick(&locale, "Falha no índice", "Index failed"), Tone::Warning),
            _ => (pick(&locale, "Verificando…", "Checking…"), Tone::Neutral),
        };
        let mut strip = div().flex().items_center().gap(px(12.)).child(ui::badge(label, tone, theme));
        strip = strip.children(self.index_button(&state, project.as_ref(), rebuild, theme, cx));
        let hint = if rebuild {
            pick(
                &locale,
                "Este índice precisa ser reconstruído. Ao terminar, reabra as sessões que estavam usando o CodeGraph.",
                "This index needs to be rebuilt. Afterwards, reopen any sessions that were using CodeGraph.",
            )
        } else {
            pick(
                &locale,
                "Crie o índice quando quiser. Use Atualizar índice sempre que precisar sincronizar o código.",
                "Create the index when you choose. Use Update index whenever you need to sync the code.",
            )
        };
        if !rebuild {
            strip = strip.child(ui::info_hint("index-hint", hint, theme));
        }
        index
            .child(strip)
            .children(project.as_ref().and_then(|project| graph_issue(&project["error"], &locale, theme)))
            .when(!self.graph.index_failure.is_empty(), |this| {
                this.child(div().text_color(theme.error).child(self.graph.index_failure.clone()))
            })
            .when(rebuild, |this| this.child(ui::line(hint, theme.subtle, theme)))
    }

    fn index_button(
        &self,
        state: &str,
        project: Option<&Value>,
        rebuild: bool,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Option<impl IntoElement + use<>> {
        let locale = self.shown.locale.clone();
        let busy = self.graph.pending.is_some() || self.graph.index_pending.is_some();
        if state == "indexing" {
            return Some(ui::button(
                "index",
                pick(&locale, "Cancelar indexação", "Cancel indexing"),
                Variant::Secondary,
                false,
                self.graph.pending.is_some(),
                theme,
                cx.listener(|this, event: &ClickEvent, _, cx| {
                    if event.click_count() <= 1 {
                        this.index(Index::Cancel, cx);
                    }
                }),
            ).into_any_element());
        }
        let project = project.filter(|project| project.pointer("/error/code") != Some(&json!("root")))?;
        let retry = !self.graph.index_failure.is_empty() || project["error"].is_object() || state == "error";
        let verb = match () {
            _ if rebuild => pick(&locale, "Recuperar índice", "Rebuild index"),
            _ if retry => pick(&locale, "Tentar de novo", "Try again"),
            _ if state == "ready" => pick(&locale, "Atualizar índice", "Update index"),
            _ => pick(&locale, "Indexar pasta", "Index folder"),
        };
        Some(ui::button(
            "index",
            verb,
            Variant::Secondary,
            false,
            busy,
            theme,
            cx.listener(|this, _, _, cx| this.index(Index::Initialize, cx)),
        ).into_any_element())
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
            rtk_engine_row(position, plugin, status, &self.model, locale, theme)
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

fn graph_issue(issue: &Value, locale: &str, theme: &Theme) -> Option<Div> {
    let code = issue["code"].as_str()?;
    let color = if code == "cancelled" { theme.muted } else { theme.error };
    Some(
        div()
            .child(div().text_color(color).child(error_text(ManagedToolKind::Graph, code, locale)))
            .children(issue["detail"].as_str().map(|detail| {
                ui::line(detail.to_owned(), theme.muted, theme).font_family(theme.mono.clone())
            })),
    )
}

fn rtk_engine_row(
    position: usize,
    plugin: &Value,
    rtk: &Value,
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
                Variant::Secondary,
                true,
                false,
                theme,
                move |_, window, cx| {
                    let done = run_host_command(&model, "rtkConfigure", json!({ "engine": engine }), window, cx);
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

fn unavailable_agent_message(binary: &str, name: &str, is_connected: bool, locale: &str) -> String {
    match (is_connected, locale) {
        (true, "pt") => format!("{binary} não encontrado no PATH. Reinstale o agente e atualize."),
        (true, "es") => format!("No se encontró {binary} en PATH. Reinstala el agente y actualiza."),
        (true, "fr") => format!("{binary} est introuvable dans PATH. Réinstallez l’agent et actualisez."),
        (true, "de") => format!("{binary} wurde im PATH nicht gefunden. Installiere den Agenten neu und aktualisiere die Ansicht."),
        (true, _) => format!("{binary} not found on PATH. Reinstall the agent and refresh."),
        (false, "pt") => format!("{binary} não encontrado no PATH. Instale {name} e atualize."),
        (false, "es") => format!("No se encontró {binary} en PATH. Instala {name} y actualiza."),
        (false, "fr") => format!("{binary} est introuvable dans PATH. Installez {name} et actualisez."),
        (false, "de") => format!("{binary} wurde im PATH nicht gefunden. Installiere {name} und aktualisiere die Ansicht."),
        (false, _) => format!("{binary} not found on PATH. Install {name} and refresh."),
    }
}

fn agent_message_row(message: String, action: impl IntoElement, theme: &Theme) -> Div {
    div()
        .flex()
        .items_center()
        .gap(px(12.))
        .child(div().flex_1().min_w_0().text_color(theme.muted).child(message))
        .child(action)
}

fn agent_facts(probe: &Value, binary: &str, shows_account: bool, locale: &str, theme: &Theme) -> Div {
    let value = |key: &str| probe[key].as_str().filter(|text| !text.is_empty()).map(str::to_owned);
    div()
        .flex_1()
        .min_w_0()
        .flex()
        .flex_col()
        .gap(px(8.))
        .children(value("auth").filter(|_| shows_account).map(|account| labeled_value(pick(locale, "Conta", "Account"), account, theme)))
        .child(labeled_value(pick(locale, "Comando", "Command"), binary.to_owned(), theme))
        .children(value("executable").map(|v| labeled_value(pick(locale, "Executável", "Executable"), abbreviate_home_dir(&v), theme)))
        .children(value("version").map(|v| labeled_value(pick(locale, "Versão", "Version"), v, theme)))
}

fn installation_summary(status: &Value, state: &str, which: ManagedToolKind, locale: &str) -> String {
    let graph = which == ManagedToolKind::Graph;
    let progress = |key: &str| {
        catalog::megabytes(status.pointer(&format!("/progress/{key}")).and_then(Value::as_f64).unwrap_or(0.))
    };
    let code = status.pointer("/error/code").and_then(Value::as_str);
    let version = status["version"].as_str().unwrap_or(pick(locale, "Versão não informada", "Version not reported"));
    match state {
        "ready" if status["source"] == "managed" => {
            format!("{} {version}", pick(locale, "Instalado pelo CodeBun · versão", "Installed by CodeBun · version"))
        }
        "ready" => format!("{} {version}", pick(locale, "Encontrado no PATH · versão", "Found on PATH · version")),
        "installing" => match status.pointer("/progress/total").and_then(Value::as_f64) {
            Some(total) if total > 0. => {
                format!("{} {} {} MB", progress("received"), pick(locale, "de", "of"), progress("total"))
            }
            _ => format!("{} MB", progress("received")),
        },
        _ => match code.filter(|_| !graph) {
            Some(code) => error_text(which, code, locale).into(),
            None if graph => pick(
                &locale,
                "Instale o CodeGraph e indexe a pasta que os agentes vão explorar.",
                "Install CodeGraph, then index the folder agents will explore.",
            )
            .into(),
            None => pick(
                &locale,
                "Baixa a versão estável do GitHub e confere o SHA-256.",
                "Downloads the stable release from GitHub and checks its SHA-256.",
            )
            .into(),
        },
    }
}

fn agent_button(
    engine: &str,
    command: &'static str,
    cx: &mut Context<ExtensionsScreen>,
) -> impl Fn(&ClickEvent, &mut Window, &mut App) + 'static + use<> {
    let (engine, screen) = (engine.to_owned(), cx.weak_entity());
    move |_, _, cx| {
        let input = if command == "pluginsRefresh" { Value::Null } else { json!({ "engine": engine }) };
        let _ = screen.update(cx, |this, cx| this.agent_act(command, input, cx));
    }
}

pub(super) fn show_terminal(model: &Entity<crate::host::model::Model>, id: Option<&str>, cx: &mut App) {
    model.update(cx, |model, cx| model.set_ui(cx, |ui| (ui.panel, ui.panel_tab) = (true, None)));
    if let Some(id) = id {
        crate::screens::terminal::select_terminal(model, id.to_owned(), cx);
    }
}
