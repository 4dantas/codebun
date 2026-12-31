mod ssh_task;
mod add_dialog;
mod assignment;
mod card_agents;
mod card_sections;
mod cards;
mod configure_dialog;
mod fields;
mod groups;
mod installation;
mod local;
mod machine_agents;
mod machines;
mod modes;
mod permissions;
mod scopes;
mod recipe;
mod ssh_access;

use crate::design::WindowScope;
use crate::screens::settings::ui::SettingsRequest;
use gpui_kit::component::Disableable as _;
use gpui_kit::component::dialog::Dialog;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;
use crate::host::model::Model;
use crate::screens::settings::ui;
use crate::shell::scope_choices::space_name;

const GLOBAL: &str = "global";
const SPACE: &str = "space";
const PROJECT: &str = "project";

fn style_execution_dialog(dialog: Dialog, width: f32, theme: &Theme) -> Dialog {
    dialog
        .centered()
        .w(theme.scale_with_text(px(width)))
        .bg(theme.overlay)
        .border_color(theme.line)
        .rounded(theme.radius_xl)
        .font_family(theme.sans.clone())
        .text_size(theme.text_base.size)
        .text_color(theme.fg)
}

fn policy_field_request(
    field: &'static str,
    setting: Option<Value>,
    scope: &str,
    execution: &Value,
) -> Value {
    Change::Field(field, setting).request(scope, execution)
}

fn machine_check_request(machine_id: &str, prepare_runtime: bool) -> Value {
    let mut request = json!({ "id": machine_id });
    if prepare_runtime {
        request["prepareRuntime"] = json!(true);
    }
    request
}

struct ExecutionPage<'a> {
    settings: &'a Value,
    project: &'a str,
    scope: &'static str,
    locale: &'a str,
    theme: &'a Theme,
    is_saving: bool,
}

enum Change {
    Field(&'static str, Option<Value>),
    Reset,
    UseSpacePolicy,
    Recipe(String),
}

impl Change {
    fn request(self, scope: &str, execution: &Value) -> Value {
        let mut input = json!({
            "scope": scope,
            "spaceId": execution["spaceId"],
            "projectId": execution["projectId"],
            "conversationId": execution["conversationId"],
            "settings": {},
        });
        match self {
            Self::Field(key, setting) => {
                input["field"] = json!(key);
                if let Some(setting) = setting {
                    input["settings"][key] = setting;
                }
            }
            Self::Recipe(fingerprint) => input["recipeApproval"] = json!(fingerprint),
            Self::UseSpacePolicy => input["useSpacePolicy"] = json!(true),
            Self::Reset => {}
        }
        input
    }
}

pub struct Execution {
    model: Entity<Model>,
    chosen_scope: Option<SharedString>,
    is_saving: bool,
    shows_limits: bool,
    preview_fingerprint: Option<String>,
    machines: machines::MachineState,
    active_login: Option<cards::ActiveLogin>,
    confirming_project: Option<String>,
    _changes: Subscription,
}

impl Execution {
    pub fn new(model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        let _changes = ui::redraw(&model, cx);
        Self {
            model,
            chosen_scope: None,
            is_saving: false,
            shows_limits: false,
            preview_fingerprint: None,
            machines: machines::MachineState::default(),
            active_login: None,
            confirming_project: None,
            _changes,
        }
    }

    fn login_target(&self) -> Option<&cards::EnvironmentTarget> {
        self.active_login.as_ref().filter(|login| login.failure.is_none()).map(|login| &login.target)
    }

    fn save_settings(&mut self, scope: &str, change: Change, window: &mut Window, cx: &mut Context<Self>) {
        if self.is_saving {
            return;
        }
        let input = change.request(scope, &self.model.read(cx).store.snapshot["execution"]);
        self.send_settings(input, window, cx);
    }

    fn send_settings(&mut self, input: Value, window: &mut Window, cx: &mut Context<Self>) {
        self.is_saving = true;
        ui::request(
            SettingsRequest { model: &self.model, command: "setExecutionSettings", input },
            window,
            cx,
            |view, answer, window, cx| {
                view.is_saving = false;
                if let Err(error) = answer {
                    ui::toast_error(error, window, cx);
                }
            },
        );
        cx.notify();
    }

    fn check_machine(&mut self, machine_id: String, prepare_runtime: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.machines.pending.is_some() {
            return;
        }
        self.machines.notice = Value::Null;
        self.machines.pending = Some(machine_id.clone());
        self.machines.is_preparing_runtime = prepare_runtime;
        ui::request(
            SettingsRequest {
                model: &self.model,
                command: "checkMachine",
                input: machine_check_request(&machine_id, prepare_runtime),
            },
            window,
            cx,
            move |view, answer, window, cx| {
                view.machines.pending = None;
                match answer {
                    Err(error) => ui::toast_error(error, window, cx),
                    Ok(report) => view.machines.record_report(&machine_id, report),
                }
            },
        );
        cx.notify();
    }

    fn record_machine_report(&mut self, key: &str, report: Value, cx: &mut Context<Self>) {
        self.machines.record_report(key, report);
        cx.notify();
    }

    fn enable_added_machine(&mut self, machine_id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let settings = &self.model.read(cx).store.snapshot["execution"];
        let scope = scopes::available_scope(settings, self.chosen_scope.as_deref().unwrap_or(GLOBAL));
        let Some(request) = cards::enable_machine_request(settings, scope, machine_id) else { return };
        self.send_settings(request, window, cx);
    }

    fn open_add_dialog(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        add_dialog::AddEnvironmentDialog::open(self.model.clone(), cx.weak_entity(), window, cx);
    }

    fn open_configure_dialog(&mut self, target: cards::EnvironmentTarget, window: &mut Window, cx: &mut Context<Self>) {
        configure_dialog::ConfigureEnvironmentDialog::open(
            self.model.clone(),
            cx.weak_entity(),
            target,
            WindowScope { window, cx },
        );
    }

    fn start_agent_login(&mut self, login: cards::LoginRequest, window: &mut Window, cx: &mut Context<Self>) {
        let request = json!({
            "context": login.context,
            "engine": login.engine,
            "revision": login.revision,
        });
        let active = cards::ActiveLogin {
            target: login.target,
            environment_name: login.environment_name,
            agent_name: login.agent_name,
            failure: None,
        };
        self.follow_login(active, "loginEnvironment", request, WindowScope { window, cx });
    }

    fn start_host_agent_login(&mut self, login: card_agents::HostAgentLogin, window: &mut Window, cx: &mut Context<Self>) {
        let request = json!({ "id": login.machine_id, "engine": login.engine });
        let active = cards::ActiveLogin {
            target: cards::EnvironmentTarget::Machine(login.machine_id),
            environment_name: login.machine_name,
            agent_name: login.agent_name,
            failure: None,
        };
        self.follow_login(active, "loginMachineAgent", request, WindowScope { window, cx });
    }

    fn follow_login(
        &mut self,
        login: cards::ActiveLogin,
        command: &'static str,
        request: Value,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) {
        if self.login_target().is_some() {
            return;
        }
        let target = login.target.clone();
        self.active_login = Some(login);
        crate::shell::open_terminal_panel(&self.model, cx);
        ui::request(SettingsRequest { model: &self.model, command, input: request }, window, cx, move |view, answer, window, cx| {
            let matches_current = view.active_login.as_ref().is_some_and(|active| active.target == target);
            if !matches_current {
                return;
            }
            match answer {
                Err(error) => {
                    view.active_login = None;
                    ui::toast_error(error, window, cx);
                }
                Ok(response) if response["status"] == "ready" => {
                    view.active_login = None;
                }
                Ok(response) => {
                    let status = response["status"].as_str().unwrap_or("loginFailed").to_owned();
                    if let Some(active) = &mut view.active_login {
                        active.failure = Some(status);
                    }
                }
            }
        });
        cx.notify();
    }

    fn prepare_machine_agents(&mut self, machine_id: String, window: &mut Window, cx: &mut Context<Self>) {
        ui::request(
            SettingsRequest { model: &self.model, command: "prepareMachineAgents", input: json!({ "id": machine_id }) },
            window,
            cx,
            |_, answer, window, cx| {
                if let Err(error) = answer {
                    ui::toast_error(error, window, cx);
                }
            },
        );
    }

    fn dismiss_login_notice(&mut self, cx: &mut Context<Self>) {
        self.active_login = None;
        cx.notify();
    }
}

impl Render for Execution {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let store = &self.model.read(cx).store;
        let locale = store.locale();
        let settings = store.snapshot["execution"].clone();
        let agents = store.agents.clone();
        let project = store
            .snapshot
            .pointer("/conversation/workspace/name")
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .unwrap_or(pick(locale, "Projeto atual", "Current project"))
            .to_owned();
        let column = div().flex().flex_col().gap(px(16.));
        if settings.is_null() {
            return column.child(ui::note(
                pick(locale, "Configuração indisponível. Verifique as preferências e os arquivos de pareamento.", "Settings unavailable. Check preferences and pairing files."),
                &theme,
            ));
        }
        let space_id = settings["spaceId"].as_str().unwrap_or_default();
        let space_name = space_name(&store.snapshot, space_id, locale).to_owned();
        let chosen = self.chosen_scope.get_or_insert_with(|| scopes::initial_scope(&settings).into());
        let page = ExecutionPage {
            settings: &settings,
            project: &project,
            locale,
            scope: scopes::available_scope(&settings, chosen),
            theme: &theme,
            is_saving: self.is_saving,
        };
        let column = column
            .child(page.scope_toolbar(&space_name, cx))
            .children(page.previous_settings(self.confirming_project.as_deref(), cx))
            .child(page.mode_choices(cx))
            .child(page.next_message());
        column
            .child(cards::build_environments_section(self, &page, &agents, cx))
            .children(page.recipe_section(self.preview_fingerprint.as_deref(), cx))
    }
}

#[cfg(test)]
mod tests;
