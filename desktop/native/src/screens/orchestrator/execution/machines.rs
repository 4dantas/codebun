pub(super) mod messages;

use super::*;
use std::collections::HashMap;

pub(super) fn connection_guidance(report: &Value, locale: &str) -> &'static str {
    messages::guidance(report["reason"].as_str().unwrap_or_default(), locale)
}

const NOTICE_BORDER_OPACITY: f32 = 0.3;
const NOTICE_BG_OPACITY: f32 = 0.08;

#[derive(Default)]
pub(super) struct MachineState {
    pub(super) pending: Option<String>,
    pub(super) is_preparing_runtime: bool,
    pub(super) notice: Value,
    pub(super) reports: HashMap<String, Value>,
}

impl MachineState {
    pub(super) fn record_report(&mut self, key: &str, report: Value) {
        self.pending = None;
        let status = report["status"].as_str().unwrap_or_default();
        if status == "cancelled" {
            return;
        }
        if status == "archived" {
            self.reports.remove(key);
            self.notice = report;
        } else if status == "connected" || (!key.is_empty() && !matches!(status, "inUse" | "saveFailed")) {
            let machine_id = report["id"].as_str().unwrap_or(key).to_owned();
            self.reports.insert(machine_id, report);
            self.notice = Value::Null;
        } else {
            self.notice = report;
        }
    }

    pub(super) fn build_notice(&self, locale: &str, theme: &Theme) -> Option<Div> {
        let status = self.notice["status"].as_str()?;
        let color = if status == "archived" { theme.muted } else { theme.warning };
        Some(
            div()
                .flex()
                .items_center()
                .gap(px(8.))
                .px(px(12.))
                .py(px(10.))
                .rounded(theme.radius)
                .border_1()
                .border_color(color.opacity(NOTICE_BORDER_OPACITY))
                .bg(color.opacity(NOTICE_BG_OPACITY))
                .child(kit::icon("CircleAlert", theme.icon.sm, color))
                .child(ui::note(messages::guidance(status, locale), theme).flex_1().text_color(color))
                .when(status == "bunMissing", |row| {
                    row.child(
                        ui::button_with_icon("machine-bun", "ExternalLink", pick(locale, "Instalar Bun", "Install Bun"))
                            .on_click(|_, _, cx| cx.open_url("https://bun.com/docs/installation")),
                    )
                }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::MachineState;
    use serde_json::json;

    #[test]
    fn connection_feedback_stays_with_the_tested_machine() {
        let mut setup = MachineState::default();
        setup.record_report("", json!({"id":"server","status":"connected","podman":true}));
        setup.record_report("other", json!({"status":"denied"}));
        assert_eq!(setup.reports["server"]["podman"], true);
        assert_eq!(setup.reports["other"]["status"], "denied");
        setup.record_report("server", json!({"status":"archived"}));
        assert!(!setup.reports.contains_key("server"));
        assert_eq!(setup.notice["status"], "archived");
    }
}
