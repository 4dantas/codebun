use super::*;

impl ProjectsTab {
    pub(super) fn command_sections(
        &self,
        mut body: Div,
        CommandSources { roots, terminals }: CommandSources<'_>,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let ui_locale = self.model.read(cx).store.locale();
        let localized =
            |portuguese: &'static str, english: &'static str| crate::design::i18n::pick(ui_locale, portuguese, english);
        let query = self.query.as_ref().map(|q| q.read(cx).value().to_string()).unwrap_or_default();
        for root in roots.iter().filter(|project| self.project.is_empty() || project.root_id == self.project) {
            let mut section =
                div().mb(px(12.)).flex().flex_col().child(
                    div().mb(px(4.)).text_size(theme.text_sm.size).font_weight(FontWeight::MEDIUM).child(root.name.clone()),
                );
            if let Some(error) = &root.error {
                section = section.child(div().text_size(theme.text_sm.size).text_color(theme.error).child(error.clone()));
            }
            if root.commands.is_empty() {
                section = section.child(div().py(px(8.)).text_size(theme.text_sm.size).text_color(theme.muted).child(localized(
                    "Nenhum comando encontrado em package.json ou pyproject.toml.",
                    "No commands found in package.json or pyproject.toml.",
                )));
            }
            for command in root.commands.iter().filter(|command| command_matches_query(command, &query)) {
                section = section.child(self.command_row(ProjectCommandRow { root, command }, terminals, theme, cx));
            }
            body = body.child(section);
        }
        body
    }

    pub(super) fn command_row(
        &self,
        ProjectCommandRow { root, command }: ProjectCommandRow<'_>,
        terminals: &[TerminalInfo],
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let ui_locale = self.model.read(cx).store.locale();
        let localized =
            |portuguese: &'static str, english: &'static str| crate::design::i18n::pick(ui_locale, portuguese, english);
        let (latest, running) = latest_and_running_terminal(terminals, &root.path, &command.id);
        let key = format!("{}:{}", root.root_id, command.id);
        let mut line = row(SharedString::from(format!("command-{key}")), &theme).child(
            div()
                .flex_1()
                .min_w_0()
                .font_family(theme.mono.clone())
                .child(
                    div()
                        .flex()
                        .items_baseline()
                        .gap(px(4.))
                        .overflow_hidden()
                        .child(div().flex_shrink_0().text_size(theme.text_sm.size).child(command.name.clone()))
                        .child(
                            div().truncate().text_size(theme.text_xs.size).text_color(theme.subtle).child(command.source.clone()),
                        ),
                )
                .child(div().truncate().text_size(theme.text_xs.size).text_color(theme.muted).child(command.description.clone())),
        );
        if running.is_some() || command.pid.is_some() {
            let hint = localized("Em execução", "Running").to_owned();
            let id = SharedString::from(format!("running-{key}"));
            line = line.child(state_icon(id, kit::icon("CircleDashed", theme.icon.sm, theme.success), hint));
        }
        if let Some(code) =
            latest.and_then(|terminal| terminal.command_exit_code.or(terminal.exit_code)).filter(|_| command.pid.is_none())
        {
            let text = format!("{} {code}", crate::design::i18n::pick(ui_locale, "saiu com", "exited"));
            let (name, color) = if code != 0 { ("CircleAlert", theme.error) } else { ("CheckCircle2", theme.muted) };
            line = line.child(state_icon(SharedString::from(format!("exit-{key}")), kit::icon(name, theme.icon.sm, color), text));
        }
        if let Some(latest) = latest {
            let id = latest.id.clone();
            let label = format!("{} {}", localized("Ver o terminal de", "Show the terminal of"), command.name);
            line = line.child(
                kit::icon_button(SharedString::from(format!("show-{key}")), "SquareTerminal", label, theme)
                    .on_click(cx.listener(move |this, _, _, cx| this.show_terminal(id.clone(), cx))),
            );
        }
        line.child(self.command_execution_button(ExecutionButton { root, command, running, key: &key }, theme, cx))
    }

    pub(super) fn command_execution_button(
        &self,
        ExecutionButton { root, command, running, key }: ExecutionButton<'_>,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let ui_locale = self.model.read(cx).store.locale();
        match running {
            Some(running) => {
                let id = running.id.clone();
                let label = format!("{} {}", crate::design::i18n::pick(ui_locale, "Parar", "Stop"), command.name);
                kit::icon_button(SharedString::from(format!("stop-{key}")), "Square", label, theme)
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.model.read(cx).call("terminalClose", json!({ "id": id }), cx).detach();
                    }))
                    .into_any_element()
            }
            None => {
                let label = match command.pid {
                    Some(pid) if ui_locale == "es" => format!("Ya se está ejecutando fuera de CodeBun (PID {pid})"),
                    Some(pid) if ui_locale == "fr" => format!("Déjà en cours d’exécution hors de CodeBun (PID {pid})"),
                    Some(pid) if ui_locale == "de" => format!("Läuft bereits außerhalb von CodeBun (PID {pid})"),
                    Some(pid) if ui_locale == "pt" => format!("Já em execução fora do CodeBun (PID {pid})"),
                    Some(pid) => format!("Already running outside CodeBun (PID {pid})"),
                    None => format!("{} {}", crate::design::i18n::pick(ui_locale, "Executar", "Run"), command.name),
                };
                let is_disabled = self.busy.is_some() || command.pid.is_some();
                let (root_id, id) = (root.root_id.clone(), command.id.clone());
                kit::disabled_icon_button(
                    kit::IconButton::new(SharedString::from(format!("run-{key}")), "Play", label, theme),
                    is_disabled,
                    cx.listener(move |this, _, _, cx| {
                        let input = json!({ "rootId": root_id, "id": id });
                        this.run_host_action(
                            HostAction { key: format!("{root_id}:{id}"), name: "projectCommandRun", input, then_refresh: false },
                            cx,
                        );
                    }),
                )
                .into_any_element()
            }
        }
    }

    pub(super) fn container_rows(
        &self,
        mut body: Div,
        ContainerSources { inventory, folders }: ContainerSources<'_>,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let ui_locale = self.model.read(cx).store.locale();
        let localized =
            |portuguese: &'static str, english: &'static str| crate::design::i18n::pick(ui_locale, portuguese, english);
        for engine in &inventory.engines {
            if let Some(error) = &engine.error {
                body = body.child(
                    div()
                        .mb(px(8.))
                        .text_size(theme.text_sm.size)
                        .text_color(theme.error)
                        .child(format!("{}: {error}", engine.engine)),
                );
            }
        }
        let rows: Vec<&Container> = inventory
            .containers
            .iter()
            .filter(|container| self.project.is_empty() || container.root_id.as_deref() == Some(self.project.as_str()))
            .collect();
        if !inventory.engines.iter().any(|engine| engine.available) {
            body = body.child(div().text_color(theme.muted).child(localized(
                "Docker e Podman não foram encontrados nesta máquina.",
                "Docker and Podman were not found on this machine.",
            )));
        } else if rows.is_empty() {
            body = body.child(
                div()
                    .text_color(theme.muted)
                    .child(localized("Nenhum container das pastas deste projeto.", "No containers from this project's folders.")),
            );
        }
        for container in rows {
            body = body.child(self.container_row(container, folders, theme, cx));
        }
        body
    }

    pub(super) fn container_row(
        &self,
        container: &Container,
        folders: &[Folder],
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let ui_locale = self.model.read(cx).store.locale();
        let localized =
            |portuguese: &'static str, english: &'static str| crate::design::i18n::pick(ui_locale, portuguese, english);
        let busy = self.busy.clone();
        let key = format!("{}:{}", container.engine, container.id);
        let project = container
            .root_id
            .as_ref()
            .and_then(|id| folders.iter().find(|folder| &folder.id == id))
            .map(|folder| folder.name.clone())
            .or_else(|| container.project.clone())
            .unwrap_or_default();
        let mut detail = format!("{} · {} · {}", container.engine, project, container.image);
        if !container.ports.is_empty() {
            detail.push_str(&format!(" · {}", container.ports));
        }
        let (mark, state, tone) = if container.running {
            ("Circle", localized("Em execução", "Running"), theme.success)
        } else {
            ("CircleStop", localized("Parado", "Stopped"), theme.muted)
        };
        let action = if container.running { localized("Parar", "Stop") } else { localized("Iniciar", "Start") };
        let label = format!("{action} {}", container.name);
        let input = json!({
            "engine": container.engine,
            "id": container.id,
            "rootId": container.root_id,
            "action": if container.running { "stop" } else { "start" },
        });
        let disabled = busy.is_some();
        let action_key = key.clone();
        row(SharedString::from(format!("container-{key}")), &theme)
            .py(px(8.))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(
                        div()
                            .truncate()
                            .font_family(theme.mono.clone())
                            .text_size(theme.text_sm.size)
                            .child(container.name.clone()),
                    )
                    .child(div().truncate().text_size(theme.text_xs.size).text_color(theme.muted).child(detail)),
            )
            .child(state_icon(SharedString::from(format!("state-{key}")), kit::icon(mark, theme.icon.sm, tone), state.to_owned()))
            .child(
                kit::disabled_icon_button(
                    kit::IconButton::new(SharedString::from(format!("toggle-{key}")), if container.running { "Square" } else { "Play" }, label, theme),
                    disabled,
                    cx.listener(move |this, _, _, cx| {
                        this.run_host_action(HostAction { key: action_key.clone(), name: "containerAction", input: input.clone(), then_refresh: true }, cx);
                    }),
                ),
            )
    }
}
