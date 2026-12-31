use crate::screens::settings::ui::SegmentSelection;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;

use super::cards::{CardRenderContext, EnvironmentCard, find_list_scope, find_machine, read_string_list};
use super::groups::{setting_label, setting_row};
use super::{Change, Execution, ssh_access, ui};

const ON_REQUEST_FIELD: &str = "onDemandTargets";
const AUTOMATIC_KEY: &str = "automatic";
const ON_REQUEST_KEY: &str = "onRequest";

pub(super) fn is_on_request(settings: &Value, machine_id: &Value) -> bool {
    let effective = &settings["effective"];
    effective["mode"] != "isolated"
        && effective[ON_REQUEST_FIELD].as_array().is_some_and(|targets| targets.contains(machine_id))
}

fn read_on_request_targets(settings: &Value, scope: &str) -> Vec<String> {
    read_string_list(&settings[find_list_scope(settings, scope, ON_REQUEST_FIELD)][ON_REQUEST_FIELD])
}

fn list_on_request_targets(settings: &Value, scope: &str, machine_id: &str, waits_for_request: bool) -> Vec<String> {
    let mut targets = read_on_request_targets(settings, scope);
    let saved_here = read_string_list(&settings[scope][ON_REQUEST_FIELD]);
    targets.retain(|target| target != machine_id
        && (saved_here.contains(target) || find_machine(settings, target).is_some()));
    if waits_for_request {
        targets.push(machine_id.to_owned());
    }
    targets
}

fn offers_choice(card: &EnvironmentCard, grid: &CardRenderContext) -> bool {
    card.is_active && grid.page.selected_mode() != "isolated"
}

fn waits_for_request(card: &EnvironmentCard, grid: &CardRenderContext) -> bool {
    let chosen = read_on_request_targets(grid.page.settings, grid.page.scope);
    card.target.machine_id().is_some_and(|machine_id| chosen.iter().any(|target| target == machine_id))
}

pub(super) fn build_assignment_row(
    index: usize,
    card: &EnvironmentCard,
    grid: &CardRenderContext,
    cx: &mut Context<Execution>,
) -> Option<Div> {
    let machine_id = card.target.machine_id().filter(|_| offers_choice(card, grid))?;
    let (page, can_change) = (grid.page, grid.can_change_target());
    let (locale, theme, scope) = (page.locale, page.theme, page.scope);
    let selected_key = if waits_for_request(card, grid) { ON_REQUEST_KEY } else { AUTOMATIC_KEY };
    let options = vec![
        (AUTOMATIC_KEY.into(), pick(locale, "Automático", "Automatic").into()),
        (ON_REQUEST_KEY.into(), pick(locale, "Sob demanda", "On request").into()),
    ];
    let automatic_targets = list_on_request_targets(page.settings, scope, machine_id, false);
    let on_request_targets = list_on_request_targets(page.settings, scope, machine_id, true);
    let save_choice = ui::pick_handler(move |view: &mut Execution, picked_key, window, cx| {
        if !can_change || picked_key.as_ref() == selected_key {
            return;
        }
        let targets = if picked_key.as_ref() == ON_REQUEST_KEY { &on_request_targets } else { &automatic_targets };
        view.save_settings(scope, Change::Field(ON_REQUEST_FIELD, Some(json!(targets))), window, cx);
    });
    let purpose = pick(
        locale,
        "Automático: o agente principal envia subagentes para esta máquina. Sob demanda: ela só recebe o que você pedir, citando a máquina com @ ou pedindo um trabalho nela.",
        "Automatic: the principal agent sends subagents to this machine. On request: it only gets what you ask for, by mentioning the machine with @ or asking for work on it.",
    );
    let label = setting_label("Send", pick(locale, "Envio", "Placement"), theme).child(ui::info_hint(
        ("env-assignment-hint", index),
        purpose,
        theme,
    ));
    let choice = div().id(("env-assignment", index)).child(ui::segmented(
        SegmentSelection { id: "env-assignment-choice", options, selected_key },
        save_choice,
        cx,
    ));
    Some(setting_row(theme).child(label).child(choice))
}

pub(super) fn build_automatic_fact(card: &EnvironmentCard, machine: &Value, grid: &CardRenderContext) -> Option<Div> {
    let (settings, locale, theme) = (grid.page.settings, grid.page.locale, grid.page.theme);
    let lacks_isolated_agents = ssh_access::is_isolation_optional(settings, machine);
    if !offers_choice(card, grid) || waits_for_request(card, grid) || !lacks_isolated_agents {
        return None;
    }
    Some(ssh_access::build_fact(
        pick(locale, "Envio automático:", "Automatic placement:"),
        pick(locale, "Requer agentes isolados (aba Isolamento)", "Needs isolated agents (Isolation tab)"),
        theme.muted,
        theme,
    ))
}

#[cfg(test)]
mod tests {
    use super::{is_on_request, list_on_request_targets};
    use serde_json::json;

    #[test]
    fn the_choice_keeps_the_inherited_list_without_machines_the_host_would_refuse() {
        let machines = json!([{"id": "one"}, {"id": "two"}]);
        let settings = json!({
            "global": {"onDemandTargets": ["one", "archived"]},
            "space": {},
            "project": {},
            "machines": machines,
        });
        assert_eq!(list_on_request_targets(&settings, "project", "two", true), ["one", "two"]);
        assert_eq!(list_on_request_targets(&settings, "project", "one", false), Vec::<String>::new());
        assert_eq!(list_on_request_targets(&settings, "global", "one", true), ["archived", "one"]);
        let overridden = json!({"global": {"onDemandTargets": ["one"]}, "project": {"onDemandTargets": []}, "machines": machines});
        assert_eq!(list_on_request_targets(&overridden, "project", "two", true), ["two"]);
        assert_eq!(list_on_request_targets(&overridden, "global", "two", true), ["one", "two"]);
    }

    #[test]
    fn dedicated_mode_ignores_the_choice() {
        let mut settings = json!({"effective": {"mode": "auto", "onDemandTargets": ["one"]}});
        assert!(is_on_request(&settings, &json!("one")));
        assert!(!is_on_request(&settings, &json!("two")));
        settings["effective"]["mode"] = json!("isolated");
        assert!(!is_on_request(&settings, &json!("one")));
    }
}
