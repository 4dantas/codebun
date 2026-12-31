use crate::design::WindowScope;
use gpui_kit::*;
use gpui_kit::component::WindowExt as _;
use gpui_kit::component::notification::Notification;
use serde_json::Value;
use serde_json::json;
use crate::host::model::Model;
use crate::host::model::ModelEvent;
use crate::host::store::Store;

pub(crate) struct SessionObserver<V, S> {
    pub(crate) sessions: bool,
    pub(crate) read: fn(&Store) -> S,
    pub(crate) state: fn(&mut V) -> &mut S,
}

pub(crate) fn watch<V: 'static, S: PartialEq + 'static>(
    model: &Entity<Model>,
    cx: &mut Context<V>,
    SessionObserver { sessions, read, state }: SessionObserver<V, S>,
) -> Subscription {
    cx.subscribe(model, move |view, model, event: &ModelEvent, cx| {
        let ModelEvent::Changed(changed) = event else { return };
        if !(changed.snapshot || changed.ui || sessions && changed.sessions) {
            return;
        }
        let next = read(&model.read(cx).store);
        let held = state(view);
        if *held != next {
            *held = next;
            cx.notify();
        }
    })
}

pub(crate) fn text_at(store: &Store, pointer: &str) -> SharedString {
    store.snapshot.pointer(pointer).and_then(Value::as_str).unwrap_or_default().to_owned().into()
}

pub(super) fn list<'a>(store: &'a Store, key: &str) -> &'a [Value] {
    store.snapshot.get(key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

pub(crate) fn active_tasks(store: &Store) -> usize {
    list(store, "tasks")
        .iter()
        .filter(|task| matches!(task["state"].as_str(), Some("starting" | "running" | "waiting" | "cancelling")))
        .count()
}

pub(crate) fn working_agents(store: &Store) -> usize {
    active_tasks(store) + list(store, "nativeAgents").iter().filter(|agent| agent["state"] == "running").count()
}

pub(crate) fn run_command(model: &Entity<Model>, name: &str, input: Value, WindowScope { window, cx }: WindowScope<'_, App>) {
    run_then(ShellRequest { model, name, input }, window, cx, |_, _| {});
}

pub(crate) struct ShellRequest<'a> {
    pub(crate) model: &'a Entity<Model>,
    pub(crate) name: &'a str,
    pub(crate) input: Value,
}

pub(super) fn run_then(
    ShellRequest { model, name, input }: ShellRequest<'_>,
    window: &mut Window,
    cx: &mut App,
    done: impl FnOnce(&mut Window, &mut App) + 'static,
) {
    let answer = model.read(cx).call(name, input, cx);
    window
        .spawn(cx, async move |cx| {
            let answer = answer.await;
            let _ = cx.update(|window, cx| match answer {
                Ok(_) => done(window, cx),
                Err(error) => toast_error(error, window, cx),
            });
        })
        .detach();
}

pub(crate) fn toast_error(error: impl Into<SharedString>, window: &mut Window, cx: &mut App) {
    window.push_notification(Notification::error(error.into()), cx);
}

pub(crate) fn open_external(model: &Entity<Model>, url: &str, window: &mut Window, cx: &mut App) -> Task<()> {
    let answer = model.read(cx).call("openExternal", json!({ "url": url }), cx);
    window.spawn(cx, async move |cx| {
        if let Err(error) = answer.await {
            let _ = cx.update(|window, cx| toast_error(error, window, cx));
        }
    })
}

pub(crate) fn run_view_command<V: 'static>(
    model: &Entity<Model>,
    name: &str,
    input: Value,
    WindowScope { window, cx }: WindowScope<'_, Context<'_, V>>,
) {
    let response = model.read(cx).call(name, input, cx);
    cx.spawn_in(window, async move |view, cx| {
        if let Err(error) = response.await {
            let _ = view.update_in(cx, |_, window, cx| toast_error(error, window, cx));
        }
    })
    .detach();
}

pub(crate) fn open_settings(model: &Entity<Model>, section: &str, cx: &mut App) {
    let is_execution = section == "execution";
    model.update(cx, |model, cx| {
        model.set_ui(cx, |ui| {
            if is_execution {
                ui.orchestrator_tab = Some("execution".into());
                ui.view = "orchestrator".into();
            } else {
                ui.settings_section = Some(section.to_owned());
                ui.view = "settings".into();
            }
        })
    });
}

pub(crate) fn navigate(model: &Entity<Model>, view: &str, cx: &mut App) {
    model.update(cx, |model, cx| model.navigate(view, cx));
}

pub(crate) fn new_session(model: &Entity<Model>, window: &mut Window, cx: &mut App) {
    let then = model.clone();
    run_then(
        ShellRequest { model, name: "sessionNew", input: json!({ "path": Model::INDEPENDENT_SESSIONS_PATH }) },
        window,
        cx,
        move |_, cx| navigate(&then, "agent", cx),
    );
}

pub(crate) fn open_session(model: &Entity<Model>, id: &str, window: &mut Window, cx: &mut App) {
    let then = model.clone();
    run_then(ShellRequest { model, name: "sessionOpen", input: json!({ "id": id }) }, window, cx, move |_, cx| navigate(&then, "agent", cx));
}

pub(crate) fn toggle_inspector(model: &Entity<Model>, cx: &mut App) {
    model.update(cx, |model, cx| {
        model.set_ui(cx, |ui| {
            ui.inspector = ui.view != "agent" || !ui.inspector;
            ui.view = "agent".into();
        })
    });
}

pub(crate) fn toggle_sidebar(model: &Entity<Model>, cx: &mut App) {
    model.update(cx, |model, cx| {
        model.set_ui(cx, |ui| {
            ui.sidebar = ui.view != "agent" || !ui.sidebar;
            ui.view = "agent".into();
        })
    });
}

pub(crate) fn toggle_panel(model: &Entity<Model>, cx: &mut App) {
    model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.panel = !ui.panel));
}

pub(crate) fn open_terminal_panel(model: &Entity<Model>, cx: &mut App) {
    model.update(cx, |model, cx| {
        model.set_ui(cx, |ui| {
            ui.panel = true;
            ui.panel_tab = None;
        })
    });
}

pub(crate) fn open_agent(model: &Entity<Model>, task: Option<String>, cx: &mut App) {
    model.update(cx, |model, cx| {
        model.set_ui(cx, |ui| {
            ui.view = "agent".into();
            ui.inspector = true;
            ui.autopilot = None;
            ui.task_id = task;
        })
    });
}

pub(crate) fn reload(model: &Entity<Model>, _window: &mut Window, cx: &mut App) {
    model.read(cx).call("ready", Value::Null, cx).detach();
}
