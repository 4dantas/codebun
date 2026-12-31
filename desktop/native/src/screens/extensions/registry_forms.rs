use crate::design::i18n::pick;
use serde_json::{Map, Value, json};

use super::catalog::{flag, text};

const KEYCHAIN_MASK: &str = "••••••••";

#[derive(Debug, PartialEq, Eq)]
pub(super) enum McpFormError {
    InvalidConnectionLine(usize),
    UnclosedArgumentQuote,
}

pub(super) fn parse_env_lines(text: &str) -> Result<Map<String, Value>, McpFormError> {
    text.lines().enumerate()
        .filter(|(_, line)| !line.trim().is_empty())
        .map(|(index, line)| {
            let (key, setting) = line.trim().split_once('=')
                .filter(|(key, _)| !key.trim().is_empty())
                .ok_or(McpFormError::InvalidConnectionLine(index + 1))?;
            Ok((key.trim().to_owned(), setting.into()))
        })
        .collect()
}

fn format_argument(argument: &str) -> String {
    if argument.is_empty() || argument.contains(|character: char| character.is_whitespace() || matches!(character, '"' | '\'' | '\\')) {
        format!("\"{}\"", argument.replace('\\', "\\\\").replace('"', "\\\""))
    } else {
        argument.to_owned()
    }
}

fn parse_arguments(text: &str) -> Result<Vec<String>, McpFormError> {
    let mut arguments = Vec::new();
    let mut characters = text.chars().peekable();
    let mut argument = None::<String>;
    let mut quote = None;
    while let Some(character) = characters.next() {
        match (quote, character) {
            (Some(open_quote), closing_quote) if open_quote == closing_quote => quote = None,
            (None, '"' | '\'') => {
                quote = Some(character);
                argument.get_or_insert_with(String::new);
            }
            (None, whitespace) if whitespace.is_whitespace() => arguments.extend(argument.take()),
            (open_quote, '\\') if open_quote != Some('\'') && characters.peek().is_some_and(|next| {
                let starts_argument = *next == '\'' || next.is_whitespace();
                matches!(next, '\\' | '"') || (open_quote.is_none() && starts_argument)
            }) => argument.get_or_insert_with(String::new).push(characters.next().unwrap()),
            _ => argument.get_or_insert_with(String::new).push(character),
        }
    }
    if quote.is_some() {
        return Err(McpFormError::UnclosedArgumentQuote);
    }
    arguments.extend(argument);
    Ok(arguments)
}

fn secret_place_label(is_in_file: bool, locale: &str) -> &'static str {
    if is_in_file {
        pick(locale, "Guardado em arquivo local", "Saved in a local file")
    } else {
        pick(locale, "Guardado no chaveiro", "Saved in keychain")
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct McpForm {
    pub name: String,
    pub is_editing: bool,
    pub uses_http: bool,
    pub is_project_scoped: bool,
    pub command: String,
    pub arguments: String,
    pub url: String,
    pub environment: String,
    pub description: String,
    pub headers: String,
    pub client_id: String,
    pub client_secret: String,
    pub should_remove_client_secret: bool,
    pub scopes: String,
    pub blanked_keys: Vec<String>,
    pub secrets_in_file: Vec<String>,
    pub enabled: bool,
    pub preserved_settings: Map<String, Value>,
}

impl Default for McpForm {
    fn default() -> Self {
        Self {
            name: String::new(),
            is_editing: false,
            uses_http: false,
            is_project_scoped: false,
            command: String::new(),
            arguments: String::new(),
            url: String::new(),
            environment: String::new(),
            description: String::new(),
            headers: String::new(),
            client_id: String::new(),
            client_secret: String::new(),
            should_remove_client_secret: false,
            scopes: String::new(),
            blanked_keys: Vec::new(),
            secrets_in_file: Vec::new(),
            enabled: true,
            preserved_settings: Map::new(),
        }
    }
}

impl McpForm {
    fn common(server: &Value) -> Self {
        let arguments = server["args"].as_array().map_or_else(String::new, |arguments| {
            arguments.iter().filter_map(Value::as_str).map(format_argument).collect::<Vec<_>>().join(" ")
        });
        Self {
            name: text(server, "name").unwrap_or_default(),
            uses_http: server["transport"] == "http",
            command: text(server, "command").unwrap_or_default(),
            arguments,
            url: text(server, "url").unwrap_or_default(),
            description: text(server, "description").unwrap_or_default(),
            ..Self::default()
        }
    }

    pub fn edit(server: &Value) -> Self {
        let preserved_settings = ["projectPath", "installedAt", "secrets", "disabledProjects", "oauth"]
            .into_iter()
            .filter_map(|key| server.get(key).map(|field| (key.to_owned(), field.clone())))
            .collect();
        Self {
            is_editing: true,
            secrets_in_file: strings(&server["secretsInFile"]),
            is_project_scoped: server["scope"] == "project",
            environment: masked_lines(server, "env"),
            headers: masked_lines(server, "headers"),
            client_id: text(&server["oauth"], "clientId").unwrap_or_default(),
            scopes: strings(&server["oauth"]["scopes"]).join(" "),
            enabled: flag(server, "enabled"),
            preserved_settings,
            ..Self::common(server)
        }
    }

    pub fn discovered(server: &Value) -> Self {
        Self {
            enabled: true,
            is_editing: false,
            blanked_keys: strings(&server["blankedKeys"]),
            ..Self::edit(server)
        }
    }

    fn connection_field(&self) -> &'static str {
        if self.uses_http { "headers" } else { "env" }
    }

    pub fn stored_keys(&self) -> Vec<String> {
        let field = self.connection_field();
        self.preserved_settings
            .get("secrets")
            .map(|secrets| strings(&secrets[field]))
            .unwrap_or_default()
    }

    pub fn curated(server: &Value) -> Self {
        let environment = server["envKeys"].as_array().map_or_else(String::new, |keys| {
            keys.iter()
                .filter_map(Value::as_str)
                .map(|variable| format!("{variable}="))
                .collect::<Vec<_>>()
                .join("\n")
        });
        Self {
            environment,
            ..Self::common(server)
        }
    }

    pub(super) fn server_name(&self) -> String {
        let name = self.name.trim();
        if self.is_editing || !name.contains(char::is_whitespace) {
            return name.to_owned();
        }
        name.split_whitespace().collect::<Vec<_>>().join("-").to_ascii_lowercase()
    }

    pub fn can_save(&self) -> bool {
        self.complete() && self.validate_connection().is_ok()
    }

    fn is_secret_in_file(&self, field: &str, key: &str) -> bool {
        self.secrets_in_file.contains(&format!("{field}/{key}"))
    }

    pub fn saved_client_secret_label(&self, locale: &str) -> &'static str {
        secret_place_label(self.is_secret_in_file("oauth", "clientSecret"), locale)
    }

    pub fn stored_key_lines(&self, locale: &str) -> Vec<String> {
        let field = self.connection_field();
        let (in_file, in_keychain): (Vec<_>, Vec<_>) =
            self.stored_keys().into_iter().partition(|key| self.is_secret_in_file(field, key));
        [(false, in_keychain), (true, in_file)]
            .into_iter()
            .filter(|(_, keys)| !keys.is_empty())
            .map(|(is_in_file, keys)| format!("{} · {}", secret_place_label(is_in_file, locale), keys.join(", ")))
            .collect()
    }

    pub fn complete(&self) -> bool {
        let target = if self.uses_http { &self.url } else { &self.command };
        !self.name.trim().is_empty() && !target.trim().is_empty()
    }

    fn connection_entries(&self) -> Result<Map<String, Value>, McpFormError> {
        parse_env_lines(if self.uses_http { &self.headers } else { &self.environment })
    }

    pub(super) fn validate_connection(&self) -> Result<(), McpFormError> {
        self.connection_entries()?;
        if !self.uses_http {
            parse_arguments(&self.arguments)?;
        }
        Ok(())
    }

    fn write_connection_values(&self, host_fields: &mut Map<String, Value>) -> Result<(), McpFormError> {
        let field = self.connection_field();
        let mut entries = self.connection_entries()?;
        let mut stored = Vec::new();
        for key in self.stored_keys() {
            match entries.get(&key).and_then(Value::as_str) {
                Some(KEYCHAIN_MASK) => {
                    entries.insert(key.clone(), "".into());
                    stored.push(key);
                }
                Some("") => {
                    entries.remove(&key);
                }
                _ => {}
            }
        }
        if !stored.is_empty() {
            host_fields.insert("secrets".into(), json!({(field): stored}));
        }
        if self.is_editing || !entries.is_empty() || !self.uses_http {
            host_fields.insert(field.into(), Value::Object(entries));
        }
        Ok(())
    }

    pub fn has_stored_client_secret(&self) -> bool {
        self.preserved_settings.get("oauth").is_some_and(|oauth| oauth["hasClientSecret"] == true)
    }

    fn had_oauth(&self) -> bool {
        self.has_stored_client_secret() || self.preserved_settings.get("oauth")
            .and_then(|oauth| oauth["clientId"].as_str()).is_some_and(|client_id| !client_id.is_empty())
    }

    pub fn replaces_stored_secret(&self) -> bool {
        if self.uses_http && self.has_stored_client_secret() && !self.client_secret.is_empty() {
            return true;
        }
        let Ok(entries) = self.connection_entries() else { return false };
        self.stored_keys().iter().any(|key| entries.get(key).and_then(Value::as_str)
            .is_some_and(|entry| !entry.is_empty() && entry != KEYCHAIN_MASK))
    }

    fn oauth_input(&self) -> Map<String, Value> {
        let mut oauth = Map::new();
        if !self.client_id.trim().is_empty() {
            oauth.insert("clientId".into(), self.client_id.trim().into());
        }
        if self.should_remove_client_secret {
            oauth.insert("clientSecret".into(), Value::Null);
        } else if !self.client_secret.is_empty() {
            oauth.insert("clientSecret".into(), self.client_secret.clone().into());
        }
        if !self.scopes.trim().is_empty() {
            oauth.insert("scopes".into(), self.scopes.split_whitespace().collect::<Vec<_>>().into());
        }
        oauth
    }

    pub(super) fn input(&self, project_path: Option<&str>) -> Result<Value, McpFormError> {
        let mut input = json!({
            "name": self.server_name(),
            "createOnly": !self.is_editing,
            "enabled": self.enabled,
            "scope": if self.is_project_scoped { "project" } else { "global" },
            "transport": if self.uses_http { "http" } else { "stdio" },
        });
        let host_fields = input.as_object_mut().expect("an object");
        let original_project_path = self.preserved_settings.get("projectPath").and_then(Value::as_str);
        if let Some(path) = original_project_path.or(project_path).filter(|_| self.is_project_scoped) {
            host_fields.insert("projectPath".into(), path.into());
        }
        if let Some(installed_at) = self.preserved_settings.get("installedAt") {
            host_fields.insert("installedAt".into(), installed_at.clone());
        }
        if let Some(projects) = self
            .preserved_settings
            .get("disabledProjects")
            .filter(|_| !self.is_project_scoped)
        {
            host_fields.insert("disabledProjects".into(), projects.clone());
        }
        self.write_connection_values(host_fields)?;
        if self.uses_http {
            let oauth = self.oauth_input();
            if self.had_oauth() || !oauth.is_empty() {
                host_fields.insert("oauth".into(), Value::Object(oauth));
            }
            host_fields.insert("url".into(), self.url.trim().into());
        } else {
            host_fields.insert("command".into(), self.command.trim().into());
            host_fields.insert("args".into(), parse_arguments(&self.arguments)?.into());
        }
        if !self.description.trim().is_empty() {
            host_fields.insert("description".into(), self.description.trim().into());
        }
        Ok(input)
    }
}

pub(super) fn strings(field: &Value) -> Vec<String> {
    field
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn masked_lines(server: &Value, field: &str) -> String {
    let mut entries = server[field].as_object().cloned().unwrap_or_default();
    for key in strings(&server["secrets"][field]) {
        entries.insert(key, KEYCHAIN_MASK.into());
    }
    entries
        .iter()
        .map(|(key, setting)| format!("{key}={}", setting.as_str().unwrap_or_default()))
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_multiword_names_to_server_ids_only_for_new_servers() {
        let mut form = McpForm { name: " Agent   Space ".into(), uses_http: true, ..McpForm::default() };
        let input = form.input(None).unwrap();
        assert_eq!(input["name"], "agent-space");
        assert_eq!(input["createOnly"], true);
        assert!(input.get("oauth").is_none());
        form.name = "My_API".into();
        assert_eq!(form.server_name(), "My_API");
        let edit = McpForm::edit(&json!({"name":"My_API"})).input(None).unwrap();
        assert_eq!(edit["createOnly"], false);
        assert_eq!(edit["name"], "My_API");
    }

    #[test]
    fn imports_agent_commands_without_splitting_arguments_or_losing_blank_keys() {
        let server = json!({"name":"docs","command":"reader","args":["/My Docs"],"env":{"REF":"${REF}","TOKEN":""},"blankedKeys":["TOKEN"]});
        let mut form = McpForm::discovered(&server);
        assert_eq!(form.blanked_keys, ["TOKEN"]);
        assert!(!form.is_editing);
        form.environment = "REF=${REF}\nTOKEN=${DOCS_KEY}".into();
        let input = form.input(Some("/work")).unwrap();
        assert_eq!(input["enabled"], true);
        assert_eq!(input["args"], server["args"]);
        assert_eq!(input["env"], json!({"REF":"${REF}","TOKEN":"${DOCS_KEY}"}));
    }

    #[test]
    fn editing_secrets_keeps_keychain_values_out_of_the_form_and_save_payload() {
        let server = json!({"name":"docs","transport":"http","url":"https://docs","headers":{"Token":"private","Ref":"${REF}"},
            "secrets":{"headers":["Token"]},"oauth":{"clientId":"web","hasClientSecret":true,"scopes":["read","write"]}});
        let form = McpForm::edit(&server);
        assert_eq!(
            parse_env_lines(&form.headers).unwrap(),
            json!({"Ref":"${REF}","Token":KEYCHAIN_MASK}).as_object().unwrap().clone()
        );
        assert_eq!(form.stored_keys(), ["Token"]);
        let input = form.input(None).unwrap();
        assert_eq!(input["headers"], json!({"Token":"","Ref":"${REF}"}));
        assert_eq!(input["oauth"], json!({"clientId":"web","scopes":["read","write"]}));
        assert_eq!(input["secrets"], server["secrets"]);
    }

    #[test]
    fn edit_omits_removed_secrets_and_sends_empty_connection_maps() {
        for (transport, field) in [("http", "headers"), ("stdio", "env")] {
            let mut form = McpForm::edit(&json!({"transport":transport,
                "secrets":{(field):["Kept","Cleared","Deleted","Replaced"]}}));
            let lines = format!("Kept={KEYCHAIN_MASK}\nCleared=\nReplaced=new\nLiteral={KEYCHAIN_MASK}");
            if form.uses_http { form.headers = lines } else { form.environment = lines }
            let input = form.input(None).unwrap();
            assert!(form.replaces_stored_secret());
            assert_eq!(input[field], json!({"Kept":"","Replaced":"new","Literal":KEYCHAIN_MASK}));
            assert_eq!(input["secrets"], json!({(field):["Kept"]}));
            form.headers.clear();
            form.environment.clear();
            assert_eq!(form.input(None).unwrap()[field], json!({}));
            assert!(form.input(None).unwrap().get("secrets").is_none());
        }
    }

    #[test]
    fn editing_oauth_distinguishes_preservation_replacement_and_removal() {
        let mut form = McpForm::edit(&json!({"transport":"http","oauth":{"hasClientSecret":true}}));
        assert_eq!(form.input(None).unwrap()["oauth"], json!({}));
        form.client_secret = "replacement".into();
        assert_eq!(form.input(None).unwrap()["oauth"], json!({"clientSecret":"replacement"}));
        form.should_remove_client_secret = true;
        assert_eq!(form.input(None).unwrap()["oauth"], json!({"clientSecret":null}));
        let mut form = McpForm::edit(&json!({"transport":"http","oauth":{"clientId":"old"}}));
        form.client_id.clear();
        assert_eq!(form.input(None).unwrap()["oauth"], json!({}));
        assert!(McpForm::edit(&json!({"transport":"http"})).input(None).unwrap().get("oauth").is_none());
    }
}

#[cfg(test)]
mod argument_tests {
    use super::{McpForm, McpFormError};
    use serde_json::json;

    #[test]
    fn quoted_arguments_keep_spaces_and_empty_values() {
        let form = McpForm { arguments: r#"--path "/My Docs" ''"#.into(), ..McpForm::default() };
        assert_eq!(form.input(None).unwrap()["args"], json!(["--path", "/My Docs", ""]));
        let server = json!({"args": ["", "space here", "contains ' and \"", r"C:\Docs"]});
        assert_eq!(McpForm::edit(&server).input(None).unwrap()["args"], server["args"]);
    }

    #[test]
    fn invalid_connection_lines_and_unclosed_quotes_prevent_saving() {
        let mut form = McpForm { environment: "GOOD=value\nAPI_KEY".into(), ..McpForm::default() };
        assert_eq!(form.input(None), Err(McpFormError::InvalidConnectionLine(2)));
        form.uses_http = true;
        form.headers = "  =value".into();
        assert_eq!(form.input(None), Err(McpFormError::InvalidConnectionLine(1)));
        form.uses_http = false;
        form.environment.clear();
        form.arguments = r#"--path "unfinished"#.into();
        assert_eq!(form.input(None), Err(McpFormError::UnclosedArgumentQuote));
    }

    #[test]
    fn the_form_names_where_the_secret_is_kept() {
        let form = McpForm::edit(&json!({
            "name": "api", "secrets": {"env": ["TOKEN", "KEY"]}, "secretsInFile": ["env/KEY"],
        }));
        assert_eq!(form.stored_key_lines("pt"), ["Guardado no chaveiro · TOKEN", "Guardado em arquivo local · KEY"]);
        assert_eq!(form.saved_client_secret_label("pt"), "Guardado no chaveiro");
        let with_client_secret = McpForm::edit(&json!({"name": "api", "secretsInFile": ["oauth/clientSecret"]}));
        assert_eq!(with_client_secret.saved_client_secret_label("pt"), "Guardado em arquivo local");
    }

    #[test]
    fn enter_saves_only_a_form_the_save_button_would_accept() {
        let mut form = McpForm { name: "api".into(), ..McpForm::default() };
        assert!(!form.can_save());
        form.command = "echo".into();
        assert!(form.can_save());
        form.environment = "broken line".into();
        assert!(!form.can_save());
    }
}
