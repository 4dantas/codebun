use crate::screens::extensions::ui::IconButtonLabel;
use super::*;
use crate::design::scope_select::{ScopeChoice, ScopeSelect};
use crate::shell::scope_choices::applies_to_label;

fn has_project(settings: &Value) -> bool {
    settings["projectId"].as_str().is_some_and(|project_id| !project_id.is_empty())
}

fn has_space(settings: &Value) -> bool {
    has_project(settings)
        && settings["projectId"] != Model::INDEPENDENT_WORKSPACE_ID
        && settings["spaceId"].as_str().is_some_and(|space_id| !space_id.is_empty())
}

pub(super) fn available_scope(settings: &Value, chosen: &str) -> &'static str {
    match chosen {
        PROJECT if has_project(settings) => PROJECT,
        SPACE if has_space(settings) => SPACE,
        _ => GLOBAL,
    }
}

pub(super) fn initial_scope(settings: &Value) -> &'static str {
    if has_settings(&settings[PROJECT]) || settings["ignoresSpaceRules"] == true {
        available_scope(settings, PROJECT)
    } else if has_settings(&settings[SPACE]) {
        available_scope(settings, SPACE)
    } else {
        GLOBAL
    }
}

fn has_settings(settings: &Value) -> bool {
    settings.as_object().is_some_and(|fields| !fields.is_empty())
}

impl ExecutionPage<'_> {
    pub(super) fn own(&self) -> &Value {
        &self.settings[self.scope]
    }

    pub(super) fn inherits_from_space(&self, key: &str) -> bool {
        if self.scope != PROJECT || self.settings["ignoresSpaceRules"] == true {
            return false;
        }
        let Some(space) = self.settings[SPACE].get(key) else { return false };
        let global = &self.settings[GLOBAL][key];
        match key {
            "mode" => global != "isolated",
            "isolateDelegates" => global != true,
            "target" | "remoteTargets" => true,
            _ => global != false && !fields::exceeds_limit(space, global),
        }
    }

    pub(super) fn inherited(&self, key: &str) -> Option<&Value> {
        let parent = if self.inherits_from_space(key) { SPACE } else { GLOBAL };
        (self.scope != GLOBAL).then(|| self.settings[parent].get(key)).flatten()
    }

    pub(super) fn scope_toolbar(&self, space_name: &str, cx: &mut Context<Execution>) -> Div {
        let (locale, scope, theme) = (self.locale, self.scope, self.theme);
        let mut choices = vec![ScopeChoice::global(GLOBAL, locale)];
        if has_space(self.settings) {
            choices.push(ScopeChoice::space(SPACE, space_name.to_owned(), locale));
        }
        if has_project(self.settings) {
            choices.push(ScopeChoice::project(PROJECT, self.project.to_owned(), locale));
        }
        let view = cx.weak_entity();
        let select = ScopeSelect::new("execution-scope", applies_to_label(locale), choices, Some(scope))
            .render(theme, move |scope, _, cx| {
                let _ = view.update(cx, |view, cx| {
                    view.chosen_scope = Some(scope.into());
                    view.confirming_project = None;
                    cx.notify();
                });
            });
        let reset = match scope {
            PROJECT => pick(locale, "Restaurar ajustes herdados", "Restore inherited settings"),
            SPACE => pick(locale, "Restaurar ajustes globais", "Restore global settings"),
            _ => pick(locale, "Restaurar padrões", "Restore defaults"),
        };
        div().flex().items_center().gap(px(12.)).child(select).when(has_settings(self.own()), |row| {
            row.child(ui::icon_action(
                "execution-reset",
                IconButtonLabel { name: "RotateCcw", label: reset, is_disabled: self.is_saving, theme },
                cx.listener(move |view, _, window, cx| view.save_settings(scope, Change::Reset, window, cx)),
            ))
        })
    }

    pub(super) fn previous_settings(&self, confirming_project: Option<&str>, cx: &mut Context<Execution>) -> Option<Div> {
        let ignores_space = self.settings["ignoresSpaceRules"] == true && has_space(self.settings);
        if !ignores_space && !has_settings(&self.settings["conversation"]) {
            return None;
        }
        let project_id = self.settings["projectId"].as_str()?.to_owned();
        let is_confirming = confirming_project == Some(project_id.as_str());
        let (locale, theme) = (self.locale, self.theme);
        let (notice, action) = if ignores_space {
            (
                pick(locale, "Este projeto usa apenas os ajustes globais e do projeto.", "This project uses only global and project settings."),
                pick(locale, "Herdar regras do espaço", "Inherit space rules"),
            )
        } else if is_confirming {
            (
                pick(locale, "Isso desativa as regras antigas em todas as conversas deste projeto, inclusive as de isolamento.", "This turns off old rules for all conversations in this project, including isolation rules."),
                pick(locale, "Desativar regras antigas", "Turn off old rules"),
            )
        } else {
            (
                pick(locale, "Regras anteriores de conversa ainda se aplicam.", "Earlier conversation rules still apply."),
                pick(locale, "Desativar regras de conversa", "Turn off conversation rules"),
            )
        };
        let button = ui::button("execution-migration", action)
            .disabled(self.is_saving || !has_project(self.settings))
            .on_click(cx.listener(move |view, _, window, cx| {
                if is_confirming || ignores_space {
                    view.confirming_project = None;
                    view.save_settings(PROJECT, Change::UseSpacePolicy, window, cx);
                } else {
                    view.confirming_project = Some(project_id.clone());
                    cx.notify();
                }
            }));
        Some(
            div()
                .flex()
                .items_center()
                .flex_wrap()
                .gap(px(8.))
                .child(kit::icon("TriangleAlert", theme.icon.md, theme.warning))
                .child(div().flex_1().min_w(px(180.)).text_size(theme.text_sm.size).child(notice))
                .when(is_confirming, |row| {
                    row.child(ui::button("execution-cancel", pick(locale, "Cancelar", "Cancel")).on_click(cx.listener(|view, _, _, cx| {
                        view.confirming_project = None;
                        cx.notify();
                    })))
                })
                .child(button),
        )
    }
}
