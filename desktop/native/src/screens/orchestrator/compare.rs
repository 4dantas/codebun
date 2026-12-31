use crate::design::ViewStyle;
use crate::design::art::EmptyState;
use crate::screens::orchestrator::parts::{ButtonSpec, HintIcon, HostRequest};
use gpui_kit::component::WindowExt as _;
use gpui_kit::component::button::Button;
use gpui_kit::component::input::{Textarea, TextareaState};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};
use std::collections::HashMap;

use super::model::{self, Participant, Plugin};
use super::parts::{self, Variant, col, mono_xs, row, text_sm, text_xs};
use crate::design::art::{self, Art};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::Model;
use crate::design::theme::Theme;

struct Choice {
    key: usize,
    engine: String,
    model: String,
}

struct CompareForm {
    model: Entity<Model>,
    prompt: Entity<TextareaState>,
    connected: Vec<String>,
    choices: Vec<Choice>,
    next_key: usize,
    catalogues: HashMap<String, Vec<(String, String)>>,
    submitting: bool,
    error: String,
}

fn connected(snapshot: &Value) -> Vec<String> {
    let available: Vec<String> = model::read_snapshot_value(snapshot, "/availability/agents");
    if !available.is_empty() {
        return available;
    }
    let plugins: Vec<Plugin> = model::read_snapshot_list(snapshot, "/plugins");
    plugins.into_iter().filter(|plugin| plugin.connected).map(|plugin| plugin.id).collect()
}

impl CompareForm {
    fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let connected = connected(&model.read(cx).store.snapshot);
        let locale = model.read(cx).store.locale().to_owned();
        let prompt = cx.new(|cx| {
            TextareaState::new(window, cx).auto_grow(3, 8).placeholder(pick(
                &locale,
                "Cada modelo usará seu próprio worktree.",
                "Each model will use its own worktree.",
            ))
        });
        cx.observe(&prompt, |_, _, cx| cx.notify()).detach();
        let first_registered_agent = || model.read(cx).store.agents.ids().first().map(ToString::to_string);
        let first = connected.first().cloned().or_else(first_registered_agent).unwrap_or_default();
        let second = connected.get(1).cloned().unwrap_or_else(|| first.clone());
        let choices = vec![
            Choice { key: 0, engine: first, model: String::new() },
            Choice { key: 1, engine: second, model: String::new() },
        ];
        for engine in connected.clone() {
            let cached = model.read(cx).call("callModels", json!({ "engine": engine }), cx);
            let source = model.clone();
            cx.spawn(async move |this, cx| {
                let Ok(list) = cached.await else { return };
                let latest = this.update(cx, |this, cx| {
                    this.receive(&engine, &list, cx);
                    source.read(cx).call("callModels", json!({ "engine": engine, "refresh": true }), cx)
                });
                let Ok(latest) = latest else { return };
                if let Ok(list) = latest.await {
                    let _ = this.update(cx, |this, cx| this.receive(&engine, &list, cx));
                }
            })
            .detach();
        }
        prompt.update(cx, |prompt, cx| prompt.focus(window, cx));
        Self {
            model,
            prompt,
            connected,
            choices,
            next_key: 2,
            catalogues: HashMap::new(),
            submitting: false,
            error: String::new(),
        }
    }

    fn receive(&mut self, engine: &str, list: &Value, cx: &mut Context<Self>) {
        self.catalogues.insert(engine.to_owned(), catalogue(list));
        cx.notify();
    }

    fn can_submit(&self, cx: &App) -> bool {
        !self.connected.is_empty() && !self.prompt.read(cx).value().trim().is_empty() && !self.submitting
    }

    fn choice_rows(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let rows = col().gap(px(8.));
        if self.connected.is_empty() {
            return rows.child(
                art::empty_state(
                    EmptyState {
                        art: Art::ConnectAgents,
                        title: pick(
                            locale,
                            "Conecte pelo menos um agente para comparar modelos.",
                            "Connect at least one agent to compare models.",
                        ),
                        text: None,
                        is_compact: true,
                    },
                    theme,
                )
                .h_auto(),
            );
        }
        let count = self.choices.len();
        let rows =
            rows.children(self.choices.iter().map(|choice| self.choice_row(choice, count > 2, ViewStyle { locale, theme }, cx)));
        rows.when(count < 4, |rows| rows.child(self.add_choice_button(locale, cx)))
    }

    fn choice_row(
        &self,
        choice: &Choice,
        removable: bool,
        ViewStyle { locale, theme }: ViewStyle<'_, '_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let key = choice.key;
        row()
            .child(self.engine_picker(choice, theme, cx))
            .child(self.model_picker(choice, locale, cx))
            .when(removable, |this| {
                this.child(kit::icon_button(("compare-remove", key), "Minus", pick(locale, "Remover modelo", "Remove model"), theme).on_click(
                    cx.listener(move |this, _, _, cx| {
                        this.choices.retain(|choice| choice.key != key);
                        cx.notify();
                    }),
                ))
            })
    }

    fn edit_choice(&mut self, key: usize, edit: impl FnOnce(&mut Choice), cx: &mut Context<Self>) {
        if let Some(choice) = self.choices.iter_mut().find(|choice| choice.key == key) {
            edit(choice);
        }
        cx.notify();
    }

    fn engine_picker(&self, choice: &Choice, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let key = choice.key;
        let engines = self.connected.clone();
        let view = cx.entity();
        let current_engine = choice.engine.clone();
        Button::new(("compare-engine", key))
            .outline()
            .dropdown_caret(true)
            .label(theme.agents.label(&choice.engine))
            .w(px(160.))
            .dropdown_menu(move |mut menu, _, cx| {
                for engine in &engines {
                    let (view, engine) = (view.clone(), engine.clone());
                    menu = menu.item(
                        PopupMenuItem::new(Theme::global(cx).agents.label(&engine))
                            .checked(engine == current_engine)
                            .on_click(move |_, _, cx| {
                                view.update(cx, |this, cx| {
                                    let pick_engine = |choice: &mut Choice| {
                                        choice.engine = engine.clone();
                                        choice.model.clear();
                                    };
                                    this.edit_choice(key, pick_engine, cx)
                                })
                            }),
                    );
                }
                menu
            })
    }

    fn model_picker(&self, choice: &Choice, locale: &str, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let key = choice.key;
        let models = self.catalogues.get(&choice.engine).cloned().unwrap_or_default();
        let default = pick(locale, "Padrão do agente", "Agent default");
        let shown = models
            .iter()
            .find(|(id, _)| *id == choice.model)
            .map_or_else(|| default.to_owned(), |(_, name)| name.clone());
        let view = cx.entity();
        let current_model = choice.model.clone();
        Button::new(("compare-model", key))
            .outline()
            .dropdown_caret(true)
            .label(shown)
            .flex_1()
            .min_w_0()
            .dropdown_menu(move |menu, _, _| {
                let options = std::iter::once((String::new(), default.to_owned())).chain(models.clone());
                let mut menu = menu.scrollable(true).max_h(px(320.));
                for (id, name) in options {
                    let view = view.clone();
                    menu = menu.item(PopupMenuItem::new(name).checked(id == current_model).on_click(move |_, _, cx| {
                        view.update(cx, |this, cx| this.edit_choice(key, |choice| choice.model = id.clone(), cx))
                    }));
                }
                menu
            })
    }

    fn add_choice_button(&self, locale: &str, cx: &mut Context<Self>) -> Div {
        div().flex().child(parts::button(
            ButtonSpec {
                id: "compare-add",
                glyph: Some("Plus"),
                label: pick(locale, "Adicionar modelo", "Add model"),
                variant: Variant::Ghost,
                enabled: true,
            },
            cx.listener(|this, _, _, cx| {
                let engine = this.connected[this.choices.len() % this.connected.len()].clone();
                this.choices.push(Choice { key: this.next_key, engine, model: String::new() });
                this.next_key += 1;
                cx.notify();
            }),
        ))
    }

    fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.can_submit(cx) {
            return;
        }
        self.submitting = true;
        self.error.clear();
        let choices: Vec<Value> = self
            .choices
            .iter()
            .map(|choice| match choice.model.is_empty() {
                true => json!({ "engine": choice.engine }),
                false => json!({ "engine": choice.engine, "model": choice.model }),
            })
            .collect();
        let input = json!({ "prompt": self.prompt.read(cx).value().trim(), "choices": choices });
        let model = self.model.clone();
        parts::run(HostRequest { model: &model.clone(), name: "taskCompare", input }, window, cx, move |this, answer, window, cx| {
            this.submitting = false;
            match answer {
                Ok(_) => {
                    model.update(cx, |model, cx| {
                        model.set_ui(cx, |ui| {
                            ui.inspector = true;
                            ui.task_id = None;
                        })
                    });
                    window.close_dialog(cx);
                }
                Err(error) => this.error = error,
            }
            cx.notify();
        });
        cx.notify();
    }
}

pub fn catalogue(list: &Value) -> Vec<(String, String)> {
    list.as_array()
        .into_iter()
        .flatten()
        .filter_map(|model| {
            let id = model["id"].as_str()?;
            Some((id.to_owned(), model["name"].as_str().unwrap_or(id).to_owned()))
        })
        .collect()
}

impl Render for CompareForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale().to_owned();
        let rows = self.choice_rows(&locale, &theme, cx);
        let label = |portuguese, english| div().font_weight(FontWeight::MEDIUM).child(pick(&locale, portuguese, english));
        let can_submit = self.can_submit(cx);
        col()
            .text_size(theme.text_base.size).line_height(theme.text_base.line)
            .gap(px(12.))
            .child(col().gap(px(6.)).child(label("Tarefa", "Task")).child(Textarea::new(&self.prompt)))
            .child(col().gap(px(8.)).child(label("Modelos (2 a 4)", "Models (2 to 4)")).child(rows))
            .when(!self.error.is_empty(), |this| {
                this.child(text_sm(&theme).text_color(theme.error).child(self.error.clone()))
            })
            .child(
                row()
                    .justify_end()
                    .child(parts::button(
                        ButtonSpec {
                            id: "compare-cancel",
                            glyph: None,
                            label: pick(&locale, "Cancelar", "Cancel"),
                            variant: Variant::Secondary,
                            enabled: true,
                        },
                        |_, window, cx| window.close_dialog(cx),
                    ))
                    .child(parts::button(
                        ButtonSpec {
                            id: "compare-start",
                            glyph: None,
                            label: if self.submitting { "…" } else { pick(&locale, "Comparar", "Compare") },
                            variant: Variant::Primary,
                            enabled: can_submit,
                        },
                        cx.listener(|this, _, window, cx| this.submit(window, cx)),
                    )),
            )
    }
}

fn compare_title(locale: &str) -> &'static str {
    pick(locale, "Comparar modelos", "Compare models")
}

fn open_compare(model: Entity<Model>, title: &'static str) -> impl Fn(&ClickEvent, &mut Window, &mut App) {
    move |_, window, cx| {
        let form = cx.new(|cx| CompareForm::new(model.clone(), window, cx));
        window.open_dialog(cx, move |dialog, _, _| dialog.title(title).w(px(520.)).child(form.clone()));
    }
}

pub fn compare_button(model: &Entity<Model>, locale: &str) -> Button {
    let title = compare_title(locale);
    parts::button(
        ButtonSpec { id: "compare", glyph: Some("GitCompareArrows"), label: title, variant: Variant::Secondary, enabled: true },
        open_compare(model.clone(), title),
    )
}

pub fn compact_compare_button(model: &Entity<Model>, locale: &str) -> Button {
    let title = compare_title(locale);
    compare_button(model, locale).label(pick(locale, "Comparar", "Compare")).accessibility_label(title).tooltip(title)
}

pub fn compare_icon(model: &Entity<Model>, locale: &str, theme: &Theme) -> Stateful<Div> {
    let title = compare_title(locale);
    kit::icon_button("compare-icon", "GitCompareArrows", title, theme).on_click(open_compare(model.clone(), title))
}

fn participant_element_id(task: &model::Task, name: &'static str) -> SharedString {
    SharedString::from(format!("{name}-{}", task.id))
}

fn participant_title(participant: &Participant, locale: &str, theme: &Theme) -> Div {
    let task = &participant.task;
    let id = |name| participant_element_id(task, name);
    row()
        .flex_wrap()
        .gap(px(6.))
        .child(crate::design::art::engine_mark(&task.engine, f32::from(theme.icon.sm), theme))
        .child(div().font_weight(FontWeight::MEDIUM).child(theme.agents.label(&task.engine)))
        .children(model::model_label(task.model.as_deref(), task.effort.as_deref()).map(|label| {
            mono_xs(theme).text_color(theme.muted).child(label)
        }))
        .child(mono_xs(theme).text_color(theme.subtle).child(format!(
            "· {}",
            model::agent_name(&task.id, task.name.as_deref())
        )))
        .child(div().flex_1())
        .child(parts::state_icon(id("state"), &task.state, locale, theme))
        .children(match participant.status.as_str() {
            "applied" => Some(parts::hint_icon(HintIcon {
                id: id("outcome"),
                glyph: "Star",
                size: theme.icon.sm,
                color: theme.success,
                label: pick(locale, "Escolhido", "Chosen"),
            })),
            "discarded" => Some(parts::hint_icon(HintIcon {
                id: id("outcome"),
                glyph: "Trash2",
                size: theme.icon.sm,
                color: theme.subtle,
                label: pick(locale, "Descartado", "Discarded"),
            })),
            "conflict" => Some(parts::hint_icon(HintIcon {
                id: id("outcome"),
                glyph: "TriangleAlert",
                size: theme.icon.sm,
                color: theme.error,
                label: pick(locale, "conflito", "conflict"),
            })),
            _ => None,
        })
}

fn participant_stats(participant: &Participant, now: i64, locale: &str, theme: &Theme) -> Div {
    let task = &participant.task;
    let id = |name| participant_element_id(task, name);
    let since = (model::is_live(task) && task.state != "queued")
        .then(|| model::millis(task.started_at.as_deref().unwrap_or(&task.created_at)))
        .flatten();
    let time = match since {
        Some(since) => Some(model::duration(now - since)),
        None => participant.duration_ms.map(model::duration),
    };
    row()
        .flex_wrap()
        .text_color(theme.muted)
        .children(time.map(|time| mono_xs(theme).child(time)))
        .when(participant.tokens > 0, |this| {
            this.child(mono_xs(theme).child(format!("{} tok", model::compact_through_millions(participant.tokens, locale))))
        })
        .children(participant.cost_usd.map(|cost| mono_xs(theme).child(model::usd_without_grouping(cost, locale))))
        .child(mono_xs(theme).text_color(theme.disabled).child("·"))
        .map(|this| match participant.files + participant.added + participant.removed {
            0 => this.child(
                mono_xs(theme).text_color(theme.subtle).child(pick(locale, "sem alterações", "no changes")),
            ),
            _ => this
                .child(
                    parts::hinted(id("files"), pick(locale, "Arquivos alterados", "Changed files"))
                        .child(kit::icon("File", theme.icon.xs, theme.subtle))
                        .child(mono_xs(theme).child(participant.files.to_string())),
                )
                .child(mono_xs(theme).text_color(theme.success).child(format!("+{}", participant.added)))
                .child(mono_xs(theme).text_color(theme.error).child(format!("-{}", participant.removed))),
        })
}

fn participant_tests(participant: &Participant, locale: &str, theme: &Theme) -> Div {
    let id = |name| participant_element_id(&participant.task, name);
    row()
        .items_start()
        .gap(px(6.))
        .child(parts::hint_icon(HintIcon {
            id: id("tests"),
            glyph: "ListChecks",
            size: theme.icon.xs,
            color: theme.subtle,
            label: pick(locale, "Testes", "Tests"),
        }))
        .child(text_xs(theme).flex_1().min_w_0().text_color(theme.muted).line_clamp(2).child(
            participant.test_report.clone().unwrap_or_else(|| pick(locale, "sem relato de testes", "no test report").into()),
        ))
}

struct ComparisonStatus<'a> {
    choosing: bool,
    now: i64,
    locale: &'a str,
    theme: &'a Theme,
}

fn participant_card(
    participant: &Participant,
    ComparisonStatus { choosing, now, locale, theme }: ComparisonStatus<'_>,
    choose: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    diff: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Div {
    let task = &participant.task;
    let id = |name| participant_element_id(task, name);
    let (line, bg) = match participant.status.as_str() {
        "applied" => (theme.chrome_line, theme.chrome),
        "discarded" => (theme.line_subtle, theme.surface),
        "conflict" => (theme.error.opacity(0.4), theme.raised),
        _ => (theme.line_subtle, theme.raised),
    };

    col()
        .gap(px(8.))
        .p(px(12.))
        .rounded(theme.radius_xl)
        .border_1()
        .border_color(line)
        .bg(bg)
        .when(participant.status == "discarded", |this| this.opacity(0.7))
        .child(participant_title(participant, locale, theme))
        .child(participant_stats(participant, now, locale, theme))
        .child(participant_tests(participant, locale, theme))
        .children(task.change_set.as_ref().and_then(|set| set.error.clone()).map(|error| {
            text_xs(theme).text_color(theme.error).child(error)
        }))
        .child(
            row()
                .flex_wrap()
                .gap(px(6.))
                .child(kit::icon_button(id("diff"), "FileDiff", pick(locale, "Ver diff", "View diff"), theme).on_click(diff))
                .when(participant.can_choose, |this| {
                    this.child(parts::button(
                        ButtonSpec {
                            id: id("choose"),
                            glyph: Some("Check"),
                            label: pick(locale, "Escolher este", "Choose this"),
                            variant: Variant::Primary,
                            enabled: !choosing,
                        },
                        choose,
                    ))
                }),
        )
}

pub(crate) struct ComparisonState<'a> {
    pub(crate) snapshot: &'a Value,
    pub(crate) choosing: Option<&'a str>,
    pub(crate) now: i64,
    pub(crate) theme: &'a Theme,
}

pub fn comparison_board<V: 'static>(
    ComparisonState { snapshot, choosing, now, theme }: ComparisonState<'_>,
    cx: &mut Context<V>,
    choose: fn(&mut V, String, &mut Window, &mut Context<V>),
    open_diff: fn(&mut V, String, &mut Window, &mut Context<V>),
) -> Option<Div> {
    let tasks: Vec<model::Task> = model::read_snapshot_list(snapshot, "/tasks");
    let groups = model::group_comparisons(&tasks, snapshot);
    if groups.is_empty() {
        return None;
    }
    let locale = crate::design::i18n::detect_locale(snapshot["locale"].as_str().unwrap_or_default());
    let mut board = col().gap(px(12.));
    for group in &groups {
        let mut cards = col().gap(px(6.)).child(
            div().px(px(4.)).font_weight(FontWeight::MEDIUM).line_clamp(2).child(group.prompt.clone()),
        );
        for participant in &group.participants {
            let (chosen, diffed) = (participant.task.id.clone(), participant.task.id.clone());
            cards = cards.child(participant_card(
                participant,
                ComparisonStatus { choosing: choosing == Some(participant.task.id.as_str()), now, locale, theme },
                cx.listener(move |this, _, window, cx| choose(this, chosen.clone(), window, cx)),
                cx.listener(move |this, _, window, cx| open_diff(this, diffed.clone(), window, cx)),
            ));
        }
        board = board.child(cards);
    }
    Some(
        col()
            .flex_shrink_0()
            .border_b_1()
            .border_color(theme.line_subtle)
            .px(px(8.))
            .pt(px(4.))
            .pb(px(8.))
            .child(parts::section_header(
                pick(locale, "Comparação de modelos", "Model comparison"),
                Some(groups.len()),
                theme,
            ))
            .child(board),
    )
}
