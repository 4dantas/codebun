use crate::screens::extensions::catalog::ExtensionMetadata;
use serde_json::{Value, json};

use crate::design::i18n::pick;

use super::{Actions, Extension, Kind, State, Verb, flag, text};

const ID_PREFIX: &str = "language:";

pub(in crate::screens::extensions) const SEARCH_KEYWORDS: [&str; 3] = ["lsp", "linguagem", "language"];

#[derive(Clone, Debug, PartialEq)]
pub(in crate::screens::extensions) struct LanguageServer {
    pub found_path: Option<String>,
    pub file_extensions: Vec<String>,
    pub install_command: Option<String>,
    pub error: Option<String>,
}

struct BuiltinProfile {
    server_id: &'static str,
    publisher: &'static str,
    languages: [&'static str; 2],
    manual_install_command: &'static str,
}

const BUILTIN_PROFILES: [BuiltinProfile; 4] = [
    BuiltinProfile {
        server_id: "typescript",
        publisher: "typescript-language-server",
        languages: ["TypeScript e JavaScript", "TypeScript and JavaScript"],
        manual_install_command: "npm install -g typescript-language-server typescript",
    },
    BuiltinProfile {
        server_id: "rust",
        publisher: "rust-analyzer",
        languages: ["Rust", "Rust"],
        manual_install_command: "rustup component add rust-analyzer",
    },
    BuiltinProfile {
        server_id: "python",
        publisher: "basedpyright",
        languages: ["Python", "Python"],
        manual_install_command: "npm install -g basedpyright",
    },
    BuiltinProfile {
        server_id: "go",
        publisher: "gopls",
        languages: ["Go", "Go"],
        manual_install_command: "go install golang.org/x/tools/gopls@latest",
    },
];

fn words(server: &Value, key: &str) -> Vec<String> {
    server[key].as_array().into_iter().flatten().filter_map(|word| word.as_str().map(str::to_owned)).collect()
}

fn description(profile: &BuiltinProfile, file_extensions: &[String], locale: &str) -> String {
    let languages = pick(locale, profile.languages[0], profile.languages[1]);
    let files = file_extensions.iter().map(|extension| format!(".{extension}")).collect::<Vec<_>>().join(", ");
    let template = pick(
        locale,
        "Erros, autocompletar, dica de parâmetros e ir para definição em {languages} ({files}).",
        "Errors, completion, parameter hints and go to definition for {languages} ({files}).",
    );
    template.replace("{languages}", languages).replace("{files}", &files)
}

fn state_of(server: &Value, details: &LanguageServer) -> State {
    match () {
        _ if flag(server, "installing") => State::Installing,
        _ if details.found_path.is_none() => State::NotInstalled,
        _ if !flag(server, "enabled") => State::Disabled,
        _ if details.error.is_some() => State::Attention,
        _ => State::Enabled,
    }
}

fn problem_of(state: State, profile: &BuiltinProfile, details: &LanguageServer, locale: &str) -> Option<String> {
    match state {
        State::NotInstalled if details.install_command.is_none() => {
            let instruction = pick(locale, "Instale pelo terminal:", "Install it from a terminal:");
            Some(format!("{instruction} {}", profile.manual_install_command))
        }
        State::NotInstalled | State::Attention => details.error.clone(),
        _ => None,
    }
}

fn language_extension(server: &Value, profile: &BuiltinProfile, locale: &str) -> Extension {
    let install_command = words(server, "installCommand");
    let details = LanguageServer {
        found_path: text(server, "found"),
        file_extensions: words(server, "extensions"),
        install_command: (!install_command.is_empty()).then(|| install_command.join(" ")),
        error: text(server, "error"),
    };
    let mut extension = Extension::new(
        format!("{ID_PREFIX}{}", profile.server_id),
        Kind::Language,
        ExtensionMetadata {
            name: &text(server, "name").unwrap_or_else(|| profile.server_id.to_owned()),
            publisher: profile.publisher,
            description: &description(profile, &details.file_extensions, locale),
        },
    );
    extension.state = state_of(server, &details);
    extension.actions = Actions {
        install: matches!(extension.state, State::NotInstalled | State::Attention) && details.install_command.is_some(),
        uninstall: false,
        enable: extension.state == State::Disabled,
        disable: matches!(extension.state, State::Enabled | State::Attention),
    };
    extension.problem = problem_of(extension.state, profile, &details, locale);
    extension.language = Some(details);
    extension
}

pub(in crate::screens::extensions) fn language_extensions(servers: &[Value], locale: &str) -> Vec<Extension> {
    servers
        .iter()
        .filter(|server| flag(server, "builtin"))
        .filter_map(|server| {
            let profile = BUILTIN_PROFILES.iter().find(|profile| server["id"] == profile.server_id)?;
            Some(language_extension(server, profile, locale))
        })
        .collect()
}

pub(in crate::screens::extensions) fn language_command(extension_id: &str, verb: Verb) -> Value {
    let server_id = extension_id.strip_prefix(ID_PREFIX).unwrap_or(extension_id);
    match verb {
        Verb::Install => json!({ "id": "lsp", "name": "install", "input": { "id": server_id } }),
        _ => json!({ "id": "lsp", "name": "configure", "input": { "id": server_id, "enabled": verb == Verb::Enable } }),
    }
}
