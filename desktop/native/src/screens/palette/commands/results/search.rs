use super::*;

pub(in super::super) fn file_section(input: &Input, text: &str) -> Section {
    let (name, line) = file_query(text);
    let (asked, found) = &input.files.paths;
    let paths = found.iter().filter(|path| asked == name || fold(path).contains(&fold(name)));
    let recent = input.files.recent.iter().filter(|_| name.is_empty());
    let mut seen = std::collections::HashSet::new();
    let rows: Vec<Row> = recent
        .chain(paths)
        .filter(|path| seen.insert(path.as_str()))
        .map(|path| {
            let folder = path.ends_with('/');
            let mut row = Row::new(
                format!("file:{path}"),
                if folder { "Folder" } else { "File" },
                basename(path),
                RowAction::Open(path.clone(), line),
            );
            row.hint = dirname(path).into();
            row.mono = true;
            row
        })
        .collect();
    let score = closeness(name, found.first().map_or("", |path| basename(path))).max(1);
    Section { scope: Scope::Files, labelled: true, rows, score }
}

pub(in super::super) fn text_section(input: &Input, text: &str, scope: Option<Scope>) -> Section {
    let (asked, found) = &input.files.text;
    let rows = found
        .iter()
        .filter(|hit| asked == text || contains(text, &hit.text))
        .map(|hit| {
            let id = format!("text:{}:{}:{}", hit.path, hit.line, hit.column);
            let mut row = Row::new(id, "TextSearch", hit.text.trim(), RowAction::Open(hit.path.clone(), Some(hit.line)));
            row.mono = true;
            match scope {
                Some(_) => {
                    row.detail = format!(":{}", hit.line);
                    row.heading = hit.path.clone();
                }
                None => row.detail = format!("{}:{}", basename(&hit.path), hit.line),
            }
            row
        })
        .collect();
    Section { scope: Scope::Text, labelled: true, rows, score: 1 }
}

pub(in super::super) fn session_section(input: &Input, text: &str) -> Section {
    let locale = input.locale;
    let SessionMatches { query: asked, results: found, total } = input.sessions;
    let sessions: Vec<&Session> = found
        .iter()
        .filter(|session| asked == text || contains(text, &format!("{} {}", session.title, session.snippet)))
        .collect();
    let mut rows: Vec<_> = sessions
        .iter()
        .map(|session| {
            let title = match session.title.is_empty() {
                true => pick(locale, "Sem título", "Untitled").to_owned(),
                false => session.title.clone(),
            };
            let mut row =
                Row::new(format!("session:{}", session.id), "MessagesSquare", title, RowAction::OpenSession(session.id.clone()));
            row.hint = session.snippet.clone();
            row.detail = session.when.clone();
            row
        })
        .collect();
    if asked == text && sessions.len() < *total {
        let label = format!("{} ({}/{total})", pick(locale, "Carregar mais", "Load more"), sessions.len());
        rows.push(Row::new("more-sessions", "Ellipsis", label, RowAction::MoreSessions));
    }
    let score = closeness(text, sessions.first().map_or("", |session| &session.title)).max(1);
    Section { scope: Scope::Sessions, labelled: true, rows, score }
}

pub(in super::super) fn task_section(input: &Input, text: &str) -> Section {
    let locale = input.locale;
    let field = |task: &Value, key: &str| task[key].as_str().unwrap_or_default().to_owned();
    let rows: Vec<Row> = input
        .tasks
        .iter()
        .rev()
        .filter(|task| contains(text, &format!("{} {}", field(task, "prompt"), field(task, "result"))))
        .map(|task| {
            let prompt = field(task, "prompt");
            let name = prompt.trim().lines().next().unwrap_or_default().to_owned();
            let id = field(task, "id");
            let mut row = Row::new(format!("task:{id}"), "Bot", name, RowAction::Task(id));
            row.detail = task_state(&field(task, "state"), locale).into();
            row
        })
        .collect();
    let score = closeness(text, rows.first().map_or("", |row| &row.title)).max(1);
    Section { scope: Scope::Tasks, labelled: true, rows, score }
}
