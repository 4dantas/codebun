use chrono::{Local, TimeZone};
use serde::{Deserialize, Serialize};

use super::*;
use crate::host::local_state::{load_native_preferences, native_preferences_path, write_native_preferences};
use crate::host::pressure::{HostPressure, PressureKind, PressureSeverity};

const PRESSURE_PREFERENCES: &str = "sidebar-pressure.json";
const ONE_HOUR_MS: i64 = 3_600_000;
const BYTES_PER_GIGABYTE: f64 = 1_073_741_824.0;
const BYTES_PER_MEGABYTE: f64 = 1_048_576.0;
const NOTICE_MARGIN: f32 = 8.0;
const NOTICE_PADDING: f32 = 10.0;
const NOTICE_GAP: f32 = 6.0;
const NOTICE_TINT_OPACITY: f32 = 0.12;
const NOTICE_BORDER_OPACITY: f32 = 0.3;

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Dismissal {
    until_cleared: bool,
    until_ms: Option<i64>,
}

impl Dismissal {
    pub(super) fn until_cleared() -> Self {
        Self { until_cleared: true, until_ms: None }
    }

    pub(super) fn for_one_hour(now_ms: i64) -> Self {
        Self { until_cleared: false, until_ms: Some(now_ms + ONE_HOUR_MS) }
    }

    pub(super) fn until_tomorrow(now_ms: i64) -> Self {
        Self { until_cleared: false, until_ms: Some(next_midnight_ms(now_ms, &Local)) }
    }

    pub(super) fn hides(&self, now_ms: i64) -> bool {
        self.until_cleared || self.until_ms.is_some_and(|until_ms| now_ms < until_ms)
    }

    fn outlives(self, has_pressure: bool, now_ms: i64) -> bool {
        match (self.until_cleared, self.until_ms) {
            (true, _) => has_pressure,
            (false, Some(until_ms)) => now_ms < until_ms,
            (false, None) => false,
        }
    }
}

pub(super) fn next_midnight_ms<Zone: TimeZone>(now_ms: i64, zone: &Zone) -> i64 {
    let fallback = now_ms + 24 * ONE_HOUR_MS;
    let Some(now) = zone.timestamp_millis_opt(now_ms).single() else { return fallback };
    let Some(midnight) = now.date_naive().succ_opt().and_then(|tomorrow| tomorrow.and_hms_opt(0, 0, 0)) else {
        return fallback;
    };
    zone.from_local_datetime(&midnight).earliest().map_or(fallback, |at| at.timestamp_millis())
}

#[derive(Default)]
pub(super) struct PressureState {
    current: Option<Arc<HostPressure>>,
    dismissal: Option<Dismissal>,
}

impl PressureState {
    pub(super) fn load() -> Self {
        let dismissal = native_preferences_path(PRESSURE_PREFERENCES)
            .filter(|_| !cfg!(test))
            .and_then(|path| load_native_preferences::<Dismissal>(&path));
        Self { current: None, dismissal }
    }

    pub(super) fn update(&mut self, pressure: Option<Arc<HostPressure>>, now_ms: i64) {
        self.current = pressure;
        let settled = self.dismissal.filter(|dismissal| dismissal.outlives(self.current.is_some(), now_ms));
        if settled != self.dismissal {
            self.dismissal = settled;
            self.keep_dismissal();
        }
    }

    pub(super) fn dismiss(&mut self, dismissal: Dismissal) {
        self.dismissal = Some(dismissal);
        self.keep_dismissal();
    }

    pub(super) fn visible(&self, now_ms: i64) -> Option<&Arc<HostPressure>> {
        self.current.as_ref().filter(|_| !self.dismissal.is_some_and(|dismissal| dismissal.hides(now_ms)))
    }

    fn keep_dismissal(&self) {
        if cfg!(test) {
            return;
        }
        let Some(path) = native_preferences_path(PRESSURE_PREFERENCES) else { return };
        if let Err(error) = write_native_preferences(&path, &self.dismissal.unwrap_or_default()) {
            eprintln!("codebun-ui: pressure dismissal not kept: {error}");
        }
    }
}

pub(super) fn format_bytes(bytes: u64, locale: &str) -> String {
    let amount = bytes as f64;
    let text = if amount >= BYTES_PER_GIGABYTE {
        format!("{:.1} GB", amount / BYTES_PER_GIGABYTE)
    } else {
        format!("{:.0} MB", amount / BYTES_PER_MEGABYTE)
    };
    if locale.starts_with("pt") { text.replace('.', ",") } else { text }
}

fn pressure_title(kind: PressureKind, locale: &str) -> &'static str {
    match kind {
        PressureKind::Memory => pick(locale, "Pouca memória", "Low memory"),
        PressureKind::Disk => pick(locale, "Disco quase cheio", "Disk almost full"),
        PressureKind::Cpu | PressureKind::Io => pick(locale, "Máquina sobrecarregada", "Machine overloaded"),
    }
}

fn pressure_cause(kind: PressureKind, locale: &str) -> &'static str {
    match kind {
        PressureKind::Memory => pick(locale, "com pouca memória", "low on memory"),
        PressureKind::Disk => pick(locale, "com o disco quase cheio", "almost out of disk space"),
        PressureKind::Cpu | PressureKind::Io => pick(locale, "sobrecarregada", "overloaded"),
    }
}

fn pressure_explanation(pressure: &HostPressure, locale: &str) -> String {
    let kind = pressure.main_kind().unwrap_or(PressureKind::Memory);
    match kind {
        PressureKind::Memory => match (pressure.memory_available_bytes, pressure.memory_total_bytes) {
            (Some(free), Some(total)) => pick(locale, "{free} livres de {total}", "{free} free of {total}")
                .replace("{free}", &format_bytes(free, locale))
                .replace("{total}", &format_bytes(total, locale)),
            _ => pick(locale, "Os agentes podem travar até o sistema liberar memória.", "Agents may stall while the system frees memory.")
                .to_owned(),
        },
        PressureKind::Disk => match (pressure.disk_free_bytes, pressure.disk_path.as_deref()) {
            (Some(free), Some(path)) => pick(locale, "{free} livres em {path}", "{free} free on {path}")
                .replace("{free}", &format_bytes(free, locale))
                .replace("{path}", path),
            _ => pick(locale, "Os agentes falham quando o disco enche.", "Agents fail once the disk is full.").to_owned(),
        },
        PressureKind::Cpu => pick(locale, "Os agentes esperam por CPU e ficam lentos.", "Agents wait for CPU and run slowly.").to_owned(),
        PressureKind::Io => pick(locale, "Os agentes esperam pelo disco e ficam lentos.", "Agents wait on disk and run slowly.").to_owned(),
    }
}

fn agent_label(pressure: &HostPressure, theme: &Theme) -> Option<String> {
    let agent = pressure.heaviest_agent.as_ref()?;
    let model = agent.model.clone().unwrap_or_else(|| theme.agents.name(&agent.engine).to_string());
    Some(format!("{} · {}", agent.name, model))
}

fn agent_usage(pressure: &HostPressure, locale: &str) -> Option<String> {
    let agent = pressure.heaviest_agent.as_ref()?;
    let is_processor_bound = pressure.kinds.iter().all(|kind| matches!(kind, PressureKind::Cpu | PressureKind::Io));
    Some(if is_processor_bound {
        format!("{:.0}% CPU", agent.cpu_percent)
    } else {
        format_bytes(agent.memory_bytes, locale)
    })
}

fn severity_color(severity: PressureSeverity, theme: &Theme) -> Hsla {
    match severity {
        PressureSeverity::Warning => theme.warning,
        PressureSeverity::Critical => theme.error,
    }
}

impl SessionsView {
    pub(super) fn apply_pressure_change(&mut self, cx: &mut Context<Self>) {
        let pressure = self.model.read(cx).store.host_pressure.clone();
        self.pressure.update(pressure, current_epoch_ms());
    }

    pub(super) fn pressure_row_alert(&self, session_id: &str, theme: &Theme) -> Option<Stateful<Div>> {
        let pressure = self.pressure.visible(current_epoch_ms())?;
        let agent = pressure.heaviest_agent.as_ref().filter(|agent| agent.session_id == session_id)?;
        let locale = &self.sidebar_snapshot.locale;
        let usage = agent_usage(pressure, locale)?;
        let cause = pressure_cause(pressure.main_kind()?, locale);
        let tip = pick(locale, "Usando {usage} enquanto a máquina está {cause}", "Using {usage} while the machine is {cause}")
            .replace("{usage}", &usage)
            .replace("{cause}", cause);
        Some(
            div()
                .id(SharedString::from(format!("row-pressure:{}", agent.session_id)))
                .size(theme.icon.md)
                .flex()
                .items_center()
                .justify_center()
                .tooltip(crate::design::key_badge::plain_tooltip(tip))
                .child(kit::icon("TriangleAlert", theme.icon.xs, severity_color(pressure.severity, theme))),
        )
    }

    pub(super) fn render_pressure_notice(&self, cx: &Context<Self>) -> Option<Div> {
        let pressure = self.pressure.visible(current_epoch_ms())?.clone();
        let theme = Theme::global(cx);
        let locale = self.sidebar_snapshot.locale.clone();
        let tint = severity_color(pressure.severity, theme);
        let title = pressure_title(pressure.main_kind()?, &locale);
        Some(
            div()
                .mx(px(NOTICE_MARGIN))
                .mb(px(NOTICE_MARGIN))
                .p(px(NOTICE_PADDING))
                .flex()
                .flex_col()
                .gap(px(NOTICE_GAP))
                .rounded(theme.radius_md)
                .bg(tint.opacity(NOTICE_TINT_OPACITY))
                .border_1()
                .border_color(tint.opacity(NOTICE_BORDER_OPACITY))
                .child(self.render_pressure_heading(title, tint, &locale, theme, cx))
                .child(
                    div()
                        .text_size(theme.text_xs.size)
                        .line_height(theme.text_xs.line)
                        .text_color(theme.muted)
                        .child(pressure_explanation(&pressure, &locale)),
                )
                .children(self.render_pressure_agent(&pressure, &locale, theme, cx)),
        )
    }

    fn render_pressure_heading(
        &self,
        title: &'static str,
        tint: Hsla,
        locale: &str,
        theme: &Theme,
        cx: &Context<Self>,
    ) -> Div {
        let view = cx.entity().downgrade();
        let dismiss_label = pick(locale, "Dispensar aviso", "Dismiss notice");
        div()
            .flex()
            .items_center()
            .gap(px(NOTICE_GAP))
            .child(kit::icon("TriangleAlert", theme.icon.sm, tint))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .font_weight(FontWeight::MEDIUM)
                    .text_size(theme.text_sm.size)
                    .line_height(theme.text_sm.line)
                    .text_color(theme.fg)
                    .child(title),
            )
            .child(
                Button::new("pressure-dismiss")
                    .custom(
                        ButtonCustomVariant::new(cx)
                            .foreground(theme.muted)
                            .hover_foreground(theme.fg)
                            .hover(theme.hover)
                            .active(theme.active),
                    )
                    .small()
                    .p_0()
                    .size(theme.control.xs)
                    .rounded(theme.radius)
                    .accessibility_label(dismiss_label)
                    .tooltip(dismiss_label)
                    .child(Icon::default().path(kit::icon_path("X")).with_size(theme.icon.sm))
                    .dropdown_menu_with_anchor(Anchor::TopRight, {
                        let locale = locale.to_owned();
                        move |menu, _, _| dismissal_menu(menu, &view, &locale)
                    }),
            )
    }

    fn render_pressure_agent(&self, pressure: &HostPressure, locale: &str, theme: &Theme, cx: &Context<Self>) -> Option<Div> {
        let agent = pressure.heaviest_agent.as_ref()?;
        let label = agent_label(pressure, theme)?;
        let usage = agent_usage(pressure, locale)?;
        let line = pick(locale, "{agent} usa {usage}", "{agent} uses {usage}").replace("{agent}", &label).replace("{usage}", &usage);
        let view = cx.entity().downgrade();
        let actor_id = agent.actor_id.clone();
        let locale = locale.to_owned();
        Some(
            div()
                .flex()
                .items_center()
                .gap(px(NOTICE_GAP))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .truncate()
                        .text_size(theme.text_xs.size)
                        .line_height(theme.text_xs.line)
                        .text_color(theme.fg)
                        .child(line),
                )
                .child(
                    Button::new("pressure-force-stop")
                        .small()
                        .danger()
                        .label(pick(&locale, "Forçar parada", "Force stop"))
                        .on_click(move |_, window, cx| {
                            confirm_force_stop(label.clone(), actor_id.clone(), view.clone(), &locale, window, cx);
                        }),
                ),
        )
    }
}

fn dismissal_menu(menu: PopupMenu, view: &WeakEntity<SessionsView>, locale: &str) -> PopupMenu {
    let choice = |label: &'static str, make: fn(i64) -> Dismissal| {
        let view = view.clone();
        PopupMenuItem::new(label).on_click(move |_, _, cx| {
            if let Some(view) = view.upgrade() {
                view.update(cx, |this, cx| {
                    this.pressure.dismiss(make(current_epoch_ms()));
                    cx.notify();
                });
            }
        })
    };
    menu.item(choice(pick(locale, "Até normalizar", "Until it clears"), |_| Dismissal::until_cleared()))
        .item(choice(pick(locale, "Por 1 hora", "For 1 hour"), Dismissal::for_one_hour))
        .item(choice(pick(locale, "Até amanhã", "Until tomorrow"), Dismissal::until_tomorrow))
}

fn confirm_force_stop(label: String, actor_id: String, view: WeakEntity<SessionsView>, locale: &str, window: &mut Window, cx: &mut App) {
    let text = pick(
        locale,
        "{agent} será interrompido e o trabalho em andamento nele é cancelado. As outras sessões continuam.",
        "{agent} will be interrupted and its work in progress is cancelled. Other sessions keep running.",
    )
    .replace("{agent}", &label);
    let heading = pick(locale, "Forçar parada?", "Force stop?");
    let confirm_label = pick(locale, "Forçar parada", "Force stop");
    let cancel_label = pick(locale, "Cancelar", "Cancel");
    window.open_alert_dialog(cx, move |alert, _, _| {
        let (view, actor_id) = (view.clone(), actor_id.clone());
        let buttons = DialogButtonProps::default()
            .show_cancel(true)
            .cancel_text(cancel_label)
            .ok_text(confirm_label)
            .ok_variant(ButtonVariant::Danger)
            .on_ok(move |_, window, cx| {
                if let Some(view) = view.upgrade() {
                    view.update(cx, |this, cx| this.run_change("stopHeaviestAgent", json!({ "actorId": actor_id }), window, cx));
                }
                true
            });
        alert.width(px(400.)).title(heading).description(text.clone()).button_props(buttons)
    });
}

#[cfg(test)]
mod tests {
    use chrono::FixedOffset;
    use core::prelude::rust_2024::test;

    use super::*;

    const NOW_MS: i64 = 1_700_000_000_000;

    fn memory_pressure() -> Arc<HostPressure> {
        Arc::new(HostPressure {
            kinds: vec![PressureKind::Memory],
            severity: PressureSeverity::Warning,
            memory_available_bytes: Some(3_000_000_000),
            memory_total_bytes: Some(31_000_000_000),
            disk_free_bytes: None,
            disk_total_bytes: None,
            disk_path: None,
            heaviest_agent: None,
        })
    }

    #[test]
    fn one_hour_dismissal_expires_after_an_hour() {
        let dismissal = Dismissal::for_one_hour(NOW_MS);
        assert!(dismissal.hides(NOW_MS + ONE_HOUR_MS - 1));
        assert!(!dismissal.hides(NOW_MS + ONE_HOUR_MS));
    }

    #[test]
    fn until_cleared_dismissal_hides_until_pressure_goes_away() {
        let mut state = PressureState::default();
        state.update(Some(memory_pressure()), NOW_MS);
        state.dismiss(Dismissal::until_cleared());
        assert!(state.visible(NOW_MS + 10 * ONE_HOUR_MS).is_none());
        state.update(None, NOW_MS + 10 * ONE_HOUR_MS);
        state.update(Some(memory_pressure()), NOW_MS + 11 * ONE_HOUR_MS);
        assert!(state.visible(NOW_MS + 11 * ONE_HOUR_MS).is_some());
    }

    #[test]
    fn timed_dismissal_survives_a_clear_and_returns_after_it_expires() {
        let mut state = PressureState::default();
        state.dismiss(Dismissal::for_one_hour(NOW_MS));
        state.update(None, NOW_MS + 1000);
        state.update(Some(memory_pressure()), NOW_MS + 2000);
        assert!(state.visible(NOW_MS + 2000).is_none());
        state.update(Some(memory_pressure()), NOW_MS + ONE_HOUR_MS + 1);
        assert!(state.visible(NOW_MS + ONE_HOUR_MS + 1).is_some());
    }

    #[test]
    fn tomorrow_is_the_next_local_midnight() {
        let zone = FixedOffset::west_opt(3 * 3600).unwrap();
        let evening_ms = zone.with_ymd_and_hms_helper(2026, 12, 10, 21, 30);
        let midnight_ms = next_midnight_ms(evening_ms, &zone);
        assert_eq!(midnight_ms, zone.with_ymd_and_hms_helper(2026, 12, 11, 0, 0));
    }

    trait ZoneTestExt {
        fn with_ymd_and_hms_helper(&self, year: i32, month: u32, day: u32, hour: u32, minute: u32) -> i64;
    }

    impl ZoneTestExt for FixedOffset {
        fn with_ymd_and_hms_helper(&self, year: i32, month: u32, day: u32, hour: u32, minute: u32) -> i64 {
            self.with_ymd_and_hms(year, month, day, hour, minute, 0).unwrap().timestamp_millis()
        }
    }

    #[test]
    fn stored_dismissal_reads_older_files_without_fields() {
        let dismissal: Dismissal = serde_json::from_str("{}").unwrap();
        assert!(!dismissal.hides(NOW_MS));
        let stored: Dismissal = serde_json::from_str(r#"{"untilMs": 5000}"#).unwrap();
        assert!(stored.hides(4000) && !stored.hides(5000));
    }

    #[test]
    fn bytes_read_in_the_locale_of_the_user() {
        assert_eq!(format_bytes(3_328_599_654, "pt"), "3,1 GB");
        assert_eq!(format_bytes(3_328_599_654, "en"), "3.1 GB");
        assert_eq!(format_bytes(536_870_912, "en"), "512 MB");
    }

    #[test]
    fn explanation_carries_numbers_for_memory() {
        let text = pressure_explanation(&memory_pressure(), "en");
        assert!(text.contains("GB free of"));
    }
}
