use super::*;

pub fn excerpt(text: &Rope, range: Range<usize>, path: &str, shown: &str) -> Excerpt {
    let range = range.start.min(text.len())..range.end.min(text.len());
    let start = text.offset_to_point(range.start).row;
    let mut end = text.offset_to_point(range.end).row;
    if !range.is_empty() && end > start && text.line_start_offset(end) == range.end {
        end -= 1;
    }
    let whole = text.to_string();
    let lines = if range.is_empty() {
        whole[text.line_start_offset(start)..text.line_end_offset(start)].trim_end_matches('\r')
    } else {
        whole[range].trim_end_matches(['\n', '\r'])
    };
    Excerpt { path: path.to_owned(), shown: shown.to_owned(), start: start + 1, end: end + 1, text: lines.to_owned() }
}

pub fn label(excerpt: &Excerpt) -> String {
    let name = basename(&excerpt.path);
    if excerpt.start == excerpt.end {
        format!("{name}:{}", excerpt.start)
    } else {
        format!("{name}:{}-{}", excerpt.start, excerpt.end)
    }
}

pub(super) fn lines(excerpt: &Excerpt, locale_code: &str) -> String {
    if excerpt.start == excerpt.end {
        format!("{} {}", pick(locale_code, "linha", "line"), excerpt.start)
    } else {
        format!("{} {}-{}", pick(locale_code, "linhas", "lines"), excerpt.start, excerpt.end)
    }
}

pub fn attachment_body(excerpt: &Excerpt, locale_code: &str) -> String {
    let longest = excerpt.text.split(|c| c != '`').map(str::len).max().unwrap_or(0);
    let fence = "`".repeat(longest.max(2) + 1);
    let language = basename(&excerpt.path).rsplit_once('.').map_or("", |(_, extension)| extension);
    format!("{}, {}:\n{fence}{language}\n{}\n{fence}", excerpt.shown, lines(excerpt, locale_code), excerpt.text)
}

pub(super) fn excerpt_payload(excerpt: &Excerpt, locale_code: &str) -> Value {
    json!({ "label": label(excerpt), "text": attachment_body(excerpt, locale_code) })
}

pub fn edit_prompt(instruction: &str, name: &str, excerpt: &Excerpt, locale_code: &str) -> String {
    let (shown, lines) = (&excerpt.shown, lines(excerpt, locale_code));
    let rule = if locale_code == "es" {
        format!("Modifica solo el fragmento @{name} ({shown}, {lines}) y deja intacto el resto.")
    } else if locale_code == "de" {
        format!("Ändere nur den Ausschnitt @{name} ({shown}, {lines}) und lass den Rest unverändert.")
    } else if locale_code == "fr" {
        format!("Modifiez uniquement l’extrait @{name} ({shown}, {lines}) et laissez le reste intact.")
    } else if locale_code == "pt" {
        format!("Altere somente o trecho @{name} ({shown}, {lines}) e não mexa em nada fora dele.")
    } else {
        format!("Change only the excerpt @{name} ({shown}, {lines}) and leave everything outside it as it is.")
    };
    format!("{}\n\n{rule}", instruction.trim())
}

pub fn fix_instruction(diagnostics: &[Value], locale_code: &str) -> String {
    let mut message = pick(
        locale_code,
        "Corrija o que o servidor de linguagem aponta neste trecho:",
        "Fix what the language server reports in this excerpt:",
    )
    .to_owned();
    for diagnostic in diagnostics {
        let line = diagnostic.pointer("/range/start/line").and_then(Value::as_u64).unwrap_or(0) + 1;
        message.push_str(&format!("\n- {} {line}: {}", pick(locale_code, "linha", "line"), field(diagnostic, "message")));
        let code =
            diagnostic.get("code").map(|code| code.as_str().map_or_else(|| code.to_string(), str::to_owned)).unwrap_or_default();
        let source_and_code: Vec<&str> =
            [field(diagnostic, "source"), code.as_str()].into_iter().filter(|part| !part.is_empty()).collect();
        if !source_and_code.is_empty() {
            message.push_str(&format!(" ({})", source_and_code.join(" ")));
        }
    }
    message
}

pub fn explain_question(locale_code: &str) -> &'static str {
    pick(locale_code, "Explique o que este trecho faz: ", "Explain what this excerpt does: ")
}

pub fn diagnostics_on_lines(diagnostics: &[Value], start: usize, end: usize) -> Vec<Value> {
    let line_number = |diagnostic: &Value, endpoint: &str| diagnostic.pointer(endpoint).and_then(Value::as_u64).map_or(0, |line| line as usize + 1);
    diagnostics
        .iter()
        .filter(|diagnostic| line_number(diagnostic, "/range/start/line") <= end && line_number(diagnostic, "/range/end/line") >= start)
        .cloned()
        .collect()
}
