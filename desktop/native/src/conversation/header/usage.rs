use super::*;

pub(super) fn context_meter(usage: &Value, ui_locale: &'static str) -> Option<ContextMeter> {
    let used_tokens = reported_tokens(usage, "contextTokens")?;
    let context_capacity = reported_tokens(usage, "contextWindow").filter(|capacity| *capacity > 0.)?;
    let used_percent = (used_tokens / context_capacity * 100.).min(100.);
    let level = if used_percent > CRITICAL_CONTEXT_PERCENT {
        ContextPressure::Critical
    } else if used_percent >= WARNING_CONTEXT_PERCENT {
        ContextPressure::Warning
    } else {
        ContextPressure::Normal
    };
    let used = compact_rounded_tokens(used_tokens, ui_locale);
    let capacity = compact_rounded_tokens(context_capacity, ui_locale);
    let remaining = compact_rounded_tokens((context_capacity - used_tokens).max(0.), ui_locale);
    let (remaining, mut hint) = if ui_locale == "es" {
        (
            format!("{remaining} libres"),
            format!("Contexto · {used} de {capacity} tokens usados ({used_percent:.0}%) · {remaining} libres"),
        )
    } else if ui_locale == "de" {
        (
            format!("{remaining} verbleibend"),
            format!("Kontext · {used} von {capacity} Tokens genutzt ({used_percent:.0} %) · {remaining} verbleibend"),
        )
    } else if ui_locale == "fr" {
        (
            format!("{remaining} restants"),
            format!("Contexte · {used} tokens sur {capacity} utilisés ({used_percent:.0} %) · {remaining} restants"),
        )
    } else if ui_locale == "pt" {
        (
            format!("{remaining} livres"),
            format!("Contexto · {used} de {capacity} tokens usados ({used_percent:.0}%) · {remaining} livres"),
        )
    } else {
        (
            format!("{remaining} left"),
            format!("Context · {used} of {capacity} tokens used ({used_percent:.0}%) · {remaining} left"),
        )
    };
    if usage["estimated"] == true {
        hint += crate::design::i18n::pick(ui_locale, " (estimativa)", " (estimate)");
    }
    Some(ContextMeter { percent: used_percent as f32, level, remaining: remaining.into(), hint: hint.into() })
}

pub(super) fn reported_tokens(usage: &Value, field: &str) -> Option<f64> {
    usage[field].as_f64().filter(|count| *count >= 0.)
}

pub(super) fn header_state(store: &Store) -> HeaderState {
    let ui_locale = store.locale();
    let conversation = store.conversation_id().unwrap_or_default();
    let session = store.sessions.iter().flat_map(|sessions| &sessions.list).find(|session| session.id == conversation);
    let mut title = text_at(store, "/conversation/title");
    if title.is_empty() {
        title = session.map(|session| session.title.clone()).unwrap_or_default().into();
    }
    let title: SharedString = title.split_whitespace().collect::<Vec<_>>().join(" ").into();
    let principal_id = text_at(store, "/principal/id");
    let principal_usage = store.snapshot.get("usage").and_then(|usage| usage.get(principal_id.as_ref()));
    let usage = principal_usage.and_then(|usage| format_header_usage(usage, ui_locale));
    let context = principal_usage.and_then(|usage| context_meter(usage, ui_locale));
    HeaderState {
        context,
        ui_locale,
        conversation: conversation.to_owned().into(),
        title,
        usage,
        is_starred: session.is_some_and(|session| session.starred == Some(true)),
        is_in_call: store.snapshot.pointer("/voice/call").is_some_and(Value::is_object),
        autopilot_screens: autopilot_notice::screens_of(&store.snapshot, conversation).count(),
        is_person_awaited: autopilot_notice::is_person_awaited(&store.snapshot, conversation),
        active_agent_count: working_agents(store),
        sidebar: store.ui.sidebar,
        inspector: store.ui.inspector,
    }
}

pub(super) fn format_header_usage(usage: &Value, ui_locale: &'static str) -> Option<(SharedString, SharedString)> {
    let input = reported_tokens(usage, "inputTokens").map(|count| format!("↑{}", compact_rounded_tokens(count, ui_locale)));
    let output = reported_tokens(usage, "outputTokens").map(|count| format!("↓{}", compact_rounded_tokens(count, ui_locale)));
    if input.is_none() && output.is_none() {
        return None;
    }
    let tokens = [input, output].into_iter().flatten().collect::<Vec<_>>().join(" ");
    let displayed_usage =
        usage["costUsd"].as_f64().map_or_else(|| tokens.clone(), |cost| usd_from_rounded_cents(cost, ui_locale));
    let locale = ui_locale;
    let hint = if usage["estimated"] == true {
        pick(
            locale,
            "Tokens enviados e recebidos nesta sessão (estimativa)",
            "Tokens sent and received in this session (estimate)",
        )
    } else {
        pick(locale, "Tokens enviados e recebidos nesta sessão", "Tokens sent and received in this session")
    };
    Some((displayed_usage.into(), format!("{hint}: {tokens}").into()))
}

pub(super) fn compact_rounded_tokens(value: f64, ui_locale: &'static str) -> String {
    use crate::design::format::{COMPACT_UNIT_PROMOTION_THRESHOLD, compact_unit, decimal_tenth, format_compact_suffix};

    let locale = ui_locale;
    match compact_unit(value, COMPACT_UNIT_PROMOTION_THRESHOLD, false) {
        Some((scale, english, portuguese)) => {
            let scaled = decimal_tenth(value / scale, locale);
            format_compact_suffix(&scaled, locale, CompactSuffix { english, portuguese, portuguese_space: '\u{a0}' })
        }
        None => format!("{value:.0}"),
    }
}

pub(super) fn usd_from_rounded_cents(value: f64, ui_locale: &'static str) -> String {
    let cents = (value.max(0.) * CENTS_PER_DOLLAR as f64).round() as u64;
    crate::design::format::usd(cents as f64 / CENTS_PER_DOLLAR as f64, ui_locale, 2)
}
