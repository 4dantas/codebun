use crate::design::WindowScope;
use crate::screens::extensions::ui::IconButtonLabel;
use crate::design::format::{format_relative, number, parse_iso_ms};
use gpui_kit::component::Sizable as _;
use gpui_kit::component::button::Button;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::{UsageView, format::{Pressure, date_time, percent, pressure, reported_used_percent, used_percent}, mark, ui};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;

const METER_IDS_PER_ENGINE: usize = 100;
const FULL_PERCENT: f32 = 100.;

pub(super) fn reset_text(reset_at: &str, locale: &str, now_ms: i64) -> (String, String) {
    let relative = format_relative(reset_at, locale, now_ms);
    if relative.is_empty() {
        return (reset_at.to_owned(), String::new());
    }
    let has_reset = parse_iso_ms(reset_at).is_some_and(|reset_ms| reset_ms <= now_ms);
    let template = if has_reset { pick(locale, "Renovou {relative}", "Reset {relative}") } else { pick(locale, "Renova {relative}", "Resets {relative}") };
    (template.replace("{relative}", &relative), date_time(reset_at, locale))
}

struct ReportTime<'a> {
    locale: &'a str,
    now_ms: i64,
}

fn meter(window: &Value, ReportTime { locale, now_ms }: ReportTime<'_>, index: usize, theme: &Theme) -> Div {
    let reported_percent = reported_used_percent(window);
    let calculated_percent = used_percent(window);
    let level = pressure(calculated_percent.unwrap_or(0.));
    let remaining_amount = reported_percent.is_none().then(|| format_remaining_amount(window, locale)).flatten();
    let ink = match (calculated_percent, level) {
        (Some(_), Pressure::Error) => theme.error,
        (Some(_), Pressure::Warning) => theme.warning,
        (Some(_), Pressure::Ok) => theme.muted,
        (None, _) if remaining_amount.is_some() => theme.muted,
        _ => theme.subtle,
    };
    let (value, hint) = match reported_percent {
        Some(reported_percent) => {
            let figure = format!("{}%", percent(reported_percent, locale));
            (figure, pick(locale, "{percent}% usado", "{percent}% used").replace("{percent}", &percent(reported_percent, locale)))
        }
        None => match remaining_amount {
            Some(amount) => (amount.clone(), amount),
            None => ("–".to_owned(), pick(locale, "Percentual não informado", "Percentage not reported").to_owned()),
        },
    };
    let detail = window["resetsAt"].as_str().filter(|text| !text.is_empty()).map(|timestamp| reset_text(timestamp, locale, now_ms));
    let head = div().flex().justify_between().gap(px(12.)).font_family(theme.mono.clone()).text_size(theme.text_sm.size).line_height(theme.text_sm.line)
        .child(div().truncate().child(window["name"].as_str().unwrap_or_default().to_owned()))
        .child(mark(("used", index), hint, div().text_color(ink).child(value)));
    let bar = calculated_percent.map(|used| {
        let color = match level {
            Pressure::Error => theme.error,
            Pressure::Warning => theme.warning,
            Pressure::Ok => theme.success,
        };
        div().mt(px(6.)).w_full().h(px(6.)).rounded(theme.radius_sm).bg(theme.raised)
            .child(div().h_full().rounded(theme.radius_sm).bg(color).w(relative((used as f32).min(FULL_PERCENT) / FULL_PERCENT)).when(used > 0., |bar| bar.min_w(px(2.))))
    });
    let detail = detail.map(|(detail, date)| {
        div().id(("reset", index)).mt(px(6.)).text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.subtle).child(detail)
            .when(!date.is_empty(), |el| el.tooltip(crate::design::key_badge::tooltip(date)))
    });
    div().min_w_0().child(head).children(bar).children(detail)
}

fn format_remaining_amount(window: &Value, locale: &str) -> Option<String> {
    let remaining = window["remaining"].as_f64()?;
    let unit = window["unit"].as_str().filter(|usage_entry| !usage_entry.is_empty()).unwrap_or(pick(locale, "unidades", "units"));
    let template = match window["limit"].as_f64() {
        Some(_) => pick(locale, "{remaining} de {limit} {unit} restantes", "{remaining} of {limit} {unit} left"),
        None => pick(locale, "{remaining} {unit} restantes", "{remaining} {unit} left"),
    };
    Some(template
        .replace("{remaining}", &number(remaining, locale, 0, 3))
        .replace("{limit}", &number(window["limit"].as_f64().unwrap_or(0.), locale, 0, 3))
        .replace("{unit}", unit))
}

pub(crate) struct EngineEntry<'a> {
    pub(crate) index: usize,
    pub(crate) plugin: &'a Value,
}

struct EngineLabel<'a> {
    index: usize,
    engine_id: &'a str,
    name: String,
}

struct ReportDetails<'a> {
    index: usize,
    engine_id: &'a str,
    report: Option<&'a Value>,
    is_refresh_pending: bool,
}

struct ReportHeader<'a> {
    index: usize,
    engine_id: &'a str,
    name: String,
    report: Option<&'a Value>,
    is_refresh_pending: bool,
}

impl UsageView {
    fn disconnected_card(
        &self,
        EngineLabel { index, engine_id, name }: EngineLabel<'_>,
        locale: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let theme = Theme::global(cx).clone();
        let label = format!("{} · {name}", pick(locale, "Conectar agente", "Connect agent"));
        let hint = pick(locale, "Não conectado", "Not connected");
        let connect = ui::icon_action(
            ("connect", index),
            IconButtonLabel { name: "Plug", label, is_disabled: false, theme: &theme },
            cx.listener(|this, _, _, cx| this.model.update(cx, |model, cx| model.navigate("plugins", cx))),
        );
        div().min_h(theme.control.lg).px(px(16.)).py(px(4.)).flex().items_center().gap(px(8.)).rounded(theme.radius).border_1()
            .border_color(theme.line_subtle).text_color(theme.subtle)
            .child(ui::engine(engine_id, theme.icon.md.into(), &theme)).child(name)
            .child(mark(("offline", index), hint, kit::icon("Unplug", theme.icon.sm, theme.subtle)))
            .child(div().flex_1())
            .child(connect)
            .into_any_element()
    }

    fn engine_header(
        &self,
        ReportHeader { index, engine_id, name, report, is_refresh_pending }: ReportHeader<'_>,
        locale: &str,
        theme: &Theme,
    ) -> Div {
        let status = report.and_then(|report| report["status"].as_str()).unwrap_or_default();
        let status_mark = match status {
            _ if is_refresh_pending => Some(("CircleDashed", pick(locale, "Consultando", "Checking"), theme.muted)),
            "unavailable" => Some(("CircleHelp", pick(locale, "Não informado", "Not reported"), theme.muted)),
            "login-required" => Some(("LogIn", pick(locale, "Entre na sua conta", "Sign in"), theme.warning)),
            "error" => Some(("CircleAlert", pick(locale, "Falha na consulta", "Query failed"), theme.error)),
            _ => None,
        };
        let checked_at = report.and_then(|report| report["checkedAt"].as_str()).map(|at| date_time(at, locale));
        let origin = report.map(|report| {
            let source = report["source"].as_str().map(|name| pick(locale, "Fonte: {source}", "Source: {source}").replace("{source}", name));
            let checked_text = pick(locale, "Consultado em {at}", "Checked {at}").replace("{at}", checked_at.as_deref().unwrap_or(""));
            source.into_iter().chain([checked_text]).collect::<Vec<_>>().join(" · ")
        });
        div().min_h(theme.control.lg).px(px(16.)).py(px(8.)).flex().flex_wrap().items_center().gap(px(8.))
            .child(ui::engine(engine_id, theme.icon.md.into(), theme))
            .child(div().font_weight(FontWeight::MEDIUM).child(name))
            .children(status_mark.map(|(name, hint, color)| mark(("status", index), hint, kit::icon(name, theme.icon.sm, color))))
            .child(div().flex_1())
            .children(origin.filter(|_| checked_at.is_some()).map(|origin| {
                mark(("checked", index), origin, kit::icon("Clock", theme.icon.sm, theme.subtle))
            }))
    }

    fn report_body(
        &self,
        ReportDetails { index, engine_id, report, is_refresh_pending }: ReportDetails<'_>,
        locale: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let status = report.and_then(|report| report["status"].as_str()).unwrap_or_default();
        let mut body = div().px(px(16.)).py(px(12.)).flex().flex_col().gap(px(12.)).border_t_1().border_color(theme.line_subtle)
            .when(is_refresh_pending && report.is_some(), |body| body.opacity(0.6));
        match report {
            None if is_refresh_pending => body = body.child(div().flex().gap(px(32.)).child(ui::skeleton(40., theme)).child(ui::skeleton(40., theme))),
            None => body = body.child(div().text_color(theme.subtle).child(pick(locale, "Não consultado", "Not checked"))),
            Some(report) => {
                if status == "available" {
                    body = body.child(Self::usage_windows(report, index, locale, theme));
                }
                if let Some(summary) = report["summary"].as_str().filter(|summary| !summary.is_empty()) {
                    body = body.child(div().text_color(if status == "error" { theme.error } else { theme.muted }).child(summary.to_owned()));
                }
                if engine_id == "cursor" && status != "available" {
                    let dashboard = ui::button(("dashboard", index), pick(locale, "Ver uso no Cursor", "View usage in Cursor"))
                        .on_click(cx.listener(|this, _, window, cx| {
                            crate::shell::open_external(&this.model, "https://cursor.com/dashboard/usage", window, cx).detach();
                        }));
                    body = body.child(div().flex().child(dashboard));
                }
                if status == "login-required" {
                    let engine = engine_id.to_owned();
                    let label = pick(locale, "Entrar", "Sign in");
                    let sign_in = Button::new(("login", index))
                        .small()
                        .accessibility_label(label)
                        .child(kit::icon("LogIn", theme.icon.md, theme.fg))
                        .child(label)
                        .on_click(cx.listener(move |this, _, window, cx| {
                            ui::run(&this.model, "login", json!({"engine": engine}), WindowScope { window, cx });
                        }));
                    body = body.child(div().flex().child(sign_in));
                }
            }
        }
        body
    }

    fn usage_windows(report: &Value, index: usize, locale: &str, theme: &Theme) -> Div {
        let windows = report["windows"].as_array().cloned().unwrap_or_default();
        let now = chrono::Utc::now().timestamp_millis();
        if windows.is_empty() {
            div().text_color(theme.muted).child(pick(locale, "Limites não informados.", "Limits not reported."))
        } else {
            div().grid().grid_cols(2).gap_x(px(32.)).gap_y(px(16.))
                .children(windows.iter().enumerate().map(|(position, window)| meter(window, ReportTime { locale, now_ms: now }, index * METER_IDS_PER_ENGINE + position, theme)))
        }
    }

    pub(super) fn engine_card(
        &self,
        EngineEntry { index, plugin }: EngineEntry<'_>,
        locale: &str,
        snapshot: &Value,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let theme = Theme::global(cx).clone();
        let engine_id = plugin["id"].as_str().unwrap_or_default().to_owned();
        let name = plugin["name"].as_str().unwrap_or_default().to_owned();
        if plugin["connected"] != true {
            return self.disconnected_card(EngineLabel { index, engine_id: &engine_id, name }, locale, cx);
        }
        let current_report = snapshot["usageReports"].as_array().into_iter().flatten().find(|report| report["engine"] == engine_id.as_str());
        let is_refresh_pending = snapshot["usageLoading"] == true && current_report.is_none();
        let report = current_report.cloned().or_else(|| self.reports_by_engine.get(&engine_id).cloned());
        let header = self.engine_header(
            ReportHeader { index, engine_id: &engine_id, name, report: report.as_ref(), is_refresh_pending },
            locale,
            &theme,
        );
        let body = self.report_body(
            ReportDetails { index, engine_id: &engine_id, report: report.as_ref(), is_refresh_pending },
            locale,
            &theme,
            cx,
        );
        ui::panel(&theme).child(header).child(body).into_any_element()
    }
}
