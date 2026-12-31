mod conversation;
mod tabs;

use crate::design::{ViewStyle, WindowScope};
use crate::screens::orchestrator::parts::{HintIcon, HostRequest, TintedIcon};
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
use super::selection::DetailTarget;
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
mod verification;
pub(super) mod live;

const TASK_POLL_INTERVAL: Duration = Duration::from_millis(1500);
const COLLAPSE_DIFF_ABOVE_BYTES: usize = 40_000;
const STICK_TO_BOTTOM_DISTANCE: f32 = 24.;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Tab {
    Activity,
    Result,
    Changes,
    Review,
    Live,
}

fn default_tab(task: &Task) -> Tab {
    let delivered = task.result.is_some() || task.change_set.is_some();
    if model::is_active(task) && task.live_browser {
        Tab::Live
    } else if model::is_active(task) || !delivered {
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
        "de" => format!("Prüfe die CodeBun-Aufgabe {id}. Verwende review_changes und prüfe den Diff sowie die gemeldeten Tests. Wenn die Änderung das Ziel erfüllt und die Berechtigungen es zulassen, übernimm sie mit apply_changes. Behalte lokale Änderungen bei und melde Konflikte."),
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
    pub(super) target: DetailTarget,
    pub(super) task: Task,
    pub(super) avatar: Avatar,
}

pub struct TaskDetail {
    target: DetailTarget,
    can_message: bool,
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
    is_history_open: bool,
    pub(super) is_delta_open: bool,
    is_setup_open: bool,
    is_finish_open: bool,
    scroll: ScrollHandle,
    live: Option<Entity<live::LiveView>>,
    poll_task: gpui_kit::Task<()>,
    _composer_subscriptions: [Subscription; 2],
}

impl TaskDetail {
    pub(super) fn select_tab(&mut self, tab: Tab, cx: &mut Context<Self>) {
        self.tab = tab;
        self.sync_live_view(cx);
        self.scroll.set_offset(point(px(0.), px(0.)));
        cx.notify();
    }

    pub(super) fn new(
        model: Entity<Model>,
        selection: SelectedTask,
        initial_tab: Option<Tab>,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) -> Self {
        let SelectedTask { task, avatar, target } = selection;
        let (composer, composer_subscriptions) = Self::create_composer(&model, &task, window, cx);
        let tab = initial_tab.unwrap_or_else(|| default_tab(&task));
        let mut this = Self {
            can_message: !target.is_native(),
            target,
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
            is_history_open: false,
            is_delta_open: false,
            is_setup_open: false,
            is_finish_open: false,
            scroll: ScrollHandle::new(),
            live: None,
            poll_task: gpui_kit::Task::ready(()),
            _composer_subscriptions: composer_subscriptions,
            task,
        };
        this.sync_result_view(cx);
        this.poll_task_details(cx);
        this.sync_live_view(cx);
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
            "de" => format!("Nachricht an {agent_name}"),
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
        let SelectedTask { task, avatar, .. } = selection;
        self.avatar = avatar;
        let stale = self.task.state != task.state
            || (!self.target.is_native() && self.task.updated_at != task.updated_at);
        self.task = task;
        if stale {
            self.sync_result_view(cx);
            self.poll_task_details(cx);
        }
        self.sync_live_view(cx);
        cx.notify();
    }

    fn sync_live_view(&mut self, cx: &mut Context<Self>) {
        if self.tab != Tab::Live || !model::is_active(&self.task) {
            self.live = None;
        } else if self.live.is_none() {
            let (model, task_id) = (self.model.clone(), self.task.id.clone());
            self.live = Some(cx.new(|cx| live::LiveView::new(model, task_id, cx)));
        }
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
                    (visible || !this.is_loaded).then(|| {
                        let (command, input) = this.target.detail_request();
                        this.model.read(cx).call(command, input, cx)
                    })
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
        let can_message = value["canMessage"].as_bool().unwrap_or(!self.target.is_native());
        let availability_changed = self.can_message != can_message;
        self.can_message = can_message;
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
        } else if !first && !failed && !repatched && !availability_changed {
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
        let is_persisted = !self.target.is_native();
        for mut props in block_props(&self.blocks, is_persisted && model::is_active(&self.task), locale, engine) {
            props.is_persisted = is_persisted;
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
            Tab::Live if !model::is_live(&task) => Tab::Activity,
            tab => tab,
        };
        let strip = self.tab_strip(tab, reviewed.as_deref(), ViewStyle { locale, theme: &theme }, cx);
        let body = self.tab_body(tab, reviewed.as_deref(), ViewStyle { locale, theme: &theme }, cx);
        let panel = div().id("task-panel").flex_1().min_h_0().p(px(12.));
        let panel = match tab {
            Tab::Live => panel.child(body.size_full()),
            Tab::Changes => panel.overflow_y_scroll().child(body),
            _ => panel.overflow_y_scroll().track_scroll(&self.scroll).child(body),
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

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::rust_2024::test;

    #[test]
    fn an_active_task_with_an_open_browser_starts_on_the_live_tab() {
        let task = |state: &str, live_browser: bool| Task { state: state.into(), live_browser, ..Task::default() };
        assert_eq!(default_tab(&task("running", true)), Tab::Live);
        assert_eq!(default_tab(&task("running", false)), Tab::Activity);
        assert_eq!(default_tab(&task("completed", true)), Tab::Activity);
    }
}
