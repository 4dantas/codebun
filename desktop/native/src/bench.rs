use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::fs;
use std::io::{self, BufRead};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::{Duration, Instant};

use anyhow::{Context as _, ensure};
use futures::StreamExt as _;
use futures::channel::{mpsc, oneshot};
use gpui_kit::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::host::bridge::normalize_recorded_payload;
use crate::host::model::{Model, ModelEvent};
use crate::host::store::Changed;

const SCENARIOS: [&str; 4] = ["busy", "stream", "steps", "switch"];
const MILLISECONDS_PER_SECOND: f64 = 1_000.;
const SLOW_FRAME_THRESHOLD_MS: f64 = 33.;
const IDLE_SAMPLE_DURATION: Duration = Duration::from_secs(1);
const VERIFICATION_STALL: Duration = Duration::from_millis(50);
const TRANSCRIPT_SETTLE_DELAY: Duration = Duration::from_millis(400);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ready {
    transcript: Value,
    #[serde(alias = "durationsMs")]
    scenario_durations_ms: HashMap<String, f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordedPush {
    #[serde(alias = "t")]
    offset_ms: f64,
    event: String,
    payload: Value,
}

struct Push {
    timestamp: Duration,
    event: String,
    payload: Value,
}

struct Scenario {
    duration: Duration,
    pushes: Vec<Push>,
}

fn duration_from_milliseconds(milliseconds: f64) -> Result<Duration> {
    Duration::try_from_secs_f64(milliseconds / MILLISECONDS_PER_SECOND).context("invalid timestamp in milliseconds")
}

fn read_scenario(text: &str, duration: Duration) -> Result<Scenario> {
    let mut pushes = Vec::new();
    let mut previous_timestamp = Duration::ZERO;
    for (index, line) in text.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let line_number = index + 1;
        let RecordedPush { offset_ms, event, mut payload } =
            serde_json::from_str(line).with_context(|| format!("line {line_number}"))?;
        let timestamp = duration_from_milliseconds(offset_ms).with_context(|| format!("line {line_number}"))?;
        ensure!(
            timestamp >= previous_timestamp && timestamp <= duration,
            "line {line_number}: timestamp out of order or past scenario end"
        );
        ensure!(!event.is_empty(), "line {line_number}: empty event name");
        previous_timestamp = timestamp;
        normalize_recorded_payload(&event, &mut payload);
        pushes.push(Push { timestamp, event, payload });
    }
    ensure!(!pushes.is_empty(), "scenario has no pushes");
    Ok(Scenario { duration, pushes })
}

fn load(dir: &Path) -> Result<(Value, Vec<(&'static str, Scenario)>)> {
    let path = dir.join("ready.json");
    let Ready {
        mut transcript,
        scenario_durations_ms,
    } = serde_json::from_slice::<Ready>(
        &fs::read(&path).with_context(|| path.display().to_string())?,
    )
    .with_context(|| path.display().to_string())?;
    ensure!(
        transcript["reset"] == true,
        "ready transcript must reset the rows"
    );
    normalize_recorded_payload("transcript", &mut transcript);
    let mut scenarios = Vec::new();
    for name in SCENARIOS {
        let duration = duration_from_milliseconds(
            *scenario_durations_ms
                .get(name)
                .with_context(|| format!("missing scenarioDurationsMs.{name}"))?,
        )?;
        ensure!(!duration.is_zero(), "{name}: zero duration");
        let path = dir.join(format!("{name}.jsonl"));
        let text = fs::read_to_string(&path).with_context(|| path.display().to_string())?;
        let scenario =
            read_scenario(&text, duration).with_context(|| path.display().to_string())?;
        scenarios.push((name, scenario));
    }
    Ok((transcript, scenarios))
}

#[derive(Default)]
struct FrameSamples {
    previous_frame_time: Option<Instant>,
    intervals_ms: Vec<f64>,
    inactive_frames: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FrameStats {
    elapsed_ms: f64,
    frames: usize,
    inactive_frames: usize,
    p50_ms: f64,
    p95_ms: f64,
    over33_pct: f64,
}

impl FrameSamples {
    fn stats(mut self, elapsed: Duration) -> Result<FrameStats> {
        let frames = self.intervals_ms.len();
        ensure!(frames > 0, "no frame intervals");
        self.intervals_ms.sort_unstable_by(f64::total_cmp);
        let percentile = |rank_fraction: f64| self.intervals_ms[(rank_fraction * frames as f64).ceil() as usize - 1];
        let slow_frame_count = self.intervals_ms.iter().filter(|milliseconds| **milliseconds > SLOW_FRAME_THRESHOLD_MS).count();
        Ok(FrameStats {
            elapsed_ms: elapsed.as_secs_f64() * MILLISECONDS_PER_SECOND,
            frames,
            inactive_frames: self.inactive_frames,
            p50_ms: percentile(0.5),
            p95_ms: percentile(0.95),
            over33_pct: 100. * slow_frame_count as f64 / frames as f64,
        })
    }
}

fn is_window_focused(window: &Window) -> bool {
    window.is_window_active() && window.is_visible()
}

type FrameSampler = Rc<RefCell<Option<FrameSamples>>>;

fn sample_next_frame(window: &Window, sampler: FrameSampler) {
    window.on_next_frame(move |window, _| {
        let now = Instant::now();
        {
            let mut sampler = sampler.borrow_mut();
            let Some(samples) = sampler.as_mut() else {
                return;
            };
            if let Some(previous_frame_time) = samples.previous_frame_time.replace(now) {
                samples
                    .intervals_ms
                    .push((now - previous_frame_time).as_secs_f64() * MILLISECONDS_PER_SECOND);
            }
            samples.inactive_frames += usize::from(!is_window_focused(window));
        }
        sample_next_frame(window, sampler);
    });
}

fn start_sampler(window: &Window) -> FrameSampler {
    let sampler = Rc::new(RefCell::new(Some(FrameSamples::default())));
    sample_next_frame(window, sampler.clone());
    sampler
}

fn emit(message: Value) {
    eprintln!("codebun-bench {message}");
}

fn open_driver_control() -> Result<Option<mpsc::UnboundedReceiver<()>>> {
    if std::env::var_os("CODEBUN_BENCH_SYNC").as_deref() != Some("1".as_ref()) {
        return Ok(None);
    }
    let (continue_sender, continue_receiver) = mpsc::unbounded();
    std::thread::Builder::new()
        .name("bench-control".into())
        .spawn(move || {
            for line in io::stdin().lock().lines() {
                if line.as_deref().ok() != Some("continue") || continue_sender.unbounded_send(()).is_err() {
                    break;
                }
            }
        })?;
    Ok(Some(continue_receiver))
}

async fn boundary(control: &mut Option<mpsc::UnboundedReceiver<()>>, event: Value) -> Result<()> {
    emit(event);
    if let Some(control) = control {
        ensure!(
            control.next().await.is_some(),
            "benchmark driver disconnected"
        );
    }
    Ok(())
}

async fn next_frame(cx: &mut AsyncWindowContext) -> Result<()> {
    let (frame_sender, frame_receiver) = oneshot::channel();
    cx.update(|window, _| {
        window.on_next_frame(move |_, _| {
            let _ = frame_sender.send(());
        })
    })?;
    frame_receiver.await.context("window closed before the next frame")
}

fn apply(model: &Entity<Model>, cx: &mut App, pushes: impl IntoIterator<Item = (String, Value)>) {
    model.update(cx, |model, cx| {
        let mut changed = Changed::default();
        for (event, payload) in pushes {
            model.apply(&event, payload, &mut changed, cx);
        }
        if changed != Changed::default() {
            cx.emit(ModelEvent::Changed(changed));
        }
    });
}

async fn wait_until(executor: &BackgroundExecutor, timestamp: Instant) {
    let now = Instant::now();
    if timestamp > now {
        executor.timer(timestamp - now).await;
    }
}

async fn replay(
    cx: &mut AsyncWindowContext,
    executor: &BackgroundExecutor,
    model: &Entity<Model>,
    scenario: Scenario,
) -> Result<FrameStats> {
    let sampler = cx.update(|window, _| start_sampler(window))?;
    let start = Instant::now();
    let mut remaining_pushes = scenario.pushes.into_iter().peekable();
    while let Some(first) = remaining_pushes.next() {
        let timestamp = first.timestamp;
        wait_until(executor, start + timestamp).await;
        let batch = std::iter::once(first).chain(std::iter::from_fn(|| {
            remaining_pushes.next_if(|push| push.timestamp == timestamp)
        }));
        cx.update(|_, cx| apply(model, cx, batch.map(|push| (push.event, push.payload))))?;
    }
    wait_until(executor, start + scenario.duration).await;
    let elapsed = start.elapsed();
    sampler
        .borrow_mut()
        .take()
        .expect("active sampler")
        .stats(elapsed)
}

struct BenchmarkPlan<'a> {
    transcript: Value,
    scenarios: Vec<(&'a str, Scenario)>,
}

async fn measure(
    cx: &mut AsyncWindowContext,
    executor: &BackgroundExecutor,
    model: Entity<Model>,
    BenchmarkPlan { transcript, scenarios }: BenchmarkPlan<'_>,
) -> Result<()> {
    let mut driver_control = open_driver_control()?;
    let focus = wait_for_focused_window(cx, &model, &mut driver_control).await?;

    for (name, scenario) in scenarios {
        measure_scenario(
            cx,
            executor,
            ScenarioRun {
                model: &model,
                name,
                scenario,
                focus_lost: &focus.window_lost_focus,
                driver_control: &mut driver_control,
            },
        )
        .await?;

        cx.update(|_, cx| apply(&model, cx, [("transcript".into(), transcript.clone())]))?;
        executor.timer(TRANSCRIPT_SETTLE_DELAY).await;
    }
    ensure!(!focus.window_lost_focus.get(), "window lost focus or visibility");
    drop(focus);
    if std::env::var_os("CODEBUN_BENCH_VERIFY_FRAMES").is_some() {
        verify_frames(cx, executor).await?;
    }
    emit(json!({"event": "done"}));
    Ok(())
}

struct WindowFocusMonitor {
    window_lost_focus: Rc<Cell<bool>>,
    _activation: Subscription,
    _visibility: Subscription,
}

async fn wait_for_focused_window(
    cx: &mut AsyncWindowContext,
    model: &Entity<Model>,
    driver_control: &mut Option<mpsc::UnboundedReceiver<()>>,
) -> Result<WindowFocusMonitor> {
    while !cx.update(|_, cx| model.read(cx).ready)? {
        next_frame(cx).await?;
    }
    next_frame(cx).await?;
    emit(json!({"event": "loaded"}));

    while !cx.update(|window, _| is_window_focused(window))? {
        next_frame(cx).await?;
    }
    let focus_lost = Rc::new(Cell::new(false));
    let (activation_subscription, visibility_subscription, viewport_report) = cx.update(|window, cx| {
        let focus_loss_flag = focus_lost.clone();
        let activation = model.update(cx, |_, cx| {
            cx.observe_window_activation(window, move |_, window, _| {
                if !window.is_window_active() {
                    focus_loss_flag.set(true);
                }
            })
        });
        let focus_loss_flag = focus_lost.clone();
        let visibility = window.observe_window_visibility(move |visibility, _, _| {
            if !visibility.is_visible() {
                focus_loss_flag.set(true);
            }
        });
        let viewport = window.viewport_size();
        let viewport_report = json!({
            "event": "focused",
            "width": f32::from(viewport.width),
            "height": f32::from(viewport.height),
            "scale": window.scale_factor(),
            "gpu": window.gpu_specs(),
        });
        (activation, visibility, viewport_report)
    })?;
    boundary(driver_control, viewport_report).await?;
    Ok(WindowFocusMonitor {
        window_lost_focus: focus_lost,
        _activation: activation_subscription,
        _visibility: visibility_subscription,
    })
}

struct ScenarioRun<'a> {
    model: &'a Entity<Model>,
    name: &'a str,
    scenario: Scenario,
    focus_lost: &'a Cell<bool>,
    driver_control: &'a mut Option<mpsc::UnboundedReceiver<()>>,
}

async fn measure_scenario(
    cx: &mut AsyncWindowContext,
    executor: &BackgroundExecutor,
    ScenarioRun { model, name, scenario, focus_lost, driver_control }: ScenarioRun<'_>,
) -> Result<()> {
    let duration_ms = scenario.duration.as_secs_f64() * MILLISECONDS_PER_SECOND;
    boundary(driver_control, json!({"event": "before", "scenario": name})).await?;
    ensure!(
        !focus_lost.get(),
        "window lost focus or visibility before {name}"
    );
    let frame_statistics = replay(cx, executor, model, scenario)
        .await
        .with_context(|| format!("replaying {name}"))?;
    ensure!(
        frame_statistics.inactive_frames == 0 && !focus_lost.get(),
        "window lost focus or visibility during {name}"
    );
    boundary(
        driver_control,
        json!({"event": "after", "scenario": name, "durationMs": duration_ms, "frames": frame_statistics}),
    )
    .await?;
    Ok(())
}

struct IdleView(Rc<Cell<usize>>);

impl Render for IdleView {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        self.0.set(self.0.get() + 1);
        div().size_full()
    }
}

async fn verify_frames(cx: &mut AsyncWindowContext, executor: &BackgroundExecutor) -> Result<()> {
    let renders = Rc::new(Cell::new(0));
    cx.update(|window, cx| window.replace_root(cx, |_, _| IdleView(renders.clone())))?;
    next_frame(cx).await?;
    next_frame(cx).await?;
    let initial_renders = renders.get();
    executor.timer(IDLE_SAMPLE_DURATION).await;
    let idle_renders = renders.get() - initial_renders;
    let sampler = cx.update(|window, _| start_sampler(window))?;
    executor.timer(IDLE_SAMPLE_DURATION).await;
    let sampled_renders = renders.get() - initial_renders - idle_renders;

    let idle_intervals = sampler
        .borrow()
        .as_ref()
        .expect("active sampler")
        .intervals_ms
        .len();
    cx.update(|_, _| std::thread::sleep(VERIFICATION_STALL))?;
    next_frame(cx).await?;
    let samples = sampler.borrow_mut().take().expect("active sampler");
    let stall_frame_ms = samples.intervals_ms[idle_intervals..]
        .iter()
        .copied()
        .reduce(f64::max);
    emit(json!({
        "event": "frame-check",
        "idle_renders": idle_renders,
        "sampled_renders": sampled_renders,
        "idle_intervals": idle_intervals,
        "stall_frame_ms": stall_frame_ms,
    }));
    ensure!(
        initial_renders > 0 && idle_renders == 0 && sampled_renders == 0 && idle_intervals > 0,
        "idle frame sampler failed"
    );
    ensure!(
        stall_frame_ms.is_some_and(|milliseconds| milliseconds > SLOW_FRAME_THRESHOLD_MS),
        "frame sampler missed the 50 ms UI stall"
    );
    Ok(())
}

pub fn run(model: Entity<Model>, dir: PathBuf, window: &mut Window, cx: &mut App) {
    let executor = cx.background_executor().clone();
    let fixtures = executor.spawn(async move { load(&dir) });
    window
        .spawn(cx, async move |cx| {
            let result = match fixtures.await {
                Ok((transcript, scenarios)) => {
                    measure(cx, &executor, model, BenchmarkPlan { transcript, scenarios }).await
                }
                Err(error) => Err(error),
            };
            if let Err(error) = result {
                emit(json!({"event": "error", "message": format!("{error:#}")}));
            }
            let _ = cx.update(|_, cx| cx.quit());
        })
        .detach();
}

#[cfg(test)]
mod tests {
    use super::{FrameSamples, duration_from_milliseconds, read_scenario};

    #[test]
    fn reads_fractional_timestamps_and_preserves_order() {
        let duration = duration_from_milliseconds(50.5).unwrap();
        let scenario = read_scenario(
            r#"{"offsetMs":16.667,"event":"snapshot","payload":{"revision":2}}
{"offsetMs":16.667,"event":"transcript","payload":null}

{"offsetMs":50.5,"event":"snapshot","payload":{}}"#,
            duration,
        )
        .unwrap();
        assert_eq!(scenario.duration, duration);
        assert_eq!(scenario.pushes.len(), 3);
        assert_eq!(scenario.pushes[0].timestamp.as_micros(), 16_667);
        assert_eq!(scenario.pushes[0].timestamp, scenario.pushes[1].timestamp);
        assert_eq!(scenario.pushes[1].event, "transcript");
        assert_eq!(scenario.pushes[0].payload["revision"], 2);
        assert_eq!(scenario.pushes[2].timestamp, duration);
    }

    #[test]
    fn rejects_malformed_or_misordered_recordings() {
        let duration = duration_from_milliseconds(25.).unwrap();
        let recorded_push = |timestamp| format!(r#"{{"offsetMs":{timestamp},"event":"snapshot","payload":null}}"#);
        for invalid in [
            String::new(),
            "{".into(),
            r#"{"event":"snapshot","payload":null}"#.into(),
            recorded_push(-1),
            recorded_push(26),
            format!("{}\n{}", recorded_push(25), recorded_push(20)),
        ] {
            assert!(read_scenario(&invalid, duration).is_err(), "{invalid:?}");
        }
    }

    #[test]
    fn uses_nearest_rank_and_counts_strictly_above_33_ms() {
        let mut intervals_ms: Vec<_> = (1..=18).rev().map(f64::from).collect();
        intervals_ms.extend([33., 50.]);
        let stats = FrameSamples {
            intervals_ms,
            ..FrameSamples::default()
        }
        .stats(duration_from_milliseconds(200.).unwrap())
        .unwrap();
        assert_eq!(stats.p50_ms, 10.);
        assert_eq!(stats.p95_ms, 33.);
        assert_eq!(stats.over33_pct, 5.);
        assert_eq!(stats.frames, 20);
        assert!(
            FrameSamples::default()
                .stats(duration_from_milliseconds(200.).unwrap())
                .is_err()
        );
    }
}
