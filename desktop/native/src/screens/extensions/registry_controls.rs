use crate::design::WindowScope;
use crate::screens::extensions::ui::{ButtonStyle, IconButtonStyle};
use std::collections::HashMap;

use gpui_kit::component::{Disableable as _, switch::Switch};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::catalog::{Extension, State};
use super::registry_forms::strings;
use super::mcp_access::{access_details, access_summary};
use super::{ExtensionsScreen, run_host_command, ui};
use crate::design::{i18n::pick, theme::Theme};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub(super) enum ServerGroup {
    SignedIn,
    NeedsLogin,
    Other,
    Suggested,
}

impl ServerGroup {
    pub(super) fn label(self, locale: &str) -> &'static str {
        match self {
            Self::SignedIn => pick(locale, "Com login", "Signed in"),
            Self::NeedsLogin => pick(locale, "Precisam de login", "Need sign-in"),
            Self::Other => pick(locale, "Outros servidores", "Other servers"),
            Self::Suggested => pick(locale, "Sugestões", "Suggestions"),
        }
    }
}

fn join_names(names: &[String], locale: &str) -> String {
    match names {
        [] => String::new(),
        [only] => only.clone(),
        [rest @ .., last] => format!("{} {} {last}", rest.join(", "), pick(locale, "e", "and")),
    }
}

pub(super) fn server_group(extension: &Extension) -> ServerGroup {
    if extension.state == State::NotInstalled {
        return ServerGroup::Suggested;
    }
    match extension.mcp_server.as_ref().and_then(|server| server["signIn"].as_str()) {
        Some("signed-in") => ServerGroup::SignedIn,
        Some("needs-sign-in") => ServerGroup::NeedsLogin,
        _ => ServerGroup::Other,
    }
}

type ServerProject = (String, Option<String>);

enum ServerTest {
    Pending(u64),
    Completed(Value),
}

#[derive(Default)]
pub(super) struct ServerTests {
    replies: HashMap<ServerProject, ServerTest>,
    expanded: Option<ServerProject>,
    next_request: u64,
}

impl ServerTests {
    pub(super) fn forget_server(&mut self, name: &str) {
        self.replies.retain(|(server, _), _| server != name);
        if self.expanded.as_ref().is_some_and(|(server, _)| server == name) {
            self.expanded = None;
        }
    }

    pub(super) fn retain_unchanged_servers(&mut self, previous: &[Value], current: &[Value]) {
        for server in previous {
            if !current.contains(server) && let Some(name) = server["name"].as_str() {
                self.forget_server(name);
            }
        }
    }

    fn begin_test(&mut self, key: ServerProject) -> u64 {
        self.next_request += 1;
        self.replies.insert(key, ServerTest::Pending(self.next_request));
        self.next_request
    }

    fn accept_reply(&mut self, key: ServerProject, request: u64, reply: Value) {
        if matches!(self.replies.get(&key), Some(ServerTest::Pending(active)) if *active == request) {
            self.replies.insert(key, ServerTest::Completed(reply));
        }
    }
}

pub(super) fn enabled_for_project(record: &Value, path: &str) -> bool {
    !record["disabledProjects"]
        .as_array()
        .is_some_and(|paths| paths.iter().any(|project| project == path))
}

impl ExtensionsScreen {
    fn test_needs_sign_in(&self, name: &str) -> bool {
        matches!(
            self.tests.replies.get(&self.server_project(name)),
            Some(ServerTest::Completed(reply)) if reply["needsSignIn"] == true
        )
    }

    pub(super) fn server_summary(&self, extension: &Extension) -> Option<String> {
        let server = extension.mcp_server.as_ref()?;
        let locale = &self.shown.locale;
        let warnings = self
            .mcp
            .warnings
            .iter()
            .filter(|warning| warning["server"] == server["name"])
            .filter_map(|warning| warning["message"].as_str())
            .collect::<Vec<_>>();
        if !warnings.is_empty() {
            return Some(warnings.join(" "));
        }
        let agents = super::registry_forms::strings(&server["agents"]);
        if !extension.installed() && !agents.is_empty() {
            return Some(format!("{} {}", pick(locale, "Já configurado no", "Already set up in"), join_names(&agents, locale)));
        }
        let project = self.index_root().map(|(_, path)| path);
        let summary = match () {
            _ if !extension.installed() => pick(locale, "Disponível para adicionar.", "Available to add."),
            _ if server["enabled"] != true => pick(locale, "Desligado para todos os agentes.", "Turned off for all agents."),
            _ if project.as_ref().is_some_and(|path| !enabled_for_project(server, path)) => {
                pick(locale, "Desligado neste projeto.", "Turned off in this project.")
            }
            _ if server["scope"] == "project" && server["projectPath"].as_str() != project.as_deref() => {
                pick(locale, "Configurado para outro projeto.", "Configured for another project.")
            }
            _ if server["signIn"] == "needs-sign-in" || self.test_needs_sign_in(&extension.name) => {
                pick(locale, "Entre para usar este servidor.", "Sign in to use this server.")
            }
            _ if self.mcp.access[&extension.name].is_object() => return access_summary(&self.mcp.access[&extension.name], locale),
            _ if server["signIn"] == "signed-in" => pick(locale, "Login concluído.", "Signed in."),
            _ => pick(locale, "Servidor configurado.", "Server configured."),
        };
        Some(summary.to_owned())
    }

    pub(super) fn change_registry(
        &mut self,
        command: &'static str,
        input: Value,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.pending.is_some() {
            return;
        }
        self.pending = Some(format!("mcp:{}", input["name"].as_str().unwrap_or_default()));
        let answer = run_host_command(&self.model, command, input, WindowScope { window, cx });
        cx.spawn(async move |this, cx| {
            let _ = answer.await;
            let _ = this.update(cx, |this, cx| {
                this.pending = None;
                this.reload_mcp_registry(cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn project_control(&self, record: &Value, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let Some((_, path)) = self.index_root().filter(|_| record["scope"] != "project") else {
            return div();
        };
        let project_label = path.clone();
        let name = record["name"].clone();
        let globally_enabled = record["enabled"] == true;
        let enabled = globally_enabled && enabled_for_project(record, &path);
        let label = pick(&self.shown.locale, "Ligado neste projeto", "Enabled in this project");
        div()
            .flex()
            .items_center()
            .flex_wrap()
            .gap(px(8.))
            .child(
                Switch::new("registry-project-toggle")
                    .checked(enabled)
                    .disabled(!globally_enabled || self.pending.is_some())
                    .label(label)
                    .on_change(cx.listener(move |this, enabled: &bool, window, cx| {
                        this.change_registry(
                            "mcpRegistryToggle",
                            json!({"name":name,"projectPath":path,"enabled":enabled}),
                            window,
                            cx,
                        )
                    })),
            )
            .child(ui::line(project_label, theme.muted, theme))
    }

    fn server_project(&self, name: &str) -> ServerProject {
        (name.to_owned(), self.index_root().map(|(_, path)| path))
    }

    pub(super) fn is_server_testing(&self, name: &str) -> bool {
        matches!(self.tests.replies.get(&self.server_project(name)), Some(ServerTest::Pending(_)))
    }

    pub(super) fn test_project_server(&mut self, name: &str, cx: &mut Context<Self>) {
        self.test_server(self.server_project(name), cx);
    }

    fn test_server(&mut self, key: ServerProject, cx: &mut Context<Self>) {
        let mut input = json!({"name":key.0});
        if let Some(path) = &key.1 {
            input["projectPath"] = path.clone().into();
        }
        let answer = self.model.read(cx).call("mcpRegistryTest", input, cx);
        let request = self.tests.begin_test(key.clone());
        self.tests.expanded = None;
        cx.spawn(async move |this, cx| {
            let reply = answer.await.unwrap_or_else(|error| json!({"error":error}));
            let _ = this.update(cx, |this, cx| {
                this.tests.accept_reply(key, request, reply);
                this.reload_mcp_registry(cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn mcp_controls(&self, server: &Value, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = &self.shown.locale;
        let key = self.server_project(server["name"].as_str().unwrap_or_default());
        let access = access_details(&self.mcp.access[&key.0], locale, theme);
        let test_key = key.clone();
        let testing = matches!(self.tests.replies.get(&key), Some(ServerTest::Pending(_)));
        let mut actions = div().flex().gap(px(8.)).child(ui::button(
            "test-server",
            if testing { pick(locale, "Testando…", "Testing…") } else { pick(locale, "Testar", "Test") },
            ButtonStyle { variant: ui::Variant::Secondary, is_small: true, is_disabled: testing, theme },
            cx.listener(move |this, _, _, cx| this.test_server(test_key.clone(), cx)),
        ));
        if let Some((command, label)) = match server["signIn"].as_str() {
            Some("signed-in") => Some(("mcpOAuthSignOut", pick(locale, "Sair", "Sign out"))),
            _ if server["transport"] == "http" => Some(("mcpOAuthStart", pick(locale, "Entrar", "Sign in"))),
            _ => None,
        } {
            let name = key.0.clone();
            actions = actions.child(ui::button(
                "oauth-server",
                label,
                ButtonStyle { variant: ui::Variant::Secondary, is_small: true, is_disabled: self.pending.is_some(), theme },
                cx.listener(move |this, _, window, cx| {
                    this.change_registry(command, json!({"name":name}), window, cx);
                }),
            ));
        }
        let report = self
            .tests
            .replies
            .get(&key)
            .and_then(|report| match report {
                ServerTest::Completed(reply) => Some(reply),
                ServerTest::Pending(_) => None,
            })
            .map(|reply| self.test_report(key, reply, theme, cx));
        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .children(access)
            .child(actions)
            .children(report)
            .child(self.project_control(server, theme, cx))
    }

    fn test_report(&self, key: ServerProject, reply: &Value, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = &self.shown.locale;
        if reply["ok"] != true || !reply["tools"].is_array() {
            let mut messages = strings(&reply["missingVariables"]);
            if !messages.is_empty() {
                messages = vec![format!(
                    "{} · {}",
                    pick(locale, "Variáveis ausentes", "Missing variables"),
                    messages.join(", ")
                )];
            }
            if reply["needsSignIn"] == true && !reply["error"].is_string() {
                messages.push(pick(locale, "Precisa de login.", "Sign-in required.").into());
            }
            if let Some(error) = reply["error"].as_str() {
                messages.push(error.into());
            }
            if messages.is_empty() {
                messages.push(
                    pick(
                        locale,
                        "O host não retornou o resultado do teste.",
                        "The host returned no test result.",
                    )
                    .into(),
                );
            }
            return ui::line(messages.join(" "), theme.warning, theme);
        }
        let tools = reply["tools"].as_array().unwrap();
        let expanded = self.tests.expanded.as_ref() == Some(&key);
        let count = tools.len();
        let label = format!(
            "{count} {}",
            if count == 1 {
                pick(locale, "ferramenta", "tool")
            } else {
                pick(locale, "ferramentas", "tools")
            }
        );
        div()
            .flex()
            .flex_col()
            .items_start()
            .gap(px(4.))
            .child(ui::button_icon(
                "expand-tools",
                IconButtonStyle {
                    glyph: if expanded { "ChevronDown" } else { "ChevronRight" },
                    label,
                    variant: ui::Variant::Ghost,
                    is_disabled: tools.is_empty(),
                    theme,
                },
                cx.listener(move |this, _, _, cx| {
                    this.tests.expanded = (!expanded).then(|| key.clone());
                    cx.notify();
                }),
            ))
            .when(expanded, |body| {
                body.children(tools.iter().filter_map(|tool| {
                    let name = tool["name"].as_str()?;
                    Some(ui::line(
                        match tool["description"].as_str() {
                            Some(description) => format!("{name} · {description}"),
                            None => name.into(),
                        },
                        theme.muted,
                        theme,
                    ))
                }))
            })
    }
}

#[cfg(test)]
mod tests {
    use super::super::catalog::{McpRegistry, mcp_extensions};
    use super::{ServerGroup, ServerTest, ServerTests, server_group};
    use serde_json::json;

    #[test]
    fn groups_registered_servers_by_sign_in_then_lists_suggestions() {
        let servers = [
            json!({"name":"other"}),
            json!({"name":"auth","signIn":"needs-sign-in"}),
            json!({"name":"ready","signIn":"signed-in"}),
        ];
        let suggested = [json!({"name":"catalog"})];
        let grouped = mcp_extensions(
            &McpRegistry {
                servers: &servers,
                curated: &suggested,
                discovered: &[],
            },
        );
        assert_eq!(
            grouped.iter().take(4).map(server_group).collect::<Vec<_>>(),
            [
                ServerGroup::SignedIn,
                ServerGroup::NeedsLogin,
                ServerGroup::Other,
                ServerGroup::Suggested
            ]
        );
    }

    #[test]
    fn agent_names_join_with_the_locale_conjunction() {
        let names = ["Claude Code".to_string(), "Codex".to_string(), "Cursor".to_string()];
        assert_eq!(super::join_names(&names[..1], "pt"), "Claude Code");
        assert_eq!(super::join_names(&names[..2], "pt"), "Claude Code e Codex");
        assert_eq!(super::join_names(&names, "en"), "Claude Code, Codex and Cursor");
    }

    #[test]
    fn registry_changes_preserve_unrelated_reports_and_reject_obsolete_replies() {
        let mut tests = ServerTests::default();
        let original = json!({"name":"docs","projectPath":"/one"});
        let stable = json!({"name":"search"});
        let docs = ("docs".to_string(), Some("/one".to_string()));
        let search = ("search".to_string(), None);
        let first = tests.begin_test(docs.clone());
        let second = tests.begin_test(search.clone());
        tests.accept_reply(search.clone(), second, json!({"ok":true}));
        tests.expanded = Some(search.clone());
        let previous = [original, stable.clone()];
        tests.retain_unchanged_servers(&previous, &previous);
        assert!(matches!(tests.replies.get(&docs), Some(ServerTest::Pending(_))));
        tests.retain_unchanged_servers(&previous, &[stable, json!({"name":"docs","projectPath":"/two"})]);
        assert!(!tests.replies.contains_key(&docs));
        assert_eq!(tests.expanded.as_ref(), Some(&search));
        assert!(matches!(tests.replies.get(&search), Some(ServerTest::Completed(_))));
        let latest = tests.begin_test(docs.clone());
        tests.accept_reply(docs.clone(), first, json!({"ok":false}));
        assert!(matches!(tests.replies.get(&docs), Some(ServerTest::Pending(active)) if *active == latest));
    }
}
