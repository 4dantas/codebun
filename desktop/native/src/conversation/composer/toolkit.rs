use gpui_kit::component::menu::{DropdownMenu as _, PopupMenu, PopupMenuItem};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::Value;

use super::{Chip, Composer, chevrons, icon, list, text, tip};
use crate::design::i18n::pick;
use crate::shell::screen_requests::{DocumentRef, ScreenRequest};
use crate::design::theme::Theme;

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Action {
    Insert(String),
    Open(String),
    ManageServers,
    ManageSkills,
    Nothing,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Entry {
    pub group: Option<&'static str>,
    pub label: String,
    pub icon: &'static str,
    pub action: Action,
}

pub(super) fn entries(resources: &Value, locale: &str) -> Vec<Entry> {
    let mut entries = Vec::new();
    let field = |item: &Value, key: &str| text(item, key).unwrap_or_default();
    let mut group = |key: &str, heading: &'static str, limit: usize, make: &dyn Fn(&Value) -> (String, &'static str, Action)| {
        for (index, item) in list(resources, key).iter().take(limit).enumerate() {
            let (label, icon, action) = make(item);
            entries.push(Entry { group: (index == 0).then_some(heading), label, icon, action });
        }
    };
    group("/particularities", pick(locale, "Particularidades", "Traits"), 20, &|item| {
        let title = item.pointer(&format!("/title/{locale}")).and_then(Value::as_str).unwrap_or_default();
        let icon = match field(item, "icon").as_str() {
            "layers" => "Layers",
            "brain" => "Brain",
            "shield" => "Shield",
            "terminal" => "SquareTerminal",
            "plug" => "Plug",
            _ => "Zap",
        };
        let action = text(item, "actionText").map_or(Action::Nothing, Action::Insert);
        (title.to_owned(), icon, action)
    });
    group("/skills", "Skills", 20, &|item| {
        (field(item, "name"), "Zap", Action::Insert(field(item, "trigger")))
    });
    group("/commands", pick(locale, "Comandos nativos", "Native commands"), 20, &|item| {
        (format!("/{}", field(item, "name")), "SquareSlash", Action::Insert(format!("/{}", field(item, "name"))))
    });
    group("/agents", pick(locale, "Subagentes", "Subagents"), 20, &|item| {
        (field(item, "name"), "Bot", Action::Insert(field(item, "name")))
    });
    group("/instructions", pick(locale, "Regras e instruções", "Rules and instructions"), usize::MAX, &|item| {
        (field(item, "name"), "FileText", Action::Open(field(item, "path")))
    });
    group("/mcp", pick(locale, "Servidores MCP", "MCP servers"), 20, &|server| {
        let name = field(server, "name");
        let action = if name != "import" && name.chars().all(|letter| letter.is_ascii_alphanumeric() || matches!(letter, '-' | '_')) {
            Action::Insert(format!("/mcp {name}"))
        } else {
            Action::Insert("/mcp".into())
        };
        (name, "Plug", action)
    });
    entries.push(Entry {
        group: Some(pick(locale, "Gerenciar", "Manage")),
        label: pick(locale, "Servidores MCP", "MCP servers").to_owned(),
        icon: "Server",
        action: Action::ManageServers,
    });
    entries.push(Entry {
        group: None,
        label: "Skills".to_owned(),
        icon: "Zap",
        action: Action::ManageSkills,
    });
    entries
}

impl Composer {
    pub(super) fn toolkit(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let locale = self.view.locale.clone();
        let resources = self.resources.get(&self.view.toolkit);
        let count = resources.map_or(0, super::toolkit_count);
        let entries = entries(resources.unwrap_or(&Value::Null), &locale);
        let composer = cx.entity().downgrade();
        let icon_size = theme.icon.sm;
        Chip::new("composer-toolkit", theme, theme.muted)
            .child(icon("Layers", theme.icon.xs))
            .when(count > 0, |chip| chip.child(count.to_string()))
            .child(chevrons(theme))
            .tooltip(tip(pick(
                &locale,
                "Skills, comandos, regras e particularidades do agente selecionado",
                "Skills, commands, rules and traits of the selected agent",
            )))
            .toolbar_focus(pick(&locale, "Ferramentas do agente", "Agent tools"), theme)
            .dropdown_menu_with_anchor(Anchor::BottomLeft, move |menu: PopupMenu, _, _| {
                entries.iter().fold(menu.scrollable(true).max_h(px(420.)).min_w(px(260.)), |mut menu, entry| {
                    if let Some(heading) = entry.group {
                        menu = menu.item(PopupMenuItem::label(heading));
                    }
                    let (composer, action) = (composer.clone(), entry.action.clone());
                    let item = PopupMenuItem::new(entry.label.clone()).icon(icon(entry.icon, icon_size));
                    if action == Action::Nothing {
                        return menu.item(item.disabled(true));
                    }
                    menu.item(item.on_click(
                        move |_, window, cx| {
                            let action = action.clone();
                            let _ = composer.update(cx, |_, cx| {
                                cx.defer_in(window, move |this, window, cx| match action {
                                    Action::Insert(piece) => this.insert_at_caret(&piece, true, window, cx),
                                    Action::Open(path) => {
                                        let document = DocumentRef { path, line: None, reveal: false };
                                        ScreenRequest::OpenDocument(document).emit(&this.model, cx);
                                    }
                                    Action::ManageServers => ScreenRequest::ManageServers.emit(&this.model, cx),
                                    Action::ManageSkills => ScreenRequest::ManageSkills.emit(&this.model, cx),
                                    Action::Nothing => {}
                                });
                            });
                        },
                    ))
                })
            })
    }
}

#[cfg(test)]
mod tests {
    use super::{Action, entries};
    use serde_json::json;

    #[test]
    fn server_entries_insert_the_connection_menu_command() {
        let servers = entries(&json!({"mcp": [{"name":"agent-space"}, {"name":"import path"}]}), "pt");
        assert_eq!(servers[0].action, Action::Insert("/mcp agent-space".into()));
        assert_eq!(servers[1].action, Action::Insert("/mcp".into()));
    }

    #[test]
    fn each_group_has_one_heading_and_its_action() {
        let all = entries(&json!({"skills": [{"name": "a", "trigger": "$a"}, {"name": "b", "trigger": "$b"}],
            "instructions": [{"name": "AGENTS.md", "path": "/p/AGENTS.md"}]}), "en");
        assert_eq!(all.iter().map(|e| e.group).collect::<Vec<_>>(), [Some("Skills"), None, Some("Rules and instructions"), Some("Manage"), None]);
        assert_eq!(all[4].action, Action::ManageSkills);
        assert_eq!(all[1].action, Action::Insert("$b".into()));
        assert_eq!(all[2].action, Action::Open("/p/AGENTS.md".into()));
    }
}
