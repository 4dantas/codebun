use crate::host::store::Message;

use super::blocks::{ToolKind, ToolState, ToolStep};
pub(crate) use super::blocks::{duration, is_agent_row, is_subagent_to_principal};

pub fn sender_field<'a>(row: &'a Message, key: &str) -> Option<&'a str> {
    row.sender.as_ref()?.get(key)?.as_str()
}

pub fn is_notice(row: &Message) -> bool {
    row.role == "system" && row.sender.is_none()
}

pub fn is_long(text: &str) -> bool {
    text.chars().count() > 1200 || text.split('\n').count() > 12
}

pub fn split_middle(text: &str) -> (&str, &str) {
    let chars = text.chars().count();
    let cut = match text.rfind('/') {
        Some(slash) if slash > 0 && text[slash..].chars().count() <= 32 => slash,
        _ => text.char_indices().nth(chars.saturating_sub(12)).map_or(0, |(at, _)| at),
    };
    text.split_at(cut)
}

pub fn step_label(step: &ToolStep, state: ToolState, locale: &str) -> String {
    let target = step.target.as_deref().filter(|target| !target.is_empty());
    let outcome = match state {
        ToolState::Failed => Some(("Falhou", "Failed")),
        ToolState::Cancelled => Some(("Cancelado", "Cancelled")),
        ToolState::Stale => Some(("Sem confirmação", "Unconfirmed")),
        _ => None,
    };
    if let Some((portuguese, english)) = outcome {
        return format!("{} · {}", crate::design::i18n::pick(locale, portuguese, english), target.unwrap_or(&step.title));
    }
    if let Some(progress) = &step.progress {
        let verb = if matches!(state, ToolState::Running | ToolState::Stale) { progress } else { &step.title };
        return target.map_or_else(|| verb.clone(), |target| format!("{verb} {target}"));
    }
    let verb = |portuguese, english| crate::design::i18n::pick(locale, portuguese, english);
    let verbs = match step.kind {
        Some(ToolKind::Read) => Some((verb("Lendo", "Reading"), verb("Leu", "Read"))),
        Some(ToolKind::Search) => Some((verb("Buscando", "Searching"), verb("Buscou", "Searched"))),
        Some(ToolKind::List) => Some((verb("Listando", "Listing"), verb("Listou", "Listed"))),
        Some(ToolKind::Run) => Some((verb("Executando", "Running"), verb("Executou", "Ran"))),
        Some(ToolKind::Edit) => Some((verb("Editando", "Editing"), verb("Editou", "Edited"))),
        Some(ToolKind::Write) => Some((verb("Criando", "Creating"), verb("Criou", "Created"))),
        Some(ToolKind::Web) => Some((verb("Pesquisando", "Browsing"), verb("Pesquisou", "Browsed"))),
        Some(ToolKind::Delegate) => Some((verb("Delegando", "Delegating"), verb("Delegou", "Delegated"))),
        _ => None,
    };
    match (verbs, target) {
        (Some((now, done)), _) => {
            let verb = if matches!(state, ToolState::Running | ToolState::Stale) { now } else { done };
            format!("{verb} {}", target.unwrap_or(&step.title))
        }
        (None, Some(target)) => format!("{} · {target}", step.title),
        (None, None) => step.title.clone(),
    }
}

pub fn clock(at: &str, locale: &str) -> String {
    clock_in(at, locale, &chrono::Local)
}

fn clock_in<Tz: chrono::TimeZone>(at: &str, locale: &str, zone: &Tz) -> String {
    use chrono::Timelike as _;
    let Ok(at) = chrono::DateTime::parse_from_rfc3339(at) else {
        return String::new();
    };
    let local = at.with_timezone(zone);
    let (hours, minutes) = (local.hour(), local.minute());
    if locale != "en" {
        format!("{hours:02}:{minutes:02}")
    } else {
        let twelve = if hours % 12 == 0 { 12 } else { hours % 12 };
        format!("{twelve:02}:{minutes:02} {}", if hours < 12 { "AM" } else { "PM" })
    }
}

#[cfg(test)]
mod tests {
    use super::{clock_in, duration, is_long, split_middle, step_label};
    use crate::conversation::chat::blocks::{ToolKind, ToolState, ToolStep};

    #[test]
    fn labels_and_times_read_like_the_page() {
        let step = ToolStep { title: "Read a.ts".into(), kind: Some(ToolKind::Read), target: Some("src/a.ts".into()), ..ToolStep::default() };
        assert_eq!(step_label(&step, ToolState::Running, "pt"), "Lendo src/a.ts");
        assert_eq!(step_label(&step, ToolState::Failed, "en"), "Failed · src/a.ts");
        let other = ToolStep { title: "mcp".into(), target: Some("x".into()), ..ToolStep::default() };
        assert_eq!(step_label(&other, ToolState::Done, "en"), "mcp · x");
        let codebun = ToolStep {
            title: "Incorporou as mudanças de".into(),
            progress: Some("Incorporando as mudanças de".into()),
            server: Some("codebun".into()),
            target: Some("Iris".into()),
            ..ToolStep::default()
        };
        assert_eq!(step_label(&codebun, ToolState::Running, "pt"), "Incorporando as mudanças de Iris");
        assert_eq!(step_label(&codebun, ToolState::Done, "pt"), "Incorporou as mudanças de Iris");
        let third_party = ToolStep { title: "context7 · Resolve library id".into(), server: Some("context7".into()), ..ToolStep::default() };
        assert_eq!(step_label(&third_party, ToolState::Done, "en"), "context7 · Resolve library id");
        assert_eq!(duration(12), "12s");
        assert_eq!(duration(185), "3min 5s");
        assert_eq!(duration(3720), "1h 2min");
        let (brasilia, utc) = (chrono::FixedOffset::west_opt(3 * 3600).unwrap(), chrono::Utc);
        assert_eq!(clock_in("2026-12-02T11:46:00.000Z", "pt", &brasilia), "08:46");
        assert_eq!(clock_in("2026-12-02T13:05:00.000Z", "en", &utc), "01:05 PM");
        assert_eq!(clock_in("2026-12-02T00:05:00.000Z", "en", &utc), "12:05 AM");
        assert_eq!(clock_in("bad", "en", &utc), "");
        assert_eq!(split_middle("src/deep/file.ts"), ("src/deep", "/file.ts"));
        assert!(is_long(&"x\n".repeat(13)) && !is_long("short"));
    }
}
