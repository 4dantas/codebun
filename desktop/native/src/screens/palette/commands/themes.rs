use super::*;

pub(super) fn theme_commands(commands: &mut Vec<Command>, store: &Store) {
    let locale = store.locale();
    let snapshot = &store.snapshot;
    let theme_group = pick(locale, "Tema", "Theme");
    let active_theme_id = store.active_theme().unwrap_or("codebun").to_owned();
    let theme_settings = &snapshot["themes"];
    commands.push(command(
        CommandLabel {
            id: "theme:toggle",
            icon: "Palette",
            title: pick(locale, "Alternar tema claro / escuro", "Toggle light / dark theme"),
            group: theme_group,
            keywords: "theme tema light dark claro escuro toggle alternar appearance aparência",
        },
        RowAction::Call("setTheme", theme_toggle(store)),
    ));
    let global_theme_id = theme_settings["global"].as_str().unwrap_or(&active_theme_id);
    let is_onboarding = snapshot["welcome"] == true;
    let is_theme_available = |id: &str, selected_theme_id: &str| {
        id != "dracula"
            || selected_theme_id == id
            || theme_settings["installed"].as_array().is_some_and(|list| list.iter().any(|installed_id| installed_id == id))
    };
    for &(id, name, is_light) in THEMES.iter().filter(|theme| is_theme_available(theme.0, &active_theme_id)) {
        let scheme = if is_light { pick(locale, "Claro", "Light") } else { pick(locale, "Escuro", "Dark") };
        let mut row = command(
            CommandLabel {
                id: format!("theme:{id}"),
                icon: "Palette",
                title: format!("{}: {name}", pick(locale, "Tema", "Theme")),
                group: theme_group,
                keywords: &format!(
                    "theme tema global {} {}",
                    if is_light { "light claro" } else { "dark escuro" },
                    name.to_lowercase()
                ),
            },
            set_theme(id.into(), "global"),
        );
        row.0.hint = format!("{scheme}{}", if id == global_theme_id { " · ✓" } else { "" });
        commands.push(row);
    }
    if !is_onboarding {
        append_space_theme_commands(commands, snapshot, locale, is_theme_available);
    }
}

pub(super) fn append_space_theme_commands(
    commands: &mut Vec<Command>,
    snapshot: &Value,
    locale: &str,
    is_theme_available: impl Fn(&str, &str) -> bool,
) {
    let theme_settings = &snapshot["themes"];
    let theme_group = pick(locale, "Tema", "Theme");
    if theme_settings["space"].is_string() {
        commands.push(command(
            CommandLabel {
                id: "theme:space:reset",
                icon: "RotateCcw",
                title: pick(locale, "Tema do espaço: usar padrão global", "Space theme: inherit global"),
                group: theme_group,
                keywords: "theme tema space espaço reset global padrão inherit",
            },
            set_theme(Value::Null, "space"),
        ));
    }
    let space_theme_id = theme_settings["space"].as_str().unwrap_or_default();
    for &(id, name, is_light) in THEMES.iter().filter(|theme| is_theme_available(theme.0, space_theme_id)) {
        let mut row = command(
            CommandLabel {
                id: format!("theme:space:{id}"),
                icon: "Palette",
                title: format!("{}: {name}", pick(locale, "Tema do espaço", "Space theme")),
                group: theme_group,
                keywords: &format!(
                    "theme tema space espaço {} {}",
                    if is_light { "light claro" } else { "dark escuro" },
                    name.to_lowercase()
                ),
            },
            set_theme(id.into(), "space"),
        );
        if theme_settings["space"] == id {
            row.0.hint = "✓".into();
        }
        commands.push(row);
    }
}

pub(super) fn set_theme(id: Value, scope: &str) -> RowAction {
    RowAction::Call("setTheme", json!({ "id": id, "scope": scope }))
}
