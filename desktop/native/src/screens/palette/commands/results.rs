mod search;
pub(super) use search::{file_section, text_section, session_section, task_section};

use super::*;

pub(super) fn slash_sections(input: &Input, line: &str) -> Vec<Section> {
    let locale = input.locale;
    let name = line.split_whitespace().next().unwrap_or(line);
    let mut send = Row::new("run", "CornerDownLeft", line, RowAction::Call("submit", json!({ "text": line })));
    send.hint = pick(locale, "Enviar", "Send").into();
    send.mono = true;
    let mut rows = vec![send];
    if !input.query.contains(' ') {
        rows.extend(
            input
                .commands
                .iter()
                .map(|command| &command.0)
                .filter(|row| row.id.starts_with(name) && row.id != line)
                .map(without_heading),
        );
    }
    vec![Section { scope: Scope::Commands, labelled: false, rows, score: 0 }]
}

pub(super) fn line_sections(input: &Input, line: &str) -> Vec<Section> {
    let locale = input.locale;
    let active = input.files.active.as_deref();
    let rows = match (active, line.parse::<u32>()) {
        (Some(path), Ok(line)) if line > 0 => {
            let title = pick(locale, "Ir para a linha {line} de {name}", "Go to line {line} of {name}")
                .replace("{line}", &line.to_string())
                .replace("{name}", basename(path));
            vec![Row::new("line", "CornerDownLeft", title, RowAction::Open(path.to_owned(), Some(line)))]
        }
        _ => Vec::new(),
    };
    if rows.is_empty() {
        return Vec::new();
    }
    vec![Section { scope: Scope::Files, labelled: false, rows, score: 0 }]
}

pub(super) fn command_sections(input: &Input, text: &str, scope: Option<Scope>) -> Vec<Section> {
    let mut sections = Vec::new();
    let is_view = |row: &Row| row.id.starts_with("view:");
    let mut ranked: Vec<(&Row, usize)> = input
        .commands
        .iter()
        .map(|command| &command.0)
        .map(|row| (row, if text.is_empty() { 1 } else { rank(text, &row.title, &row.hint, &row.keywords) }))
        .collect();
    ranked.sort_by_key(|(_, score)| std::cmp::Reverse(*score));
    let best = ranked.first().map_or(0, |(_, score)| *score);
    ranked.retain(|(_, score)| *score > 0 && *score * 2 >= best);
    if let Some(narrowed) = scope {
        if matches!(narrowed, Scope::Commands | Scope::Views) {
            let rows = ranked
                .iter()
                .map(|(row, _)| {
                    let mut row = (*row).clone();
                    if !text.is_empty() {
                        row.heading.clear();
                    }
                    row
                })
                .collect();
            sections.push(Section { scope: Scope::Commands, labelled: true, rows, score: 0 });
        }
    } else if text.is_empty() {
        let rows = COMMANDS_BEFORE_TYPING
            .iter()
            .filter_map(|id| input.commands.iter().find(|command| command.0.id == *id))
            .map(|command| without_heading(&command.0))
            .collect();
        sections.push(Section { scope: Scope::Commands, labelled: true, rows, score: 0 });
    } else {
        for (group, views) in [(Scope::Commands, false), (Scope::Views, true)] {
            let rows: Vec<Row> =
                ranked.iter().filter(|(row, _)| is_view(row) == views).map(|(row, _)| without_heading(row)).collect();
            let first = rows.first().map(|row| format!("{} {}", row.title, row.keywords)).unwrap_or_default();
            sections.push(Section { scope: group, labelled: true, rows, score: closeness(text, &first).max(1) });
        }
    }
    sections
}

pub(super) fn limit_each_group(sections: &mut [Section], input: &Input, text: &str, first: Option<Scope>) {
    let locale = input.locale;
    for section in sections {
        let total = match section.scope {
            Scope::Commands if text.is_empty() => input.commands.len(),
            Scope::Sessions if input.sessions.query == text => input.sessions.total,
            _ => section.rows.len(),
        };
        let limit = if Some(section.scope) == first { ROWS_IN_FIRST_GROUP } else { ROWS_PER_GROUP };
        if total <= limit && total == section.rows.len() {
            continue;
        }
        let to = if section.scope == Scope::Views { Scope::Commands } else { section.scope };
        section.rows.truncate(limit);
        let label = format!("{} ({total})", pick(locale, "Ver todos", "See all"));
        let id = format!("more:{:?}", section.scope);
        section.rows.push(Row::new(id, "Ellipsis", label, RowAction::Narrow(to)));
    }
}

pub fn sections(input: &Input) -> Vec<Section> {
    let locale = input.locale;
    let (scope, text) = match read_query(input.query, input.is_literal) {
        Query::Slash(line) => return slash_sections(input, line),
        Query::Line(line) => return line_sections(input, line),
        Query::Search(scope, text) => (scope.or(input.only), text),
    };
    if scope == Some(Scope::Symbols) {
        return input
            .files
            .symbols
            .section(text, locale)
            .into_iter()
            .map(|rows| Section { scope: Scope::Symbols, labelled: true, rows, score: 0 })
            .collect();
    }
    let wants = |group| scope.is_none_or(|scope| scope == group);
    let mut all = Vec::new();
    if wants(Scope::Files) {
        all.push(file_section(input, text));
    }
    if wants(Scope::Text) {
        all.push(text_section(input, text, scope));
    }
    if wants(Scope::Sessions) {
        all.push(session_section(input, text));
    }
    if wants(Scope::Tasks) && (!text.is_empty() || scope.is_some()) {
        all.push(task_section(input, text));
    }
    all.extend(command_sections(input, text, scope));

    all.retain(|section| !section.rows.is_empty());
    let first = input.files_first.then_some(Scope::Files);
    all.sort_by_key(|section| {
        (Some(section.scope) != first, std::cmp::Reverse(if text.is_empty() { 0 } else { section.score }))
    });
    if scope.is_none() {
        limit_each_group(&mut all, input, text, first);
    }
    all
}

pub(super) fn without_heading(row: &Row) -> Row {
    Row { heading: String::new(), ..row.clone() }
}
