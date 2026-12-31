use super::*;

pub fn clock(seconds: u64) -> String {
    let (hours, minutes, seconds) = (seconds / 3600, seconds / 60 % 60, seconds % 60);
    let hours = if hours > 0 { format!("{hours}:") } else { String::new() };
    format!("{hours}{minutes:02}:{seconds:02}")
}

pub fn apply_rows(rows: &mut BTreeMap<i64, Value>, delta: &Value) {
    if delta["reset"] == true {
        rows.clear();
    }
    for row in delta["rows"].as_array().into_iter().flatten() {
        if let Some(id) = row["id"].as_i64() {
            rows.insert(id, row.clone());
        }
    }
}

pub(super) fn phase(state: &str, muted: bool, locale: &str) -> (&'static str, &'static str) {
    let title = match state {
        "listening" if muted => pick(locale, "Microfone fechado", "Microphone closed"),
        "listening" => pick(locale, "Ouvindo…", "Listening…"),
        "transcribing" => pick(locale, "Transcrevendo…", "Transcribing…"),
        "thinking" => pick(locale, "Pensando…", "Thinking…"),
        "speaking" => pick(locale, "Falando…", "Speaking…"),
        _ => pick(locale, "Chamando…", "Calling…"),
    };
    let hint = match state {
        "connecting" => pick(locale, "Preparando a conversa de voz.", "Getting your voice conversation ready."),
        "listening" if muted => pick(locale, "Abra o microfone quando quiser falar.", "Unmute whenever you want to speak."),
        "listening" => pick(locale, "Fale naturalmente. Estou ouvindo.", "Speak naturally. I'm listening."),
        _ => pick(locale, "Use Interromper para cortar a resposta.", "Use Interrupt to cut the answer short."),
    };
    (title, hint)
}

pub(super) fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn prompt(rows: &BTreeMap<i64, Value>, caption: &Caption, hearing: &str) -> Option<Prompt> {
    let spoken = collapse_whitespace(&caption.text);
    if !spoken.is_empty() || caption.row_id.is_some() || !caption.script.is_empty() {
        let script = Some(caption.script.as_str()).filter(|script| !script.trim().is_empty());
        let row_text = || caption.row_id.and_then(|id| rows.get(&id)).map(|row| field(row, "text"));
        let full = collapse_whitespace(script.or_else(row_text).unwrap_or_default());
        let upcoming = full.strip_prefix(spoken.as_str()).unwrap_or_default().trim_start().to_owned();
        return Some(Prompt { is_attendant: true, spoken, upcoming });
    }
    let hearing = collapse_whitespace(hearing);
    if !hearing.is_empty() {
        return Some(Prompt { is_attendant: false, spoken: hearing, upcoming: String::new() });
    }
    let row = rows.values().rev().find(|row| row["role"] != "tool")?;
    Some(Prompt { is_attendant: row["role"] != "user", spoken: collapse_whitespace(field(row, "text")), upcoming: String::new() })
}

pub(super) fn prompter_target(reading_line_top: f32, text_height: f32, line_height: f32) -> f32 {
    let reading_line_in_place = reading_line_top - PROMPTER_LINES_ABOVE_READING_LINE * line_height;
    let last_lines_in_view = text_height - PROMPTER_VISIBLE_LINES * line_height;
    reading_line_in_place.min(last_lines_in_view).max(0.)
}

impl Caption {
    pub(super) fn from_event(payload: &Value) -> Self {
        Self {
            text: field(payload, "text").to_owned(),
            level: voice::level(&payload["level"]),
            row_id: payload["rowId"].as_i64(),
            script: field(payload, "script").to_owned(),
        }
    }
}

impl Prompt {
    pub(super) fn text(&self) -> String {
        [self.spoken.as_str(), self.upcoming.as_str()].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" ")
    }
}
