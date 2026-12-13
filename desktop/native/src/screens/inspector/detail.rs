use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::diff::{Diff, DiffFile, DiffState};
use gpui_kit::component::input::{InputEvent, Textarea, TextareaState};
use gpui_kit::component::popover::Popover;
use gpui_kit::component::{Icon, Sizable as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::avatar::Avatar;
use crate::design::art::{self, Art};
use crate::design::format::abbreviate_home;
use crate::conversation::agent::comments::{LineComments, Target};
use crate::conversation::chat::blocks::{self, Block};
use crate::conversation::chat::markdown::MarkdownView;
use crate::conversation::chat::{BlockView, block_props};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::Model;
use crate::screens::orchestrator::model::{self, ChangeSet, Task};
use crate::screens::orchestrator::parts::{self, Variant, col, mono_xs, row, text_sm};
use crate::host::store::Message;
use crate::design::theme::Theme;

mod changes;
mod header;

const TASK_POLL_INTERVAL: Duration = Duration::from_millis(1500);
const COLLAPSE_DIFF_ABOVE_BYTES: usize = 40_000;
const STICK_TO_BOTTOM_DISTANCE: f32 = 24.;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Tab {
    Activity,
    Result,
    Changes,
    Review,
}

fn default_tab(task: &Task) -> Tab {
    let delivered = task.result.is_some() || task.change_set.is_some();
    if model::is_active(task) || !delivered {
        Tab::Activity
    } else if task.result.is_some() {
        Tab::Result
    } else {
        Tab::Changes
    }
}

fn review_prompt(id: &str, locale: &str) -> String {
    match locale {
        "es" => format!("Revisa la tarea {id} de CodeBun. Usa review_changes y examina las diferencias y las pruebas indicadas. Si el cambio cumple el objetivo y los permisos lo permiten, incorpóralo con apply_changes. Conserva los cambios locales e informa de los conflictos."),
        "fr" => format!("Examinez la tâche CodeBun {id}. Utilisez review_changes et vérifiez le diff et les tests signalés. Si la modification répond à l’objectif et que les autorisations le permettent, intégrez-la avec apply_changes. Préservez les modifications locales et signalez les conflits."),
        "pt" => format!("Revise a tarefa CodeBun {id}. Use review_changes, examine o diff e os testes relatados. Se a alteração cumprir o objetivo e as permissões permitirem, incorpore com apply_changes. Preserve mudanças locais e relate conflitos."),
        _ => format!("Review CodeBun task {id}. Use review_changes and examine the diff and the reported tests. If the change meets the goal and permissions allow it, incorporate it with apply_changes. Preserve local changes and report conflicts."),
    }
}

fn engine_summary(task: &Task, theme: &Theme) -> String {
    [Some(theme.agents.name(&task.engine).to_owned()), task.model.clone(), task.effort.clone()].into_iter().flatten().collect::<Vec<_>>().join(" · ")
}

fn clock(iso: &str, locale: &str) -> String {
    let format = if locale != "en" { "%H:%M" } else { "%I:%M %p" };
    chrono::DateTime::parse_from_rfc3339(iso)
        .map(|at| at.with_timezone(&chrono::Local).format(format).to_string())
        .unwrap_or_default()
}

pub(super) struct SelectedTask {
    pub(super) task: Task,
    pub(super) avatar: Avatar,
}

pub struct TaskDetail {
    avatar: Avatar,
    pub(super) model: Entity<Model>,
    pub(super) task: Task,
    tab: Tab,
    messages: Vec<Arc<Message>>,
    patch: Option<String>,
    is_loaded: bool,
    error: Option<String>,
    blocks: Vec<Block>,
    views: HashMap<i64, Entity<BlockView>>,
    result: Option<(String, Entity<MarkdownView>)>,
    diff: Option<(String, Entity<DiffState>, Entity<LineComments>)>,
    composer: Entity<TextareaState>,
    is_sending: bool,
    is_choosing: bool,
    pub(super) is_starting_review: bool,
    pub(super) deciding_findings: HashSet<String>,
    is_prompt_open: bool,
    is_setup_open: bool,
    is_finish_open: bool,
    scroll: ScrollHandle,
    poll_task: gpui_kit::Task<()>,
    _composer_subscriptions: [Subscription; 2],
}

impl TaskDetail {
    pub(super) fn new(
        model: Entity<Model>,
        selection: SelectedTask,
        initial_tab: Option<Tab>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let SelectedTask { task, avatar } = selection;
        let (composer, composer_subscriptions) = Self::create_composer(&model, &task, window, cx);
        let tab = initial_tab.unwrap_or_else(|| default_tab(&task));
        let mut this = Self {
            model,
            avatar,
            tab,
            messages: Vec::new(),
            patch: None,
            is_loaded: false,
            error: None,
            blocks: Vec::new(),
            views: HashMap::new(),
            result: None,
            diff: None,
            composer,
            is_sending: false,
            is_choosing: false,
            is_starting_review: false,
            deciding_findings: HashSet::new(),
            is_prompt_open: false,
            is_setup_open: false,
            is_finish_open: false,
            scroll: ScrollHandle::new(),
            poll_task: gpui_kit::Task::ready(()),
            _composer_subscriptions: composer_subscriptions,
            task,
        };
        this.sync_result_view(cx);
        this.poll_task_details(cx);
        this
    }

    fn create_composer(
        model: &Entity<Model>,
        task: &Task,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> (Entity<TextareaState>, [Subscription; 2]) {
        let locale = model.read(cx).store.locale().to_owned();
        let agent_name = model::agent_name(&task.id, task.name.as_deref());
        let placeholder = match locale.as_str() {
            "es" => format!("Mensaje para {agent_name}"),
            "fr" => format!("Message à {agent_name}"),
            "pt" => format!("Mensagem para {agent_name}"),
            _ => format!("Message to {agent_name}"),
        };
        let composer = cx.new(|cx| {
            TextareaState::new(window, cx).auto_grow(1, 8).submit_on_enter(true).placeholder(placeholder)
        });
        let subscriptions = [
            cx.subscribe_in(&composer, window, |this: &mut Self, _, event: &InputEvent, window, cx| {
                if let InputEvent::PressEnter { shift: false, .. } = event {
                    this.send_message(window, cx);
                }
            }),
            cx.observe(&composer, |_, _, cx| cx.notify()),
        ];
        (composer, subscriptions)
    }

    pub(super) fn update_task(&mut self, selection: SelectedTask, cx: &mut Context<Self>) {
        let SelectedTask { task, avatar } = selection;
        self.avatar = avatar;
        let stale = (self.task.state != task.state) || self.task.updated_at != task.updated_at;
        self.task = task;
        if stale {
            self.sync_result_view(cx);
            self.poll_task_details(cx);
        }
        cx.notify();
    }

    fn sync_result_view(&mut self, cx: &mut Context<Self>) {
        let Some(text) = self.task.result.clone() else {
            self.result = None;
            return;
        };
        if self.result.as_ref().is_none_or(|(held, _)| *held != text) {
            let view = cx.new(|cx| MarkdownView::new(&text, cx).with_model(&self.model));
            self.result = Some((text, view));
        }
    }

    fn poll_task_details(&mut self, cx: &mut Context<Self>) {
        self.poll_task = cx.spawn(async move |this, cx| {
            loop {
                let Ok(request) = this.update(cx, |this, cx| {
                    let ui = &this.model.read(cx).store.ui;
                    let visible = ui.inspector && ui.view == "agent";
                    (visible || !this.is_loaded)
                        .then(|| this.model.read(cx).call("taskDetail", json!({ "id": this.task.id }), cx))
                }) else {
                    return;
                };
                let was_read = request.is_some();
                if let Some(request) = request {
                    let answer = request.await;
                    if this.update(cx, |this, cx| this.apply_task_answer(answer, cx)).is_err() {
                        return;
                    }
                }
                let Ok(true) = this.update(cx, |this, _| !was_read || model::is_active(&this.task)) else { return };
                cx.background_executor().timer(TASK_POLL_INTERVAL).await;
            }
        });
    }

    fn apply_task_answer(&mut self, answer: Result<Value, String>, cx: &mut Context<Self>) {
        let value = match answer {
            Ok(value) => value,
            Err(error) => {
                self.error = Some(error);
                cx.notify();
                return;
            }
        };
        let first = !self.is_loaded;
        self.is_loaded = true;
        let failed = self.error.take().is_some();
        let rows: Vec<Message> = model::read_snapshot_list(&value, "/messages");
        let patch = value.pointer("/task/changeSet/patch").and_then(Value::as_str).map(str::to_owned);
        let repatched = patch != self.patch;
        self.patch = patch;
        let merged = model::merge_rows(&self.messages, rows);
        if let Some(rows) = merged {
            let should_stick_to_bottom = first || self.scroll.max_offset().y + self.scroll.offset().y <= px(STICK_TO_BOTTOM_DISTANCE);
            self.messages = rows;
            self.rebuild_blocks(cx);
            if should_stick_to_bottom && self.tab == Tab::Activity && model::is_active(&self.task) {
                self.scroll.scroll_to_bottom();
            }
        } else if !first && !failed && !repatched {
            return;
        }
        cx.notify();
    }

    fn rebuild_blocks(&mut self, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let locale = store.locale();
        let engine = Some(self.task.engine.clone());
        self.blocks = blocks::regroup_rows(&self.blocks, &self.messages);
        let mut old = std::mem::take(&mut self.views);
        for props in block_props(&self.blocks, model::is_active(&self.task), locale, engine) {
            let key = props.block.key;
            let view = match old.remove(&key) {
                Some(view) => {
                    view.update(cx, |view, cx| view.set(props, cx));
                    view
                }
                None => cx.new(|cx| BlockView::new(props, self.model.clone(), cx)),
            };
            self.views.insert(key, view);
        }
    }

    fn send_message(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let text = self.composer.read(cx).value().trim().to_owned();
        if text.is_empty() || self.is_sending || !model::is_active(&self.task) {
            return;
        }
        self.is_sending = true;
        let input = json!({ "id": self.task.id, "text": text });
        parts::run(&self.model, "taskMessage", input, window, cx, |this, answer, window, cx| {
            this.is_sending = false;
            if answer.is_ok() {
                this.composer.update(cx, |composer, cx| composer.set_value("", window, cx));
            }
            cx.notify();
        });
        cx.notify();
    }

    pub(super) fn is_typing(&self, window: &Window, cx: &App) -> bool {
        self.composer.read(cx).focus_handle(cx).is_focused(window)
            || self.diff.as_ref().is_some_and(|(_, _, comments)| comments.read(cx).typing(window, cx))
    }

    fn close(&self, cx: &mut App) {
        self.model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.task_id = None));
    }

    fn composer(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let active = model::is_active(&self.task);
        let name = model::agent_name(&self.task.id, self.task.name.as_deref());
        let boxed = col().rounded(theme.radius_xl).border_1().border_color(theme.line).bg(theme.surface);
        let body = if !active {
            let reason = match (self.task.state == "queued", locale) {
                (true, "es") => format!("{name} está en cola y recibirá mensajes cuando empiece"),
                (true, "fr") => format!("{name} est en attente et recevra les messages au démarrage"),
                (false, "es") => format!("La tarea de {name} terminó y ya no recibe mensajes"),
                (false, "fr") => format!("La tâche de {name} est terminée et ne reçoit plus de messages"),
                (true, "pt") => format!("{name} ainda está na fila: recebe mensagens quando começar"),
                (true, _) => format!("{name} is still queued: it takes messages once it starts"),
                (false, "pt") => format!("A tarefa de {name} terminou: não recebe mais mensagens"),
                (false, _) => format!("{name}'s task ended: it takes no more messages"),
            };
            boxed.opacity(0.6).px(px(12.)).py(px(12.)).text_color(theme.subtle).child(reason)
        } else {
            let can = !self.composer.read(cx).value().trim().is_empty() && !self.is_sending;
            boxed.child(div().px(px(6.)).pt(px(4.)).child(Textarea::new(&self.composer).appearance(false))).child(
                row().justify_end().min_h(theme.control.lg).mx(px(8.)).border_t_1().border_color(theme.line_subtle).child(
                    parts::tinted_icon_button(
                        "task-send",
                        "ArrowUp",
                        pick(locale, "Enviar (Enter)", "Send (Enter)"),
                        if can { theme.accent } else { theme.disabled },
                        theme,
                    )
                    .on_click(cx.listener(|this, _, window, cx| this.send_message(window, cx))),
                ),
            )
        };
        div().flex_shrink_0().px(px(12.)).pt(px(4.)).pb(px(12.)).child(body)
    }
}

fn tinted_note(text: String, color: Hsla, theme: &Theme) -> Div {
    text_sm(theme)
        .rounded(theme.radius_md)
        .border_1()
        .border_color(color.opacity(0.25))
        .bg(color.opacity(0.1))
        .px(px(12.))
        .py(px(8.))
        .text_color(color)
        .child(text)
}

fn muted_text(text: &'static str, theme: &Theme) -> Div {
    text_sm(theme).text_color(theme.subtle).child(text)
}

impl TaskDetail {
    fn open_finding_count(&self, reviewed: Option<&str>, cx: &App) -> usize {
        let tasks: Vec<Task> = model::read_snapshot_list(&self.model.read(cx).store.snapshot, "/tasks");
        reviewed
            .and_then(|review_target| model::latest_review(&tasks, review_target, Some(&self.task.root_id)))
            .and_then(|task| task.review.as_ref())
            .map_or(0, |review| {
                review.findings.iter().filter(|finding| matches!(finding.state.as_str(), "open" | "fixing")).count()
            })
    }

    fn tab_strip(&self, tab: Tab, reviewed: Option<&str>, locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let task = &self.task;
        let tabs = self.visible_tabs(reviewed, locale, cx);
        row()
            .flex_shrink_0()
            .gap(px(2.))
            .px(px(8.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .children(tabs.into_iter().enumerate().map(|(index, (id, label, badge))| {
                let is_selected = id == tab;
                let hover = theme.fg;
                row()
                    .id(("tab", index))
                    .h(theme.control.md)
                    .px(px(8.))
                    .gap(px(6.))
                    .cursor_pointer()
                    .border_b_2()
                    .border_color(if is_selected { theme.accent } else { transparent_black() })
                    .text_color(if is_selected { theme.fg } else { theme.muted })
                    .hover(move |style| style.text_color(hover))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.tab = id;
                        this.scroll.set_offset(point(px(0.), px(0.)));
                        cx.notify();
                    }))
                    .child(label)
                    .children(badge.map(|badge| mono_xs(theme).text_color(theme.subtle).child(badge)))
                    .children(task.change_set.as_ref().filter(|_| id == Tab::Changes).map(|set| {
                        let (glyph, tone, name) = parts::change_style(&set.status, locale);
                        parts::hint_icon("tab-change-status", glyph, theme.icon.xs, parts::tone(tone, theme), name)
                    }))
            }))
    }

    fn visible_tabs(&self, reviewed: Option<&str>, locale: &str, cx: &App) -> Vec<(Tab, &'static str, Option<String>)> {
        let task = &self.task;
        let open_findings = self.open_finding_count(reviewed, cx);
        let mut tabs = vec![
            (Tab::Activity, pick(locale, "Atividade", "Activity"), (!self.messages.is_empty()).then(|| self.messages.len().to_string())),
            (Tab::Result, pick(locale, "Resultado", "Result"), None),
        ];
        if task.change_set.is_some() {
            tabs.push((Tab::Changes, pick(locale, "Alterações", "Changes"), None));
        }
        if reviewed.is_some() {
            let count = (open_findings > 0).then(|| open_findings.to_string());
            tabs.push((Tab::Review, pick(locale, "Revisão", "Review"), count));
        }
        tabs
    }

    fn tab_body(&mut self, tab: Tab, reviewed: Option<&str>, locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let task = self.task.clone();
        match tab {
            Tab::Activity => self.activity_body(locale, theme),
            Tab::Result => match &self.result {
                Some((_, view)) => div().child(view.clone()),
                None => muted_text(
                    match model::is_live(&task) {
                        true => pick(locale, "Aparece quando a tarefa terminar.", "Appears when the task ends."),
                        false => pick(locale, "Sem resultado.", "No result."),
                    },
                    theme,
                ),
            },
            Tab::Review => self.review_findings(reviewed.unwrap_or_default(), locale, theme, cx),
            Tab::Changes => {
                let set = task.change_set.clone().unwrap_or_default();
                self.changes_tab(&set, locale, theme, cx)
            }
        }
    }

    fn activity_body(&self, locale: &str, theme: &Theme) -> Div {
        if !self.messages.is_empty() {
            col().children(self.blocks.iter().filter_map(|block| self.views.get(&block.key).cloned()))
        } else if let Some(error) = &self.error {
            let prefix = pick(locale, "Não foi possível carregar os detalhes", "Could not load the details");
            col()
                .items_center()
                .child(art::spot(Art::Error, true, theme))
                .child(tinted_note(format!("{prefix}: {error}"), theme.error, theme))
        } else if self.is_loaded {
            muted_text(pick(locale, "Nenhuma atividade ainda.", "No activity yet."), theme)
        } else {
            muted_text("…", theme)
        }
    }
}

impl Render for TaskDetail {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale();
        let task = self.task.clone();
        let reviewed = task
            .review
            .as_ref()
            .map(|review| review.review_target.clone())
            .or_else(|| task.change_set.as_ref().map(|_| task.id.clone()));
        let tab = match self.tab {
            Tab::Changes if task.change_set.is_none() => Tab::Activity,
            Tab::Review if reviewed.is_none() => Tab::Activity,
            tab => tab,
        };
        let strip = self.tab_strip(tab, reviewed.as_deref(), locale, &theme, cx);
        let body = self.tab_body(tab, reviewed.as_deref(), locale, &theme, cx);
        let panel = div().id("task-panel").flex_1().min_h_0().p(px(12.));
        let panel = match tab == Tab::Changes {
            true => panel.overflow_y_scroll().child(body),
            false => panel.overflow_y_scroll().track_scroll(&self.scroll).child(body),
        };
        col()
            .size_full()
            .min_w_0()
            .bg(theme.surface)
            .child(self.header(locale, &theme, cx))
            .child(strip)
            .child(panel)
            .child(self.composer(locale, &theme, cx))
    }
}
