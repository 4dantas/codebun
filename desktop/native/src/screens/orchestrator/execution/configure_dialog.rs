use gpui_kit::component::button::ButtonVariants as _;
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::switch::Switch;
use gpui_kit::component::{Disableable as _, FocusableExt as _, Icon, Sizable as _, WindowExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::agents::Agents;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;
use crate::host::model::Model;
use crate::screens::orchestrator::parts;

use super::cards::{
    EnvironmentKind, EnvironmentTarget, LoginRequest, is_machine_in_use, read_environment_kind,
    read_environment_label,
};
use super::installation;
use super::local::{self, ExecutorSetup};
use super::machine_agents::MachineAgents;
use super::machines::messages;
use super::ssh_access;
use super::{Execution, PROJECT, SPACE, policy_field_request, scopes, style_execution_dialog, ui};

const CONFIGURE_DIALOG_WIDTH: f32 = 590.;
const CONFIGURE_BODY_MIN_HEIGHT: Pixels = px(180.);
const CONFIGURE_BODY_MAX_HEIGHT: Pixels = px(520.);
const CONFIGURE_CHROME_HEIGHT: Pixels = px(340.);
const CONFIGURE_TABS_HEIGHT: Pixels = px(44.);
const AGENTS_TAB: &str = "agents";
const ISOLATION_TAB: &str = "isolation";
const INSTALL_GUIDE: &str = "https://podman.io/docs/installation";
const AGENT_ICON_SIZE: f32 = 20.;
const ALERT_BG_OPACITY: f32 = 0.08;
const ALERT_BORDER_OPACITY: f32 = 0.28;

pub(super) struct DialogContext<'a> {
    settings: &'a Value,
    pub(super) agents: &'a Agents,
    pub(super) locale: &'a str,
    pub(super) theme: &'a Theme,
    kind: EnvironmentKind,
    pub(super) environment_name: String,
    pub(super) shows_focus_ring: bool,
}

fn read_isolation_installation(mut installation: Value) -> Value {
    if !installation::concerns_host_agents(&installation) {
        return installation;
    }
    if installation::has_failed(&installation) {
        return Value::Null;
    }
    installation["engines"] = json!([]);
    installation
}

fn choose_first_tab(settings: &Value, target: &EnvironmentTarget) -> &'static str {
    let machine = target
        .machine_id()
        .and_then(|id| settings["machines"].as_array().into_iter().flatten().find(|machine| machine["id"] == id))
        .unwrap_or(&Value::Null);
    let installation = installation::find_installation(settings, target);
    let concerns_isolation = installation.is_object() && !installation::concerns_host_agents(&installation);
    if ssh_access::has_isolation_setup(machine) || ssh_access::requires_remote_isolation(settings) || concerns_isolation {
        ISOLATION_TAB
    } else {
        AGENTS_TAB
    }
}

pub(super) struct ConfigureEnvironmentDialog {
    pub(super) model: Entity<Model>,
    pub(super) execution: WeakEntity<Execution>,
    pub(super) target: EnvironmentTarget,
    pub(super) executor: ExecutorSetup,
    pub(super) machine_agents: MachineAgents,
    tab: Option<&'static str>,
    machine_report: Option<Value>,
    is_checking_machine: bool,
    confirming_archive: bool,
    is_archiving: bool,
    is_saving_policy: bool,
    _changes: Subscription,
}

impl ConfigureEnvironmentDialog {
    pub(super) fn open(
        model: Entity<Model>,
        execution: WeakEntity<Execution>,
        target: EnvironmentTarget,
        window: &mut Window,
        cx: &mut App,
    ) {
        let dialog_model = model.clone();
        let view = cx.new(|cx| Self::new(model, execution, target.clone(), cx));
        window.open_dialog(cx, move |dialog, _, cx| {
            let theme = Theme::global(cx);
            let store = &dialog_model.read(cx).store;
            let locale = store.locale();
            let settings = &store.snapshot["execution"];
            let name = read_environment_label(settings, &target, locale);
            let kind = read_environment_kind(settings, &target);
            let title = div()
                .flex()
                .items_center()
                .gap(px(8.))
                .when_some(kind, |row, kind| row.child(kit::icon(kind.glyph(), theme.icon.md, theme.accent)))
                .child(div().truncate().child(name))
                .when_some(kind, |row, kind| row.child(ui::badge(kind.label(locale), theme.muted, theme)));
            style_execution_dialog(dialog, CONFIGURE_DIALOG_WIDTH, theme)
                .title(title)
                .child(AnyView::from(view.clone()))
        });
    }

    fn new(
        model: Entity<Model>,
        execution: WeakEntity<Execution>,
        target: EnvironmentTarget,
        cx: &mut Context<Self>,
    ) -> Self {
        let _changes = ui::redraw(&model, cx);
        Self {
            model,
            execution,
            target,
            executor: ExecutorSetup::default(),
            machine_agents: MachineAgents::default(),
            tab: None,
            machine_report: None,
            is_checking_machine: false,
            confirming_archive: false,
            is_archiving: false,
            is_saving_policy: false,
            _changes,
        }
    }

    pub(super) fn is_busy(&self) -> bool {
        self.executor.is_pending
            || self.executor.is_installing()
            || self.machine_agents.is_busy()
            || self.is_checking_machine
            || self.is_archiving
            || self.is_saving_policy
    }

    fn shows_machine_agents(&self, kind: EnvironmentKind) -> bool {
        kind == EnvironmentKind::Ssh && self.tab == Some(AGENTS_TAB)
    }

    pub(super) fn has_active_login(&self, cx: &App) -> bool {
        self.execution.upgrade().is_some_and(|view| view.read(cx).login_target().is_some())
    }

    fn sync_target(&mut self, kind: EnvironmentKind, window: &mut Window, cx: &mut Context<Self>) {
        let installation = installation::find_installation(&self.model.read(cx).store.snapshot["execution"], &self.target);
        if kind == EnvironmentKind::Ssh && self.tab.is_none() {
            self.tab = Some(choose_first_tab(&self.model.read(cx).store.snapshot["execution"], &self.target));
        }
        let shows_machine_agents = self.shows_machine_agents(kind);
        if kind == EnvironmentKind::Ssh {
            self.sync_machine_agents(installation.clone(), shows_machine_agents, window, cx);
        }
        let installation = read_isolation_installation(installation);
        if shows_machine_agents {
            self.executor.set_aside(installation);
        } else if kind.uses_executor_setup() {
            let context = local::setup_context_for_target(&self.model.read(cx).store.snapshot, &self.target);
            self.sync_executor(context, window, cx);
            self.sync_installation(installation, window, cx);
        } else if self.machine_report.is_none() && !self.is_checking_machine {
            self.check_paired_machine(window, cx);
        }
    }

    fn check_paired_machine(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(machine_id) = self.target.machine_id().map(str::to_owned) else { return };
        if self.is_checking_machine {
            return;
        }
        self.is_checking_machine = true;
        let report_key = machine_id.clone();
        ui::request(&self.model, "checkMachine", json!({ "id": machine_id }), window, cx, move |dialog, answer, window, cx| {
            dialog.is_checking_machine = false;
            match answer {
                Err(error) => {
                    ui::toast_error(error, window, cx);
                    dialog.machine_report = Some(Value::Null);
                }
                Ok(report) => {
                    let _ = dialog.execution.update(cx, |view, cx| view.record_machine_report(&report_key, report.clone(), cx));
                    dialog.machine_report = Some(report);
                }
            }
        });
        cx.notify();
    }

    fn permission_scope(&self, settings: &Value, cx: &App) -> Option<&'static str> {
        let execution = self.execution.upgrade()?;
        let chosen = execution.read(cx).chosen_scope.as_deref()?;
        let scope = scopes::available_scope(settings, chosen);
        (chosen == scope).then_some(scope)
    }

    fn grant_permission(&mut self, field: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        if self.is_busy() {
            return;
        }
        let execution_snapshot = self.model.read(cx).store.snapshot["execution"].clone();
        let Some(scope) = self.permission_scope(&execution_snapshot, cx) else { return };
        if !local::automatic::can_grant_permission(&execution_snapshot, scope, field) {
            return;
        }
        let input = policy_field_request(field, Some(json!(true)), scope, &execution_snapshot);
        self.is_saving_policy = true;
        ui::request(&self.model, "setExecutionSettings", input, window, cx, |dialog, answer, window, cx| {
            dialog.is_saving_policy = false;
            if let Err(error) = answer {
                ui::toast_error(error, window, cx);
            }
        });
        cx.notify();
    }

    fn install_environment(&mut self, restore: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(input) = self.executor.install_request(restore) else { return };
        self.request_executor("installEnvironment", input, window, cx);
    }

    fn start_login(&mut self, login: LoginRequest, window: &mut Window, cx: &mut Context<Self>) {
        let execution = self.execution.clone();
        window.close_dialog(cx);
        let _ = execution.update(cx, |view, cx| view.start_agent_login(login, window, cx));
    }

    fn archive_environment(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(machine_id) = self.target.machine_id().map(str::to_owned) else { return };
        if self.is_busy() {
            return;
        }
        self.is_archiving = true;
        let report_key = machine_id.clone();
        ui::request(&self.model, "archiveMachine", json!({ "id": machine_id }), window, cx, move |dialog, answer, window, cx| {
            dialog.is_archiving = false;
            match answer {
                Err(error) => ui::toast_error(error, window, cx),
                Ok(report) => {
                    let is_archived = report["status"] == "archived";
                    let _ = dialog.execution.update(cx, |view, cx| view.record_machine_report(&report_key, report, cx));
                    if is_archived {
                        window.close_dialog(cx);
                    }
                }
            }
        });
        cx.notify();
    }

    fn build_tabs(&self, locale: &str, cx: &mut Context<Self>) -> Div {
        let options = vec![
            (AGENTS_TAB.into(), pick(locale, "Agentes", "Agents").into()),
            (ISOLATION_TAB.into(), pick(locale, "Isolamento (opcional)", "Isolation (optional)").into()),
        ];
        let show_tab = ui::pick_handler(|dialog: &mut Self, tab: SharedString, _, cx| {
            dialog.tab = Some(if tab.as_ref() == ISOLATION_TAB { ISOLATION_TAB } else { AGENTS_TAB });
            dialog.confirming_archive = false;
            cx.notify();
        });
        div().flex().child(ui::segmented("configure-tab", options, self.tab.unwrap_or(AGENTS_TAB), show_tab, cx))
    }

    fn build_status_strip(&self, view: &DialogContext, cx: &mut Context<Self>) -> Div {
        let (locale, theme, is_busy) = (view.locale, view.theme, self.is_busy());
        if !view.kind.uses_executor_setup() {
            let label = messages::report_label(self.machine_report.as_ref(), self.is_checking_machine, locale)
                .unwrap_or_else(|| pick(locale, "Conexão por certificado pareada.", "Paired certificate connection.").to_owned());
            return build_strip_box(theme)
                .child(kit::icon("Plug", theme.icon.md, theme.info))
                .child(div().flex_1().min_w(px(0.)).child(ui::note(label, theme).text_color(theme.fg)))
                .child(
                    ui::button("configure-check-machine", pick(locale, "Testar", "Test"))
                        .icon(Icon::default().path(kit::icon_path("RefreshCw")))
                        .disabled(is_busy)
                        .on_click(cx.listener(|dialog, _, window, cx| dialog.check_paired_machine(window, cx))),
                );
        }
        if self.executor.is_installing() {
            return build_strip_box(theme).child(installation::build_progress(&self.executor.installation, view.agents, locale, theme));
        }
        let (glyph, color) = match self.executor.status() {
            "ready" => ("CheckCircle2", theme.success),
            "missing" | "machine" => ("Layers", theme.muted),
            _ if self.executor.is_pending => ("Clock", theme.muted),
            _ => ("TriangleAlert", theme.warning),
        };
        build_strip_box(theme)
            .child(kit::icon(glyph, theme.icon.md, color))
            .child(
                div()
                    .flex_1()
                    .min_w(px(180.))
                    .flex()
                    .flex_col()
                    .gap(px(2.))
                    .child(div().text_size(theme.text_sm.size).text_color(theme.fg).child(self.executor.message(locale)))
                    .children(self.executor.resource_summary(locale).map(|summary| ui::note(summary, theme))),
            )
            .child(
                ui::button("configure-refresh", pick(locale, "Verificar", "Check"))
                    .icon(Icon::default().path(kit::icon_path("RefreshCw")))
                    .disabled(is_busy)
                    .on_click(cx.listener(|dialog, _, window, cx| dialog.inspect_executor(window, cx))),
            )
    }

    fn build_blocker_alert(&self, status: &str, view: &DialogContext, cx: &mut Context<Self>) -> Option<Div> {
        let (locale, theme, is_busy) = (view.locale, view.theme, self.is_busy());
        if status == "invalid" {
            return Some(
                build_alert_box(theme.warning, theme)
                    .child(
                        ui::note(
                            pick(locale, "O arquivo atual será movido para uma cópia .bak na mesma pasta.", "The current file will move to a .bak copy in the same folder."),
                            theme,
                        )
                        .flex_1()
                        .min_w(px(160.)),
                    )
                    .child(
                        ui::button_with_icon("executor-backup", "ArchiveRestore", pick(locale, "Criar backup e recomeçar", "Back up and start over"))
                            .disabled(is_busy)
                            .on_click(cx.listener(|dialog, _, window, cx| {
                                let request = json!({ "context": dialog.executor.context });
                                dialog.request_executor("backUpInvalidExecutor", request, window, cx);
                            })),
                    ),
            );
        }
        if !matches!(status, "install" | "installFailed" | "unavailable" | "conflict") {
            return None;
        }
        let installer = self.executor.report["installer"].as_str().map(str::to_owned);
        Some(
            build_alert_box(theme.warning, theme)
                .child(
                    ui::button_with_icon("executor-install-guide", "ExternalLink", pick(locale, "Guia de instalação", "Installation guide"))
                        .on_click(|_, _, cx| cx.open_url(INSTALL_GUIDE)),
                )
                .when(self.executor.report["platform"] == "win32", |row| {
                    row.child(
                        ui::button_with_icon("executor-wsl-guide", "ExternalLink", pick(locale, "Configurar WSL 2", "Set up WSL 2"))
                            .on_click(|_, _, cx| cx.open_url("https://learn.microsoft.com/windows/wsl/install")),
                    )
                })
                .when_some(installer, |row, installer| {
                    let label = pick(locale, "Instalar com {installer}", "Install with {installer}").replace("{installer}", &installer);
                    row.child(
                        ui::button_with_icon("executor-install-podman", "Download", label)
                            .primary()
                            .disabled(is_busy)
                            .on_click(cx.listener(|dialog, _, window, cx| {
                                let request = json!({ "context": dialog.executor.context });
                                dialog.request_executor("installLocalPodman", request, window, cx);
                            })),
                    )
                }),
        )
    }

    fn build_agents_section(&self, view: &DialogContext, cx: &mut Context<Self>) -> Option<Div> {
        let status = self.executor.report["status"].as_str()?;
        if !matches!(status, "missing" | "machine" | "image" | "ready") {
            return None;
        }
        let engines = self.executor.report["agents"].as_array().filter(|list| !list.is_empty())?;
        let selected_count = self.executor.selected_count();
        let (locale, theme) = (view.locale, view.theme);
        let selected_label = pick(locale, "{selected} de {total}", "{selected} of {total}")
            .replace("{selected}", &selected_count.to_string())
            .replace("{total}", &engines.len().to_string());
        let rows = engines
            .iter()
            .filter_map(Value::as_str)
            .enumerate()
            .map(|(index, engine)| self.build_agent_row(index, engine, view, cx));
        Some(
            div()
                .flex()
                .flex_col()
                .gap(px(8.))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(div().text_size(theme.text_sm.size).font_weight(FontWeight::MEDIUM).child(pick(locale, "Agentes", "Agents")))
                        .child(ui::note(selected_label, theme)),
                )
                .child(
                    div()
                        .rounded(theme.radius_xl)
                        .border_1()
                        .border_color(theme.line)
                        .bg(theme.surface)
                        .overflow_hidden()
                        .children(rows),
                )
                .when(selected_count == 0 && status != "missing", |section| {
                    section.child(
                        ui::note_with_icon(
                            "Info",
                            pick(locale, "Selecione pelo menos um agente para instalar.", "Select at least one agent to install."),
                            theme.warning,
                            theme,
                        ),
                    )
                }),
        )
    }

    fn build_agent_row(&self, index: usize, engine: &str, view: &DialogContext, cx: &mut Context<Self>) -> Div {
        let (locale, theme) = (view.locale, view.theme);
        let is_checked = self.executor.selected(engine);
        let is_installed = self.executor.report["status"] == "ready" && self.executor.contains("installed", engine);
        let is_busy = self.is_busy();
        let agent_name = view.agents.product_label(engine);
        let status_badge = self.build_agent_status_badge(engine, (is_checked, is_installed), locale, theme);
        let toggled = engine.to_owned();
        div()
            .flex()
            .items_center()
            .gap(px(12.))
            .px(px(14.))
            .py(px(11.))
            .when(index > 0, |row| row.border_t_1().border_color(theme.line_subtle))
            .child(ui::engine(engine, AGENT_ICON_SIZE, theme))
            .child(
                div()
                    .flex_1()
                    .min_w(px(0.))
                    .flex()
                    .items_center()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(div().font_weight(FontWeight::MEDIUM).child(agent_name.clone()))
                    .children(status_badge),
            )
            .when(is_installed && is_checked, |row| {
                row.children(self.build_agent_login_button((index, engine), agent_name.to_string(), view, cx))
            })
            .child(
                Switch::new(("configure-agent-switch", index))
                    .checked(is_checked)
                    .disabled(is_busy)
                    .focus_ring(view.shows_focus_ring)
                    .accessibility_label(agent_name)
                    .on_click(cx.listener(move |dialog, checked: &bool, _, cx| {
                        dialog.executor.select_agent(&toggled, *checked);
                        cx.notify();
                    })),
            )
    }

    fn build_agent_login_button(
        &self,
        (index, engine): (usize, &str),
        agent_name: String,
        view: &DialogContext,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if self.executor.context["internet"] != true || self.executor.context["credentials"] != true {
            return None;
        }
        let is_blocked = self.is_busy() || self.executor.selection_changed() || self.has_active_login(cx);
        let is_signed_in = self.executor.contains("accounts", engine);
        let login = LoginRequest {
            target: self.target.clone(),
            environment_name: view.environment_name.clone(),
            agent_name,
            engine: engine.to_owned(),
            context: self.executor.context.clone(),
            revision: self.executor.report["revision"].clone(),
        };
        let start_login = cx.listener(move |dialog, _, window, cx| dialog.start_login(login.clone(), window, cx));
        if is_signed_in {
            let label = pick(view.locale, "Trocar conta", "Switch account");
            return Some(ui::icon_action(("configure-login", index), "ArrowRightLeft", label, is_blocked, view.theme, start_login).into_any_element());
        }
        Some(
            ui::button_with_icon(("configure-login", index), "LogIn", pick(view.locale, "Entrar", "Sign in"))
                .disabled(is_blocked)
                .on_click(start_login)
                .into_any_element(),
        )
    }

    fn build_agent_status_badge(
        &self,
        engine: &str,
        (is_checked, is_installed): (bool, bool),
        locale: &str,
        theme: &Theme,
    ) -> Option<Div> {
        if is_installed && is_checked {
            return Some(if self.executor.contains("accounts", engine) {
                ui::icon_badge("CheckCircle2", pick(locale, "Conta conectada", "Signed in"), theme.success, theme)
            } else if self.executor.contains("keys", engine) {
                ui::icon_badge("Lock", pick(locale, "Chave salva", "Saved key"), theme.success, theme)
            } else {
                ui::icon_badge("Check", pick(locale, "Instalado", "Installed"), theme.muted, theme)
            });
        }
        if is_installed && !is_checked && self.executor.selected_count() > 0 {
            return Some(ui::icon_badge("Minus", pick(locale, "Sai ao aplicar", "Removed on apply"), theme.warning, theme));
        }
        if !is_installed && self.executor.last_failure()["failedEngine"] == engine {
            return Some(ui::icon_badge("TriangleAlert", pick(locale, "Falha no teste", "Test failed"), theme.warning, theme));
        }
        if !is_installed && is_checked {
            return Some(ui::icon_badge("Plus", pick(locale, "Será instalado", "Will be installed"), theme.info, theme));
        }
        None
    }

    fn build_permissions_and_consent(&self, view: &DialogContext, cx: &mut Context<Self>) -> Div {
        let mut column = div().flex().flex_col().gap(px(10.));
        if self.is_busy() {
            return column;
        }
        let status = self.executor.report["status"].as_str().unwrap_or_default();
        if self.executor.context["internet"] != true {
            column = column.child(self.build_permission_bar("internet", view, cx));
        } else if status == "ready" && self.executor.context["credentials"] != true {
            column = column.child(self.build_permission_bar("credentials", view, cx));
        }
        if self.executor.requires_consent() {
            let label = pick(
                view.locale,
                "Permitir contêiner com o kernel Linux da máquina (crun)",
                "Allow a container sharing the machine’s Linux kernel (crun)",
            );
            column = column.child(
                Checkbox::new("configure-kernel-consent")
                    .small()
                    .label(label)
                    .disabled(self.is_busy())
                    .checked(self.executor.allow_shared_kernel)
                    .on_click(cx.listener(|dialog, checked: &bool, _, cx| {
                        dialog.executor.allow_shared_kernel = *checked;
                        cx.notify();
                    })),
            );
        }
        column
    }

    fn build_permission_bar(&self, field: &'static str, view: &DialogContext, cx: &mut Context<Self>) -> Div {
        let (settings, locale, theme) = (view.settings, view.locale, view.theme);
        let scope = self.permission_scope(settings, cx);
        let is_allowed = scope.is_some_and(|scope| local::automatic::can_grant_permission(settings, scope, field));
        let explanation = if !is_allowed {
            pick(locale, "A política atual bloqueia a permissão. Confira os limites de execução.", "The current policy blocks this permission. Check execution limits.")
        } else if scope == Some(PROJECT) {
            pick(locale, "A permissão vale para as tarefas isoladas deste projeto.", "This permission applies to isolated tasks in this project.")
        } else if scope == Some(SPACE) {
            pick(locale, "A permissão vale para os projetos deste espaço.", "This permission applies to projects in this space.")
        } else {
            pick(locale, "Ative esta permissão no padrão global para continuar.", "Enable this permission in global defaults to continue.")
        };
        let label = match (field, scope) {
            ("internet", Some(PROJECT)) => pick(locale, "Permitir Internet no projeto", "Allow internet in project"),
            ("internet", Some(SPACE)) => pick(locale, "Permitir Internet no espaço", "Allow internet in space"),
            ("internet", _) => pick(locale, "Permitir Internet globalmente", "Allow internet globally"),
            (_, Some(PROJECT)) => pick(locale, "Permitir credenciais no projeto", "Allow credentials in project"),
            (_, Some(SPACE)) => pick(locale, "Permitir credenciais no espaço", "Allow credentials in space"),
            _ => pick(locale, "Permitir credenciais globalmente", "Allow credentials globally"),
        };
        build_alert_box(theme.info, theme)
            .child(ui::note(explanation, theme).flex_1().min_w(px(160.)))
            .when(is_allowed, |row| {
                row.child(
                    ui::button_with_icon("configure-grant-permission", "ShieldCheck", label)
                        .disabled(self.is_busy())
                        .on_click(cx.listener(move |dialog, _, window, cx| dialog.grant_permission(field, window, cx))),
                )
            })
    }

    fn build_advanced_section(&self, view: &DialogContext, cx: &mut Context<Self>) -> Option<Div> {
        let (settings, locale, theme) = (view.settings, view.locale, view.theme);
        let status = self.executor.report["status"].as_str().unwrap_or_default();
        let can_restore = self.executor.report["canRestore"] == true && !self.executor.selection_changed();
        let can_customize_manual = matches!(view.kind, EnvironmentKind::LocalVirtual | EnvironmentKind::NamedVirtual)
            && matches!(status, "missing" | "ready" | "image");
        let has_archivable_kind = self.target.machine_id().is_some_and(|id| {
            settings["machines"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|machine| machine["id"] == id)
                .is_some_and(|machine| machine["kind"].is_string())
        });
        let is_in_use = self.target.machine_id().is_some_and(|id| is_machine_in_use(settings, id));
        if !can_restore && !can_customize_manual && !has_archivable_kind {
            return None;
        }
        let toggle = parts::disclosure(
            "configure-advanced-toggle",
            self.executor.is_open,
            pick(locale, "Avançado", "Advanced"),
            theme,
            cx.listener(|dialog, _, window, cx| {
                let is_open = !dialog.executor.is_open;
                dialog.confirming_archive = false;
                dialog.executor.set_advanced(is_open);
                if !is_open && dialog.executor.context.is_object() {
                    dialog.inspect_executor(window, cx);
                }
                cx.notify();
            }),
        )
        .font_family(theme.sans.clone())
        .text_size(theme.text_sm.size)
        .font_weight(FontWeight::MEDIUM);
        Some(
            div()
                .flex()
                .flex_col()
                .gap(px(10.))
                .child(toggle)
                .when(self.executor.is_open, |panel| {
                    panel
                        .when(can_restore, |col| col.child(self.build_restore_row(locale, theme, cx)))
                        .when(can_customize_manual, |col| col.child(self.build_manual_settings(view.agents, locale, theme, cx)))
                        .when(has_archivable_kind, |col| col.child(self.build_archive_row(is_in_use, view, cx)))
                }),
        )
    }

    fn build_restore_row(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let can_run_restore = !self.is_busy() && self.executor.install_request(true).is_some();
        build_strip_box(theme)
            .child(
                ui::note(
                    pick(locale, "Restaura a imagem testada anteriormente com os mesmos agentes.", "Restores the previously tested image with the same agents."),
                    theme,
                )
                .flex_1(),
            )
            .child(
                ui::button_with_icon("configure-restore-image", "History", pick(locale, "Voltar à imagem anterior", "Restore previous image"))
                    .disabled(!can_run_restore)
                    .on_click(cx.listener(|dialog, _, window, cx| dialog.install_environment(true, window, cx))),
            )
    }

    fn build_archive_row(&self, is_in_use: bool, view: &DialogContext, cx: &mut Context<Self>) -> Div {
        let (locale, theme, is_busy) = (view.locale, view.theme, self.is_busy());
        let row = build_strip_box(theme);
        if is_in_use {
            return row.child(ui::note(
                pick(locale, "Troque o ambiente em uso antes de arquivar.", "Switch the active environment before archiving."),
                theme,
            ));
        }
        if self.confirming_archive {
            return row
                .child(
                    ui::note(
                        pick(locale, "Arquivar este ambiente em todos os projetos?", "Archive this environment for all projects?"),
                        theme,
                    )
                    .flex_1(),
                )
                .child(
                    ui::button("configure-archive-cancel", pick(locale, "Cancelar", "Cancel"))
                        .disabled(is_busy)
                        .on_click(cx.listener(|dialog, _, _, cx| {
                            dialog.confirming_archive = false;
                            cx.notify();
                        })),
                )
                .child(
                    ui::button_with_icon("configure-archive-confirm", "Archive", pick(locale, "Arquivar", "Archive"))
                        .disabled(is_busy)
                        .on_click(cx.listener(|dialog, _, window, cx| dialog.archive_environment(window, cx))),
                );
        }
        row.child(
            ui::note(
                pick(locale, "Move o perfil deste ambiente para a pasta de desconectados.", "Moves this environment profile into the disconnected folder."),
                theme,
            )
            .flex_1(),
        )
        .child(
            ui::button_with_icon("configure-archive", "Archive", pick(locale, "Arquivar", "Archive"))
                .disabled(is_busy)
                .on_click(cx.listener(|dialog, _, _, cx| {
                    dialog.confirming_archive = true;
                    cx.notify();
                })),
        )
    }

    fn build_footer(&self, view: &DialogContext, cx: &mut Context<Self>) -> Div {
        let (locale, theme) = (view.locale, view.theme);
        let status = self.executor.report["status"].as_str().unwrap_or_default();
        let can_install = view.kind.uses_executor_setup()
            && !self.executor.is_installing()
            && matches!(status, "missing" | "machine" | "image" | "ready")
            && self.executor.report["agents"].as_array().is_some_and(|list| !list.is_empty());
        let changed = self.executor.selection_changed();
        let (action_icon, action_label) = if status == "ready" && changed {
            ("Check", pick(locale, "Aplicar seleção", "Apply selection"))
        } else if status == "ready" {
            ("RefreshCw", pick(locale, "Atualizar e testar", "Update and test"))
        } else {
            ("Download", pick(locale, "Instalar", "Install"))
        };
        let close_label = if self.executor.is_installing() {
            pick(locale, "Continuar em segundo plano", "Continue in background")
        } else {
            pick(locale, "Fechar", "Close")
        };
        let hint = if can_install {
            if status == "ready" && !changed {
                pick(locale, "Cada agente usa sua própria conta neste ambiente.", "Each agent uses its own account inside the environment.")
            } else {
                pick(locale, "Entre nas contas após a instalação.", "Sign in to accounts after installation.")
            }
        } else {
            ""
        };
        div()
            .pt(px(12.))
            .border_t_1()
            .border_color(theme.line_subtle)
            .flex()
            .items_center()
            .flex_wrap()
            .gap(px(8.))
            .when(!hint.is_empty(), |footer| footer.child(ui::note(hint, theme).flex_1().min_w(px(160.))))
            .when(hint.is_empty(), |footer| footer.child(div().flex_1()))
            .child(
                ui::button("configure-close", close_label)
                    .when(!self.executor.is_installing(), |button| button.ghost())
                    .on_click(|_, window, cx| window.close_dialog(cx)),
            )
            .when(can_install, |footer| {
                footer.child(
                    ui::button_with_icon("configure-apply", action_icon, action_label)
                        .primary()
                        .disabled(self.is_busy() || self.executor.install_request(false).is_none())
                        .on_click(cx.listener(|dialog, _, window, cx| dialog.install_environment(false, window, cx))),
                )
            })
    }
}

pub(super) fn build_strip_box(theme: &Theme) -> Div {
    div()
        .flex()
        .items_center()
        .flex_wrap()
        .gap(px(10.))
        .p(px(12.))
        .rounded(theme.radius_xl)
        .border_1()
        .border_color(theme.line_subtle)
        .bg(theme.surface)
}

pub(super) fn build_alert_box(color: Hsla, theme: &Theme) -> Div {
    div()
        .flex()
        .items_center()
        .flex_wrap()
        .gap(px(10.))
        .p(px(12.))
        .rounded(theme.radius_xl)
        .border_1()
        .border_color(color.opacity(ALERT_BORDER_OPACITY))
        .bg(color.opacity(ALERT_BG_OPACITY))
}

impl Render for ConfigureEnvironmentDialog {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let store = &self.model.read(cx).store;
        let locale = store.locale().to_owned();
        let settings = store.snapshot["execution"].clone();
        let agents = store.agents.clone();
        let Some(kind) = read_environment_kind(&settings, &self.target) else {
            return build_alert_box(theme.warning, &theme)
                .child(ui::note(local::status_message("changed", &locale), &theme).flex_1())
                .child(ui::button("configure-close", pick(&locale, "Fechar", "Close"))
                    .on_click(|_, window, cx| window.close_dialog(cx)));
        };
        let environment_name = read_environment_label(&settings, &self.target, &locale);
        self.sync_target(kind, window, cx);
        let status = self.executor.report["status"].as_str().unwrap_or_default().to_owned();
        let should_show_permissions = kind.uses_executor_setup() && matches!(status.as_str(), "missing" | "machine" | "image" | "ready");
        let view = DialogContext {
            settings: &settings,
            agents: &agents,
            locale: &locale,
            theme: &theme,
            kind,
            environment_name,
            shows_focus_ring: window.last_input_was_keyboard(),
        };
        let has_tabs = kind == EnvironmentKind::Ssh;
        let tabs_height = if has_tabs { CONFIGURE_TABS_HEIGHT } else { px(0.) };
        let body_height = (window.viewport_size().height - CONFIGURE_CHROME_HEIGHT - tabs_height)
            .clamp(CONFIGURE_BODY_MIN_HEIGHT, CONFIGURE_BODY_MAX_HEIGHT);
        let body = div().id("configure-env-dialog-body").max_h(body_height).overflow_y_scroll().flex().flex_col().gap(px(12.));
        let frame = div().flex().flex_col().gap(px(12.)).pt(px(4.)).when(has_tabs, |frame| frame.child(self.build_tabs(&locale, cx)));
        if self.shows_machine_agents(kind) {
            let body = body
                .children(self.build_machine_agents_failure(&view))
                .children(self.build_machine_agents_section(&view, cx))
                .children(self.build_advanced_section(&view, cx));
            return frame
                .child(self.build_machine_agents_strip(&view, cx))
                .child(body)
                .child(self.build_machine_agents_footer(&view, cx));
        }
        let body = body
            .children(kind.uses_executor_setup().then(|| self.build_blocker_alert(self.executor.status(), &view, cx)).flatten())
            .children(kind.uses_executor_setup().then(|| self.build_agents_section(&view, cx)).flatten())
            .when(should_show_permissions, |body| body.child(self.build_permissions_and_consent(&view, cx)))
            .children(self.build_advanced_section(&view, cx));
        frame
            .when(has_tabs, |frame| {
                frame.child(ui::note(
                    pick(
                        &locale,
                        "Só para agentes em contêiner (Podman). A tarefa direta funciona sem isto.",
                        "Only for agents in containers (Podman). A direct task works without it.",
                    ),
                    &theme,
                ))
            })
            .child(self.build_status_strip(&view, cx))
            .child(body)
            .child(self.build_footer(&view, cx))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{AGENTS_TAB, EnvironmentTarget, ISOLATION_TAB, choose_first_tab, read_isolation_installation};

    #[test]
    fn the_isolation_tab_never_takes_an_agent_installation_for_its_own() {
        let image = json!({"target": "vps", "stage": "image", "engines": ["claude"]});
        assert_eq!(read_isolation_installation(image.clone()), image);
        let running = json!({"target": "vps", "stage": "agent", "engine": "codex", "engines": ["codex"]});
        assert_eq!(read_isolation_installation(running)["engines"], json!([]));
        let failed = json!({"target": "vps", "stage": "agent", "engines": ["codex"], "failure": {"status": "installFailed"}});
        assert_eq!(read_isolation_installation(failed), Value::Null);
    }

    #[test]
    fn an_ssh_machine_opens_on_agents_unless_isolation_is_what_matters_there() {
        let target = EnvironmentTarget::Machine("vps".into());
        let mut settings = json!({"effective": {"mode": "auto"}, "machines": [{"id": "vps", "kind": "ssh"}]});
        assert_eq!(choose_first_tab(&settings, &target), AGENTS_TAB);
        settings["installations"] = json!([{"target": "vps", "stage": "agent", "engine": "claude"}]);
        assert_eq!(choose_first_tab(&settings, &target), AGENTS_TAB);
        settings["installations"] = json!([{"target": "vps", "stage": "image", "failure": {"status": "testFailed"}}]);
        assert_eq!(choose_first_tab(&settings, &target), ISOLATION_TAB);
        settings["installations"] = json!([]);
        settings["machines"][0]["configured"] = json!(true);
        assert_eq!(choose_first_tab(&settings, &target), ISOLATION_TAB);
        settings["machines"][0]["configured"] = json!(false);
        settings["effective"]["mode"] = json!("isolated");
        assert_eq!(choose_first_tab(&settings, &target), ISOLATION_TAB);
    }
}
