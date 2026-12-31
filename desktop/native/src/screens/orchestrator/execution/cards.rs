mod inventory;
use inventory::read_environment_cards;
pub(super) use inventory::{display_machine_name, read_string_list, is_machine_in_use, find_list_scope, enable_machine_request, selected_targets, read_environment_kind, read_environment_label};
mod status;
use status::{build_card_status_chip, health_indicator};
pub(super) use status::find_machine;

use crate::design::WindowScope;
use crate::screens::extensions::ui::IconButtonLabel;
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

    pub(super) fn is_active_in(&self, effective: &Value) -> bool {
        let target = self.preference_value();
        if effective["target"] == target {
            return true;
        }
        if *self == Self::DefaultLocal {
            return effective["target"] == "auto";
        }
        effective["remoteTargets"].as_array().is_some_and(|targets| targets.iter().any(|entry| entry == target))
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
            row.child(ui::icon_action(
                "execution-inherit-target",
                IconButtonLabel {
                    name: if scope == GLOBAL { "Ban" } else { "Undo2" },
                    label: inherit_label,
                    is_disabled: !grid.can_change_target(),
                    theme,
                },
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
                IconButtonLabel { name: "X", label: pick(locale, "Fechar", "Close"), is_disabled: false, theme },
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
            row.child(
                ui::button_with_icon(("ssh-task", index), "SquareTerminal", pick(locale, "Tarefa direta", "Direct task"))
                    .tooltip(pick(
                        locale,
                        "O agente trabalha direto em uma pasta desta máquina",
                        "The agent works directly in a folder on this machine",
                    ))
                    .disabled(!grid.can_change_target())
                    .on_click(cx.listener(move |view, _, window, cx| {
                        super::ssh_task::open(view.model.clone(), target.clone(), scope, WindowScope { window, cx });
                    })),
            )
        })
        .when_some(test_id.filter(|_| card.kind.supports_remote_test()), |row, machine_id| {
            row.child(ui::icon_action(
                ("env-test", index),
                IconButtonLabel {
                    name: "Plug",
                    label: pick(locale, "Testar conexão", "Test connection"),
                    is_disabled: !grid.can_change_target(),
                    theme,
                },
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
    ui::icon_action(
        ("env-configure", index),
        IconButtonLabel { name: "SlidersHorizontal", label, is_disabled, theme },
        open_configure,
    )
    .into_any_element()
}

#[cfg(test)]
mod tests;
