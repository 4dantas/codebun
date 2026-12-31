
use gpui_kit::*;

use crate::host::model::Model;
use crate::host::store::Store;
use crate::shell::{ViewItem, views::all_views};

pub mod close_dialog;
pub(crate) mod conversation_side;
pub mod extensions;
pub mod failure;
pub mod files;
pub mod insights;
pub mod inspector;
pub mod orchestrator;
pub mod palette;
mod permission_mode;
pub mod placeholder;
pub mod previews;
pub mod sessions_page;
pub mod settings;
pub mod terminal;
pub mod usage;
pub mod welcome;

type ScreenConstructor = fn(Entity<Model>, &mut Window, &mut App) -> AnyView;

struct FeatureSettings {
    section: ScreenConstructor,
    extension: Option<ScreenConstructor>,
}

struct FeatureScreen {
    id: &'static str,
    view: Option<ScreenConstructor>,
    panel: Option<ScreenConstructor>,
    settings: Option<FeatureSettings>,
}

macro_rules! feature_screens {
    ($($module:ident => ($id:literal, $view:expr, $panel:expr, $settings:expr)),+ $(,)?) => {
        $(pub mod $module;)+
        const FEATURE_SCREENS: &[FeatureScreen] = &[$(
            FeatureScreen { id: $id, view: $view, panel: $panel, settings: $settings },
        )+];
    };
}

feature_screens! {
    git => ("git", Some(git::view), None, None),
    dashboard => ("dashboard", Some(dashboard::view), None, None),
    lsp => ("lsp", None, Some(lsp::view), Some(FeatureSettings { section: settings::plugins::build_language_servers, extension: None })),
    hello => ("hello", Some(hello::view), Some(|model, _, cx| hello::panel(model, cx)), Some(FeatureSettings { section: settings::plugins::build_hello, extension: Some(|model, _, cx| hello::settings(model, cx)) })),
    computer_control => ("computer-control", None, None, Some(FeatureSettings { section: computer_control::settings::view, extension: None })),
    whiteboard => ("excalidraw", Some(whiteboard::view), None, None),
    autopilot => ("autopilot", None, None, Some(FeatureSettings { section: autopilot::settings::view, extension: None })),
}

fn find_feature_screen(id: &str) -> Option<&'static FeatureScreen> {
    FEATURE_SCREENS.iter().find(|screen| screen.id == id)
}

pub(crate) fn registered_views(store: &Store) -> Vec<ViewItem> {
    all_views(&store.snapshot, store.locale(), |id| {
        find_feature_screen(id).is_some_and(|screen| screen.view.is_some())
    })
}

pub fn view(id: &str, model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    if let Some(constructor) = find_feature_screen(id).and_then(|screen| screen.view) {
        return constructor(model, window, cx);
    }
    match id {
        "files" => files::view(model, window, cx),
        "orchestrator" => orchestrator::view(model, window, cx),
        "sessions" => sessions_page::view(model, window, cx),
        "plugins" => extensions::view(model, window, cx),
        "usage" => usage::view(model, window, cx),
        "settings" => settings::view(model, window, cx),
        other if other.starts_with("preview:") => previews::document(&other["preview:".len()..], model, window, cx)
            .unwrap_or_else(|| placeholder::view(other, cx)),
        other => placeholder::view(other, cx),
    }
}

pub fn panel(_tab: Option<&str>, model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    terminal::view(model, window, cx)
}

pub fn panel_tab(tab: &str, model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    if let Some(constructor) = find_feature_screen(tab).and_then(|screen| screen.panel) {
        return constructor(model, window, cx);
    }
    match tab {
        "commands" => terminal::projects::commands(model, window, cx),
        "containers" => terminal::projects::containers(model, window, cx),
        other => placeholder::view(other, cx),
    }
}
