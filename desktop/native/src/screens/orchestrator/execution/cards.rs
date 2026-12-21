use gpui_kit::component::{Disableable as _, Icon};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::agents::Agents;
use crate::design::art::{self, Art};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;
use crate::host::model::Model;

use super::card_agents;
use super::card_sections;
use super::groups::{GROUP_GAP, group_grid};
use super::installation;
use super::machines::{MachineState, messages};
use super::ssh_access::{self, Access, Isolation};
use super::{Change, Execution, ExecutionPage, GLOBAL, PROJECT, SPACE, ui};

const MACHINE_ART_WIDTH: Pixels = px(60.);
const MACHINE_ART_HEIGHT: Pixels = px(40.);
const EMPTY_STATE_ART_WIDTH: Pixels = px(108.);
const EMPTY_STATE_ART_HEIGHT: Pixels = px(72.);
const CARD_PADDING: Pixels = px(16.);
const NOTICE_BANNER_BG_OPACITY: f32 = 0.1;
const NOTICE_BANNER_BORDER_OPACITY: f32 = 0.3;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum EnvironmentTarget {
    DefaultLocal,
    Machine(String),
}

impl EnvironmentTarget {
    pub(super) fn machine_id(&self) -> Option<&str> {
        match self {
            Self::DefaultLocal => None,
            Self::Machine(id) => Some(id.as_str()),
        }
    }

    pub(super) fn preference_value(&self) -> &str {
        match self {
            Self::DefaultLocal => "local",
            Self::Machine(id) => id.as_str(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum EnvironmentKind {
    LocalVirtual,
    NamedVirtual,
    Ssh,
    Paired,
}

impl EnvironmentKind {
    pub(super) fn glyph(self) -> &'static str {
        match self {
            Self::LocalVirtual => "AppWindow",
            Self::NamedVirtual => "Layers",
            Self::Ssh => "Server",
            Self::Paired => "Plug",
        }
    }

    pub(super) fn label(self, locale: &str) -> &'static str {
        match self {
            Self::LocalVirtual | Self::NamedVirtual => pick(locale, "Virtual", "Virtual"),
            Self::Ssh => "SSH",
            Self::Paired => pick(locale, "Certificado", "Certificate"),
        }
    }

    pub(super) fn supports_remote_test(self) -> bool {
        matches!(self, Self::Ssh | Self::Paired)
    }

    pub(super) fn uses_executor_setup(self) -> bool {
        !matches!(self, Self::Paired)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum TaskBlocker {
    Permissions,
    IsolationMissing,
    AgentAccount,
}

impl TaskBlocker {
    pub(super) fn summary(self, locale: &str) -> &'static str {
        match self {
            Self::IsolationMissing => pick(locale, "Configure o isolamento para receber agentes.", "Set up isolation to receive agents."),
            Self::Permissions => pick(locale, "Falta permitir Internet e Credenciais.", "Internet and Credentials are not allowed yet."),
            Self::AgentAccount => pick(locale, "Sem conta do agente principal. Abra Configurar.", "No principal agent account. Open Configure."),
        }
    }

    fn guidance(self, locale: &str) -> &'static str {
        match self {
            Self::IsolationMissing => self.summary(locale),
            Self::Permissions => pick(locale, "Ainda não recebe tarefas: permita Internet e Credenciais.",
                "Receives no tasks yet: allow Internet and Credentials."),
            Self::AgentAccount => pick(locale, "Ainda não recebe tarefas: o agente principal desta conversa não tem conta nesta máquina. Abra Configurar.",
                "Receives no tasks yet: this conversation’s principal agent has no account on this machine. Open Configure."),
        }
    }
}

fn read_task_blocker(settings: &Value, machine: &Value) -> Option<TaskBlocker> {
    let (id, effective) = (&machine["id"], &settings["effective"]);
    let is_enabled = effective["remoteTargets"].as_array().is_some_and(|targets| targets.contains(id));
    let is_ready = settings["readyTargets"].as_array().is_none_or(|ready| ready.contains(id));
    if !is_enabled || is_ready {
        return None;
    }
    if machine["kind"] == "ssh" && ssh_access::lacks_remote_permission(settings) {
        return Some(TaskBlocker::Permissions);
    }
    if machine["kind"] == "ssh" {
        if ssh_access::is_isolation_optional(settings, machine) || ssh_access::is_offline(machine) {
            return None;
        }
        if !ssh_access::has_isolation_setup(machine) || has_principal_account(settings, machine) {
            return Some(TaskBlocker::IsolationMissing);
        }
    }
    Some(TaskBlocker::AgentAccount)
}

fn has_principal_account(settings: &Value, machine: &Value) -> bool {
    machine["accounts"].as_array().is_some_and(|accounts| {
        settings["principalEngine"].as_str().map_or(!accounts.is_empty(), |engine| accounts.iter().any(|account| account == engine))
    })
}

fn read_isolation(settings: &Value, machine: &Value, blocker: Option<TaskBlocker>) -> Isolation {
    if ssh_access::has_isolation_setup(machine) {
        if !has_principal_account(settings, machine) {
            return Isolation::NeedsAccount;
        }
        if blocker == Some(TaskBlocker::IsolationMissing) || machine["health"]["status"] == "setup" {
            return Isolation::NeedsSetup;
        }
        return Isolation::Configured;
    }
    if ssh_access::requires_remote_isolation(settings) { Isolation::RequiredMissing } else { Isolation::NotConfigured }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct EnvironmentCard {
    pub(super) target: EnvironmentTarget,
    pub(super) name: String,
    pub(super) kind: EnvironmentKind,
    pub(super) subtitle: String,
    pub(super) configured: bool,
    pub(super) installed: Vec<String>,
    pub(super) accounts: Vec<String>,
    pub(super) is_active: bool,
    pub(super) is_in_use: bool,
    pub(super) can_archive: bool,
    pub(super) blocker: Option<TaskBlocker>,
    pub(super) isolation: Option<Isolation>,
}

pub(super) struct ActiveLogin {
    pub(super) target: EnvironmentTarget,
    pub(super) environment_name: String,
    pub(super) agent_name: String,
    pub(super) failure: Option<String>,
}

#[derive(Clone)]
pub(super) struct LoginRequest {
    pub(super) target: EnvironmentTarget,
    pub(super) environment_name: String,
    pub(super) agent_name: String,
    pub(super) engine: String,
    pub(super) context: Value,
    pub(super) revision: Value,
}

pub(super) struct CardRenderContext<'a> {
    pub(super) page: &'a ExecutionPage<'a>,
    pub(super) agents: &'a Agents,
    pub(super) machines: &'a MachineState,
    login_target: Option<&'a EnvironmentTarget>,
}

impl CardRenderContext<'_> {
    fn can_add_environment(&self) -> bool {
        !self.page.is_saving && self.machines.pending.is_none()
    }

    pub(super) fn can_change_target(&self) -> bool {
        self.can_add_environment() && self.login_target.is_none()
    }

    fn can_configure(&self, target: &EnvironmentTarget) -> bool {
        self.login_target != Some(target)
    }
}

pub(super) fn display_machine_name(machine: &Value, locale: &str) -> String {
    let id = machine["id"].as_str().unwrap_or_default();
    let raw_name = machine["name"].as_str().unwrap_or_default();
    if id == "live-browser" && (raw_name.is_empty() || raw_name == "live-browser") {
        return pick(locale, "Navegador pareado", "Paired browser").to_owned();
    }
    if !raw_name.is_empty() {
        return raw_name.to_owned();
    }
    id.to_owned()
}

fn describe_runtime(summary: &Value, locale: &str) -> Option<&'static str> {
    match summary["runtime"].as_str() {
        Some("krun") => Some(pick(locale, "MicroVM (krun)", "MicroVM (krun)")),
        Some("crun") => Some(pick(locale, "Contêiner (crun)", "Container (crun)")),
        _ => None,
    }
}

pub(super) fn read_string_list(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn read_machine_kind(machine: &Value) -> EnvironmentKind {
    match machine["kind"].as_str() {
        Some("virtual") => EnvironmentKind::NamedVirtual,
        Some("ssh") => EnvironmentKind::Ssh,
        _ => EnvironmentKind::Paired,
    }
}

fn read_machine_subtitle(machine: &Value, kind: EnvironmentKind, name: &str, locale: &str) -> String {
    match kind {
        EnvironmentKind::LocalVirtual => describe_runtime(machine, locale)
            .unwrap_or_else(|| pick(locale, "Ambiente local padrão", "Default local environment"))
            .to_owned(),
        EnvironmentKind::NamedVirtual => describe_runtime(machine, locale)
            .unwrap_or_else(|| pick(locale, "Ambiente isolado neste computador", "Isolated environment on this computer"))
            .to_owned(),
        EnvironmentKind::Ssh => machine["address"]
            .as_str()
            .filter(|address| *address != name)
            .unwrap_or("SSH")
            .to_owned(),
        EnvironmentKind::Paired => machine["address"]
            .as_str()
            .filter(|address| *address != name)
            .map_or_else(|| pick(locale, "Conexão pareada", "Paired connection").to_owned(), str::to_owned),
    }
}

pub(super) fn is_machine_in_use(settings: &Value, machine_id: &str) -> bool {
    [GLOBAL, PROJECT, "space", "conversation", "effective"]
        .iter()
        .any(|level| settings[*level]["target"] == machine_id ||
            read_string_list(&settings[*level]["remoteTargets"]).iter().any(|target| target == machine_id))
}

pub(super) fn find_list_scope(settings: &Value, scope: &str, list_field: &str) -> &'static str {
    if scope == PROJECT && settings[PROJECT][list_field].is_array() {
        PROJECT
    } else if scope != GLOBAL && (scope == SPACE || settings["ignoresSpaceRules"] != true)
        && settings[SPACE][list_field].is_array() {
        SPACE
    } else {
        GLOBAL
    }
}

fn find_targets_scope(settings: &Value, scope: &str) -> &'static str {
    find_list_scope(settings, scope, "remoteTargets")
}

pub(super) fn enable_machine_request(settings: &Value, scope: &'static str, machine_id: &str) -> Option<Value> {
    let supplier = find_targets_scope(settings, scope);
    let mut targets = read_string_list(&settings[supplier]["remoteTargets"]);
    if machine_id.is_empty() || targets.iter().any(|target| target == machine_id) {
        return None;
    }
    targets.push(machine_id.to_owned());
    let saved_scope = if super::scopes::available_scope(settings, supplier) == supplier { supplier } else { scope };
    Some(Change::Field("remoteTargets", Some(json!(targets))).request(saved_scope, settings))
}

pub(super) fn selected_targets(settings: &Value, scope: &str) -> Vec<String> {
    let selection = &settings[find_targets_scope(settings, scope)]["remoteTargets"];
    let known = settings["machines"].as_array();
    read_string_list(selection).into_iter().filter(|target| {
        known.is_some_and(|machines| machines.iter().any(|machine|
            machine["kind"] != "virtual" && machine["id"] == target.as_str()))
    }).collect()
}

fn read_environment_cards(settings: &Value, locale: &str, scope: &str) -> Vec<EnvironmentCard> {
    let selected = selected_targets(settings, scope);
    let mut cards = Vec::new();
    let machines = settings["machines"].as_array().map_or(&[][..], Vec::as_slice);
    for machine in machines {
        let id = machine["id"].as_str().unwrap_or_default();
        if id.is_empty() || machine["kind"] == "virtual" {
            continue;
        }
        let kind = read_machine_kind(machine);
        let name = display_machine_name(machine, locale);
        let is_in_use = is_machine_in_use(settings, id);
        let blocker = read_task_blocker(settings, machine);
        cards.push(EnvironmentCard {
            target: EnvironmentTarget::Machine(id.to_owned()),
            subtitle: read_machine_subtitle(machine, kind, &name, locale),
            name,
            kind,
            configured: machine["configured"] == true,
            installed: read_string_list(&machine["installed"]),
            accounts: read_string_list(&machine["accounts"]),
            is_active: selected.iter().any(|target| target == id),
            is_in_use,
            can_archive: !is_in_use && machine["kind"].is_string(),
            blocker,
            isolation: (kind == EnvironmentKind::Ssh).then(|| read_isolation(settings, machine, blocker)),
        });
    }
    cards
}

pub(super) fn read_environment_kind(settings: &Value, target: &EnvironmentTarget) -> Option<EnvironmentKind> {
    match target {
        EnvironmentTarget::DefaultLocal => Some(EnvironmentKind::LocalVirtual),
        EnvironmentTarget::Machine(id) => settings["machines"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|machine| machine["id"] == id.as_str())
            .map(read_machine_kind),
    }
}

pub(super) fn read_environment_label(settings: &Value, target: &EnvironmentTarget, locale: &str) -> String {
    match target {
        EnvironmentTarget::DefaultLocal => pick(locale, "Este computador", "This computer").to_owned(),
        EnvironmentTarget::Machine(id) => settings["machines"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|machine| machine["id"] == id.as_str())
            .map(|machine| display_machine_name(machine, locale))
            .unwrap_or_else(|| id.clone()),
    }
}

pub(super) fn build_environments_section(
    view: &Execution,
    page: &ExecutionPage,
    agents: &Agents,
    cx: &mut Context<Execution>,
) -> Div {
    let cards = read_environment_cards(page.settings, page.locale, page.scope);
    let render_context = CardRenderContext {
        page,
        agents,
        machines: &view.machines,
        login_target: view.login_target(),
    };
    let mut section = div()
        .flex()
        .flex_col()
        .gap(px(12.))
        .child(build_section_header(&render_context, cx));
    if let Some(login) = &view.active_login {
        section = section.child(build_login_banner(login, &view.model, page, cx));
    }
    if let Some(notice) = view.machines.build_notice(page.locale, page.theme) {
        section = section.child(notice);
    }
    let lacks_permission = cards.iter().any(|card| card.blocker == Some(TaskBlocker::Permissions));
    if let Some(field) = page.missing_remote_permission().filter(|_| lacks_permission) {
        let scope = page.scope;
        section = section.child(page.permission_notice(field, cx.listener(move |view, _, window, cx| {
            view.save_settings(scope, Change::Field(field, Some(json!(true))), window, cx);
        })));
    }
    section.child(build_machine_panel(&cards, &render_context, view.shows_limits, cx))
}

fn build_machine_panel(
    cards: &[EnvironmentCard],
    grid: &CardRenderContext,
    shows_limits: bool,
    cx: &mut Context<Execution>,
) -> Div {
    let page = grid.page;
    let theme = page.theme;
    let has_active_machine = cards.iter().any(|card| card.is_active);
    if cards.is_empty() {
        return div().flex().flex_col().gap(GROUP_GAP)
            .child(build_empty_state(page))
            .child(build_scope_groups(page, has_active_machine, cx));
    }
    let mut panel = ui::panel(theme).p(CARD_PADDING).gap(GROUP_GAP).border_color(theme.line);
    if let [card] = cards {
        let mut groups = card_sections::build_machine_groups(0, card, grid, cx);
        groups.task_rows.extend(page.delegation_row(has_active_machine, cx));
        let tasks = card_sections::build_tasks_group(groups.task_rows, groups.task_notes, theme, page.locale);
        panel = panel.child(build_card_header(0, card, grid, cx))
            .when(!groups.facts.is_empty(), |panel| panel.child(group_grid(groups.facts, theme)))
            .child(group_grid([tasks, page.browser_group(cx)], theme));
    } else {
        let machines = cards.iter().enumerate().map(|(index, card)| {
            let border = if card.is_active { theme.info } else { theme.line };
            let groups = card_sections::build_machine_groups(index, card, grid, cx);
            let tasks = card_sections::build_tasks_group(groups.task_rows, groups.task_notes, theme, page.locale);
            ui::panel(theme).p(GROUP_GAP).gap(GROUP_GAP).rounded(theme.radius).border_color(border)
                .child(build_card_header(index, card, grid, cx))
                .child(group_grid(groups.facts.into_iter().chain([tasks]), theme))
        });
        panel = panel.children(machines)
            .child(ui::note(pick(page.locale, "Configurações compartilhadas", "Shared settings"), theme))
            .child(build_scope_groups(page, has_active_machine, cx));
    }
    panel.when(has_active_machine, |panel| panel.child(page.limits(shows_limits, cx)))
}

fn build_scope_groups(page: &ExecutionPage, has_active_machine: bool, cx: &mut Context<Execution>) -> Div {
    let (theme, locale) = (page.theme, page.locale);
    let tasks = page.delegation_row(has_active_machine, cx)
        .map(|row| card_sections::build_tasks_group(vec![row], Vec::new(), theme, locale));
    group_grid(tasks.into_iter().chain([page.browser_group(cx)]), theme)
}

fn build_empty_state(page: &ExecutionPage) -> Div {
    let (theme, locale) = (page.theme, page.locale);
    ui::panel(theme)
        .flex()
        .flex_row()
        .items_center()
        .gap(px(16.))
        .px(px(16.))
        .py(px(14.))
        .child(art::spot(Art::LocalExecution, true, theme).w(EMPTY_STATE_ART_WIDTH).h(EMPTY_STATE_ART_HEIGHT))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .gap(px(2.))
                .child(div().font_weight(FontWeight::MEDIUM).child(pick(locale, "Nenhuma máquina remota", "No remote machines")))
                .child(ui::note(empty_state_guidance(page), theme)),
        )
}

fn empty_state_guidance(page: &ExecutionPage) -> &'static str {
    let locale = page.locale;
    if page.selected_mode() == "isolated" {
        return pick(locale, "Nada roda até você adicionar uma.", "Nothing runs until you add one.");
    }
    pick(locale, "Tudo roda neste computador.", "Everything runs on this computer.")
}

fn build_section_header(grid: &CardRenderContext, cx: &mut Context<Execution>) -> Div {
    let page = grid.page;
    let (theme, locale, scope) = (page.theme, page.locale, page.scope);
    let has_target_override = !page.own()["remoteTargets"].is_null();
    let inherit_label = if scope == GLOBAL {
        pick(locale, "Desativar todas", "Disable all")
    } else if page.inherits_from_space("remoteTargets") {
        pick(locale, "Usar máquinas do espaço", "Use space machines")
    } else {
        pick(locale, "Usar máquinas globais", "Use global machines")
    };
    let add_button = ui::primary("execution-add-environment", pick(locale, "Adicionar máquina", "Add machine"))
        .icon(Icon::default().path(kit::icon_path("Plus")))
        .disabled(!grid.can_add_environment())
        .on_click(cx.listener(|view, _, window, cx| view.open_add_dialog(window, cx)));
    let purpose = pick(locale, "Máquinas ativadas recebem o contexto e uma cópia filtrada do projeto.", "Enabled machines receive context and a filtered project copy.");
    div()
        .flex()
        .flex_wrap()
        .items_center()
        .gap(px(8.))
        .child(kit::icon("Layers", theme.icon.md, theme.muted))
        .child(div().font_weight(FontWeight::MEDIUM).child(pick(locale, "Máquinas remotas", "Remote machines")))
        .child(ui::info_hint("execution-machines-hint", purpose, theme))
        .child(div().flex_1())
        .when(has_target_override, |row| {
            row.child(ui::icon_action("execution-inherit-target", if scope == GLOBAL { "Ban" } else { "Undo2" }, inherit_label, !grid.can_change_target(), theme,
                cx.listener(move |view, _, window, cx| {
                    view.save_settings(scope, Change::Field("remoteTargets", None), window, cx);
                })))
        })
        .child(add_button)
}

pub(super) fn notice_banner(color: Hsla, theme: &Theme) -> Div {
    div()
        .flex()
        .items_center()
        .flex_wrap()
        .gap(px(10.))
        .px(px(12.))
        .py(px(10.))
        .rounded(theme.radius_xl)
        .border_1()
        .border_color(color.opacity(NOTICE_BANNER_BORDER_OPACITY))
        .bg(color.opacity(NOTICE_BANNER_BG_OPACITY))
}

fn build_login_banner(
    login: &ActiveLogin,
    model: &Entity<Model>,
    page: &ExecutionPage,
    cx: &mut Context<Execution>,
) -> Div {
    let (locale, theme) = (page.locale, page.theme);
    if let Some(status) = &login.failure {
        let color = theme.warning;
        let guidance = if messages::is_connection_problem(status) {
            messages::guidance(status, locale)
        } else {
            super::local::automatic::guidance(status, locale)
        };
        return notice_banner(color, theme)
            .child(kit::icon("TriangleAlert", theme.icon.md, color))
            .child(ui::note(guidance, theme).flex_1().min_w(px(180.)).text_color(color))
            .child(ui::icon_action(
                "login-banner-dismiss",
                "X",
                pick(locale, "Fechar", "Close"),
                false,
                theme,
                cx.listener(|view, _, _, cx| view.dismiss_login_notice(cx)),
            ));
    }
    let prompt = pick(
        locale,
        "Conclua o login de {agent} em {environment} no terminal abaixo.",
        "Complete {agent} sign-in for {environment} in the terminal below.",
    )
    .replace("{agent}", &login.agent_name)
    .replace("{environment}", &login.environment_name);
    let terminal_model = model.clone();
    notice_banner(theme.info, theme)
        .child(kit::icon("SquareTerminal", theme.icon.md, theme.info))
        .child(ui::note(prompt, theme).flex_1().min_w(px(180.)).text_color(theme.fg))
        .child(
            ui::button_with_icon("login-banner-terminal", "PanelBottom", pick(locale, "Abrir terminal", "Open terminal"))
                .on_click(move |_, _, cx| crate::shell::open_terminal_panel(&terminal_model, cx)),
        )
}

struct CardStatus {
    glyph: &'static str,
    label: &'static str,
    color: Hsla,
    explanation: Option<&'static str>,
}

fn read_card_status(card: &EnvironmentCard, grid: &CardRenderContext) -> CardStatus {
    let (theme, locale) = (grid.page.theme, grid.page.locale);
    let machine_id = card.target.machine_id();
    let is_checking = machine_id.is_some_and(|id| grid.machines.pending.as_deref() == Some(id));
    let report = machine_id.and_then(|id| grid.machines.reports.get(id));
    let installation = installation::find_installation(grid.page.settings, &card.target);
    let status = |glyph, label, color| CardStatus { glyph, label, color, explanation: None };
    let attention = |explanation| CardStatus {
        glyph: "TriangleAlert", label: pick(locale, "Atenção", "Attention"), color: theme.warning, explanation,
    };
    if installation::is_running(&installation) {
        return status("Download", pick(locale, "Instalando…", "Installing…"), theme.info);
    }
    if is_checking {
        return status("RefreshCw", pick(locale, "Verificando…", "Checking…"), theme.muted);
    }
    if installation::has_failed(&installation) {
        return attention(Some(pick(locale, "A última instalação não terminou. Abra Configurar para ver o que fazer.",
            "The last installation did not finish. Open Configure to see what to do.")));
    }
    let machine = machine_id.and_then(|id| find_machine(grid.page.settings, id));
    let report = report.filter(|reply| machine.is_none_or(|machine| ssh_access::is_current(machine, reply)));
    let access = machine.filter(|_| card.isolation.is_some()).map(|machine| ssh_access::read_access(machine, report));
    if access == Some(Access::Failed) || report.is_some_and(|reply| reply["status"] != "connected") {
        let problem = report.and_then(|reply| reply["status"].as_str()).unwrap_or("offline");
        return attention(Some(messages::guidance(problem, locale)));
    }
    if let Some(blocker) = card.blocker {
        return attention(Some(blocker.guidance(locale)));
    }
    if card.isolation == Some(Isolation::NotConfigured) {
        let principal = machine.map(|machine| card_agents::read_principal_agent(grid.page.settings, machine));
        let guidance = principal.filter(|_| card.is_active).and_then(|principal| principal.guidance(locale));
        return match (guidance, access) {
            (Some(guidance), _) => attention(Some(guidance)),
            (None, Some(Access::Verified)) => status("CheckCircle2", pick(locale, "Conectado", "Connected"), theme.success),
            (None, _) => status("Server", "SSH", theme.info),
        };
    }
    if card.configured {
        return status("CheckCircle2", pick(locale, "Pronto", "Ready"), theme.success);
    }
    if card.kind == EnvironmentKind::Paired {
        if report.is_some_and(|reply| reply["status"] == "connected") {
            return status("Plug", pick(locale, "Conectado", "Connected"), theme.success);
        }
        return status("Waypoints", pick(locale, "Pareado", "Paired"), theme.info);
    }
    CardStatus {
        glyph: "CircleDashed",
        label: pick(locale, "Sem agentes", "No agents"),
        color: theme.muted,
        explanation: Some(pick(locale, "Abra Configurar para escolher os agentes.", "Open Configure to choose agents.")),
    }
}

pub(super) fn find_machine<'a>(settings: &'a Value, machine_id: &str) -> Option<&'a Value> {
    settings["machines"].as_array()?.iter().find(|machine| machine["id"] == machine_id)
}

fn build_card_status_chip(index: usize, card: &EnvironmentCard, grid: &CardRenderContext) -> AnyElement {
    let theme = grid.page.theme;
    let status = read_card_status(card, grid);
    let chip = ui::icon_badge(status.glyph, status.label, status.color, theme);
    match status.explanation {
        Some(explanation) => div().id(("env-status", index)).flex_shrink_0()
            .tooltip(ui::wrapped_tooltip(explanation, theme)).child(chip).into_any_element(),
        None => chip.into_any_element(),
    }
}

fn health_indicator(index: usize, card: &EnvironmentCard, grid: &CardRenderContext) -> Option<Stateful<Div>> {
    let (theme, locale) = (grid.page.theme, grid.page.locale);
    let target = card.target.machine_id()?;
    let machine = find_machine(grid.page.settings, target)?;
    if card.isolation.is_some_and(|isolation| !isolation.is_set_up()) && machine["health"]["status"] == "setup" {
        return None;
    }
    let health = &machine["health"];
    let (glyph, color, state) = match health["status"].as_str()? {
        "online" => ("Gauge", theme.success, pick(locale, "Disponível", "Available")),
        "setup" => ("Settings", theme.warning, pick(locale, "Configurar", "Set up")),
        _ => ("CircleAlert", theme.error, pick(locale, "Sem conexão", "Offline")),
    };
    let mut lines = vec![match health["latencyMs"].as_u64() {
        Some(latency) => format!("{state} · {latency} ms"),
        None => state.to_owned(),
    }];
    let resources: Vec<String> = [
        health["architecture"].as_str().map(str::to_owned),
        health["cpus"].as_u64().map(|cores| format!("{cores} CPU")),
        health["freeMiB"].as_u64().map(|memory| format!("{memory} MiB RAM")),
    ]
    .into_iter()
    .flatten()
    .collect();
    if !resources.is_empty() { lines.push(resources.join(" · ")); }
    if let Some(disk) = health["freeDiskMiB"].as_u64() { lines.push(format!("{disk} MiB · {}", pick(locale, "Disco livre", "Free disk"))); }
    for key in ["engines", "tools"] {
        let labels = read_string_list(&health[key]);
        if !labels.is_empty() { lines.push(labels.join(" · ")); }
    }
    if health["browser"] == true { lines.push(pick(locale, "Navegador", "Browser").to_owned()); }
    Some(div().id(("machine-health", index)).flex_shrink_0()
        .tooltip(ui::wrapped_tooltip(lines.join("\n"), theme))
        .child(kit::icon(glyph, theme.icon.sm, color)))
}

fn build_card_header(
    index: usize,
    card: &EnvironmentCard,
    grid: &CardRenderContext,
    cx: &mut Context<Execution>,
) -> Div {
    let (theme, locale) = (grid.page.theme, grid.page.locale);
    let test_id = card.target.machine_id().map(str::to_owned);
    let active_ssh = test_id.clone().filter(|target| card.is_active && card.kind == EnvironmentKind::Ssh &&
        read_string_list(&grid.page.settings["effective"]["remoteTargets"]).contains(target));
    div().flex().items_center().gap(px(8.))
        .child(build_machine_identity(index, card, grid))
        .child(build_card_status_chip(index, card, grid))
        .when_some(active_ssh, |row, target| {
            let scope = grid.page.scope;
            row.child(ui::button_with_icon(("ssh-task", index), "SquareTerminal", pick(locale, "Tarefa direta", "Direct task"))
                .tooltip(pick(locale, "O agente trabalha direto em uma pasta desta máquina", "The agent works directly in a folder on this machine"))
                .disabled(!grid.can_change_target())
                .on_click(cx.listener(move |view, _, window, cx| {
                    super::ssh_task::open(view.model.clone(), target.clone(), scope, window, cx);
                })))
        })
        .when_some(test_id.filter(|_| card.kind.supports_remote_test()), |row, machine_id| {
            row.child(ui::icon_action(
                ("env-test", index),
                "Plug",
                pick(locale, "Testar conexão", "Test connection"),
                !grid.can_change_target(),
                theme,
                cx.listener(move |view, _, window, cx| view.check_machine(machine_id.clone(), false, window, cx)),
            ))
        })
        .child(build_configure_action(index, card, grid, cx))
}

fn build_machine_identity(index: usize, card: &EnvironmentCard, grid: &CardRenderContext) -> Div {
    let (theme, locale) = (grid.page.theme, grid.page.locale);
    let address = format!("{} · {}", card.name, card.subtitle);
    div().flex_1().min_w_0().flex().items_center().gap(px(10.))
        .child(div().id(("machine-art", index)).flex_shrink_0()
            .tooltip(ui::wrapped_tooltip(address, theme))
            .child(art::spot(Art::RemoteMachine, true, theme).w(MACHINE_ART_WIDTH).h(MACHINE_ART_HEIGHT)))
        .child(
            div()
                .flex_1()
                .min_w(px(0.))
                .flex()
                .flex_col()
                .gap(px(2.))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.))
                        .child(div().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).child(card.name.clone()))
                        .child(ui::badge(card.kind.label(locale), theme.muted, theme))
                        .children(health_indicator(index, card, grid)),
                )
                .child(ui::note(card.subtitle.clone(), theme).truncate()),
        )
}

fn build_configure_action(
    index: usize,
    card: &EnvironmentCard,
    grid: &CardRenderContext,
    cx: &mut Context<Execution>,
) -> AnyElement {
    let (theme, locale) = (grid.page.theme, grid.page.locale);
    let label = pick(locale, "Configurar", "Configure");
    let is_disabled = !grid.can_configure(&card.target);
    let target = card.target.clone();
    let open_configure = cx.listener(move |view, _: &ClickEvent, window, cx| {
        view.open_configure_dialog(target.clone(), window, cx);
    });
    let lacks_isolation = card.isolation.is_some_and(|isolation| !isolation.is_set_up() && isolation != Isolation::NotConfigured);
    if lacks_isolation || (card.installed.is_empty() && !card.is_active) {
        return ui::button(("env-configure", index), label)
            .icon(Icon::default().path(kit::icon_path("SlidersHorizontal")))
            .disabled(is_disabled)
            .on_click(open_configure)
            .into_any_element();
    }
    ui::icon_action(("env-configure", index), "SlidersHorizontal", label, is_disabled, theme, open_configure).into_any_element()
}

#[cfg(test)]
mod tests {
    use super::{
        Agents, CardRenderContext, EnvironmentKind, EnvironmentTarget, ExecutionPage, GLOBAL, Isolation,
        MachineState, PROJECT, SPACE, TaskBlocker, Theme, display_machine_name, enable_machine_request,
        read_environment_cards,
    };
    use serde_json::json;

    #[test]
    fn a_local_login_allows_adding_and_configuring_another_machine_without_switching() {
        let settings = json!({
            "effective": {"mode": "isolated", "target": "local"},
            "local": {"configured": true},
            "machines": [{"id": "worker", "kind": "ssh"}]
        });
        let cards = read_environment_cards(&settings, "pt", PROJECT);
        let grid = CardRenderContext {
            page: &ExecutionPage {
                settings: &settings,
                project: "demo",
                scope: PROJECT,
                locale: "pt",
                theme: &Theme::default(),
                is_saving: false,
            },
            agents: &Agents::default(),
            machines: &MachineState::default(),
            login_target: Some(&EnvironmentTarget::DefaultLocal),
        };
        assert!(grid.can_add_environment());
        assert!(!grid.can_configure(&EnvironmentTarget::DefaultLocal));
        assert!(!cards[0].is_active);
        assert!(grid.can_configure(&cards[0].target));
        assert!(!grid.can_change_target());
        let idle = CardRenderContext { login_target: None, ..grid };
        assert!(idle.can_change_target());
        assert!(idle.can_configure(&cards[0].target));
    }

    #[test]
    fn display_machine_name_replaces_internal_live_browser_id() {
        assert_eq!(display_machine_name(&json!({"id":"live-browser","name":"live-browser"}), "pt"), "Navegador pareado");
        assert_eq!(display_machine_name(&json!({"id":"live-browser"}), "en"), "Paired browser");
        assert_eq!(display_machine_name(&json!({"id":"live-browser","name":"Escritório"}), "en"), "Escritório");
    }

    #[test]
    fn only_remote_machines_can_be_enabled() {
        let settings = json!({
            "global": {"target": "worker"},
            "project": {"remoteTargets":["worker","live-browser"]},
            "space": {},
            "conversation": {},
            "effective": {"mode": "isolated", "target": "virtual-1"},
            "local": {"configured": true, "installed": ["claude"], "accounts": ["claude"], "runtime": "krun"},
            "machines": [
                {"id": "virtual-1", "name": "Frontend", "kind": "virtual", "configured": true, "installed": ["codex", "claude"], "accounts": ["codex"], "runtime": "crun"},
                {"id": "worker", "name": "Build VPS", "kind": "ssh", "address": "dev@vps", "configured": false, "installed": [], "accounts": []},
                {"id": "live-browser", "name": "live-browser", "address": "192.168.0.10:9443"},
            ],
        });
        let cards = read_environment_cards(&settings, "pt", PROJECT);
        assert_eq!(cards.len(), 2);
        assert_eq!(cards[0].kind, EnvironmentKind::Ssh);
        assert_eq!(cards[0].subtitle, "dev@vps");
        assert!(cards[0].is_active && cards[0].is_in_use);
        assert_eq!(cards[1].name, "Navegador pareado");
        assert_eq!(cards[1].kind, EnvironmentKind::Paired);
        assert!(cards[1].is_active && !cards[1].can_archive);
    }

    #[test]
    fn an_archived_environment_cannot_be_configured_as_a_local_machine() {
        let settings = json!({"machines":[]});
        assert_eq!(super::read_environment_kind(&settings, &EnvironmentTarget::Machine("archived".into())), None);
        assert_eq!(super::read_environment_kind(&settings, &EnvironmentTarget::DefaultLocal), Some(EnvironmentKind::LocalVirtual));
    }

    #[test]
    fn a_plain_ssh_machine_raises_no_isolation_warning_until_remote_agents_require_it() {
        let mut settings = json!({
            "effective": {"mode":"auto","remoteTargets":["vps"],"internet":true,"credentials":true},
            "readyTargets": [],
            "machines": [{"id":"vps","kind":"ssh","name":"VPS","configured":false,"installed":[]}]
        });
        let card = &read_environment_cards(&settings, "en", PROJECT)[0];
        assert_eq!((card.blocker, card.isolation), (None, Some(Isolation::NotConfigured)));
        let theme = Theme::default();
        let page = ExecutionPage { settings: &settings, project: "demo", scope: PROJECT, locale: "en", theme: &theme, is_saving: false };
        assert!(page.waiting_machine_names().is_empty());
        settings["effective"]["mode"] = json!("isolated");
        let card = &read_environment_cards(&settings, "en", PROJECT)[0];
        assert_eq!((card.blocker, card.isolation), (Some(TaskBlocker::IsolationMissing), Some(Isolation::RequiredMissing)));
        settings["effective"]["mode"] = json!("auto");
        settings["machines"][0]["installed"] = json!(["codex"]);
        let card = &read_environment_cards(&settings, "en", PROJECT)[0];
        assert_eq!((card.blocker, card.isolation), (Some(TaskBlocker::AgentAccount), Some(Isolation::NeedsAccount)));
    }

    #[test]
    fn machine_lists_respect_inheritance_and_explicit_empty_overrides() {
        let mut settings = json!({
            "global":{"remoteTargets":["one"]}, "space":{"remoteTargets":["two"]},
            "project":{"remoteTargets":[]}, "machines":[{"id":"one"},{"id":"two"}]
        });
        assert!(read_environment_cards(&settings, "pt", SPACE)[1].is_active);
        assert!(read_environment_cards(&settings, "pt", GLOBAL)[0].is_active);
        assert!(!read_environment_cards(&settings, "pt", PROJECT).iter().any(|card| card.is_active));
        settings["project"] = json!({});
        assert!(read_environment_cards(&settings, "pt", PROJECT)[1].is_active);
        settings["ignoresSpaceRules"] = json!(true);
        assert!(read_environment_cards(&settings, "pt", PROJECT)[0].is_active);
    }

    #[test]
    fn an_added_machine_receives_tasks_in_the_scope_that_supplies_the_list() {
        let mut settings = json!({
            "global":{"remoteTargets":["one"]}, "project":{},
            "machines":[{"id":"one"},{"id":"added"}]
        });
        let inherited = enable_machine_request(&settings, PROJECT, "added").unwrap();
        assert_eq!(inherited["scope"], GLOBAL);
        assert_eq!(inherited["settings"]["remoteTargets"], json!(["one", "added"]));
        settings["project"] = json!({"remoteTargets":[]});
        let overridden = enable_machine_request(&settings, PROJECT, "added").unwrap();
        assert_eq!(overridden["scope"], PROJECT);
        assert_eq!(overridden["settings"]["remoteTargets"], json!(["added"]));
        assert_eq!(enable_machine_request(&settings, GLOBAL, "one"), None);
        assert_eq!(enable_machine_request(&settings, GLOBAL, ""), None);
        settings["global"] = json!({"remoteTargets":["one", "unreadable"]});
        let kept = enable_machine_request(&settings, GLOBAL, "added").unwrap();
        assert_eq!(kept["settings"]["remoteTargets"], json!(["one", "unreadable", "added"]));
        let independent = json!({
            "projectId": "machine", "space": {"remoteTargets":["one"]}, "project": {},
            "machines":[{"id":"one"},{"id":"added"}]
        });
        let unsaved_space = enable_machine_request(&independent, PROJECT, "added").unwrap();
        assert_eq!(unsaved_space["scope"], PROJECT);
        assert_eq!(unsaved_space["settings"]["remoteTargets"], json!(["one", "added"]));
    }
}
