mod clock;

pub(crate) mod avatar;
mod autopilot;
mod board;
mod detail;
mod deliveries;
mod findings;
mod selection;

use crate::design::{ViewStyle, WindowScope};
use crate::design::art::EmptyState;
use crate::screens::orchestrator::compare::ComparisonState;
use crate::screens::orchestrator::parts::{ButtonSpec, DisclosureLabel, HintIcon, HostRequest, TintedIcon};
use std::collections::HashMap;
use std::time::Duration;

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use self::avatar::AvatarPalette;
use self::detail::{SelectedTask, Tab, TaskDetail};
use super::orchestrator::model::{self, Mark};
use super::orchestrator::parts::{self, col, mono_xs, row, text_sm};
use super::orchestrator::compare;
use crate::design::art::{self, Art};
use crate::conversation::chat::markdown::MarkdownView;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::design::theme::Theme;

pub fn view(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| Inspector::new(model, window, cx)).into()
}

pub(crate) struct Inspector {
    model: Entity<Model>,
    detail: Option<(String, Entity<TaskDetail>)>,
    autopilot: Entity<crate::screens::autopilot::AutopilotView>,
    is_monitoring: bool,
    previews: HashMap<String, Entity<detail::live::LiveView>>,
    palette: AvatarPalette,
    initial_tab: Option<Tab>,
    plan_open: bool,
    prose_plan: Option<(String, Entity<MarkdownView>)>,
    finished_open: bool,
    pending_filter: Option<deliveries::OtherSessions>,
    choosing: Option<String>,
    conversation: Option<String>,
    focus: FocusHandle,
    scroll: ScrollHandle,
    clock_tick: Option<Task<()>>,
    _events: Subscription,
}

fn is_inspector_visible(model: &Entity<Model>, cx: &App) -> bool {
    let ui = &model.read(cx).store.ui;
    ui.inspector && ui.view == "agent"
}

fn agent_count_label(native_count: usize, locale: &str, theme: &Theme) -> Div {
    row()
        .flex_shrink_0()
        .gap(px(4.))
        .child(parts::hint_icon(HintIcon {
            id: "agents-label",
            glyph: "Bot",
            size: theme.icon.sm,
            color: theme.muted,
            label: pick(locale, "Agentes simultâneos", "Simultaneous agents"),
        }))
        .when(native_count > 0, |label| {
            label.child(
                parts::hinted("native-count", pick(locale, "Subagentes nativos", "Native subagents"))
                    .child(mono_xs(theme).text_color(theme.subtle).child(format!("+{native_count}"))),
            )
        })
}

impl Inspector {
    fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let _events = cx.subscribe_in(&model, window, |this: &mut Self, model, event: &ModelEvent, window, cx| {
            let ModelEvent::Changed(changed) = event else { return };
            if (changed.snapshot || changed.ui) && is_inspector_visible(model, cx) {
                this.sync_with_store(window, cx);
                cx.notify();
            }
        });
        let mut this = Self {
            autopilot: cx.new(|cx| crate::screens::autopilot::AutopilotView::new(model.clone(), window, cx)),
            model,
            detail: None,
            is_monitoring: false,
            previews: HashMap::new(),
            palette: AvatarPalette::default(),
            initial_tab: None,
            plan_open: true,
            prose_plan: None,
            finished_open: true,
            pending_filter: None,
            choosing: None,
            conversation: None,
            focus: cx.focus_handle(),
            scroll: ScrollHandle::new(),
            clock_tick: None,
            _events,
        };
        this.sync_with_store(window, cx);
        this
    }

    fn sync_with_store(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let conversation = store.conversation_id().map(str::to_owned);
        let tasks: Vec<model::Task> = model::read_snapshot_list(&store.snapshot, "/tasks");
        let natives = model::read_snapshot_list(&store.snapshot, "/nativeAgents");
        let plan = store.snapshot["plan"].as_str().unwrap_or_default().trim().to_owned();
        if conversation != self.conversation {
            self.previews.clear();
            self.is_monitoring = false;
            self.detail = None;
            self.palette = AvatarPalette::default();
            self.conversation = conversation;
            self.pending_filter = None;
            self.choosing = None;
        }
        let selected_task = store.ui.task_id.clone();
        let mut screens: Vec<_> = tasks.iter().filter(|task| task.live_browser).map(|task| task.id.clone()).collect();
        if store.snapshot["principal"]["liveDesktop"] == true
            && let Some(principal) = store.snapshot["principal"]["id"].as_str()
        {
            screens.push(principal.to_owned());
        }
        self.sync_previews(screens, selected_task.is_some() || store.ui.autopilot.is_some(), cx);
        self.palette.assign_agents(&tasks, &natives);
        let wanted = selection::selected_member(selected_task.as_deref(), &tasks, &natives).map(|member| {
            let selection = selection::select_detail(member, self.conversation.as_deref().unwrap_or_default(), &self.palette);
            (selection::selection_key(member), selection)
        });
        self.sync_prose_plan(plan, cx);
        self.sync_detail(wanted, window, cx);
    }

    fn sync_previews(&mut self, screens: Vec<String>, inspecting: bool, cx: &mut Context<Self>) {
        if screens.is_empty() {
            self.is_monitoring = false;
        }
        if !self.is_monitoring || inspecting {
            self.previews.clear();
            return;
        }
        self.previews.retain(|task_id, _| screens.contains(task_id));
        for screen in screens {
            self.previews.entry(screen.clone()).or_insert_with(|| {
                cx.new(|cx| detail::live::LiveView::preview(self.model.clone(), screen, cx))
            });
        }
    }

    fn monitor_toggle(&self, locale: &str, cx: &mut Context<Self>) -> impl IntoElement {
        let (glyph, label) = if self.is_monitoring {
            ("EyeOff", pick(locale, "Ocultar telas", "Hide screens"))
        } else {
            ("Eye", pick(locale, "Monitorar", "Monitor"))
        };
        let toggle = cx.listener(|this, _, window, cx| {
            this.is_monitoring = !this.is_monitoring;
            this.sync_with_store(window, cx);
            cx.notify();
        });
        parts::button(
            ButtonSpec { id: "monitor", glyph: Some(glyph), label, variant: parts::Variant::Secondary, enabled: true },
            toggle,
        )
    }

    fn sync_prose_plan(&mut self, plan: String, cx: &mut Context<Self>) {
        if plan.is_empty() || model::plan_items(&plan).is_some() {
            self.prose_plan = None;
        } else if self.prose_plan.as_ref().is_none_or(|(held, _)| *held != plan) {
            let view = cx.new(|cx| MarkdownView::new(&plan, cx).with_model(&self.model));
            self.prose_plan = Some((plan, view));
        }
    }

    fn sync_detail(&mut self, wanted: Option<(String, SelectedTask)>, window: &mut Window, cx: &mut Context<Self>) {
        match wanted {
            None => self.detail = None,
            Some((key, selection)) => match &self.detail {
                Some((id, detail)) if *id == key => detail.update(cx, |detail, cx| detail.update_task(selection, cx)),
                _ => {
                    let initial_tab = self.initial_tab.take();
                    let model = self.model.clone();
                    let detail = cx.new(|cx| TaskDetail::new(model, selection, initial_tab, WindowScope { window, cx }));
                    self.detail = Some((key, detail));
                    self.focus.focus(window, cx);
                }
            },
        }
    }

    fn open_task(&mut self, id: String, tab: Option<Tab>, cx: &mut Context<Self>) {
        self.initial_tab = tab;
        if tab.is_some() {
            self.detail = None;
        }
        self.model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.task_id = Some(id)));
    }

    fn open_diff(&mut self, id: String, _: &mut Window, cx: &mut Context<Self>) {
        self.open_task(id, Some(Tab::Changes), cx);
    }

    fn choose_participant(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        if self.choosing.is_some() {
            return;
        }
        self.choosing = Some(id.clone());
        parts::run(
            HostRequest { model: &self.model, name: "chooseComparisonTask", input: json!({ "id": id }) },
            window,
            cx,
            |this, _, _, cx| {
                this.choosing = None;
                cx.notify();
            },
        );
        cx.notify();
    }

    fn plan_section(&self, plan: &str, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let items = model::plan_items(plan);
        let open = self.plan_open;
        let mut head = row().gap(px(6.)).child(parts::disclosure(
            DisclosureLabel { id: "plan", open, title: pick(locale, "Plano", "Plan") },
            theme,
            cx.listener(|this, _, _, cx| {
                this.plan_open = !this.plan_open;
                cx.notify();
            }),
        ));
        if let Some(items) = &items {
            let done = items.iter().filter(|item| item.0 == Mark::Done).count();
            head = head.child(mono_xs(theme).text_color(theme.subtle).child(format!("{done}/{}", items.len())));
            let step_to_show_while_folded = items.iter().find(|item| item.0 == Mark::Doing).filter(|_| !open);
            if let Some((_, text)) = step_to_show_while_folded {
                head = head.child(text_sm(theme).flex_1().min_w_0().truncate().text_color(theme.muted).child(text.clone()));
            }
        }
        let body = open.then(|| match items {
            Some(items) => plan_checklist(items, theme).into_any_element(),
            None => div().children(self.prose_plan.as_ref().map(|(_, view)| view.clone())).into_any_element(),
        });
        col()
            .flex_shrink_0()
            .border_b_1()
            .border_color(theme.line_subtle)
            .px(px(12.))
            .pt(px(4.))
            .pb(px(8.))
            .child(head)
            .children(body)
    }

    fn footer(&self, locale: &str, theme: &Theme, cx: &App) -> Div {
        let store = &self.model.read(cx).store;
        let snapshot = &store.snapshot;
        let tasks: Vec<model::Task> = model::read_snapshot_list(snapshot, "/tasks");
        let native_count = model::running_native(&model::read_snapshot_list(snapshot, "/nativeAgents"));
        let active = tasks.iter().filter(|task| model::is_active(task)).count() + usize::from(store.busy());
        let limit = snapshot.pointer("/limits/maxActors").and_then(Value::as_u64).unwrap_or(0) as usize;
        let connected = snapshot["welcome"] != true
            && model::read_snapshot_list::<model::Plugin>(snapshot, "/plugins").iter().any(|plugin| plugin.connected);
        let more = self.more_agents_button(limit.saturating_sub(active), connected, locale, theme);
        col()
            .flex_shrink_0()
            .border_t_1()
            .border_color(theme.line_subtle)
            .text_size(theme.text_sm.size).line_height(theme.text_sm.line)
            .child(
                row()
                    .min_h(theme.control.md)
                    .flex_wrap()
                    .justify_between()
                    .gap(px(4.))
                    .pl(px(12.))
                    .pr(px(8.))
                    .child(row().flex_shrink_0().child(agent_count_label(native_count, locale, theme)).child(more))
                    .child(
                        row()
                            .gap(px(4.))
                            .flex_shrink_0()
                            .font_family(theme.mono.clone())
                            .child(div().when(active > 0, |this| this.text_color(theme.accent)).child(active.to_string()))
                            .child(div().text_color(theme.subtle).child("/"))
                            .child(parts::limit_stepper(&self.model, "maxActors", ViewStyle { locale, theme }, cx)),
                    ),
            )
            .child(usage_row(session_usage_label(snapshot, locale), locale, theme))
    }

    fn more_agents_button(&self, free: usize, connected: bool, locale: &str, theme: &Theme) -> impl IntoElement {
        let enabled = connected && free >= 1;
        let host = self.model.clone();
        let prompt = match locale {
            "es" => format!("Quiero más agentes. Reevalúa lo hecho y lo pendiente. Divide el trabajo en partes independientes y delégalas en paralelo, hasta {free} agentes simultáneos. Define task en cada spawn_agent. Conserva la ruta crítica y la integración, con revisión y pruebas. Resume en una frase qué dividiste o por qué no se puede dividir más."),
            "fr" => format!("Je veux plus d’agents. Réévaluez ce qui est fait et ce qui reste à faire. Répartissez les tâches indépendantes en parallèle entre {free} agents au maximum. Spécifiez task dans chaque appel à spawn_agent. Gardez le chemin critique et l’intégration, avec révision et tests. Résumez en une phrase la répartition ou pourquoi elle est impossible."),
            "de" => format!("Ich möchte mehr Agenten einsetzen. Prüfe erneut, was erledigt und was noch offen ist. Teile die Arbeit so weit wie möglich in unabhängige Aufgaben auf und delegiere sie parallel an bis zu {free} Agenten gleichzeitig. Setze bei jedem Aufruf von spawn_agent den Parameter task. Übernimm selbst den kritischen Pfad und die Integration einschließlich Prüfung und Tests. Erkläre in einem Satz, was du aufgeteilt hast oder warum keine weitere Aufteilung möglich ist."),
            "pt" => format!("Quero mais agentes. Reavalie o que já foi feito e o que falta: divida em partes independentes tudo o que puder e delegue em paralelo, até {free} agentes ao mesmo tempo, informando task em cada spawn_agent. Fique com o caminho crítico e a integração, e mantenha a qualidade (revisão e testes). Diga em uma frase o que dividiu ou por que não dá para dividir mais."),
            _ => format!("I want more agents. Re-evaluate what is done and what is left: split everything you can into independent parts and delegate them in parallel, up to {free} agents at once, setting task on each spawn_agent. Keep the critical path and the integration, and keep the quality (review and tests). Say in one sentence what you split, or why it cannot be split further."),
        };
        parts::tinted_icon_button(
            TintedIcon {
                id: "more-agents",
                glyph: "Zap",
                label: pick(locale, "Mais agentes, já", "More agents, now"),
                color: if enabled { theme.accent } else { theme.disabled },
            },
            theme,
        )
        .on_click(move |_, window, cx| {
            if enabled {
                parts::fire(&host, "steer", json!({ "text": prompt }), WindowScope { window, cx })
            }
        })
    }
}

fn plan_checklist(items: Vec<(Mark, String)>, theme: &Theme) -> Div {
    col()
    .gap(px(4.))
    .pb(px(4.))
    .children(items.into_iter().map(|(mark, text)| {
        let glyph = match mark {
            Mark::Done => kit::icon("Check", theme.icon.sm, theme.success).into_any_element(),
            Mark::Doing => parts::dot(theme.accent).into_any_element(),
            Mark::Todo => {
                div().size(theme.icon.xs).rounded_full().border_1().border_color(theme.subtle).into_any_element()
            }
        };
        row()
            .items_start()
            .when(mark == Mark::Done, |this| this.text_color(theme.muted))
            .child(div().w(theme.icon.sm).h(theme.text_base.line).flex_shrink_0().flex().items_center().justify_center().child(glyph))
            .child(div().flex_1().min_w_0().child(text))
    }))
}

fn session_usage_label(snapshot: &Value, locale: &str) -> String {
        let spent: Vec<model::Usage> = snapshot["usage"]
            .as_object()
            .into_iter()
            .flat_map(|map| map.keys())
            .filter_map(|id| model::usage_of(snapshot, id))
            .collect();
        let total: u64 = spent.iter().map(|usage| model::tokens(Some(*usage))).sum();
        let cost: f64 = spent.iter().filter_map(|usage| usage.cost_usd).sum();
        match total {
            0 => "—".to_owned(),
            _ => {
                let mut text = format!("{} tok", crate::design::format::compact_through_millions(total, locale));
                if cost > 0. {
                    text += &format!(" · {}", crate::design::format::usd_without_grouping(cost, locale));
                }
                text
            }
        }
}

fn usage_row(used: String, locale: &str, theme: &Theme) -> Div {
        row()
        .h(theme.control.sm)
        .px(px(12.))
        .border_t_1()
        .border_color(theme.line_subtle)
        .child(parts::hint_icon(HintIcon {
            id: "usage-label",
            glyph: "Gauge",
            size: theme.icon.sm,
            color: theme.muted,
            label: pick(locale, "Uso da sessão", "Session usage"),
        }))
        .child(div().flex_1())
        .child(mono_xs(theme).text_color(theme.muted).child(used))
}

impl Inspector {
    fn header(&self, locale: &'static str, theme: &Theme) -> Div {
        row()
            .min_h(theme.control.lg)
            .flex_wrap()
            .flex_shrink_0()
            .gap(px(4.))
            .pl(px(12.))
            .pr(px(6.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(
                mono_xs(theme)
                    .flex_grow_1()
                    .whitespace_nowrap()
                    .text_color(theme.muted)
                    .child(pick(locale, "Orquestrador", "Orchestrator")),
            )
            .child(row().gap(px(4.)).flex_shrink_0()
                .child(compare::compare_icon(&self.model, locale, theme))
                .children(self.header_actions(locale, theme)))
    }

    fn header_actions(&self, locale: &str, theme: &Theme) -> [Stateful<Div>; 2] {
        let configure = {
            let model = self.model.clone();
            kit::icon_button("configure", "Settings", pick(locale, "Configurar o orquestrador", "Configure the orchestrator"), theme)
                .on_click(move |_, _, cx| model.update(cx, |model, cx| model.navigate("orchestrator", cx)))
        };
        let hide = {
            let model = self.model.clone();
            kit::icon_button("hide-inspector", "X", pick(locale, "Ocultar o Orquestrador", "Hide the Orchestrator"), theme)
                .on_click(move |_, _, cx| model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.inspector = false)))
        };
        [configure, hide]
    }

    fn nothing_running(&self, locale: &'static str, theme: &Theme) -> Div {
        col().size_full().child(
            art::empty_state(
                EmptyState {
                    art: Art::Delegates,
                    title: pick(locale, "Nada em andamento", "Nothing running"),
                    text: Some(
                        pick(
                            locale,
                            "O plano e as tarefas em andamento aparecem aqui.",
                            "The plan and the running tasks appear here.",
                        )
                        .into(),
                    ),
                    is_compact: true,
                },
                theme,
            )
            .child(compare::compact_compare_button(&self.model, locale)),
        )
    }

    fn board_body(&self, content: BoardContent, locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let plan = (!content.plan.is_empty()).then(|| self.plan_section(&content.plan, locale, theme, cx));
        let comparison = compare::comparison_board(
            ComparisonState { snapshot: &content.snapshot, choosing: self.choosing.as_deref(), now: content.now, theme },
            cx,
            Self::choose_participant,
            Self::open_diff,
        );
        let agents = self.agent_section(&content, locale, theme, cx);
        col().children(plan).children(comparison).child(
            col()
                .flex_shrink_0()
                .px(px(8.))
                .pt(px(4.))
                .pb(px(8.))
                .child(agents),
        )
    }
}

struct BoardContent {
    snapshot: Value,
    now: i64,
    plan: String,
    tasks: Vec<model::Task>,
    natives: Vec<model::NativeAgent>,
    is_busy: bool,
}

impl BoardContent {
    fn is_idle(&self) -> bool {
        self.plan.is_empty() && self.tasks.is_empty() && self.natives.is_empty() && !self.is_busy
    }
}

impl Render for Inspector {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let snapshot = &self.model.read(cx).store.snapshot;
        let locale = crate::design::i18n::detect_locale(snapshot["locale"].as_str().unwrap_or_default());
        let plan = snapshot["plan"].as_str().unwrap_or_default().trim().to_owned();
        let tasks: Vec<model::Task> = model::read_snapshot_list(snapshot, "/tasks");
        let natives: Vec<model::NativeAgent> = model::read_snapshot_list(snapshot, "/nativeAgents");
        let busy = self.model.read(cx).store.busy();
        let has_screens = crate::conversation::autopilot_notice::has_screens(snapshot, self.conversation.as_deref().unwrap_or_default());
        let live = busy || has_screens || tasks.iter().any(model::is_live) || model::running_native(&natives) > 0;
        self.sync_clock_tick(live, cx);
        let root = col().size_full().text_size(theme.text_base.size).line_height(theme.text_base.line).track_focus(&self.focus).on_key_down(cx.listener(
            |this, event: &KeyDownEvent, window, cx| {
                let has_detail_not_being_typed_in =
                    this.detail.as_ref().is_some_and(|(_, detail)| !detail.read(cx).is_typing(window, cx));
                if event.keystroke.key == "escape" && has_detail_not_being_typed_in {
                    cx.stop_propagation();
                    this.model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.task_id = None));
                }
            },
        ));
        if let Some(panel) = &self.model.read(cx).store.ui.autopilot {
            let header = self.screen_header(panel.maximized, locale, &theme);
            return root.child(header).child(div().flex_1().min_h_0().child(self.autopilot.clone()));
        }
        if let Some((_, detail)) = &self.detail {
            return root.child(detail.clone());
        }
        let header = self.header(locale, &theme);
        let content = BoardContent {
            snapshot: self.model.read(cx).store.snapshot.clone(),
            now: chrono::Utc::now().timestamp_millis(),
            plan,
            tasks,
            natives,
            is_busy: busy,
        };
        let body = self.board_body(content, locale, &theme, cx);
        root.child(header)
            .child(
                div()
                    .id("inspector-board")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .track_scroll(&self.scroll)
                    .child(body),
            )
            .child(self.footer(locale, &theme, cx))
    }
}
