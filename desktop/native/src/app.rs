use std::borrow::Cow;
use std::cell::Cell;
use std::path::PathBuf;
use std::rc::Rc;
use std::time::Duration;

use gpui_kit::*;

use crate::host::bridge::{Bridge, Inbound, read_scenario};
use crate::host::model::{Model, ModelEvent};
use crate::root::Root;
use crate::design::assets::Assets;
use crate::design::theme::Theme;
use crate::screens::computer_control::process::PANEL_FLAG;

fn assets_dir() -> PathBuf {
    std::env::var_os("CODEBUN_UI_ASSETS")
        .map(PathBuf::from)
        .or_else(|| {
            let executable = std::env::current_exe().ok()?;
            let directory = executable.parent()?.join("assets");
            directory.is_dir().then_some(directory)
        })
        .unwrap_or_else(|| PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/assets")))
}

fn load_fonts(asset_directory: &std::path::Path, cx: &mut App) {
    let Ok(entries) = std::fs::read_dir(asset_directory.join("fonts")) else {
        return;
    };
    let fonts: Vec<Cow<'static, [u8]>> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension()
                .and_then(|extension| extension.to_str())
                .is_some_and(|extension| {
                    extension.eq_ignore_ascii_case("ttf") || extension.eq_ignore_ascii_case("otf")
                })
        })
        .filter_map(|path| std::fs::read(path).ok().map(Cow::Owned))
        .collect();
    if let Err(error) = cx.text_system().add_fonts(fonts) {
        eprintln!("codebun-ui: could not load fonts: {error}");
    }
}

fn smooth_text(cx: &mut App) {
    cx.set_text_rendering_mode(TextRenderingMode::Grayscale);
}

struct LaunchConfiguration {
    bridge: Bridge,
    inbound: futures::channel::mpsc::UnboundedReceiver<Inbound>,
    benchmark_directory: Option<PathBuf>,
    is_control_panel: bool,
}

fn launch() -> anyhow::Result<LaunchConfiguration> {
    use std::io::IsTerminal as _;
    let mut arguments = std::env::args().skip(1);
    if std::env::args().nth(1).is_some_and(|argument| argument == PANEL_FLAG) {
        let (bridge, inbound) = Bridge::stdio();
        return Ok(LaunchConfiguration { bridge, inbound, benchmark_directory: None, is_control_panel: true });
    }
    let (mut state_path, mut scenario_path, mut replay_delay_ms, mut benchmark_directory) = (None, None, 0u64, None);
    while let Some(flag) = arguments.next() {
        let mut flag_value = || arguments.next().ok_or_else(|| anyhow::anyhow!("{flag} needs a value"));
        match flag.as_str() {
            "--state" => state_path = Some(PathBuf::from(flag_value()?)),
            "--scenario" => scenario_path = Some(PathBuf::from(flag_value()?)),
            "--delay-ms" => replay_delay_ms = flag_value()?.parse()?,
            "--bench" => benchmark_directory = Some(PathBuf::from(flag_value()?)),
            other => anyhow::bail!("unknown argument {other}"),
        }
    }
    if let Some(benchmark_path) = &benchmark_directory {
        state_path = Some(benchmark_path.join("ready.json"));
    }
    if state_path.is_none() && std::io::stdin().is_terminal() {
        state_path = Some(PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/bench/ready.json")));
    }
    let Some(state_path) = state_path else {
        let (bridge, inbound) = Bridge::stdio();
        return Ok(LaunchConfiguration { bridge, inbound, benchmark_directory, is_control_panel: false });
    };
    let read = |path: &PathBuf| {
        std::fs::read_to_string(path).map_err(|error| anyhow::anyhow!("{}: {error}", path.display()))
    };
    let timed = match &scenario_path {
        Some(path) => read_scenario(&read(path)?)?,
        None => Vec::new(),
    };
    let (bridge, inbound) =
        Bridge::replay(serde_json::from_str(&read(&state_path)?)?, timed, std::time::Duration::from_millis(replay_delay_ms));
    Ok(LaunchConfiguration { bridge, inbound, benchmark_directory, is_control_panel: false })
}

#[cfg(target_os = "linux")]
const CLIENT_SHADOW: f32 = 20.;
#[cfg(not(target_os = "linux"))]
const CLIENT_SHADOW: f32 = 0.;
const DEFAULT_CONTENT_WIDTH: f32 = 1440.;
const DEFAULT_CONTENT_HEIGHT: f32 = 900.;
const MIN_SAVED_FRAME_WIDTH: f32 = 400.;
const MIN_SAVED_FRAME_HEIGHT: f32 = 300.;
const TITLE_BAR_VISIBILITY_HEIGHT: f32 = 40.;
const MIN_WINDOW_WIDTH: f32 = 900.;
const MIN_WINDOW_HEIGHT: f32 = 560.;
const FRAME_SAVE_DEBOUNCE: Duration = Duration::from_millis(500);
const X11_MAXIMIZATION_TIMEOUT: Duration = Duration::from_secs(2);

fn window_size() -> Size<Pixels> {
    if let Some(frame) = saved_frame() {
        return frame.size;
    }
    let (width, height) = std::env::var("CODEBUN_UI_SIZE")
        .ok()
        .and_then(|value| {
            let (width, height) = value.split_once('x')?;
            Some((width.parse::<f32>().ok()?, height.parse::<f32>().ok()?))
        })
        .unwrap_or((DEFAULT_CONTENT_WIDTH, DEFAULT_CONTENT_HEIGHT));
    size(px(width + 2. * CLIENT_SHADOW), px(height + 2. * CLIENT_SHADOW))
}

fn saved_frame() -> Option<Bounds<Pixels>> {
    parse_frame(&std::env::var("CODEBUN_UI_FRAME").ok()?).map(|(bounds, _)| bounds)
}

fn parse_frame(text: &str) -> Option<(Bounds<Pixels>, bool)> {
    let saved_frame: serde_json::Value = serde_json::from_str(text).ok()?;
    let coordinate = |key: &str| saved_frame.get(key)?.as_f64().map(|number| number as f32);
    let (width, height) = (coordinate("width")?, coordinate("height")?);
    if width < MIN_SAVED_FRAME_WIDTH || height < MIN_SAVED_FRAME_HEIGHT {
        return None;
    }
    let origin = point(px(coordinate("x").unwrap_or(0.)), px(coordinate("y").unwrap_or(0.)));
    Some((Bounds { origin, size: size(px(width), px(height)) }, saved_frame["maximized"] == true))
}

fn initial_bounds(cx: &App) -> WindowBounds {
    let saved = std::env::var("CODEBUN_UI_FRAME").ok().and_then(|text| parse_frame(&text));
    let Some((bounds, is_maximized)) = saved else {
        return WindowBounds::Windowed(Bounds::centered(None, window_size(), cx));
    };
    let title_bar_strip = Bounds { origin: bounds.origin, size: size(bounds.size.width, px(TITLE_BAR_VISIBILITY_HEIGHT)) };
    let is_on_display = cx.displays().iter().any(|display| display.bounds().intersects(&title_bar_strip));
    let bounds = if is_on_display { bounds } else { Bounds::centered(None, bounds.size, cx) };
    if is_maximized { WindowBounds::Maximized(bounds) } else { WindowBounds::Windowed(bounds) }
}

fn frame_json(bounds: WindowBounds) -> serde_json::Value {
    let (bounds, is_maximized) = match bounds {
        WindowBounds::Windowed(bounds) | WindowBounds::Fullscreen(bounds) => (bounds, false),
        WindowBounds::Maximized(bounds) => (bounds, true),
    };
    serde_json::json!({
        "x": f32::from(bounds.origin.x), "y": f32::from(bounds.origin.y),
        "width": f32::from(bounds.size.width), "height": f32::from(bounds.size.height), "maximized": is_maximized,
    })
}

fn confirmed_frame(bounds: WindowBounds, is_awaiting_maximization: &Cell<bool>, has_maximization_timed_out: bool) -> Option<serde_json::Value> {
    if has_maximization_timed_out {
        if !is_awaiting_maximization.replace(false) {
            return None;
        }
    } else if is_awaiting_maximization.get() && !matches!(bounds, WindowBounds::Maximized(_)) {
        return None;
    }
    is_awaiting_maximization.set(false);
    Some(frame_json(bounds))
}

fn connect_window(model: &Entity<Model>, window: &mut Window, maximize_after_mapping: bool, cx: &mut Context<Root>) {
    let model_for_bounds = model.clone();
    let mut pending_frame_save: Option<Task<()>> = None;
    let is_awaiting_maximization = Rc::new(Cell::new(maximize_after_mapping));
    if maximize_after_mapping {
        let is_awaiting_maximization = is_awaiting_maximization.clone();
        let model = model.clone();
        window.spawn(cx, async move |cx| {
            cx.background_executor().timer(X11_MAXIMIZATION_TIMEOUT).await;
            let _ = cx.update(|window, cx| {
                if let Some(frame) = confirmed_frame(window.window_bounds(), &is_awaiting_maximization, true) {
                    send_window_command(&model, "$saveWindowFrame", frame, cx);
                }
            });
        }).detach();
    }
    cx.observe_window_bounds(window, move |_, window, cx| {
        let Some(frame) = confirmed_frame(window.window_bounds(), &is_awaiting_maximization, false) else { return };
        let model = model_for_bounds.clone();
        let _ = pending_frame_save.replace(cx.spawn(async move |_, cx| {
            cx.background_executor().timer(FRAME_SAVE_DEBOUNCE).await;
            let _ = cx.update(|cx| send_window_command(&model, "$saveWindowFrame", frame, cx));
        }));
    })
    .detach();
    let model_for_focus = model.clone();
    let mut should_maximize_on_activation = maximize_after_mapping;
    cx.observe_window_activation(window, move |_, window, cx| {
        let is_active = window.is_window_active();
        if is_active && std::mem::take(&mut should_maximize_on_activation) && !window.is_maximized() {
            window.zoom_window();
        }
        send_window_command(&model_for_focus, "$setWindowFocused", serde_json::json!({ "focused": is_active }), cx);
    })
    .detach();
    cx.subscribe_in(model, window, |_, model, event: &ModelEvent, window, cx| match event {
        ModelEvent::Other(name, _) if name == "$activateWindow" => window.activate_window(),
        ModelEvent::Other(name, payload) if name == "$pickPaths" => {
            pick_paths(model, payload, cx);
        }
        _ => {}
    })
    .detach();
}

fn send_window_command(model: &Entity<Model>, command: &'static str, input: serde_json::Value, cx: &App) {
    model.read(cx).call(command, input, cx).detach();
}

fn pick_paths(model: &Entity<Model>, payload: &serde_json::Value, cx: &mut Context<Root>) {
    let pick_id = payload["pickId"].clone();
    let should_pick_directory = payload["directory"] == true;
    let path_selection = cx.prompt_for_paths(PathPromptOptions {
        files: !should_pick_directory,
        directories: should_pick_directory,
        multiple: payload["multiple"] == true,
        prompt: None,
    });
    let model = model.clone();
    cx.spawn(async move |_, cx| {
        let reply = match path_selection.await {
            Ok(Ok(paths)) => serde_json::json!({ "pickId": pick_id, "paths": paths.unwrap_or_default() }),
            Ok(Err(error)) => serde_json::json!({ "pickId": pick_id, "error": error.to_string() }),
            Err(_) => serde_json::json!({ "pickId": pick_id, "paths": [] }),
        };
        let _ = cx.update(|cx| send_window_command(&model, "$completePathPicker", reply, cx));
    })
    .detach();
}

pub fn run() {
    let launch = match launch() {
        Ok(launch) => launch,
        Err(error) => {
            eprintln!("codebun-ui: {error}");
            std::process::exit(2);
        }
    };
    let asset_directory = assets_dir();
    let assets = Assets::from_directory(asset_directory.clone());
    gpui_kit::platform::application()
        .with_assets(assets.clone())
        .run(move |cx| {
            gpui_kit::init(cx);
            crate::design::kit::bind_dialog_control_keys(cx);
            crate::screens::autopilot::bind_screen_keys(cx);
            assets.install_icon_resolver(cx);
            smooth_text(cx);
            load_fonts(&asset_directory, cx);
            Theme::load(&asset_directory).install(cx);
            let LaunchConfiguration { bridge, inbound, benchmark_directory, is_control_panel } = launch;
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));

            crate::screens::settings::restore_appearance(&model, cx);

            cx.on_window_closed(|cx, _| {
                if cx.windows().is_empty() {
                    cx.quit();
                }
            })
            .detach();

            if is_control_panel {
                crate::screens::computer_control::panel::open_when_controlled(model, cx);
            } else {
                open_main_window(model, benchmark_directory, cx);
                cx.activate(true);
            }
        });
}

fn open_main_window(model: Entity<Model>, benchmark_directory: Option<PathBuf>, cx: &mut App) {
    let (bounds, maximize_after_mapping) = defer_x11_maximization(initial_bounds(cx), cx.compositor_name());
    let options = WindowOptions {
        window_bounds: Some(bounds),
        window_min_size: Some(size(px(MIN_WINDOW_WIDTH), px(MIN_WINDOW_HEIGHT))),
        #[cfg(target_os = "linux")]
        window_decorations: Some(WindowDecorations::Client),
        app_id: Some(std::env::var("CODEBUN_UI_APP_ID").unwrap_or_else(|_| "codebun-ui".into())),
        ..crate::shell::title_bar_options(Theme::global(cx).title_bar_height)
    };
    gpui_kit::open_window(options, cx, move |window, cx| {
        window.set_window_title("CodeBun");
        #[cfg(target_os = "macos")]
        crate::shell::align_traffic_lights(window, cx);
        if let Some(gpu) = window.gpu_specs() {
            eprintln!(
                "codebun-ui: gpu={:?} driver={:?} software={}",
                gpu.device_name, gpu.driver_name, gpu.is_software_emulated
            );
        }
        if let Some(benchmark_path) = benchmark_directory {
            crate::bench::run(model.clone(), benchmark_path, window, cx);
        }
        cx.new(|cx| {
            #[cfg(target_os = "linux")]
            correct_extra_shadow(window, cx);
            connect_window(&model, window, maximize_after_mapping, cx);
            Root::new(model, window, cx)
        })
    })
    .expect("failed to open the window");
}

fn defer_x11_maximization(bounds: WindowBounds, compositor: &str) -> (WindowBounds, bool) {
    match bounds {
        WindowBounds::Maximized(geometry) if compositor == "X11" => (WindowBounds::Windowed(geometry), true),
        _ => (bounds, false),
    }
}

#[cfg(target_os = "linux")]
fn correct_extra_shadow(window: &mut Window, cx: &mut Context<Root>) {
    let requested_size = window_size();
    let size_with_extra_shadow = requested_size + size(px(2. * CLIENT_SHADOW), px(2. * CLIENT_SHADOW));
    let mut has_corrected_size = false;
    cx.observe_window_bounds(window, move |_, window, _| {
        if !has_corrected_size && !window.is_maximized() && window.viewport_size() == size_with_extra_shadow {
            has_corrected_size = true;
            window.resize(requested_size);
        }
    })
    .detach();
}

#[cfg(test)]
mod tests {
    use super::{Cell, confirmed_frame, defer_x11_maximization, frame_json, parse_frame, smooth_text};
    use gpui_kit::{Bounds, WindowBounds, point, px, size};

    #[test]
    fn x11_saves_the_restored_frame_after_maximization_is_confirmed() {
        let geometry = Bounds { origin: point(px(0.), px(0.)), size: size(px(1280.), px(800.)) };
        let maximized = WindowBounds::Maximized(geometry);
        let normal = WindowBounds::Windowed(geometry);
        assert!(matches!(defer_x11_maximization(maximized, "Wayland"), (WindowBounds::Maximized(_), false)));
        let (initial, should_maximize) = defer_x11_maximization(maximized, "X11");
        let awaiting = Cell::new(should_maximize);
        assert!(matches!(initial, WindowBounds::Windowed(_)));
        assert_eq!(confirmed_frame(initial, &awaiting, false), None);
        assert_eq!(confirmed_frame(maximized, &awaiting, false).unwrap()["maximized"], true);
        assert!(confirmed_frame(normal, &awaiting, true).is_none());
        assert_eq!(confirmed_frame(normal, &awaiting, false).unwrap()["maximized"], false);
    }

    #[test]
    fn ignored_x11_maximization_stops_blocking_frame_saves_after_the_timeout() {
        let geometry = Bounds { origin: point(px(0.), px(0.)), size: size(px(1280.), px(800.)) };
        let normal = WindowBounds::Windowed(geometry);
        let awaiting = Cell::new(true);
        assert!(confirmed_frame(normal, &awaiting, false).is_none());
        assert_eq!(confirmed_frame(normal, &awaiting, true).unwrap()["maximized"], false);
        assert!(confirmed_frame(normal, &awaiting, false).is_some());
    }

    #[test]
    fn a_saved_frame_round_trips_and_a_bad_one_is_ignored() {
        let bounds = Bounds { origin: point(px(10.), px(20.)), size: size(px(1200.), px(800.)) };
        let text = frame_json(WindowBounds::Maximized(bounds)).to_string();
        assert_eq!(parse_frame(&text), Some((bounds, true)));
        assert_eq!(parse_frame(r#"{"x":0,"y":0,"width":100,"height":800}"#), None);
        assert_eq!(parse_frame("not json"), None);
        assert_eq!(parse_frame(r#"{"width":1000,"height":700}"#).map(|(bounds, is_maximized)| (bounds.origin, is_maximized)), Some((point(px(0.), px(0.)), false)));
    }

    use gpui_kit::{TextRenderingMode, platform};

    #[test]
    fn text_is_antialiased_in_grayscale() {
        let (done, result) = std::sync::mpsc::channel();
        platform::headless().run(move |cx| {
            smooth_text(cx);
            let _ = done.send(cx.text_rendering_mode());
            cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
        });
        assert_eq!(result.try_recv(), Ok(TextRenderingMode::Grayscale));
    }
}
