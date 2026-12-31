use super::*;

impl ConfigureEnvironmentDialog {
    pub(super) fn permission_scope(&self, settings: &Value, cx: &App) -> Option<&'static str> {
        let execution = self.execution.upgrade()?;
        let chosen = execution.read(cx).chosen_scope.as_deref()?;
        let scope = scopes::available_scope(settings, chosen);
        (chosen == scope).then_some(scope)
    }

    pub(super) fn grant_permission(&mut self, field: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        if self.is_busy() {
            return;
        }
        let execution_snapshot = self.model.read(cx).store.snapshot["execution"].clone();
        let Some(scope) = self.permission_scope(&execution_snapshot, cx) else { return };
        if !local::automatic::can_grant_permission(&execution_snapshot, scope, field) {
            return;
        }
        let input = policy_field_request(field, Some(json!(true)), scope, &execution_snapshot);
        self.is_saving_policy = true;
        ui::request(
            SettingsRequest { model: &self.model, command: "setExecutionSettings", input },
            window,
            cx,
            |dialog, answer, window, cx| {
                dialog.is_saving_policy = false;
                if let Err(error) = answer {
                    ui::toast_error(error, window, cx);
                }
            },
        );
        cx.notify();
    }

    pub(super) fn install_environment(&mut self, restore: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(input) = self.executor.install_request(restore) else { return };
        self.request_executor("installEnvironment", input, window, cx);
    }

    pub(super) fn start_login(&mut self, login: LoginRequest, window: &mut Window, cx: &mut Context<Self>) {
        let execution = self.execution.clone();
        window.close_dialog(cx);
        let _ = execution.update(cx, |view, cx| view.start_agent_login(login, window, cx));
    }

    pub(super) fn archive_environment(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(machine_id) = self.target.machine_id().map(str::to_owned) else { return };
        if self.is_busy() {
            return;
        }
        self.is_archiving = true;
        let report_key = machine_id.clone();
        ui::request(SettingsRequest { model: &self.model, command: "archiveMachine", input: json!({ "id": machine_id }) }, window, cx, move |dialog, answer, window, cx| {
            dialog.is_archiving = false;
            match answer {
                Err(error) => ui::toast_error(error, window, cx),
                Ok(report) => {
                    let is_archived = report["status"] == "archived";
                    let _ = dialog.execution.update(cx, |view, cx| view.record_machine_report(&report_key, report, cx));
                    if is_archived {
                        window.close_dialog(cx);
                    }
                }
            }
        });
        cx.notify();
    }

    pub(super) fn build_permissions_and_consent(&self, view: &DialogContext, cx: &mut Context<Self>) -> Div {
        let mut column = div().flex().flex_col().gap(px(10.));
        if self.is_busy() {
            return column;
        }
        let status = self.executor.report["status"].as_str().unwrap_or_default();
        if self.executor.context["internet"] != true {
            column = column.child(self.build_permission_bar("internet", view, cx));
        } else if status == "ready" && self.executor.context["credentials"] != true {
            column = column.child(self.build_permission_bar("credentials", view, cx));
        }
        if self.executor.requires_consent() {
            let label = pick(
                view.locale,
                "Permitir contêiner com o kernel Linux da máquina (crun)",
                "Allow a container sharing the machine’s Linux kernel (crun)",
            );
            column = column.child(
                Checkbox::new("configure-kernel-consent")
                    .small()
                    .label(label)
                    .disabled(self.is_busy())
                    .checked(self.executor.allow_shared_kernel)
                    .on_click(cx.listener(|dialog, checked: &bool, _, cx| {
                        dialog.executor.allow_shared_kernel = *checked;
                        cx.notify();
                    })),
            );
        }
        column
    }

    pub(super) fn build_permission_bar(&self, field: &'static str, view: &DialogContext, cx: &mut Context<Self>) -> Div {
        let (settings, locale, theme) = (view.settings, view.locale, view.theme);
        let scope = self.permission_scope(settings, cx);
        let is_allowed = scope.is_some_and(|scope| local::automatic::can_grant_permission(settings, scope, field));
        let explanation = if !is_allowed {
            pick(
                locale,
                "A política atual bloqueia a permissão. Confira os limites de execução.",
                "The current policy blocks this permission. Check execution limits.",
            )
        } else if scope == Some(PROJECT) {
            pick(
                locale,
                "A permissão vale para as tarefas isoladas deste projeto.",
                "This permission applies to isolated tasks in this project.",
            )
        } else if scope == Some(SPACE) {
            pick(locale, "A permissão vale para os projetos deste espaço.", "This permission applies to projects in this space.")
        } else {
            pick(
                locale,
                "Ative esta permissão no padrão global para continuar.",
                "Enable this permission in global defaults to continue.",
            )
        };
        let label = match (field, scope) {
            ("internet", Some(PROJECT)) => pick(locale, "Permitir Internet no projeto", "Allow internet in project"),
            ("internet", Some(SPACE)) => pick(locale, "Permitir Internet no espaço", "Allow internet in space"),
            ("internet", _) => pick(locale, "Permitir Internet globalmente", "Allow internet globally"),
            (_, Some(PROJECT)) => pick(locale, "Permitir credenciais no projeto", "Allow credentials in project"),
            (_, Some(SPACE)) => pick(locale, "Permitir credenciais no espaço", "Allow credentials in space"),
            _ => pick(locale, "Permitir credenciais globalmente", "Allow credentials globally"),
        };
        build_alert_box(theme.info, theme).child(ui::note(explanation, theme).flex_1().min_w(px(160.))).when(is_allowed, |row| {
            row.child(
                ui::button_with_icon("configure-grant-permission", "ShieldCheck", label)
                    .disabled(self.is_busy())
                    .on_click(cx.listener(move |dialog, _, window, cx| dialog.grant_permission(field, window, cx))),
            )
        })
    }

    pub(super) fn build_advanced_section(&self, view: &DialogContext, cx: &mut Context<Self>) -> Option<Div> {
        let (settings, locale, theme) = (view.settings, view.locale, view.theme);
        let status = self.executor.report["status"].as_str().unwrap_or_default();
        let can_restore = self.executor.report["canRestore"] == true && !self.executor.selection_changed();
        let can_customize_manual = matches!(view.kind, EnvironmentKind::LocalVirtual | EnvironmentKind::NamedVirtual)
            && matches!(status, "missing" | "ready" | "image");
        let has_archivable_kind = self.target.machine_id().is_some_and(|id| {
            settings["machines"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|machine| machine["id"] == id)
                .is_some_and(|machine| machine["kind"].is_string())
        });
        let is_in_use = self.target.machine_id().is_some_and(|id| is_machine_in_use(settings, id));
        if !can_restore && !can_customize_manual && !has_archivable_kind {
            return None;
        }
        let toggle = parts::disclosure(
            DisclosureLabel {
                id: "configure-advanced-toggle",
                open: self.executor.is_open,
                title: pick(locale, "Avançado", "Advanced"),
            },
            theme,
            cx.listener(|dialog, _, window, cx| {
                let is_open = !dialog.executor.is_open;
                dialog.confirming_archive = false;
                dialog.executor.set_advanced(is_open);
                if !is_open && dialog.executor.context.is_object() {
                    dialog.inspect_executor(window, cx);
                }
                cx.notify();
            }),
        )
        .font_family(theme.sans.clone())
        .text_size(theme.text_sm.size)
        .font_weight(FontWeight::MEDIUM);
        Some(div().flex().flex_col().gap(px(10.)).child(toggle).when(self.executor.is_open, |panel| {
            panel
                .when(can_restore, |col| col.child(self.build_restore_row(locale, theme, cx)))
                .when(can_customize_manual, |col| col.child(self.build_manual_settings(view.agents, locale, theme, cx)))
                .when(has_archivable_kind, |col| col.child(self.build_archive_row(is_in_use, view, cx)))
        }))
    }

    pub(super) fn build_restore_row(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let can_run_restore = !self.is_busy() && self.executor.install_request(true).is_some();
        build_strip_box(theme)
            .child(
                ui::note(
                    pick(
                        locale,
                        "Restaura a imagem testada anteriormente com os mesmos agentes.",
                        "Restores the previously tested image with the same agents.",
                    ),
                    theme,
                )
                .flex_1(),
            )
            .child(
                ui::button_with_icon(
                    "configure-restore-image",
                    "History",
                    pick(locale, "Voltar à imagem anterior", "Restore previous image"),
                )
                .disabled(!can_run_restore)
                .on_click(cx.listener(|dialog, _, window, cx| dialog.install_environment(true, window, cx))),
            )
    }

    pub(super) fn build_archive_row(&self, is_in_use: bool, view: &DialogContext, cx: &mut Context<Self>) -> Div {
        let (locale, theme, is_busy) = (view.locale, view.theme, self.is_busy());
        let row = build_strip_box(theme);
        if is_in_use {
            return row.child(ui::note(
                pick(locale, "Troque o ambiente em uso antes de arquivar.", "Switch the active environment before archiving."),
                theme,
            ));
        }
        if self.confirming_archive {
            return row
                .child(
                    ui::note(
                        pick(
                            locale,
                            "Arquivar este ambiente em todos os projetos?",
                            "Archive this environment for all projects?",
                        ),
                        theme,
                    )
                    .flex_1(),
                )
                .child(ui::button("configure-archive-cancel", pick(locale, "Cancelar", "Cancel")).disabled(is_busy).on_click(
                    cx.listener(|dialog, _, _, cx| {
                        dialog.confirming_archive = false;
                        cx.notify();
                    }),
                ))
                .child(
                    ui::button_with_icon("configure-archive-confirm", "Archive", pick(locale, "Arquivar", "Archive"))
                        .disabled(is_busy)
                        .on_click(cx.listener(|dialog, _, window, cx| dialog.archive_environment(window, cx))),
                );
        }
        row.child(
            ui::note(
                pick(
                    locale,
                    "Move o perfil deste ambiente para a pasta de desconectados.",
                    "Moves this environment profile into the disconnected folder.",
                ),
                theme,
            )
            .flex_1(),
        )
        .child(
            ui::button_with_icon("configure-archive", "Archive", pick(locale, "Arquivar", "Archive")).disabled(is_busy).on_click(
                cx.listener(|dialog, _, _, cx| {
                    dialog.confirming_archive = true;
                    cx.notify();
                }),
            ),
        )
    }
}
