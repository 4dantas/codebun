use crate::design::ViewStyle;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::conversation::agent::signal;
use crate::design::{format, i18n::pick, kit, theme::Theme};
use crate::host::{model::Model, store::Message};

use super::blocks::{ToolKind, ToolState, ToolStep};

const MILLIS_PER_SECOND: u64 = 1000;
const SECONDS_PER_MINUTE: u64 = 60;

pub(super) fn elapsed(milliseconds: u64, locale: &str) -> String {
    if milliseconds < MILLIS_PER_SECOND {
        format!("{milliseconds} ms")
    } else if milliseconds < SECONDS_PER_MINUTE * MILLIS_PER_SECOND {
        format!("{} s", format::number(milliseconds as f64 / MILLIS_PER_SECOND as f64, locale, 0, 2))
    } else {
        super::port::duration(milliseconds / MILLIS_PER_SECOND)
    }
}

pub(super) fn measured_duration(step: &ToolStep, state: ToolState, locale: &str) -> Option<String> {
    if matches!(state, ToolState::Running | ToolState::Stale) { return None; }
    step.duration_ms.map(|millis| elapsed(millis, locale))
}

fn metric_labels(reply: &Value, locale: &str) -> Vec<String> {
    let mut labels = Vec::new();
    if let Some(duration) = reply["durationMs"].as_u64() {
        labels.push(elapsed(duration, locale));
        if let Some(first) = reply["firstTextMs"].as_u64() {
            labels.push(format!("{} {}", pick(locale, "Primeiro texto", "First text"), elapsed(first, locale)));
        }
        if duration > 0 && let Some(tokens) = reply["outputTokens"].as_f64() {
            let rate = tokens * MILLIS_PER_SECOND as f64 / duration as f64;
            labels.push(format!("{} tokens/s", format::number(rate, locale, 0, 1)));
        }
    }
    let prefix = if reply["estimated"] == true { "≈" } else { "" };
    for (key, label) in [("inputTokens", pick(locale, "Entrada", "Input")), ("outputTokens", pick(locale, "Saída", "Output"))] {
        if let Some(tokens) = reply[key].as_f64() {
            labels.push(format!("{label} {prefix}{} tokens", format::number(tokens, locale, 0, 0)));
        }
    }
    if let Some(cost) = reply["costUsd"].as_f64() {
        labels.push(format!("{prefix}{}", format::usd(cost, locale, 5)));
    }
    labels
}

fn ending_label(reply: &Value, locale: &str) -> Option<&'static str> {
    if reply["failed"] == true {
        Some(pick(locale, "Falhou", "Failed"))
    } else {
        (reply["interrupted"] == true).then(|| pick(locale, "Resposta interrompida", "Interrupted reply"))
    }
}

pub(super) fn metrics(row: &Message, locale: &str, theme: &Theme) -> Option<Stateful<Div>> {
    let sender = row.sender.as_ref()?;
    let reply = sender.get("reply")?;
    let (label, color) = match ending_label(reply, locale) {
        Some(label) => (label.to_owned(), if reply["failed"] == true { theme.error } else { theme.warning }),
        None => (elapsed(reply["durationMs"].as_u64()?, locale), theme.muted),
    };
    let mut labels = metric_labels(reply, locale);
    if let Some(model) = sender["model"].as_str() {
        labels.insert(0, model.to_owned());
    }
    let mut timing = div()
        .id(("reply-timing", row.id as u64))
        .text_color(color)
        .text_size(theme.text_xs.size)
        .line_height(theme.text_xs.line)
        .child(label);
    if !labels.is_empty() {
        timing = timing.tooltip(crate::design::key_badge::plain_tooltip(labels.join("\n")));
    }
    Some(timing)
}

fn location(step: &ToolStep) -> Option<Value> {
    let file = step.path.as_deref().or_else(|| {
        matches!(step.kind, Some(ToolKind::Read | ToolKind::Edit | ToolKind::Write))
            .then_some(step.target.as_deref()).flatten()
    })?;
    let link = super::links::parse_file_link(file)?;
    Some(json!({"path": link.path, "line": step.line.or(link.line)}))
}

pub(super) fn tool_action(
    model: &Entity<Model>,
    row: &Message,
    step: &ToolStep,
    ViewStyle { locale, theme }: ViewStyle<'_, '_>,
) -> Option<Stateful<Div>> {
    let target = location(step);
    let model = model.clone();
    let id = ("tool-panel", row.id as u64);
    if let Some(detail) = step.detail.as_ref().filter(|detail| !detail.is_empty()) {
        let diagnostic = json!({"kind":"diagnostic", "language":step.title, "source":detail,
            "location":target, "conversationId":row.conversation_id});
        return Some(kit::icon_button(id, "PanelRight", pick(locale, "Abrir diagnóstico no painel", "Open diagnostic in panel"), theme)
            .on_click(move |_, _, cx| {
                cx.stop_propagation();
                signal(&model, "snippet", diagnostic.clone(), cx);
            }));
    }
    let file = target?;
    Some(kit::icon_button(id, "ExternalLink", pick(locale, "Abrir arquivo no painel", "Open file in panel"), theme)
        .on_click(move |_, _, cx| {
            cx.stop_propagation();
            signal(&model, "file", file.clone(), cx);
        }))
}

#[cfg(test)]
mod tests {
    use super::{ToolState, ending_label, measured_duration, metric_labels};
    use crate::conversation::chat::blocks::parse_step;
    use serde_json::json;

    #[test]
    fn only_measured_tool_durations_are_shown() {
        let step = parse_step(r#"{"title":"Read","state":"completed","durationMs":80}"#);
        assert_eq!(measured_duration(&step, ToolState::Done, "pt").as_deref(), Some("80 ms"));
        assert_eq!(measured_duration(&step, ToolState::Running, "en"), None);
        assert_eq!(measured_duration(&parse_step("legacy"), ToolState::Done, "pt"), None);
    }

    #[test]
    fn a_failed_reply_is_told_apart_from_an_interrupted_one() {
        assert_eq!(ending_label(&json!({"failed":true}), "pt"), Some("Falhou"));
        assert_eq!(ending_label(&json!({"interrupted":true}), "pt"), Some("Resposta interrompida"));
        assert_eq!(ending_label(&json!({"durationMs":10}), "pt"), None);
    }

    #[test]
    fn reply_metrics_omit_missing_values_and_identify_estimates() {
        let reply = json!({"durationMs":1250,"firstTextMs":95,"outputTokens":100,"estimated":true});
        assert_eq!(metric_labels(&reply, "pt"), ["1,25 s", "Primeiro texto 95 ms", "80 tokens/s", "Saída ≈100 tokens"]);
        assert_eq!(metric_labels(&reply, "en"), ["1.25 s", "First text 95 ms", "80 tokens/s", "Output ≈100 tokens"]);
    }
}
