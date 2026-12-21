use gpui_kit::component::Disableable as _;
use gpui_kit::component::switch::Switch;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::design::theme::Theme;

use super::cards::{CardRenderContext, EnvironmentCard, find_machine, selected_targets};
use super::groups::{group_body, group_header, machine_group, setting_label, setting_row, setting_rows, titled_group};
use super::machines::messages;
use super::ssh_access::{self, Access, Isolation, Metric};
use super::{Change, Execution, assignment, card_agents, installation, ui};

const METRIC_PADDING_X: Pixels = px(12.);
const METRIC_PADDING_Y: Pixels = px(10.);
const NOTE_SPACING: Pixels = px(4.);

pub(super) struct MachineGroups {
    pub(super) facts: Vec<Div>,
    pub(super) task_rows: Vec<Div>,
    pub(super) task_notes: Vec<Div>,
}

struct MachineView<'a> {
    index: usize,
    card: &'a EnvironmentCard,
    probe: Option<SshProbe<'a>>,
}

struct SshProbe<'a> {
    machine: &'a Value,
    report: Option<&'a Value>,
    access: Access,
    is_checking: bool,
}

fn read_ssh_probe<'a>(card: &EnvironmentCard, grid: &CardRenderContext<'a>) -> SshProbe<'a> {
    let machine_id = card.target.machine_id().unwrap_or_default();
    let machine = find_machine(grid.page.settings, machine_id).unwrap_or(&Value::Null);
    let report = grid.machines.reports.get(machine_id).filter(|reply| ssh_access::is_current(machine, reply));
    SshProbe {
        machine,
        report,
        access: ssh_access::read_access(machine, report),
        is_checking: grid.machines.pending.as_deref() == Some(machine_id),
    }
}

pub(super) fn build_machine_groups(
    index: usize,
    card: &EnvironmentCard,
    grid: &CardRenderContext,
    cx: &mut Context<Execution>,
) -> MachineGroups {
    let view = MachineView { index, card, probe: card.isolation.map(|_| read_ssh_probe(card, grid)) };
    MachineGroups {
        facts: [build_connection_group(&view, grid, cx), build_agents_group(&view, grid, cx)].into_iter().flatten().collect(),
        task_rows: [build_task_switch_row(index, card, grid, cx)].into_iter()
            .chain(assignment::build_assignment_row(index, card, grid, cx))
            .collect(),
        task_notes: list_task_notes(&view, grid),
    }
}

pub(super) fn build_tasks_group(rows: Vec<Div>, notes: Vec<Div>, theme: &Theme, locale: &str) -> Div {
    titled_group("ListChecks", pick(locale, "Tarefas", "Tasks"), theme)
        .child(setting_rows(rows, theme))
        .when(!notes.is_empty(), |group| group.child(group_body(theme).gap(NOTE_SPACING).children(notes)))
}

fn build_connection_group(view: &MachineView, grid: &CardRenderContext, cx: &mut Context<Execution>) -> Option<Div> {
    let (theme, locale) = (grid.page.theme, grid.page.locale);
    let state = match &view.probe {
        Some(probe) => build_ssh_connection(probe, grid),
        None => group_body(theme).child(build_connection_report(view.card, grid)?),
    };
    let header = group_header("Plug", pick(locale, "Conexão", "Connection"), theme)
        .children(build_prepare_runtime_action(view.index, view.card, grid, cx));
    Some(machine_group(theme).child(header).child(state))
}

fn build_ssh_connection(probe: &SshProbe, grid: &CardRenderContext) -> Div {
    let (theme, locale) = (grid.page.theme, grid.page.locale);
    if probe.is_checking {
        let checking = messages::report_label(None, true, locale).unwrap_or_default();
        return group_body(theme).child(ui::note_with_icon("RefreshCw", checking, theme.muted, theme));
    }
    if probe.access == Access::Verified {
        let metrics = ssh_access::read_metrics(probe.machine, probe.report, locale);
        if metrics.is_empty() {
            return group_body(theme).child(ui::note_with_icon("CheckCircle2", probe.access.describe(locale), theme.fg, theme));
        }
        return build_metric_strip(metrics, theme);
    }
    let guidance = probe.report.and_then(|reply| reply["status"].as_str())
        .map_or_else(|| probe.access.describe(locale), |status| messages::guidance(status, locale));
    let (glyph, color) = if probe.access == Access::Failed { ("TriangleAlert", theme.warning) } else { ("CircleDashed", theme.muted) };
    group_body(theme).child(ui::note_with_icon(glyph, guidance, color, theme))
}

fn build_metric_strip(metrics: Vec<Metric>, theme: &Theme) -> Div {
    let cells = metrics.into_iter().enumerate().map(|(position, metric)| {
        div().flex_1().min_w_0().flex().flex_col().justify_center().gap(px(2.)).px(METRIC_PADDING_X).py(METRIC_PADDING_Y)
            .when(position > 0, |cell| cell.border_l_1().border_color(theme.line))
            .child(div().truncate().font_weight(FontWeight::SEMIBOLD)
                .text_size(theme.text_md.size).line_height(theme.text_md.line).child(metric.reading))
            .child(div().truncate().text_size(theme.text_xs.size).line_height(theme.text_xs.line)
                .text_color(theme.muted).child(metric.caption))
    });
    div().flex_grow(1.).flex().border_t_1().border_color(theme.line).children(cells)
}

fn build_connection_report(card: &EnvironmentCard, grid: &CardRenderContext) -> Option<Div> {
    let (theme, locale) = (grid.page.theme, grid.page.locale);
    let machine_id = card.target.machine_id();
    let is_checking = machine_id.is_some_and(|id| grid.machines.pending.as_deref() == Some(id));
    let report = machine_id.and_then(|id| grid.machines.reports.get(id));
    let report_caption = messages::report_label(report, is_checking, locale);
    let report_color = if is_checking {
        theme.muted
    } else if report.is_some_and(|reply| reply["status"] == "connected") {
        theme.success
    } else {
        theme.warning
    };
    report_caption.map(|caption| ui::note(caption, theme).text_color(report_color))
}

fn build_agents_group(view: &MachineView, grid: &CardRenderContext, cx: &mut Context<Execution>) -> Option<Div> {
    let (theme, locale) = (grid.page.theme, grid.page.locale);
    let (index, card) = (view.index, view.card);
    let installation = installation::find_installation(grid.page.settings, &card.target);
    let header = group_header("Bot", pick(locale, "Agentes", "Agents"), theme)
        .children(card_agents::build_prepare_agents_action(index, card, grid, cx));
    if installation::is_running(&installation) {
        let progress = installation::build_progress(&installation, grid.agents, locale, theme);
        return Some(machine_group(theme).child(header).child(group_body(theme).child(progress)));
    }
    let mut lines = Vec::new();
    if installation::has_failed(&installation) {
        let warning = pick(locale, "Instalação incompleta. Abra Configurar.", "Installation incomplete. Open Configure.");
        lines.push(ui::note_with_icon("TriangleAlert", warning, theme.warning, theme));
    }
    if let (Some(isolation), Some(probe)) = (card.isolation, &view.probe) {
        lines.extend(card_agents::build_host_agents(index, card, grid, cx));
        if isolation != Isolation::NotConfigured {
            lines.push(build_isolation_fact(isolation, probe, grid));
        }
    }
    if !card.installed.is_empty() {
        let pills = card.installed.iter().map(|engine| card_agents::build_isolated_agent_pill(engine, card, grid));
        lines.push(card_agents::build_pill_row().children(pills));
    }
    if lines.is_empty() {
        return None;
    }
    Some(machine_group(theme).child(header).child(group_body(theme).children(lines)))
}

fn build_isolation_fact(isolation: Isolation, probe: &SshProbe, grid: &CardRenderContext) -> Div {
    let (theme, locale) = (grid.page.theme, grid.page.locale);
    let lacks_podman = isolation.is_set_up() && probe.report.is_some_and(|reply| reply["podman"] == false);
    let (state, color) = if lacks_podman {
        (pick(locale, "Verifique o Podman", "Check Podman"), theme.warning)
    } else {
        (isolation.describe(locale), isolation.color(theme))
    };
    ssh_access::build_fact(pick(locale, "Agentes isolados:", "Isolated agents:"), state, color, theme)
}

fn list_task_notes(view: &MachineView, grid: &CardRenderContext) -> Vec<Div> {
    let (theme, locale, settings) = (grid.page.theme, grid.page.locale, grid.page.settings);
    let card = view.card;
    if installation::is_running(&installation::find_installation(settings, &card.target)) {
        return Vec::new();
    }
    let Some(probe) = &view.probe else {
        return card.blocker.map(|blocker| ui::note_with_icon("TriangleAlert", blocker.summary(locale), theme.warning, theme))
            .into_iter().collect();
    };
    let direct = ssh_access::read_direct_task(settings, probe.machine, probe.access);
    let direct_fact = (direct != ssh_access::DirectTask::Available || !card.is_active).then(|| {
        ssh_access::build_fact(pick(locale, "Tarefa direta:", "Direct task:"), direct.describe(locale), theme.muted, theme)
    });
    direct_fact.into_iter().chain(assignment::build_automatic_fact(card, probe.machine, grid)).collect()
}

fn build_task_switch_row(
    index: usize,
    card: &EnvironmentCard,
    grid: &CardRenderContext,
    cx: &mut Context<Execution>,
) -> Div {
    let (locale, scope, theme) = (grid.page.locale, grid.page.scope, grid.page.theme);
    let mut selected = selected_targets(grid.page.settings, scope);
    let target = card.target.preference_value();
    if card.is_active {
        selected.retain(|current| current != target);
    } else {
        selected.push(target.to_owned());
    }
    let label = pick(locale, "Recebe tarefas", "Receives tasks");
    setting_row(theme)
        .child(setting_label("ArrowDownToLine", label, theme))
        .child(
            Switch::new(("env-use", index))
                .checked(card.is_active)
                .disabled(!grid.can_change_target())
                .accessibility_label(format!("{label}: {}", card.name))
                .on_click(cx.listener(move |view, _: &bool, window, cx| {
                    view.save_settings(scope, Change::Field("remoteTargets", Some(json!(selected))), window, cx);
                })),
        )
}

fn needs_runtime_preparation(card: &EnvironmentCard, grid: &CardRenderContext) -> bool {
    let Some(machine_id) = card.target.machine_id() else { return false };
    let machine = find_machine(grid.page.settings, machine_id);
    grid.machines.reports.get(machine_id).is_some_and(|reply| {
        ssh_access::can_prepare_runtime(reply) && machine.is_none_or(|machine| ssh_access::is_current(machine, reply))
    })
}

fn build_prepare_runtime_action(
    index: usize,
    card: &EnvironmentCard,
    grid: &CardRenderContext,
    cx: &mut Context<Execution>,
) -> Option<AnyElement> {
    if !needs_runtime_preparation(card, grid) {
        return None;
    }
    let locale = grid.page.locale;
    let machine_id = card.target.machine_id()?.to_owned();
    let is_preparing = grid.machines.is_preparing_runtime && grid.machines.pending.as_deref() == Some(machine_id.as_str());
    let label = if is_preparing {
        pick(locale, "Preparando…", "Preparing…")
    } else {
        pick(locale, "Preparar conector", "Prepare connector")
    };
    Some(ui::button_with_icon(("env-prepare-runtime", index), "Download", label)
        .tooltip(pick(
            locale,
            "Se o Bun faltar, o CodeBun instala uma cópia verificada em ~/.local/share/codebun/runtime do usuário SSH, sem sudo nem serviço.",
            "If Bun is missing, CodeBun installs a verified copy in the SSH user’s ~/.local/share/codebun/runtime, with no sudo and no service.",
        ))
        .disabled(!grid.can_change_target())
        .on_click(cx.listener(move |view, _, window, cx| view.check_machine(machine_id.clone(), true, window, cx)))
        .into_any_element())
}
