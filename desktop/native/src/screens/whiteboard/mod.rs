mod attachments;
#[cfg(test)]
use attachments::attach_to_draft;

use crate::shell::preview_controls::ToolbarTool;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use base64::Engine as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::design::raster::hex;
use crate::shell::preview_controls::{DISABLED_TOOL_OPACITY, tool};
use crate::design::theme::Theme;

pub mod annotation;
pub mod board;
pub mod geometry;
mod kept_drawings;
mod ops;
mod panel;
mod rough;
mod speech;
mod text_layout;
pub use speech::accept_drawing_request;
pub mod scene;

use board::Board;

#[derive(Default)]
struct Boards(HashMap<EntityId, (Entity<Whiteboard>, bool)>);

impl Global for Boards {}

fn board(model: &Entity<Model>, cx: &mut App) -> Entity<Whiteboard> {
    let key = model.entity_id();
    if let Some((entity, _)) = cx.default_global::<Boards>().0.get(&key) {
        return entity.clone();
    }
    let locale = model.read(cx).store.locale().to_owned();
    let conversation = model.read(cx).store.conversation_id().unwrap_or_default().to_owned();
    let board = cx.new(|cx| Board::new(scene::Scene::empty(), None, locale.clone(), cx));
    let model = model.clone();
    let entity = cx.new(|cx| {
        let board_changes = cx.observe(&board, Whiteboard::drawing_updated);
        cx.subscribe(&model, |this: &mut Whiteboard, model, event: &ModelEvent, cx| {
            if matches!(event, ModelEvent::Changed(changed) if changed.snapshot) {
                let store = &model.read(cx).store;
                let (locale, conversation) = (store.locale().to_owned(), store.conversation_id().unwrap_or_default().to_owned());
                if this.locale != locale {
                    this.locale = locale.clone();
                    this.board.update(cx, |board, cx| { board.locale = locale; cx.notify(); });
                }
                this.select_conversation(conversation, cx);
                cx.notify();
            }
        }).detach();
        let mut whiteboard = Whiteboard {
            model, board, board_changes, conversation, scenes: HashMap::new(), locale, status: None,
            attached: None, attaching: HashSet::new(), drawings: speech::DrawingQueue::default(),
            kept_drawings: kept_drawings::KeptDrawings::default(),
        };
        whiteboard.restore_drawing(cx);
        whiteboard
    });
    cx.default_global::<Boards>().0.insert(key, (entity.clone(), false));
    entity
}

fn set_docked(model: &Entity<Model>, docked: bool, cx: &mut App) {
    if let Some(docked_board) = cx.default_global::<Boards>().0.get_mut(&model.entity_id()) {
        docked_board.1 = docked;
    }
    crate::conversation::agent::signal(model, "whiteboard", json!({ "open": docked }), cx);
}

pub fn view(model: Entity<Model>, _window: &mut Window, cx: &mut App) -> AnyView {
    board(&model, cx).into()
}

pub fn open_dock(model: &Entity<Model>, cx: &mut App) {
    board(model, cx);
    set_docked(model, true, cx);
    model.update(cx, |model, cx| model.navigate("agent", cx));
}

pub fn docked(model: &Entity<Model>, cx: &App) -> Option<AnyView> {
    let (entity, docked) = cx.try_global::<Boards>()?.0.get(&model.entity_id())?;
    docked.then(|| entity.clone().into())
}

pub fn discard_pending_drawings(model: &Entity<Model>, cx: &mut App) {
    if let Some((whiteboard, _)) = cx.try_global::<Boards>().and_then(|boards| boards.0.get(&model.entity_id())).cloned() {
        whiteboard.update(cx, |whiteboard, cx| whiteboard.discard_drawings(cx));
    }
}

pub fn close_dock(model: &Entity<Model>, cx: &mut App) {
    discard_pending_drawings(model, cx);
    set_docked(model, false, cx);
}

pub fn forget_sent_attachments(model: &Entity<Model>, is_drafted: impl Fn(&str, &App) -> bool, cx: &mut App) {
    let Some((whiteboard, _)) = cx.try_global::<Boards>().and_then(|boards| boards.0.get(&model.entity_id())).cloned() else { return };
    if whiteboard.read(cx).attached.as_ref().is_some_and(|attachment| !is_drafted(&attachment.id, cx)) {
        whiteboard.update(cx, Whiteboard::forget_sent_attachments);
    }
}

pub fn file(path: PathBuf, model: Entity<Model>, _window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| Board::open(path, model, cx)).into()
}

fn chosen_path<E: std::fmt::Display, C>(reply: Result<Result<Option<PathBuf>, E>, C>) -> Result<Option<PathBuf>, String> {
    match reply {
        Ok(picked) => picked.map_err(|error| error.to_string()),
        Err(_) => Ok(None),
    }
}

fn write_atomic(path: &Path, text: &str) -> std::io::Result<()> {
    let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_owned());
    let mut name = path.file_name().unwrap_or_default().to_owned();
    name.push(format!(".{}.tmp", std::process::id()));
    let temporary = path.with_file_name(name);
    let written = std::fs::write(&temporary, text).and_then(|()| std::fs::rename(&temporary, &path));
    if written.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    written
}

#[cfg(test)]
mod tests;

struct DraftedDrawing {
    id: String,
    revision: u64,
}

pub struct Whiteboard {
    model: Entity<Model>,
    board: Entity<Board>,
    board_changes: Subscription,
    conversation: String,
    scenes: HashMap<String, scene::Scene>,
    locale: String,
    status: Option<String>,
    attached: Option<DraftedDrawing>,
    attaching: HashSet<String>,
    drawings: speech::DrawingQueue,
    kept_drawings: kept_drawings::KeptDrawings,
}

impl Whiteboard {
    fn select_conversation(&mut self, conversation: String, cx: &mut Context<Self>) {
        if conversation == self.conversation {
            return;
        }
        self.board.update(cx, |board, cx| board.commit_text(cx));
        self.keep_drawing(cx);
        let previous = self.board.read(cx).scene();
        if !previous.elements.is_empty() {
            self.scenes.insert(self.conversation.clone(), previous.clone());
        }
        let known_scene = self.scenes.remove(&conversation);
        let must_restore = known_scene.is_none();
        self.board = cx.new(|cx| Board::new(known_scene.unwrap_or_else(scene::Scene::empty), None, self.locale.clone(), cx));
        self.board_changes = cx.observe(&self.board, Whiteboard::drawing_updated);
        self.conversation = conversation;
        self.status = None;
        self.attached = None;
        self.drawings = speech::DrawingQueue::default();
        self.kept_drawings.start_drawing();
        if must_restore {
            self.restore_drawing(cx);
        }
    }

    fn folder(&self, cx: &App) -> PathBuf {
        let snapshot = &self.model.read(cx).store.snapshot;
        let workspace = snapshot.pointer("/conversation/workspace");
        let active = workspace.and_then(|workspace| workspace.get("activeRootId")).and_then(Value::as_str);
        let folders = workspace.and_then(|workspace| workspace.get("folders")).and_then(Value::as_array);
        folders
            .and_then(|list| list.iter().find(|folder| active.is_some() && folder.get("id").and_then(Value::as_str) == active).or_else(|| list.first()))
            .and_then(|folder| folder.get("path").and_then(Value::as_str))
            .map(PathBuf::from)
            .or_else(std::env::home_dir)
            .unwrap_or_else(|| PathBuf::from("/"))
    }

    fn save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.board.update(cx, |board, cx| board.commit_text(cx));
        let json = self.board.read(cx).scene().to_json();
        let stamp = chrono::Local::now().format("%Y-%m-%dT%H-%M-%S");
        let prefix = pick(&self.locale, "quadro", "whiteboard");
        let path = cx.prompt_for_new_path(&self.folder(cx), Some(&format!("{prefix}-{stamp}.excalidraw")));
        let locale = self.locale.clone();
        let board_id = self.board.entity_id();
        cx.spawn_in(window, async move |this, cx| {
            let path = match chosen_path(path.await) {
                Ok(Some(path)) => path,
                Ok(None) => return,
                Err(error) => {
                    let _ = this.update(cx, |this, cx| {
                        if this.board.entity_id() == board_id {
                            this.show_status(error, cx);
                        }
                    });
                    return;
                }
            };
            let target = path.clone();
            let written = cx.background_spawn(async move { write_atomic(&target, &json) }).await;
            let _ = this.update(cx, |this, cx| {
                if this.board.entity_id() != board_id { return; }
                let message = match written {
                    Ok(()) => format!("{} {}.", pick(&locale, "Salvo em", "Saved to"), path.display()),
                    Err(error) => error.to_string(),
                };
                this.show_status(message, cx);
            });
        })
        .detach();
    }

    fn show_status(&mut self, message: String, cx: &mut Context<Self>) {
        self.status = Some(message);
        cx.notify();
    }

    fn forget_sent_attachments(&mut self, cx: &mut Context<Self>) {
        self.attached = None;
        cx.notify();
    }

    fn is_current_drawing_attached(&self, cx: &App) -> bool {
        self.attached.as_ref().is_some_and(|drawing| self.board.read(cx).attachment_revision() == Some(drawing.revision))
    }

    fn status_label(&self, cx: &App) -> Option<String> {
        self.status.clone().or_else(|| self.is_current_drawing_attached(cx).then(|| {
            pick(&self.locale, "Quadro anexado ao rascunho", "Whiteboard attached to draft").into()
        }))
    }

    fn maximized(&self, cx: &App) -> bool {
        self.model.read(cx).store.ui.view == "excalidraw"
    }

    fn close(&mut self, cx: &mut Context<Self>) {
        self.discard_drawings(cx);
        set_docked(&self.model, false, cx);
        if self.maximized(cx) {
            self.model.update(cx, |model, cx| model.navigate("agent", cx));
        }
    }

    fn toggle_maximized(&mut self, cx: &mut Context<Self>) {
        if self.maximized(cx) {
            open_dock(&self.model, cx);
        } else {
            set_docked(&self.model, false, cx);
            self.model.update(cx, |model, cx| model.navigate("excalidraw", cx));
        }
    }
}

const SEPARATOR_HEIGHT: Pixels = px(16.);

pub(super) fn separator(theme: &Theme) -> Div {
    div().w(px(1.)).h(SEPARATOR_HEIGHT).mx(px(4.)).bg(theme.line_subtle)
}

pub(super) fn island(theme: &Theme) -> Div {
    div()
        .bg(theme.surface).border_1().border_color(theme.line_subtle).rounded(theme.radius_xl).shadow_lg()
        .occlude().on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
}

impl Whiteboard {
    fn screen_controls(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = &self.locale;
        div()
            .flex()
            .items_center()
            .gap(px(2.))
            .child(separator(theme))
            .child(
                tool(
                    ToolbarTool {
                        id: "wb-maximize",
                        name: "PanelRight",
                        label: pick(locale, "Voltar ao painel lateral", "Restore to side panel"),
                        is_active: false,
                        is_enabled: true,
                    },
                    theme,
                )
                .on_click(cx.listener(|this, _, _, cx| this.toggle_maximized(cx))),
            )
            .child(
                tool(
                    ToolbarTool {
                        id: "wb-close",
                        name: "X",
                        label: pick(locale, "Fechar", "Close"),
                        is_active: false,
                        is_enabled: true,
                    },
                    theme,
                )
                .on_click(cx.listener(|this, _, _, cx| this.close(cx))),
            )
    }

    fn attach_button(&self, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let locale = &self.locale;
        let can_attach = self.can_attach(cx);
        let description = pick(locale, "Anexar desenho como PNG ao rascunho", "Attach drawing to draft as PNG");
        let hover = theme.hover;
        div()
            .id("wb-insert-context")
            .flex()
            .items_center()
            .gap(px(6.))
            .h(theme.control.xs)
            .px(px(10.))
            .rounded(theme.radius)
            .text_size(theme.text_xs.size)
            .font_weight(FontWeight::MEDIUM)
            .text_color(theme.fg)
            .child(kit::icon("MessageSquarePlus", theme.icon.sm, theme.accent))
            .role(Role::Button)
            .aria_label(description)
            .tooltip(crate::design::key_badge::plain_tooltip(description))
            .child(if self.attaching.contains(&self.conversation) { pick(locale, "Anexando…", "Attaching…") } else { pick(locale, "Anexar ao chat", "Attach to chat") })
            .map(|button| match can_attach {
                true => button
                    .tab_index(0)
                    .cursor_pointer()
                    .hover(move |button| button.bg(hover))
                    .focus_visible(|button| button.bg(hover).shadow(kit::focus_ring(theme)))
                    .on_click(cx.listener(|this, _, _, cx| this.attach(cx))),
                false => button.opacity(DISABLED_TOOL_OPACITY),
            })
    }

    fn board_footer(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = &self.locale;
        let actions = div()
            .flex()
            .items_center()
            .gap(px(4.))
            .child(
                tool(
                    ToolbarTool {
                        id: "wb-save-as",
                        name: "Save",
                        label: pick(locale, "Salvar desenho como arquivo", "Save drawing as file"),
                        is_active: false,
                        is_enabled: true,
                    },
                    theme,
                )
                .on_click(cx.listener(|this, _, window, cx| this.save(window, cx))),
            )
            .child(self.attach_button(theme, cx))
            .when(self.maximized(cx), |actions| actions.child(self.screen_controls(theme, cx)));
        let activity = self.activity_label(cx);
        div().flex_shrink_0().flex().flex_col().gap(px(6.))
            .border_t_1().border_color(theme.line_subtle).bg(theme.surface).px(px(12.)).py(px(8.))
            .when_some(self.status_label(cx), |column, message| column.child(
                div().text_size(theme.text_xs.size).text_color(theme.fg).child(message)))
            .child(div().flex().flex_wrap().items_center().justify_between().gap(px(4.))
                .child(div().flex().items_center().gap(px(6.)).when_some(activity, |row, label| row
                    .child(kit::icon("Sparkles", theme.icon.sm, theme.info))
                    .child(div().text_size(theme.text_xs.size).text_color(theme.info).child(label))))
                .child(actions))
    }
}

impl Render for Whiteboard {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let has_activity = self.activity_label(cx).is_some();
        if self.board.read(cx).ai_activity != has_activity {
            self.board.update(cx, |board, cx| {
                board.ai_activity = has_activity;
                cx.notify();
            });
        }
        let actions = self.board_footer(&theme, cx);
        div()
            .relative()
            .size_full()
            .flex()
            .flex_col()
            .bg(theme.app)
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                let keys = &event.keystroke;
                if keys.key == "escape" && this.maximized(cx) {
                    this.toggle_maximized(cx);
                } else if keys.key == "s" && (keys.modifiers.control || keys.modifiers.platform) {
                    this.save(window, cx);
                    cx.stop_propagation();
                }
            }))
            .child(div().flex_1().min_h_0().child(self.board.clone()))
            .child(actions)
    }
}
