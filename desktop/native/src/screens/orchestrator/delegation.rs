use crate::design::WindowScope;
use crate::design::kit::SegmentOptions;
use gpui_kit::component::switch::Switch;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;

use super::parts::{self, col, row, text_sm};
use super::{Configuration, about, compare, panel};

const SETTING_LABEL_MIN_WIDTH: f32 = 200.;

impl Configuration {
    fn toggle(&self, id: &'static str, command: &'static str, checked: bool) -> Switch {
        let model = self.model.clone();
        Switch::new(id)
            .checked(checked)
            .on_click(move |next, window, cx| parts::fire(&model, command, json!({ "enabled": next }), WindowScope { window, cx }))
    }

    pub(super) fn delegation_settings(&self, locale: &str, theme: &Theme, cx: &App) -> Div {
        let snapshot = &self.model.read(cx).store.snapshot;
        let auto_delegation = snapshot["delegation"] == "auto";
        let auto_node = self.auto_delegation_node(auto_delegation, locale, theme);
        let setting_rows = panel(theme)
            .child(
                kit::panel_header(pick(locale, "Delegação", "Delegation"), None, theme)
                    .child(compare::compare_button(&self.model, locale)),
            )
            .child(
                col()
                    .gap(px(8.))
                    .p(px(12.))
                    .child(text_sm(theme).text_color(theme.subtle).child(pick(
                        locale,
                        "Agente preferido para subtarefas",
                        "Preferred agent for subtasks",
                    )))
                    .child(auto_node),
            );
        self.append_delegation_options(setting_rows, snapshot, locale, theme)
    }

    fn append_delegation_options(&self, setting_rows: Div, snapshot: &Value, locale: &str, theme: &Theme) -> Div {
        let flag = |key: &str| snapshot[key].as_bool().unwrap_or(false);
        let auto = flag("autoDelegate");
        let learning = self.learning_modes(snapshot, locale, theme);
        setting_rows
            .child(delegation_setting(
                pick(locale, "Delegação automática", "Automatic delegation"),
                match auto {
                    true => pick(
                        locale,
                        "O principal pode delegar por conta própria, inclusive no modo Goal.",
                        "The principal can delegate on its own, including in Goal mode.",
                    ),
                    false => pick(locale, "O principal só delega quando você pede.", "The principal only delegates when you ask."),
                },
                self.toggle("auto-delegate", "setAutoDelegate", auto).into_any_element(),
                theme,
            ))
            .child(delegation_setting(
                pick(locale, "Revisar o que os delegados entregam", "Review what delegates deliver"),
                pick(
                    locale,
                    "Outro agente revisa as alterações de cada tarefa delegada, sem editar nada.",
                    "Another agent reviews each delegated task's changes, without editing anything.",
                ),
                self.toggle("review-deliveries", "setReviewDeliveries", flag("reviewDeliveries")).into_any_element(),
                theme,
            ))
            .child(delegation_setting(
                pick(locale, "Aprender com resultados", "Learn from outcomes"),
                pick(
                    locale,
                    "Escolhe o modelo pelo que foi aplicado, pelos testes e pelo custo das entregas anteriores. Em 'Só observar', registra o que escolheria sem mudar nada.",
                    "Picks the model by what was applied, the tests and the cost of past deliveries. 'Observe only' records what it would pick without changing anything.",
                ),
                learning.into_any_element(),
                theme,
            ))
            .child(delegation_setting(
                pick(locale, "Subir de modelo quando falhar", "Escalate on failure"),
                pick(
                    locale,
                    "Se um modelo barato falha numa verificação simples, a tarefa é refeita uma vez no nível acima.",
                    "If a cheap model fails a simple check, the task is redone once on the next tier.",
                ),
                self.toggle("auto-escalate", "setAutoEscalate", flag("autoEscalate")).into_any_element(),
                theme,
            ))
    }

    fn learning_modes(&self, snapshot: &Value, locale: &str, theme: &Theme) -> impl IntoElement + use<> {
        let model = self.model.clone();
        let value = ["off", "shadow", "on"].into_iter().find(|mode| snapshot["routingLearning"] == *mode);
        parts::segmented(
            SegmentOptions {
                id: "learning",
                options: &[
                    ("off", pick(locale, "Desligado", "Off")),
                    ("shadow", pick(locale, "Só observar", "Observe only")),
                    ("on", pick(locale, "Ligado", "On")),
                ],
                selected: value,
            },
            theme,
            move |next, window, cx| {
                parts::fire(&model, "setRoutingLearning", json!({ "learningMode": next }), WindowScope { window, cx })
            },
        )
    }

    fn auto_delegation_node(&self, auto_delegation: bool, locale: &str, theme: &Theme) -> Stateful<Div> {
        let model = self.model.clone();
        let hover = theme.line_strong;
        row()
            .id("delegation-auto")
            .p(px(12.))
            .rounded(theme.radius)
            .border_1()
            .bg(theme.raised)
            .map(|this| match auto_delegation {
                true => this.border_color(theme.accent),
                false => this.cursor_pointer().border_color(theme.line).hover(move |style| style.border_color(hover)).on_click(
                    move |_, window, cx| parts::fire(&model, "setDelegation", json!({ "delegation": "auto" }), WindowScope { window, cx }),
                ),
            })
            .child(kit::icon("Waypoints", theme.icon.md, theme.accent))
            .child(div().font_weight(FontWeight::MEDIUM).child("Auto"))
            .tooltip(crate::design::key_badge::tooltip(pick(
                locale,
                "Cada subtarefa vai para o modelo cujo perfil combina com ela, em qualquer agente.",
                "Each subtask goes to the model whose profile fits it, on any agent.",
            )))
    }
}

fn delegation_setting(title: &'static str, text: &'static str, control: AnyElement, theme: &Theme) -> Div {
    row()
        .min_h(theme.control.lg)
        .gap(px(24.))
        .px(px(12.))
        .py(px(8.))
        .border_t_1()
        .border_color(theme.line_subtle)
        .flex_wrap()
        .gap_y(px(8.))
        .child(about(title, text, theme).min_w(px(SETTING_LABEL_MIN_WIDTH)))
        .child(div().ml_auto().flex_shrink_0().child(control))
}
