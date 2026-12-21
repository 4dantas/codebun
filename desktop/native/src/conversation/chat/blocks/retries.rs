use crate::design::i18n::pick;
use crate::host::store::Message;

const HTTPS_FALLBACK: &str = "Codex: Falling back from WebSockets to HTTPS transport.";
const RETRY_PREFIXES: [&str; 4] = [
    "Codex: falha temporária, tentando de novo.",
    "Codex: temporary failure, trying again.",
    "Codex: fracaso temporal, volver a intentarlo.",
    "Codex: échec temporaire, essayer à nouveau.",
];

pub(super) fn is_retry_notice(row: &Message) -> bool {
    super::is_notice(row)
        && (row.text.starts_with(HTTPS_FALLBACK)
            || RETRY_PREFIXES.iter().any(|prefix| row.text.starts_with(prefix)))
}

fn reconnect_progress(text: &str) -> Option<&str> {
    let (_, detail) = text.split_once("Reconnecting")?;
    let progress = detail.trim_start_matches(['.', '…', ' ']).split_whitespace().next()?;
    let (attempt, limit) = progress.split_once('/')?;
    let attempt = attempt.parse::<u32>().ok()?;
    (attempt > 0 && attempt <= limit.parse::<u32>().ok()?).then_some(progress)
}

pub(in crate::conversation::chat) fn retry_summary(latest: &Message, is_live: bool, locale: &str) -> String {
    let label = if latest.text.starts_with(HTTPS_FALLBACK) {
        pick(locale, "Troca para HTTPS", "Switch to HTTPS")
    } else if !is_live {
        pick(locale, "Falha temporária", "Temporary failure")
    } else if let Some(progress) = reconnect_progress(&latest.text) {
        let reconnecting = pick(locale, "Reconectando…", "Reconnecting…");
        return format!("Codex · {reconnecting} {progress}");
    } else {
        pick(locale, "Tentando novamente…", "Trying again…")
    };
    format!("Codex · {label}")
}
