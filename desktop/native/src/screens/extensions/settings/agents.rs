use super::*;

impl ExtensionsScreen {
    pub(super) fn agent_settings(&self, engine: &str, plugin: &Value, theme: &Theme, cx: &mut Context<Self>) -> Div {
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
            "agent-refresh",
            IconButtonLabel {
                name: "RefreshCw",
                label: pick(locale, "Atualizar", "Refresh"),
                is_disabled: self.agent_busy,
                theme,
            },
            agent_button(engine, "pluginsRefresh", cx),
        );
        let mut body = div().flex().flex_col().gap(px(16.));
        if let Some(message) = login_request.filter(|_| !is_authenticated) {
            body = body.child(self.login_request_banner(engine, message, theme, cx));
        }
        if is_available {
            if let Some(login_row) = self.agent_login_row(AgentLogin { engine, name, can_sign_in }, theme, cx) {
                body = body.child(login_row);
            }
            let facts = agent_facts(probe, binary, !supports_accounts && !is_signed_out, ViewStyle { locale, theme });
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

    pub(super) fn pending_login_message(&self, engine: &str) -> Option<String> {
        self.shown
            .login_requests
            .as_array()?
            .iter()
            .find(|request| request["engine"] == engine)
            .map(|request| request["message"].as_str().unwrap_or_default().to_owned())
    }

    pub(super) fn agent_login_row(
        &self,
        AgentLogin { engine, name, can_sign_in }: AgentLogin<'_>,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Option<Div> {
        let locale = &self.shown.locale;
        if self.shown.logins.iter().any(|open_engine| open_engine == engine) {
            let model = self.model.clone();
            let open_terminal = ui::button(
                "show-terminal",
                pick(locale, "Abrir terminal", "Open terminal"),
                ButtonStyle { variant: Variant::Secondary, is_small: false, is_disabled: false, theme },
                move |_, _, cx| show_terminal(&model, None, cx),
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
            "sign-in",
            pick(locale, "Entrar", "Sign in"),
            ButtonStyle { variant: Variant::Primary, is_small: false, is_disabled: self.agent_busy, theme },
            agent_button(engine, "login", cx),
        );
        Some(agent_message_row(message, sign_in, theme))
    }

    pub(super) fn login_request_banner(&self, engine: &str, message: String, theme: &Theme, cx: &mut Context<Self>) -> Div {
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
                IconButtonLabel { name: "X", label: pick(locale, "Dispensar", "Dismiss"), is_disabled: busy, theme },
                agent_button(engine, "loginDismiss", cx),
            ))
    }

    pub(in super::super) fn agent_act(&mut self, command: &'static str, input: Value, cx: &mut Context<Self>) {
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
}

pub(super) fn unavailable_agent_message(binary: &str, name: &str, is_connected: bool, locale: &str) -> String {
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

pub(super) fn agent_message_row(message: String, action: impl IntoElement, theme: &Theme) -> Div {
    div().flex().items_center().gap(px(12.)).child(div().flex_1().min_w_0().text_color(theme.muted).child(message)).child(action)
}

pub(super) fn agent_facts(
    probe: &Value,
    binary: &str,
    shows_account: bool,
    ViewStyle { locale, theme }: ViewStyle<'_, '_>,
) -> Div {
    let value = |key: &str| probe[key].as_str().filter(|text| !text.is_empty()).map(str::to_owned);
    div()
        .flex_1()
        .min_w_0()
        .flex()
        .flex_col()
        .gap(px(8.))
        .children(
            value("auth")
                .filter(|_| shows_account)
                .map(|account| labeled_value(pick(locale, "Conta", "Account"), account, theme)),
        )
        .child(labeled_value(pick(locale, "Comando", "Command"), binary.to_owned(), theme))
        .children(
            value("executable").map(|v| labeled_value(pick(locale, "Executável", "Executable"), abbreviate_home_dir(&v), theme)),
        )
        .children(value("version").map(|v| labeled_value(pick(locale, "Versão", "Version"), v, theme)))
}

pub(super) fn installation_summary(status: &Value, state: &str, which: ManagedToolKind, locale: &str) -> String {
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

pub(super) fn agent_button(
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

pub(in super::super) fn show_terminal(model: &Entity<crate::host::model::Model>, id: Option<&str>, cx: &mut App) {
    model.update(cx, |model, cx| model.set_ui(cx, |ui| (ui.panel, ui.panel_tab) = (true, None)));
    if let Some(id) = id {
        crate::screens::terminal::select_terminal(model, id.to_owned(), cx);
    }
}
