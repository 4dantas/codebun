use serde_json::{Value, json};

use crate::design::i18n::pick;

use super::{Extension, Kind, State};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::screens::extensions) enum Tab {
    Details,
    Settings,
    Models,
}

pub(in crate::screens::extensions) fn tabs(item: &Extension) -> &'static [Tab] {
    match item.kind {
        Kind::Icons | Kind::Language => &[],
        Kind::Agent => &[Tab::Details, Tab::Settings, Tab::Models],
        _ => &[Tab::Details, Tab::Settings],
    }
}

pub(in crate::screens::extensions) fn state_label(item: &Extension, locale: &str) -> &'static str {
    match (item.kind, item.state) {
        (Kind::Agent, State::Enabled) => pick(locale, "Conectado", "Connected"),
        (Kind::Agent, State::Disabled) => pick(locale, "Desconectado", "Disconnected"),
        (Kind::Theme | Kind::Icons, State::Enabled) => pick(locale, "Ativo", "Active"),
        (Kind::Theme | Kind::Icons, State::Disabled) => pick(locale, "Instalado e inativo", "Installed and inactive"),
        (Kind::Theme | Kind::Icons, State::NotInstalled) => pick(locale, "Não instalado", "Not installed"),
        (_, State::Checking) => pick(locale, "Verificando", "Checking"),
        (Kind::Mcp | Kind::Language, State::NotInstalled) => pick(locale, "Não instalado", "Not installed"),
        (Kind::Mcp | Kind::Language, State::Enabled) => pick(locale, "Ativo", "Enabled"),
        (Kind::Mcp | Kind::Language, State::Disabled) => pick(locale, "Desativado", "Disabled"),
        (_, State::NotInstalled) => pick(locale, "Não instalada", "Not installed"),
        (_, State::Installing) => pick(locale, "Instalando", "Installing"),
        (_, State::Enabled) => pick(locale, "Ativa", "Enabled"),
        (_, State::Disabled) => pick(locale, "Desativada", "Disabled"),
        (_, State::Attention) => pick(locale, "Atenção", "Attention"),
        (_, State::Unsupported) => pick(locale, "Sem suporte", "Not supported"),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::screens::extensions) enum Verb {
    Install,
    Uninstall,
    Enable,
    Disable,
    Cancel,
}

pub(in crate::screens::extensions) fn needs_confirmation(kind: Kind, verb: Verb) -> bool {
    matches!((kind, verb), (Kind::Agent, Verb::Install | Verb::Disable) | (Kind::Language, Verb::Install) | (Kind::Feature | Kind::Mcp, Verb::Uninstall))
}

pub(in crate::screens::extensions) fn should_activate(verb: Verb, clicks: usize) -> bool {
    verb != Verb::Cancel || clicks <= 1
}

pub(in crate::screens::extensions) fn header_verbs(item: &Extension) -> Vec<(Verb, bool)> {
    if item.state == State::Installing {
        if item.kind == Kind::Language {
            return Vec::new();
        }
        return vec![(Verb::Cancel, false)];
    }
    let actions = item.actions;
    [
        (actions.install, Verb::Install, true),
        (actions.enable, Verb::Enable, true),
        (actions.disable, Verb::Disable, false),
        (actions.uninstall, Verb::Uninstall, false),
    ]
    .into_iter()
    .filter_map(|(on, verb, primary)| on.then_some((verb, primary)))
    .collect()
}

pub(in crate::screens::extensions) fn verb_label(kind: Kind, verb: Verb, locale: &str) -> &'static str {
    let appearance = matches!(kind, Kind::Theme | Kind::Icons);
    match verb {
        Verb::Install => pick(locale, "Instalar", "Install"),
        Verb::Uninstall if kind == Kind::Mcp => pick(locale, "Remover", "Remove"),
        Verb::Uninstall => pick(locale, "Desinstalar", "Uninstall"),
        Verb::Cancel => pick(locale, "Cancelar", "Cancel"),
        Verb::Enable if kind == Kind::Agent => pick(locale, "Conectar", "Connect"),
        Verb::Disable if kind == Kind::Agent => pick(locale, "Desconectar", "Disconnect"),
        Verb::Enable if appearance => pick(locale, "Ativar", "Activate"),
        Verb::Disable if appearance => pick(locale, "Desativar", "Deactivate"),
        Verb::Enable => pick(locale, "Ativar", "Enable"),
        Verb::Disable => pick(locale, "Desativar", "Disable"),
    }
}

pub(in crate::screens::extensions) fn command(id: &str, verb: Verb, purge: bool) -> (&'static str, Value) {
    match verb {
        Verb::Install => ("extensionInstall", json!({ "id": id })),
        Verb::Cancel => ("extensionCancelInstall", json!({ "id": id })),
        Verb::Uninstall => ("extensionUninstall", json!({ "id": id, "purge": purge })),
        Verb::Enable | Verb::Disable => ("extensionEnable", json!({ "id": id, "enabled": verb == Verb::Enable })),
    }
}

#[cfg(test)]
mod tests {
    use crate::screens::extensions::catalog::ExtensionMetadata;
    use super::{Extension, Kind, State, Verb, needs_confirmation, state_label};

    #[test]
    fn a_disabled_mcp_server_is_labelled_in_the_masculine() {
        let mut server =
            Extension::new("mcp:api".into(), Kind::Mcp, ExtensionMetadata { name: "api", publisher: "", description: "" });
        server.state = State::Disabled;
        assert_eq!(state_label(&server, "pt"), "Desativado");
    }

    #[test]
    fn removing_a_registered_mcp_server_requires_confirmation() {
        assert!(needs_confirmation(Kind::Mcp, Verb::Uninstall));
    }
}
