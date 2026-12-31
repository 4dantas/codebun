use super::*;

pub(super) fn read_card_status(card: &EnvironmentCard, grid: &CardRenderContext) -> CardStatus {
    let (theme, locale) = (grid.page.theme, grid.page.locale);
    let machine_id = card.target.machine_id();
    let is_checking = machine_id.is_some_and(|id| grid.machines.pending.as_deref() == Some(id));
    let report = machine_id.and_then(|id| grid.machines.reports.get(id));
    let installation = installation::find_installation(grid.page.settings, &card.target);
    let status = |glyph, label, color| CardStatus { glyph, label, color, explanation: None };
    let attention = |explanation| CardStatus {
        glyph: "TriangleAlert",
        label: pick(locale, "Atenção", "Attention"),
        color: theme.warning,
        explanation,
    };
    if installation::is_running(&installation) {
        return status("Download", pick(locale, "Instalando…", "Installing…"), theme.info);
    }
    if is_checking {
        return status("RefreshCw", pick(locale, "Verificando…", "Checking…"), theme.muted);
    }
    if installation::has_failed(&installation) {
        return attention(Some(pick(
            locale,
            "A última instalação não terminou. Abra Configurar para ver o que fazer.",
            "The last installation did not finish. Open Configure to see what to do.",
        )));
    }
    let machine = machine_id.and_then(|id| find_machine(grid.page.settings, id));
    let report = report.filter(|reply| machine.is_none_or(|machine| ssh_access::is_current(machine, reply)));
    let access = machine.filter(|_| card.isolation.is_some()).map(|machine| ssh_access::read_access(machine, report));
    if access == Some(Access::Failed) || report.is_some_and(|reply| reply["status"] != "connected") {
        let problem = report.and_then(|reply| reply["status"].as_str()).unwrap_or("offline");
        attention(Some(messages::guidance(problem, locale)))
    } else if let Some(blocker) = card.blocker {
        attention(Some(blocker.guidance(locale)))
    } else if card.isolation == Some(Isolation::NotConfigured) {
        let principal = machine.map(|machine| card_agents::read_principal_agent(grid.page.settings, machine));
        let guidance = principal.filter(|_| card.is_active).and_then(|principal| principal.guidance(locale));
        match (guidance, access) {
            (Some(guidance), _) => attention(Some(guidance)),
            (None, Some(Access::Verified)) => status("CheckCircle2", pick(locale, "Conectado", "Connected"), theme.success),
            (None, _) => status("Server", "SSH", theme.info),
        }
    } else if card.configured {
        status("CheckCircle2", pick(locale, "Pronto", "Ready"), theme.success)
    } else if card.kind == EnvironmentKind::Paired {
        if report.is_some_and(|reply| reply["status"] == "connected") {
            status("Plug", pick(locale, "Conectado", "Connected"), theme.success)
        } else {
            status("Waypoints", pick(locale, "Pareado", "Paired"), theme.info)
        }
    } else {
        CardStatus {
            glyph: "CircleDashed",
            label: pick(locale, "Sem agentes", "No agents"),
            color: theme.muted,
            explanation: Some(pick(locale, "Abra Configurar para escolher os agentes.", "Open Configure to choose agents.")),
        }
    }
}

pub(in super::super) fn find_machine<'a>(settings: &'a Value, machine_id: &str) -> Option<&'a Value> {
    settings["machines"].as_array()?.iter().find(|machine| machine["id"] == machine_id)
}

pub(super) fn build_card_status_chip(index: usize, card: &EnvironmentCard, grid: &CardRenderContext) -> AnyElement {
    let theme = grid.page.theme;
    let status = read_card_status(card, grid);
    let chip = ui::icon_badge(status.glyph, status.label, status.color, theme);
    match status.explanation {
        Some(explanation) => div()
            .id(("env-status", index))
            .flex_shrink_0()
            .tooltip(ui::wrapped_tooltip(explanation, theme))
            .child(chip)
            .into_any_element(),
        None => chip.into_any_element(),
    }
}

pub(super) fn health_indicator(index: usize, card: &EnvironmentCard, grid: &CardRenderContext) -> Option<Stateful<Div>> {
    let (theme, locale) = (grid.page.theme, grid.page.locale);
    let target = card.target.machine_id()?;
    let machine = find_machine(grid.page.settings, target)?;
    if card.isolation.is_some_and(|isolation| !isolation.is_set_up()) && machine["health"]["status"] == "setup" {
        return None;
    }
    let health = &machine["health"];
    let (glyph, color, state) = match health["status"].as_str()? {
        "online" => ("Gauge", theme.success, pick(locale, "Disponível", "Available")),
        "setup" => ("Settings", theme.warning, pick(locale, "Configurar", "Set up")),
        _ => ("CircleAlert", theme.error, pick(locale, "Sem conexão", "Offline")),
    };
    let mut lines = vec![match health["latencyMs"].as_u64() {
        Some(latency) => format!("{state} · {latency} ms"),
        None => state.to_owned(),
    }];
    let resources: Vec<String> = [
        health["architecture"].as_str().map(str::to_owned),
        health["cpus"].as_u64().map(|cores| format!("{cores} CPU")),
        health["freeMiB"].as_u64().map(|memory| format!("{memory} MiB RAM")),
    ]
    .into_iter()
    .flatten()
    .collect();
    if !resources.is_empty() {
        lines.push(resources.join(" · "));
    }
    if let Some(disk) = health["freeDiskMiB"].as_u64() {
        lines.push(format!("{disk} MiB · {}", pick(locale, "Disco livre", "Free disk")));
    }
    for key in ["engines", "tools"] {
        let labels = read_string_list(&health[key]);
        if !labels.is_empty() {
            lines.push(labels.join(" · "));
        }
    }
    if health["browser"] == true {
        lines.push(pick(locale, "Navegador", "Browser").to_owned());
    }
    Some(
        div()
            .id(("machine-health", index))
            .flex_shrink_0()
            .tooltip(ui::wrapped_tooltip(lines.join("\n"), theme))
            .child(kit::icon(glyph, theme.icon.sm, color)),
    )
}
