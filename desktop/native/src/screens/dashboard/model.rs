use std::collections::{BTreeMap, HashMap};

use gpui_kit::SharedString;

mod format;
mod response;
#[cfg(test)]
mod tests;

pub(super) use format::{compact_through_trillions, format_rounded_duration, format_integer, format_percent, format_short_day, usd_with_adaptive_precision};
pub(super) use response::{DashboardData, Performance};
use response::{DelegateBucket, Metrics, RtkDay, UsageBucket};

fn engine_rank(engine: &str, engines: &[SharedString]) -> usize {
    engines.iter().position(|known| known.as_str() == engine).unwrap_or(engines.len())
}

#[derive(Default)]
pub struct Rtk {
    pub has_data: bool,
    pub saved: f64,
    pub input: f64,
    pub output: f64,
    pub commands: f64,
    pub percent: f64,
    pub filtered_percent: Option<f64>,
    pub project_total: Option<f64>,
    pub global_total: Option<f64>,
    pub global_fallback: bool,
    pub approximate: bool,
    pub daily: Vec<RtkPoint>,
}

pub struct RtkPoint {
    pub day: String,
    pub saved: f64,
    pub percent: f64,
    pub ratio: f64,
}

#[derive(Default, Clone)]
pub struct Tokens {
    pub input: f64,
    pub output: f64,
    pub total: f64,
    pub cost: Option<f64>,
    pub is_cost_partial: bool,
    pub approximate: bool,
}

impl Tokens {
    fn add_bucket(&mut self, bucket: &UsageBucket) {
        let input = bucket.input_tokens.unwrap_or_default();
        let output = bucket.output_tokens.unwrap_or_default();
        self.input += input;
        self.output += output;
        self.total += input + output;
        if let Some(cost) = bucket.cost_usd {
            self.cost = Some(self.cost.unwrap_or_default() + cost);
        }
        self.is_cost_partial |= bucket.cost_partial || bucket.cost_usd.is_none();
        self.approximate |= bucket.approximate;
    }
}

pub struct DayUsage {
    pub day: String,
    pub tokens: Tokens,
    pub by_engine: Vec<f64>,
    pub token_ratio: f64,
    pub cost_ratio: Option<f64>,
}

pub struct UsageRow {
    pub engine: String,
    pub model: String,
    pub tokens: Tokens,
    pub share: f64,
    pub ratio: f64,
}

#[derive(Default)]
pub struct Usage {
    pub engines: Vec<SharedString>,
    pub has_data: bool,
    pub totals: Tokens,
    pub cache_read: f64,
    pub cache_creation: f64,
    pub has_cost: bool,
    pub daily: Vec<DayUsage>,
    pub by_engine: Vec<UsageRow>,
    pub by_model: Vec<UsageRow>,
}

#[derive(Default, Clone)]
pub struct Outcomes {
    pub total: u64,
    pub completed: u64,
    pub failed: u64,
    pub cancelled: u64,
    pub active: u64,
    pub editing: u64,
    pub duration_ms: f64,
    pub timed_count: u64,
    pub approximate: bool,
}

impl Outcomes {
    fn add(&mut self, bucket: &DelegateBucket) {
        self.total += bucket.count;
        if bucket.editing {
            self.editing += bucket.count;
        }
        self.duration_ms += bucket.duration_ms;
        self.timed_count += bucket.timed_count;
        self.approximate |= bucket.approximate;
        *match bucket.outcome.as_str() {
            "completed" => &mut self.completed,
            "failed" => &mut self.failed,
            "cancelled" => &mut self.cancelled,
            _ => &mut self.active,
        } += bucket.count;
    }

    pub fn average_ms(&self) -> f64 {
        if self.timed_count > 0 { self.duration_ms / self.timed_count as f64 } else { 0. }
    }
}

pub struct EngineOutcomes {
    pub engine: String,
    pub outcomes: Outcomes,
    pub ratio: f64,
}

#[derive(Default)]
pub struct Orchestration {
    pub has_data: bool,
    pub delegates: Outcomes,
    pub completion_rate: f64,
    pub by_engine: Vec<EngineOutcomes>,
    pub native: Outcomes,
    pub approximate: bool,
}

pub struct ModelRow {
    pub engine: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub sessions: u64,
    pub share: f64,
    pub ratio: f64,
    pub total_tokens: f64,
    pub approximate: bool,
}

#[derive(Default)]
pub struct Models {
    pub total_sessions: u64,
    pub rows: Vec<ModelRow>,
    pub approximate: bool,
}

pub struct ToolRow {
    pub kind: String,
    pub count: u64,
    pub failed: u64,
    pub share: f64,
    pub ratio: f64,
    pub failed_ratio: f64,
    pub approximate: bool,
}

#[derive(Default)]
pub struct Tools {
    pub total: u64,
    pub failed: u64,
    pub failure_rate: f64,
    pub retention_days: u32,
    pub rows: Vec<ToolRow>,
    pub approximate: bool,
}

pub struct Dashboard {
    pub is_empty: bool,
    #[cfg_attr(not(test), allow(dead_code))]
    pub approximate: bool,
    pub rtk: Rtk,
    pub usage: Usage,
    pub orchestration: Orchestration,
    pub models: Models,
    pub tools: Tools,
}

fn safe_ratio(part: f64, whole: f64) -> f64 {
    if whole > 0. { part / whole } else { 0. }
}

fn max_of(values: impl Iterator<Item = f64>) -> f64 {
    values.fold(0., f64::max)
}

fn build_rtk(snapshot: &DashboardData) -> Rtk {
    let is_project_scope = snapshot.scope == "project";
    let project_savings = snapshot.rtk.project.as_ref();
    let global_savings = snapshot.rtk.savings.as_ref();
    let scoped_savings = if is_project_scope { project_savings.or(global_savings) } else { global_savings };
    let global_fallback = is_project_scope && project_savings.is_none() && global_savings.is_some();
    let daily_savings = scoped_savings.and_then(|savings| savings.daily.as_ref());
    let has_daily_savings = daily_savings.is_some_and(|days| !days.is_empty());
    let days_in_period: Vec<&RtkDay> = daily_savings
        .into_iter()
        .flatten()
        .filter(|day| day.day >= snapshot.since && (snapshot.until.is_empty() || day.day < snapshot.until))
        .collect();

    let sum_daily = |get_metric: fn(&RtkDay) -> f64| days_in_period.iter().map(|day| get_metric(day)).sum::<f64>();
    let commands = sum_daily(|day| day.commands);
    let input = sum_daily(|day| day.input_tokens);
    let output = sum_daily(|day| day.output_tokens);
    let period_savings = sum_daily(|day| day.tokens);
    let filtered_input_tokens = sum_daily(|day| day.filtered_input_tokens.unwrap_or(0.));
    let filtered_saved_tokens = sum_daily(|day| day.filtered_saved_tokens.unwrap_or(0.));
    let global_total = global_savings.map(|savings| savings.tokens);
    let (saved, percent) = if has_daily_savings {
        (period_savings, safe_ratio(period_savings, input) * 100.)
    } else {
        scoped_savings.map_or((0., 0.), |savings| (savings.tokens, savings.percent))
    };
    Rtk {
        has_data: saved > 0. || commands > 0. || global_total.unwrap_or(0.) > 0.,
        saved,
        input,
        output,
        commands,
        percent: percent.round(),
        filtered_percent: (filtered_input_tokens > 0.).then(|| (filtered_saved_tokens / filtered_input_tokens * 100.).round()),
        project_total: project_savings.map(|savings| savings.tokens),
        global_total,
        global_fallback,
        approximate: scoped_savings.is_some() && !has_daily_savings || global_fallback,
        daily: rtk_daily_points(&snapshot.dates, &days_in_period),
    }
}

fn rtk_daily_points(dates: &[String], days_in_period: &[&RtkDay]) -> Vec<RtkPoint> {
    let savings_by_date: HashMap<&str, &RtkDay> = days_in_period.iter().map(|day| (day.day.as_str(), *day)).collect();
    let max_daily_savings = max_of(days_in_period.iter().map(|day| day.tokens));
    dates
        .iter()
        .map(|date| {
            let daily_savings = savings_by_date.get(date.as_str());
            let saved = daily_savings.map_or(0., |day| day.tokens);
            RtkPoint {
                day: date.clone(),
                saved,
                percent: daily_savings.map_or(0., |day| day.percent),
                ratio: safe_ratio(saved, max_daily_savings),
            }
        })
        .collect()
}

type ModelKey = (String, String, String);

fn model_key(engine: &str, model: &Option<String>, effort: &Option<String>) -> ModelKey {
    (engine.to_owned(), model.clone().unwrap_or_default(), effort.clone().unwrap_or_default())
}

pub fn build_dashboard(snapshot: &DashboardData, engines: &[SharedString]) -> Dashboard {
    let metrics = &snapshot.metrics;
    let rtk = build_rtk(snapshot);
    let (usage, tokens_by_model_and_effort) = build_usage(snapshot, engines);
    let orchestration = build_orchestration(metrics, engines);
    let models = build_models(metrics, &tokens_by_model_and_effort);
    let tools = build_tools(metrics);

    Dashboard {
        is_empty: metrics.performance.is_none()
            && !rtk.has_data
            && !usage.has_data
            && !orchestration.has_data
            && models.rows.is_empty()
            && tools.rows.is_empty(),
        approximate: metrics.approximate || rtk.approximate,
        rtk,
        usage,
        orchestration,
        models,
        tools,
    }
}

#[derive(Default)]
struct DailyTokenTotals {
    tokens: Tokens,
    tokens_by_engine: Vec<f64>,
}

fn build_usage(snapshot: &DashboardData, engines: &[SharedString]) -> (Usage, HashMap<ModelKey, f64>) {
    let usage_buckets = &snapshot.metrics.usage;
    let mut usage = Usage { engines: engines.to_vec(), has_data: !usage_buckets.is_empty(), ..Usage::default() };
    let mut usage_by_date: HashMap<&str, DailyTokenTotals> = HashMap::new();
    let mut usage_by_engine: BTreeMap<(usize, String), Tokens> = BTreeMap::new();
    let mut usage_by_model: Vec<(String, String, Tokens)> = Vec::new();
    let mut tokens_by_model_and_effort: HashMap<ModelKey, f64> = HashMap::new();
    for bucket in usage_buckets {
        let input = bucket.input_tokens.unwrap_or(0.);
        let output = bucket.output_tokens.unwrap_or(0.);
        usage.cache_read += bucket.cache_read_tokens.unwrap_or(0.);
        usage.cache_creation += bucket.cache_creation_tokens.unwrap_or(0.);
        usage.totals.add_bucket(bucket);

        let engine_rank = engine_rank(&bucket.engine, engines);
        let daily_totals = usage_by_date.entry(&bucket.day).or_insert_with(|| DailyTokenTotals {
            tokens: Tokens::default(),
            tokens_by_engine: vec![0.; engines.len()],
        });
        daily_totals.tokens.add_bucket(bucket);
        if let Some(engine_tokens) = daily_totals.tokens_by_engine.get_mut(engine_rank) {
            *engine_tokens += input + output;
        }
        usage_by_engine
            .entry((engine_rank, bucket.engine.clone()))
            .or_default()
            .add_bucket(bucket);
        model_token_totals(&mut usage_by_model, bucket).add_bucket(bucket);
        *tokens_by_model_and_effort.entry(model_key(&bucket.engine, &bucket.model, &bucket.effort)).or_default() += input + output;
    }
    usage.has_cost = usage.totals.cost.is_some();
    usage.daily = daily_usage(&snapshot.dates, &usage_by_date);
    let engine_totals = usage_by_engine
        .into_iter()
        .map(|((_, engine), tokens)| (engine, String::new(), tokens))
        .collect();
    usage.by_engine = ranked_usage_rows(engine_totals, usage.totals.total);
    usage.by_model = ranked_usage_rows(usage_by_model, usage.totals.total);
    (usage, tokens_by_model_and_effort)
}

fn model_token_totals<'a>(model_totals: &'a mut Vec<(String, String, Tokens)>, bucket: &UsageBucket) -> &'a mut Tokens {
    let model_name = bucket.model.as_deref().filter(|model| !model.is_empty()).unwrap_or("default");
    let model_index = model_totals
        .iter()
        .position(|(engine, model, _)| *engine == bucket.engine && model == model_name)
        .unwrap_or_else(|| {
            model_totals.push((bucket.engine.clone(), model_name.to_owned(), Tokens::default()));
            model_totals.len() - 1
        });
    &mut model_totals[model_index].2
}

fn daily_usage(dates: &[String], usage_by_date: &HashMap<&str, DailyTokenTotals>) -> Vec<DayUsage> {
    let max_daily_tokens = max_of(usage_by_date.values().map(|daily| daily.tokens.total));
    let max_daily_cost = max_of(usage_by_date.values().filter_map(|daily| daily.tokens.cost));
    dates
        .iter()
        .map(|date| {
            let daily_totals = usage_by_date.get(date.as_str());
            let tokens = daily_totals.map(|daily| daily.tokens.clone()).unwrap_or_default();
            DayUsage {
                day: date.clone(),
                token_ratio: safe_ratio(tokens.total, max_daily_tokens),
                cost_ratio: tokens.cost.map(|cost| safe_ratio(cost, max_daily_cost)),
                tokens,
                by_engine: daily_totals.map(|daily| daily.tokens_by_engine.clone()).unwrap_or_default(),
            }
        })
        .collect()
}

fn ranked_usage_rows(totals_by_name: Vec<(String, String, Tokens)>, grand_total: f64) -> Vec<UsageRow> {
    let max_tokens = max_of(totals_by_name.iter().map(|(_, _, tokens)| tokens.total));
    let mut rows: Vec<UsageRow> = totals_by_name
        .into_iter()
        .map(|(engine, model, tokens)| UsageRow {
            share: safe_ratio(tokens.total, grand_total),
            ratio: safe_ratio(tokens.total, max_tokens),
            engine,
            model,
            tokens,
        })
        .collect();
    rows.sort_by(|left, right| {
        right.tokens.total.total_cmp(&left.tokens.total).then(right.tokens.cost.partial_cmp(&left.tokens.cost).unwrap_or(std::cmp::Ordering::Equal))
    });
    rows
}

fn build_orchestration(metrics: &Metrics, engines: &[SharedString]) -> Orchestration {
    let mut delegates = Outcomes::default();
    let mut native = Outcomes::default();
    let mut per_engine: BTreeMap<(usize, String), Outcomes> = BTreeMap::new();
    for bucket in &metrics.delegates {
        delegates.add(bucket);
        per_engine.entry((engine_rank(&bucket.engine, engines), bucket.engine.clone())).or_default().add(bucket);
    }
    for bucket in &metrics.native_agents {
        native.add(bucket);
    }
    let max_delegations = max_of(per_engine.values().map(|row| row.total as f64));
    let mut by_engine: Vec<EngineOutcomes> = per_engine
        .into_iter()
        .map(|((_, engine), outcomes)| EngineOutcomes { engine, ratio: safe_ratio(outcomes.total as f64, max_delegations), outcomes })
        .collect();
    by_engine.sort_by(|left, right| right.outcomes.total.cmp(&left.outcomes.total));
    let finished_delegations = delegates.completed + delegates.failed + delegates.cancelled;
    Orchestration {
        has_data: delegates.total > 0
            || native.total > 0
            || metrics.permissions.asked > 0
            || metrics.calls.started > 0
            || metrics.dictations.count > 0
            || metrics.errors > 0,
        completion_rate: safe_ratio(delegates.completed as f64, finished_delegations as f64),
        approximate: delegates.approximate || native.approximate || metrics.calls.approximate,
        delegates,
        by_engine,
        native,
    }
}

fn build_models(metrics: &Metrics, tokens_by_model_and_effort: &HashMap<ModelKey, f64>) -> Models {
    let mut models = Models::default();
    let mut rows_by_key: BTreeMap<ModelKey, ModelRow> = BTreeMap::new();
    for bucket in &metrics.models {
        let key = model_key(&bucket.engine, &bucket.model, &bucket.effort);
        let total_tokens = tokens_by_model_and_effort.get(&key).copied().unwrap_or(0.);
        let row = rows_by_key.entry(key).or_insert_with(|| ModelRow {
            engine: bucket.engine.clone(),
            model: bucket.model.clone().filter(|model| !model.is_empty()),
            effort: bucket.effort.clone().filter(|effort| !effort.is_empty()),
            sessions: 0,
            share: 0.,
            ratio: 0.,
            total_tokens,
            approximate: false,
        });
        row.sessions += bucket.sessions;
        row.approximate |= bucket.approximate;
        models.total_sessions += bucket.sessions;
        models.approximate |= bucket.approximate;
    }
    let max_model_sessions = max_of(rows_by_key.values().map(|row| row.sessions as f64));
    models.rows = rows_by_key.into_values().collect();
    for row in &mut models.rows {
        row.share = safe_ratio(row.sessions as f64, models.total_sessions as f64);
        row.ratio = safe_ratio(row.sessions as f64, max_model_sessions);
    }
    models.rows.sort_by(|left, right| {
        right.sessions.cmp(&left.sessions).then(right.total_tokens.total_cmp(&left.total_tokens))
    });
    models
}

fn build_tools(metrics: &Metrics) -> Tools {
    let mut tools = Tools { retention_days: metrics.tool_retention_days, ..Tools::default() };
    let mut calls_by_kind: BTreeMap<&str, (u64, u64, bool)> = BTreeMap::new();
    for bucket in &metrics.tools {
        let (count, failed, approximate) = calls_by_kind.entry(&bucket.kind).or_default();
        *count += bucket.count;
        *failed += bucket.failed;
        *approximate |= bucket.approximate;
        tools.total += bucket.count;
        tools.failed += bucket.failed;
        tools.approximate |= bucket.approximate;
    }
    let max_calls = max_of(calls_by_kind.values().map(|(count, _, _)| *count as f64));
    tools.rows = calls_by_kind
        .into_iter()
        .map(|(kind, (count, failed, approximate))| ToolRow {
            kind: kind.to_owned(),
            count,
            failed,
            share: safe_ratio(count as f64, tools.total as f64),
            ratio: safe_ratio(count as f64, max_calls),
            failed_ratio: safe_ratio(failed as f64, count as f64),
            approximate,
        })
        .collect();
    tools.rows.sort_by(|left, right| right.count.cmp(&left.count));
    tools.failure_rate = safe_ratio(tools.failed as f64, tools.total as f64);
    tools
}
