use std::collections::HashMap;
use std::path::{Path, PathBuf};

use gpui_kit::prelude::FluentBuilder as _;
use base64::Engine as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::design::raster::hex;
use crate::screens::previews::tool;
use crate::design::theme::Theme;

pub mod board;
pub mod geometry;
mod ops;
mod panel;
mod rough;
mod speech;
pub use speech::accept_speech;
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
    let board = cx.new(|cx| Board::new(scene::Scene::empty(), None, locale.clone(), cx));
    let model = model.clone();
    let entity = cx.new(|cx| {
        cx.observe(&board, |_, _, cx| cx.notify()).detach();
        cx.subscribe(&model, |_, _, event: &ModelEvent, cx| {
            if matches!(event, ModelEvent::Changed(changed) if changed.snapshot) { cx.notify(); }
        }).detach();
        Whiteboard { model, board, locale, status: None, attaching: false, drawings: speech::DrawingQueue::default() }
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

pub fn discard_pending_speech(model: &Entity<Model>, cx: &mut App) {
    if let Some((whiteboard, _)) = cx.try_global::<Boards>().and_then(|boards| boards.0.get(&model.entity_id())).cloned() {
        whiteboard.update(cx, |whiteboard, cx| whiteboard.end_drawing_session(cx));
    }
}

pub fn close_dock(model: &Entity<Model>, cx: &mut App) {
    discard_pending_speech(model, cx);
    set_docked(model, false, cx);
}

pub fn attach(model: &Entity<Model>, png: Vec<u8>, cx: &mut App) -> Task<Result<(), String>> {
    let prefix = pick(model.read(cx).store.locale(), "quadro", "whiteboard");
    let name = format!("{prefix}-{}.png", chrono::Local::now().format("%Y-%m-%dT%H-%M-%S"));
    let encoded_png = base64::engine::general_purpose::STANDARD.encode(png);
    let answer = model.read(cx).call("attachBytes", json!({ "name": name, "base64": encoded_png }), cx);
    let model = model.clone();
    cx.spawn(async move |cx| {
        let attachment = answer.await?;
        model.update(cx, |_, cx| cx.emit(ModelEvent::Other("restoreDraft".into(), json!({ "text": "", "attachments": [attachment] }))));
        Ok(())
    })
}

pub fn file(path: PathBuf, model: Entity<Model>, _window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| Board::open(path, model, cx)).into()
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
mod tests {
    use super::write_atomic;

    #[test]
    fn saving_replaces_the_drawing_only_when_the_write_succeeds() {
        let dir = std::env::temp_dir().join(format!("codebun-wb-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("taken.excalidraw")).unwrap();
        let file = dir.join("a.excalidraw");
        write_atomic(&file, "one").unwrap();
        write_atomic(&file, "two").unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "two");
        assert!(write_atomic(&dir.join("taken.excalidraw"), "x").is_err());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2, "no temporary is left");
        std::fs::remove_dir_all(dir).unwrap();
    }
}

pub struct Whiteboard {
    model: Entity<Model>,
    board: Entity<Board>,
    locale: String,
    status: Option<String>,
    attaching: bool,
    drawings: speech::DrawingQueue,
}

impl Whiteboard {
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
        cx.spawn_in(window, async move |this, cx| {
            let Ok(Ok(Some(path))) = path.await else { return };
            let target = path.clone();
            let written = cx.background_spawn(async move { write_atomic(&target, &json) }).await;
            let _ = this.update(cx, |this, cx| {
                this.status = Some(match written {
                    Ok(()) => format!("{} {}.", pick(&locale, "Salvo em", "Saved to"), path.display()),
                    Err(error) => error.to_string(),
                });
                cx.notify();
            });
        })
        .detach();
    }

    fn attach(&mut self, cx: &mut Context<Self>) {
        self.board.update(cx, |board, cx| board.commit_text(cx));
        let theme = Theme::global(cx);
        let (dark, background) = (theme.mode.is_dark(), hex(theme.app));
        let png = match self.board.read(cx).scene().png(dark, &background) {
            Ok(png) => png,
            Err(error) => {
                self.status = Some(error);
                return cx.notify();
            }
        };
        self.attaching = true;
        self.status = None;
        let sent = attach(&self.model, png, cx);
        cx.spawn(async move |this, cx| {
            let sent = sent.await;
            let _ = this.update(cx, |this, cx| {
                this.attaching = false;
                match sent {
                    Ok(()) => this.close(cx),
                    Err(error) => this.status = Some(error),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn maximized(&self, cx: &App) -> bool {
        self.model.read(cx).store.ui.view == "excalidraw"
    }

    fn close(&mut self, cx: &mut Context<Self>) {
        self.end_drawing_session(cx);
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

pub(super) fn separator(theme: &Theme) -> Div {
    div().w(px(1.)).h(px(16.)).mx(px(4.)).bg(theme.line_subtle)
}

impl Whiteboard {
    fn floating_actions(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = &self.locale;
        let maximized = self.maximized(cx);
        let can_insert = !self.attaching && self.board.read(cx).scene().extent().is_some();
        let screen_controls = maximized.then(|| {
            div()
                .flex()
                .items_center()
                .gap(px(2.))
                .child(separator(theme))
                .child(
                    tool("wb-maximize", "PanelRight", pick(locale, "Voltar ao painel lateral", "Restore to side panel"), false, true, theme)
                        .on_click(cx.listener(|this, _, _, cx| this.toggle_maximized(cx))),
                )
                .child(tool("wb-close", "X", pick(locale, "Fechar", "Close"), false, true, theme).on_click(cx.listener(|this, _, _, cx| this.close(cx))))
        });
        let hover = theme.hover;
        let insert = div()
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
            .child(pick(locale, "Inserir no contexto", "Insert into context"))
            .map(|button| match can_insert {
                true => button.cursor_pointer().hover(move |button| button.bg(hover)).on_click(cx.listener(|this, _, _, cx| this.attach(cx))),
                false => button.opacity(0.4),
            });
        let actions = div()
            .flex()
            .items_center()
            .gap(px(2.))
            .p(px(4.))
            .rounded(theme.radius_xl)
            .border_1()
            .border_color(theme.line_subtle)
            .bg(theme.surface)
            .shadow_lg()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(self.recording_controls(theme, cx))
            .child(separator(theme))
            .child(insert)
            .children(screen_controls);
        div()
            .absolute()
            .bottom(px(12.))
            .right(px(12.))
            .max_w(px(360.))
            .flex()
            .flex_col()
            .items_end()
            .gap(px(6.))
            .when_some(self.status.clone(), |column, text| {
                column.child(
                    div()
                        .max_w_full()
                        .px(px(10.))
                        .py(px(4.))
                        .rounded_full()
                        .bg(theme.surface)
                        .border_1()
                        .border_color(theme.line_subtle)
                        .truncate()
                        .text_size(theme.text_xs.size)
                        .text_color(theme.muted)
                        .child(text),
                )
            })
            .child(actions)
    }
}

impl Render for Whiteboard {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let actions = self.floating_actions(&theme, cx);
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
