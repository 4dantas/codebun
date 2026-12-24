use super::{DashboardData, build_dashboard, compact_through_trillions, format_rounded_duration, format_integer, format_percent, format_short_day, usd_with_adaptive_precision};
use serde_json::json;

#[test]
fn formats_currency_counts_and_calendar_labels_in_both_locales() {
    assert_eq!(usd_with_adaptive_precision(0., "pt"), "US$ 0,00");
    assert_eq!(usd_with_adaptive_precision(f64::NAN, "en"), "$0.00");
    assert_eq!(usd_with_adaptive_precision(0.0015, "pt"), "US$ 0,0015");
    assert_eq!(usd_with_adaptive_precision(0.0015, "en"), "$0.0015");
    assert_eq!(usd_with_adaptive_precision(4.25, "en"), "$4.25");
    assert_eq!(compact_through_trillions(999.4, "pt"), "999");
    assert_eq!(compact_through_trillions(1_500., "en"), "1.5K");
    assert_eq!(compact_through_trillions(96_000., "pt"), "96\u{a0}mil");
    assert_eq!(compact_through_trillions(999_960., "en"), "1M");
    assert_eq!(format_integer(1234.5, "pt"), "1.235");
    assert_eq!(format_integer(1234.5, "en"), "1,235");
    assert_eq!(format_short_day("2026-01-10", "pt"), "10/01");
    assert_eq!(format_short_day("2026-01-10", "en"), "01/10");
    assert_eq!(format_rounded_duration(125_000.), "2m 5s");
    assert_eq!(format_percent(80.), "80%");
    assert_eq!(format_percent(0.4), "<1%");
}

fn dashboard_snapshot_with_metrics() -> DashboardData {
    let rtk_days = json!([
        {"day": "2026-11-09", "commands": 18, "inputTokens": 100000, "outputTokens": 58000, "tokens": 42000, "percent": 42},
        {"day": "2026-11-10", "commands": 22, "inputTokens": 120000, "outputTokens": 66000, "tokens": 54000, "percent": 45},
    ]);
    let dates: Vec<String> = (4..=10).map(|day| format!("2026-11-{day:02}")).collect();
    serde_json::from_value(json!({
        "days": 7, "scope": "project", "projectName": "codebun",
        "since": "2026-11-04", "until": "2026-11-11", "dates": dates,
        "metrics": {
            "usage": [
                {"day": "2026-11-09", "engine": "claude", "model": "claude-opus-5-5", "effort": "high",
                 "inputTokens": 120000, "outputTokens": 30000, "cacheReadTokens": 400000,
                 "cacheCreationTokens": 50000, "costUsd": 4.25, "reports": 8, "approximate": false},
                {"day": "2026-11-10", "engine": "codex", "model": "gpt-5.5-codex", "effort": "medium",
                 "inputTokens": 80000, "outputTokens": 20000, "costUsd": 1.5, "reports": 5, "approximate": true},
            ],
            "delegates": [
                {"engine": "codex", "outcome": "completed", "editing": true, "count": 4, "durationMs": 240000, "timedCount": 4},
                {"engine": "claude", "outcome": "failed", "editing": false, "count": 1, "durationMs": 45000, "timedCount": 1},
            ],
            "nativeAgents": [{"engine": "claude", "outcome": "completed", "count": 3, "durationMs": 90000, "timedCount": 3}],
            "models": [
                {"engine": "claude", "model": "claude-opus-5-5", "effort": "high", "sessions": 6},
                {"engine": "codex", "model": "gpt-5.5-codex", "effort": "medium", "sessions": 3, "approximate": true},
            ],
            "tools": [
                {"engine": "claude", "kind": "run", "count": 90, "failed": 5},
                {"engine": "codex", "kind": "edit", "count": 40, "failed": 0},
            ],
            "permissions": {"asked": 4, "allowed": 3},
            "calls": {"started": 1, "durationMs": 125000},
            "dictations": {"count": 2},
            "errors": 1, "approximate": true, "toolRetentionDays": 30,
        },
        "rtk": {
            "savings": {"tokens": 950000, "percent": 42, "daily": rtk_days},
            "project": {"tokens": 96000, "percent": 44, "daily": rtk_days},
        },
    }))
    .unwrap()
}

#[test]
fn aggregates_rtk_tokens_cost_orchestration_models_and_tools() {
    let dashboard = build_dashboard(&dashboard_snapshot_with_metrics(), &["claude".into(), "codex".into()]);
    assert!(!dashboard.is_empty);
    assert!(dashboard.approximate);

    assert_eq!((dashboard.rtk.saved, dashboard.rtk.commands), (96_000., 40.));
    assert_eq!((dashboard.rtk.input, dashboard.rtk.output, dashboard.rtk.percent), (220_000., 124_000., 44.));
    assert_eq!(dashboard.rtk.daily.len(), 7);
    assert_eq!(dashboard.rtk.daily.last().unwrap().ratio, 1.);

    let totals = &dashboard.usage.totals;
    assert_eq!((totals.input, totals.output, totals.total), (200_000., 50_000., 250_000.));
    assert_eq!((dashboard.usage.cache_read, dashboard.usage.cache_creation), (400_000., 50_000.));
    assert!((totals.cost.unwrap() - 5.75).abs() < 1e-5);
    let engines: Vec<&str> = dashboard.usage.by_engine.iter().map(|row| row.engine.as_str()).collect();
    assert_eq!(engines, ["claude", "codex"]);
    assert_eq!(dashboard.usage.by_model[0].model, "claude-opus-5-5");

    let orchestration = &dashboard.orchestration;
    let delegates = &orchestration.delegates;
    assert_eq!((delegates.total, delegates.completed, delegates.failed, delegates.editing), (5, 4, 1, 4));
    assert!((orchestration.completion_rate - 0.8).abs() < 1e-5);
    assert_eq!(delegates.average_ms(), 57_000.);
    assert_eq!((orchestration.native.total, orchestration.native.average_ms()), (3, 30_000.));

    assert_eq!((dashboard.models.total_sessions, dashboard.models.rows.len()), (9, 2));
    assert_eq!(dashboard.models.rows[0].model.as_deref(), Some("claude-opus-5-5"));
    assert_eq!(dashboard.models.rows[0].total_tokens, 150_000.);

    assert_eq!((dashboard.tools.total, dashboard.tools.failed), (130, 5));
    let kinds: Vec<&str> = dashboard.tools.rows.iter().map(|row| row.kind.as_str()).collect();
    assert_eq!(kinds, ["run", "edit"]);
}

#[test]
fn dashboard_is_empty_without_recorded_metrics() {
    let mut snapshot = dashboard_snapshot_with_metrics();
    snapshot.metrics = Default::default();
    snapshot.rtk = Default::default();
    assert!(build_dashboard(&snapshot, &[]).is_empty);
}

#[test]
fn explicit_zero_counts_as_a_reported_cost() {
    let mut snapshot = dashboard_snapshot_with_metrics();
    snapshot.metrics.usage[0].cost_usd = Some(0.);
    snapshot.metrics.usage[1].cost_usd = None;
    let usage = build_dashboard(&snapshot, &[]).usage;
    assert!(usage.has_cost);
    assert_eq!(usage.totals.cost, Some(0.));
    assert!(usage.totals.is_cost_partial);
    assert_eq!(usage.daily[5].cost_ratio, Some(0.));
    assert_eq!(usage.daily[6].cost_ratio, None);
    snapshot.metrics.usage.truncate(1);
    snapshot.metrics.usage[0].cost_partial = true;
    assert!(build_dashboard(&snapshot, &[]).usage.totals.is_cost_partial);
    snapshot.metrics.usage[0].cost_usd = None;
    assert!(!build_dashboard(&snapshot, &[]).usage.has_cost);
}

#[test]
fn performance_can_fill_the_dashboard_without_model_usage() {
    let snapshot: DashboardData = serde_json::from_value(serde_json::json!({
        "metrics": {
            "performance": {"gitShared": 5, "gitCommands": 9, "gitP95Ms": 4.5, "memoryKills": 0},
            "previousPerformance": {"gitCommands": 14}
        }
    })).unwrap();
    assert!(!build_dashboard(&snapshot, &[]).is_empty);
    let current = snapshot.metrics.performance.unwrap();
    assert_eq!(current.git_p95_ms, Some(4.5));
    assert_eq!(current.memory_kills, Some(0));
    assert_eq!(current.peak_bytes, None);
    assert_eq!(snapshot.metrics.previous_performance.unwrap().git_commands, 14);
}
