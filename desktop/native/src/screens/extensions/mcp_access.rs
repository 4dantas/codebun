use gpui_kit::*;
use serde_json::Value;

use super::registry_forms::strings;
use super::ui::{self, Tone};
use crate::design::{i18n::pick, theme::Theme};

fn session_tone(session: &Value) -> Tone {
    match session["state"].as_str() {
        Some("connected") => Tone::Success,
        Some("tools" | "pending" | "reload") => Tone::Info,
        Some("failed" | "needs-auth") => Tone::Warning,
        _ => Tone::Neutral,
    }
}

fn no_sessions(locale: &str) -> &'static str {
    pick(locale, "Sem sessões com este MCP", "No sessions with this MCP")
}

pub(super) fn access_summary(access: &Value, locale: &str) -> Option<String> {
    let sessions = access["sessions"].as_array()?;
    let Some(session) = sessions.iter().find(|session| session_tone(session) == Tone::Warning).or_else(|| sessions.first()) else {
        return Some(no_sessions(locale).to_owned());
    };
    Some(format!("{} · {}", session["label"].as_str()?, session["agent"].as_str()?))
}

fn session_row(session: &Value, theme: &Theme) -> Option<Div> {
    let label = session["label"].as_str()?.to_owned();
    let agent = session["agent"].as_str()?.to_owned();
    let workspace = session["workspace"].as_str()?.to_owned();
    Some(div()
        .flex()
        .flex_wrap()
        .items_center()
        .gap(px(8.))
        .child(ui::badge(label, session_tone(session), theme))
        .child(ui::line(agent, theme.fg, theme))
        .child(ui::line(workspace, theme.muted, theme)))
}

pub(super) fn access_details(access: &Value, locale: &str, theme: &Theme) -> Option<Div> {
    let workspace = access["workspace"].as_str()?.to_owned();
    let agents = strings(&access["eligible"]);
    let eligible = if agents.is_empty() {
        pick(locale, "Nenhum neste projeto", "None in this project").to_owned()
    } else {
        agents.join(", ")
    };
    let sessions = access["sessions"].as_array()?;
    let mut details = div()
        .flex()
        .flex_col()
        .gap(px(8.))
        .pb(px(8.))
        .child(ui::labeled_value(pick(locale, "Projeto atual", "Current project"), workspace, theme))
        .child(ui::labeled_value(pick(locale, "Disponível para", "Available to"), eligible, theme))
        .child(div().mt(px(8.)).child(ui::line(pick(locale, "Sessões", "Sessions"), theme.fg, theme)));
    if sessions.is_empty() {
        details = details.child(ui::line(no_sessions(locale), theme.muted, theme));
    }
    Some(details.children(sessions.iter().filter_map(|session| session_row(session, theme))))
}

#[cfg(test)]
mod tests {
    use super::access_summary;
    use serde_json::{Value, json};

    #[test]
    fn eligible_agents_are_not_connected_sessions() {
        let access = json!({"eligible":["Codex"],"sessions":[]});
        assert_eq!(access_summary(&access, "pt").as_deref(), Some("Sem sessões com este MCP"));
        assert_eq!(access_summary(&Value::Null, "pt"), None);
    }

    #[test]
    fn highlights_failed_sessions_even_when_another_agent_connected() {
        let access = json!({"sessions":[
            {"state":"connected","label":"Conectado","agent":"Claude Code"},
            {"state":"failed","label":"Falha na conexão","agent":"Lia"}
        ]});
        assert_eq!(access_summary(&access, "pt").as_deref(), Some("Falha na conexão · Lia"));
    }
}
