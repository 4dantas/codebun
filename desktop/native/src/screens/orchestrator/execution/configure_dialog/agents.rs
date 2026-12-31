use super::*;

impl ConfigureEnvironmentDialog {
    pub(super) fn build_agents_section(&self, view: &DialogContext, cx: &mut Context<Self>) -> Option<Div> {
        let status = self.executor.report["status"].as_str()?;
        if !matches!(status, "missing" | "machine" | "image" | "ready") {
            return None;
        }
        let engines = self.executor.report["agents"].as_array().filter(|list| !list.is_empty())?;
        let selected_count = self.executor.selected_count();
        let (locale, theme) = (view.locale, view.theme);
        let selected_label = pick(locale, "{selected} de {total}", "{selected} of {total}")
            .replace("{selected}", &selected_count.to_string())
            .replace("{total}", &engines.len().to_string());
        let rows = engines
            .iter()
            .filter_map(Value::as_str)
            .enumerate()
            .map(|(index, engine)| self.build_agent_row(index, engine, view, cx));
        Some(
            div()
                .flex()
                .flex_col()
                .gap(px(8.))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .text_size(theme.text_sm.size)
                                .font_weight(FontWeight::MEDIUM)
                                .child(pick(locale, "Agentes", "Agents")),
                        )
                        .child(ui::note(selected_label, theme)),
                )
                .child(
                    div()
                        .rounded(theme.radius_xl)
                        .border_1()
                        .border_color(theme.line)
                        .bg(theme.surface)
                        .overflow_hidden()
                        .children(rows),
                )
                .when(selected_count == 0 && status != "missing", |section| {
                    section.child(ui::note_with_icon(
                        "Info",
                        pick(locale, "Selecione pelo menos um agente para instalar.", "Select at least one agent to install."),
                        theme.warning,
                        theme,
                    ))
                }),
        )
    }

    pub(super) fn build_agent_row(&self, index: usize, engine: &str, view: &DialogContext, cx: &mut Context<Self>) -> Div {
        let (locale, theme) = (view.locale, view.theme);
        let is_checked = self.executor.selected(engine);
        let is_installed = self.executor.report["status"] == "ready" && self.executor.contains("installed", engine);
        let is_busy = self.is_busy();
        let agent_name = view.agents.product_label(engine);
        let status_badge = self.build_agent_status_badge(engine, (is_checked, is_installed), locale, theme);
        let toggled = engine.to_owned();
        div()
            .flex()
            .items_center()
            .gap(px(12.))
            .px(px(14.))
            .py(px(11.))
            .when(index > 0, |row| row.border_t_1().border_color(theme.line_subtle))
            .child(ui::engine(engine, AGENT_ICON_SIZE, theme))
            .child(
                div()
                    .flex_1()
                    .min_w(px(0.))
                    .flex()
                    .items_center()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(div().font_weight(FontWeight::MEDIUM).child(agent_name.clone()))
                    .children(status_badge),
            )
            .when(is_installed && is_checked, |row| {
                row.children(self.build_agent_login_button((index, engine), agent_name.to_string(), view, cx))
            })
            .child(
                Switch::new(("configure-agent-switch", index))
                    .checked(is_checked)
                    .disabled(is_busy)
                    .focus_ring(view.shows_focus_ring)
                    .accessibility_label(agent_name)
                    .on_click(cx.listener(move |dialog, checked: &bool, _, cx| {
                        dialog.executor.select_agent(&toggled, *checked);
                        cx.notify();
                    })),
            )
    }

    pub(super) fn build_agent_login_button(
        &self,
        (index, engine): (usize, &str),
        agent_name: String,
        view: &DialogContext,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if self.executor.context["internet"] != true || self.executor.context["credentials"] != true {
            return None;
        }
        let is_blocked = self.is_busy() || self.executor.selection_changed() || self.has_active_login(cx);
        let is_signed_in = self.executor.contains("accounts", engine);
        let login = LoginRequest {
            target: self.target.clone(),
            environment_name: view.environment_name.clone(),
            agent_name,
            engine: engine.to_owned(),
            context: self.executor.context.clone(),
            revision: self.executor.report["revision"].clone(),
        };
        let start_login = cx.listener(move |dialog, _, window, cx| dialog.start_login(login.clone(), window, cx));
        if is_signed_in {
            let label = pick(view.locale, "Trocar conta", "Switch account");
            return Some(
                ui::icon_action(
                    ("configure-login", index),
                    IconButtonLabel { name: "ArrowRightLeft", label, is_disabled: is_blocked, theme: view.theme },
                    start_login,
                )
                .into_any_element(),
            );
        }
        Some(
            ui::button_with_icon(("configure-login", index), "LogIn", pick(view.locale, "Entrar", "Sign in"))
                .disabled(is_blocked)
                .on_click(start_login)
                .into_any_element(),
        )
    }

    pub(super) fn build_agent_status_badge(
        &self,
        engine: &str,
        (is_checked, is_installed): (bool, bool),
        locale: &str,
        theme: &Theme,
    ) -> Option<Div> {
        if is_installed && is_checked {
            return Some(if self.executor.contains("accounts", engine) {
                ui::icon_badge("CheckCircle2", pick(locale, "Conta conectada", "Signed in"), theme.success, theme)
            } else if self.executor.contains("keys", engine) {
                ui::icon_badge("Lock", pick(locale, "Chave salva", "Saved key"), theme.success, theme)
            } else {
                ui::icon_badge("Check", pick(locale, "Instalado", "Installed"), theme.muted, theme)
            });
        }
        if is_installed && !is_checked && self.executor.selected_count() > 0 {
            return Some(ui::icon_badge("Minus", pick(locale, "Sai ao aplicar", "Removed on apply"), theme.warning, theme));
        }
        if !is_installed && self.executor.last_failure()["failedEngine"] == engine {
            return Some(ui::icon_badge("TriangleAlert", pick(locale, "Falha no teste", "Test failed"), theme.warning, theme));
        }
        if !is_installed && is_checked {
            return Some(ui::icon_badge("Plus", pick(locale, "Será instalado", "Will be installed"), theme.info, theme));
        }
        None
    }
}
