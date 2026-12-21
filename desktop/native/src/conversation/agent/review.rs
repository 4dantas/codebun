use crate::design::kit;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::diff::{Diff, DiffFile, DiffState};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::component::{Disableable as _, Sizable as _, WindowExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::comments::{LineComments, Target};
use super::context::field;
use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::design::theme::Theme;

const CHECKPOINT_PATCH_HEIGHT: Pixels = px(420.);

fn key(item: &Value) -> String {
    format!("{}:{}", field(item, "rootId"), field(item, "ref"))
}

fn list_input(message: Option<i64>) -> Value {
    match message {
        Some(id) => json!({ "messageId": id }),
        None => json!({}),
    }
}

enum Compared {
    Unchanged,
    Parsed(Entity<DiffState>, Entity<LineComments>),
    Raw(SharedString),
}

fn is_restore_useful(compared: Option<&Compared>, did_compare_fail: bool) -> bool {
    match compared {
        Some(Compared::Unchanged) => false,
        Some(_) => true,
        None => did_compare_fail,
    }
}

struct Review {
    model: Entity<Model>,
    message: Option<i64>,
    restore_only: bool,
    items: Option<Vec<Value>>,
    selected: String,
    patch: Option<(Compared, bool)>,
    error: Option<SharedString>,
    confirming: bool,
    backups: Vec<Value>,
    just_restored: bool,
    working: bool,
    task: Option<Task<()>>,
}

pub fn open(model: &Entity<Model>, message: Option<i64>, window: &mut Window, cx: &mut App) {
    show(model, message, false, window, cx);
}

pub fn open_restore(model: &Entity<Model>, message: Option<i64>, window: &mut Window, cx: &mut App) {
    show(model, message, true, window, cx);
}

fn show(model: &Entity<Model>, message: Option<i64>, restore_only: bool, window: &mut Window, cx: &mut App) {
    let model = model.clone();
    let locale: &'static str = model.read(cx).store.locale();
    let view = cx.new(|cx| {
        let mut review = Review {
            model,
            message,
            restore_only,
            items: None,
            selected: String::new(),
            patch: None,
            error: None,
            confirming: restore_only,
            backups: Vec::new(),
            just_restored: false,
            working: false,
            task: None,
        };
        review.load(cx);
        review
    });
    window.open_dialog(cx, move |dialog, window, _| {
        let width = if restore_only { px(440.) } else { (window.viewport_size().width - px(80.)).min(px(860.)) };
        let title = if restore_only {
            pick(locale, "Voltar a este ponto?", "Return to this point?")
        } else {
            pick(locale, "Revisar alterações", "Review changes")
        };
        dialog.w(width).title(title).child(view.clone())
    });
}

impl Review {
    fn load(&mut self, cx: &mut Context<Self>) {
        self.error = None;
        let answer = self.model.read(cx).call("checkpointList", list_input(self.message), cx);
        self.task = Some(cx.spawn(async move |this, cx| {
            let answer = answer.await;
            let _ = this.update(cx, |this, cx| {
                match answer {
                    Ok(list) => {
                        let mut list = list.as_array().cloned().unwrap_or_default();
                        this.backups = restore_backups(&list);
                        list.retain(|item| is_offered(item, this.message));
                        if !list.iter().any(|item| key(item) == this.selected) {
                            this.selected = list.first().map(key).unwrap_or_default();
                        }
                        this.items = Some(list);
                        this.compare(cx);
                    }
                    Err(error) => this.error = Some(error.into()),
                }
                cx.notify();
            });
        }));
    }

    fn target(&self) -> Option<&Value> {
        self.items.as_ref()?.iter().find(|item| key(item) == self.selected)
    }

    fn undo_target(&self) -> Option<&Value> {
        backup_of_shown_folder(&self.backups, self.target().map(|target| &target["rootId"]))
    }

    fn compare(&mut self, cx: &mut Context<Self>) {
        self.patch = None;
        self.error = None;
        let Some(target) = self.target() else { return };
        let input = json!({ "ref": target["ref"], "rootId": target["rootId"] });
        let answer = self.model.read(cx).call("checkpointReview", input, cx);
        self.task = Some(cx.spawn(async move |this, cx| {
            let answer = answer.await;
            let _ = this.update(cx, |this, cx| {
                match answer {
                    Ok(value) => {
                        let patch = field(&value, "patch");
                        let compared = match DiffFile::parse(patch) {
                            _ if patch.trim().is_empty() => Compared::Unchanged,
                            Ok(files) if !files.is_empty() => {
                                let state = cx.new(|cx| DiffState::new(files, cx));
                                let target = Target::Composer { origin: None };
                                Compared::Parsed(state.clone(), LineComments::new(this.model.clone(), state, target, cx))
                            }
                            _ => Compared::Raw(patch.to_owned().into()),
                        };
                        this.patch = Some((compared, value["truncated"] == true));
                    }
                    Err(error) => this.error = Some(error.into()),
                }
                cx.notify();
            });
        }));
    }

    fn has_nothing_to_restore(&self) -> bool {
        matches!(self.patch, Some((Compared::Unchanged, _)))
    }

    fn can_restore(&self) -> bool {
        let compared = self.patch.as_ref().map(|(compared, _)| compared);
        self.target().is_some() && is_restore_useful(compared, self.error.is_some())
    }

    fn restore(&mut self, undo: bool, window: &mut Window, cx: &mut Context<Self>) {
        let checkpoint = if undo { self.undo_target() } else { self.target() };
        let Some(checkpoint) = checkpoint else { return };
        let (root, reference) = (checkpoint["rootId"].clone(), checkpoint["ref"].clone());
        let input = json!({ "ref": reference, "rootId": root });
        let answer = self.model.read(cx).call("checkpointRestore", input, cx);
        self.working = true;
        self.error = None;
        self.task = Some(cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.working = false;
                match answer {
                    Ok(result) if result["status"] == "applied" => {
                        if let Some(warning) = result["warning"].as_str() {
                            crate::shell::toast_error(warning.to_owned(), window, cx);
                        }
                        if undo {
                            window.close_dialog(cx);
                        } else {
                            this.backups.retain(|backup| backup["rootId"] != root);
                            this.backups.push(json!({ "ref": result["backup"]["ref"], "rootId": root }));
                            this.just_restored = true;
                        }
                    }
                    Ok(result) => {
                        let locale = this.model.read(cx).store.locale().to_owned();
                        let fallback = pick(
                            &locale,
                            "Não foi possível concluir. Inspecione os arquivos antes de continuar.",
                            "Could not finish. Inspect the files before continuing.",
                        );
                        this.error = Some(result["error"].as_str().unwrap_or(fallback).to_owned().into());
                    }
                    Err(error) => this.error = Some(error.into()),
                }
                cx.notify();
            });
        }));
        cx.notify();
    }

    fn label(item: &Value) -> String {
        let date = chrono::DateTime::parse_from_rfc3339(field(item, "createdAt"))
            .map(|at| at.with_timezone(&chrono::Local).format("%d/%m %H:%M").to_string())
            .unwrap_or_default();
        format!("{} · #{} · {date}", field(item, "rootName"), item["number"])
    }
}

impl Render for Review {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let store = &self.model.read(cx).store;
        let locale = store.locale().to_owned();
        let locale = locale.as_str();
        let blocked = store.busy() || store.snapshot.pointer("/conversation/mode") == Some(&json!("plan"));
        let restored = self.just_restored;
        let checkpoints = self.items.clone().unwrap_or_default();
        let has_checkpoints = !checkpoints.is_empty();
        let mut body = div().flex().flex_col().text_color(theme.fg)
            .children(self.render_heading(locale, restored, &theme))
            .when(!restored && checkpoints.len() > 1, |body| {
                body.child(self.render_checkpoint_picker(checkpoints, cx))
            });
        body = self.render_comparison(body, locale, restored, has_checkpoints, &theme, cx);
        body.child(self.render_footer(locale, restored, blocked, &theme, cx))
    }
}

impl Review {
    fn render_heading(&self, locale: &str, restored: bool, theme: &Theme) -> Option<Div> {
        if restored {
            return Some(review_note(pick(locale, "Arquivos restaurados", "Files restored"), theme));
        } else if self.confirming && self.can_restore() {
            return Some(review_note(pick(
                locale,
                "Os arquivos voltam ao estado anterior a este pedido. A conversa continua e dá para desfazer.",
                "Files return to how they were before this request. The conversation stays, and you can undo.",
            ), theme));
        } else if !self.restore_only {
            let scope = pick(
                locale,
                "Compara o checkpoint com os arquivos salvos agora. Inclui alterações posteriores, suas ou de outros agentes; não inclui edições ainda não salvas.",
                "Compares the checkpoint with files saved now. Includes later changes by you or other agents; excludes unsaved edits.",
            );
            return Some(
                div().flex().justify_end().child(
                    div()
                        .id("checkpoint-scope")
                        .tooltip(crate::design::key_badge::plain_tooltip(scope))
                        .child(kit::icon("Info", theme.icon.sm, theme.subtle)),
                ),
            );
        }
        None
    }

    fn render_checkpoint_picker(&self, checkpoints: Vec<Value>, cx: &mut Context<Self>) -> Div {
        let review = cx.entity().downgrade();
        let current_label = self.target().map(Self::label).unwrap_or_default();
        div().mt(px(12.)).flex().child(
            Button::new("checkpoint-pick").small().outline().label(current_label).dropdown_menu(move |menu, _, _| {
                checkpoints.iter().fold(menu, |menu, checkpoint| {
                    let (review, checkpoint_key) = (review.clone(), key(checkpoint));
                    menu.item(PopupMenuItem::new(Self::label(checkpoint)).on_click(move |_, _, cx| {
                        let _ = review.update(cx, |this, cx| {
                            this.selected = checkpoint_key.clone();
                            this.compare(cx);
                            cx.notify();
                        });
                    }))
                })
            }),
        )
    }

    fn render_comparison(
        &self,
        mut body: Div,
        locale: &str,
        restored: bool,
        has_checkpoints: bool,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        if let Some(error) = &self.error {
            body = body.child(
                div().mt(px(8.)).text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.error).child(error.clone()),
            );
        } else if self.items.is_none() || (has_checkpoints && self.patch.is_none()) {
            body = body.child(review_note(pick(locale, "Carregando alterações…", "Loading changes…"), theme));
        } else if !has_checkpoints {
            body = body.child(review_note(if self.restore_only {
                pick(locale, "Nenhum ponto de retorno.", "No checkpoint.")
            } else {
                pick(
                    locale,
                    "Não há checkpoint disponível para esta mensagem ou conversa. Checkpoints exigem um projeto Git.",
                    "No checkpoint is available for this message or conversation. Checkpoints require a Git project.",
                )
            }, theme));
        } else if self.has_nothing_to_restore() && !restored {
            body = body.child(review_note(pick(
                locale,
                "Nenhuma alteração desde o checkpoint.",
                "No changes since the checkpoint.",
            ), theme));
        } else if let Some((compared, cut)) = &self.patch
            && !restored
            && !self.restore_only
        {
            if *cut {
                body = body.child(review_note(pick(
                    locale,
                    "A comparação é extensa e foi abreviada. Abra o controle de versão para revisar os arquivos completos.",
                    "This large comparison was shortened. Open source control to review the complete files.",
                ), theme));
            }
            body = body.child(render_checkpoint_patch(compared, theme, cx));
        }
        body
    }

    fn render_footer(&self, locale: &str, restored: bool, blocked: bool, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let can_restore = self.can_restore() && !restored;
        let can_undo = self.undo_target().is_some();
        let is_cancel = self.confirming && can_restore;
        div()
            .mt(px(16.))
            .flex()
            .justify_end()
            .gap(px(8.))
            .child(
                Button::new("checkpoint-close")
                    .small()
                    .ghost()
                    .disabled(self.working)
                    .label(if is_cancel { pick(locale, "Cancelar", "Cancel") } else { pick(locale, "Fechar", "Close") })
                    .on_click(cx.listener(|this, _, window, cx| {
                        if this.confirming && !this.restore_only && !this.just_restored {
                            this.confirming = false;
                            cx.notify();
                        } else {
                            window.close_dialog(cx);
                        }
                    })),
            )
            .when(!self.confirming && !restored, |footer| {
                footer.child(
                    kit::icon_button("checkpoint-refresh", "RefreshCw", pick(locale, "Atualizar comparação", "Refresh comparison"), theme)
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.load(cx);
                            cx.notify();
                        })),
                )
            })
            .when(can_undo, |footer| footer.child(self.render_undo(locale, restored, blocked, cx)))
            .when(can_restore, |footer| footer.child(self.render_restore(locale, blocked, cx)))
    }

    fn render_undo(&self, locale: &str, restored: bool, blocked: bool, cx: &mut Context<Self>) -> Button {
        Button::new("checkpoint-undo")
            .small()
            .outline()
            .disabled(self.working || blocked)
            .label(if restored { pick(locale, "Desfazer", "Undo") } else { pick(locale, "Desfazer restauração", "Undo restore") })
            .on_click(cx.listener(|this, _, window, cx| this.restore(true, window, cx)))
    }

    fn render_restore(&self, locale: &str, blocked: bool, cx: &mut Context<Self>) -> Button {
        let label = if self.confirming {
            pick(locale, "Restaurar", "Restore")
        } else {
            pick(locale, "Restaurar checkpoint…", "Restore checkpoint…")
        };
        Button::new("checkpoint-restore")
            .small()
            .when(self.confirming, |button| button.primary())
            .disabled(self.working || (blocked && self.confirming))
            .label(label)
            .on_click(cx.listener(|this, _, window, cx| {
                if this.confirming {
                    this.restore(false, window, cx);
                } else {
                    this.confirming = true;
                    cx.notify();
                }
            }))
    }
}

fn restore_backups(checkpoints: &[Value]) -> Vec<Value> {
    checkpoints.iter().filter(|item| item["undoesRestore"] == true).cloned().collect()
}

fn backup_of_shown_folder<'a>(backups: &'a [Value], shown_root: Option<&Value>) -> Option<&'a Value> {
    let root = shown_root.or_else(|| backups.first().map(|backup| &backup["rootId"]))?;
    if shown_root.is_none() && backups.iter().any(|backup| backup["rootId"] != *root) {
        return None;
    }
    backups
        .iter()
        .filter(|backup| backup["rootId"] == *root)
        .max_by_key(|backup| field(backup, "createdAt"))
}

fn is_offered(checkpoint: &Value, message: Option<i64>) -> bool {
    message.is_none_or(|message| checkpoint["messageId"] == message)
}

fn review_note(text: &'static str, theme: &Theme) -> Div {
    div().mt(px(8.)).text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(text)
}

fn render_checkpoint_patch(compared: &Compared, theme: &Theme, cx: &mut App) -> Div {
    let frame = div().mt(px(12.)).h(CHECKPOINT_PATCH_HEIGHT).rounded(theme.radius).border_1().border_color(theme.line).overflow_hidden();
    match compared {
        Compared::Unchanged => div(),
        Compared::Parsed(state, comments) => {
            frame.child(LineComments::wire(comments, Diff::new(state), Vec::new(), |_, _, _| div().into_any_element(), cx).size_full())
        }
        Compared::Raw(text) => frame.child(
            div()
                .id("checkpoint-patch")
                .size_full()
                .overflow_scroll()
                .p(px(8.))
                .bg(theme.surface)
                .font_family(theme.mono.clone())
                .text_size(theme.text_code.size)
                .line_height(theme.text_code.line)
                .text_color(theme.muted)
                .child(text.clone()),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::{Compared, backup_of_shown_folder, is_offered, is_restore_useful, list_input, restore_backups};
    use serde_json::json;

    #[test]
    fn a_reopened_dialog_offers_the_undo_of_the_last_restore_of_the_shown_folder() {
        let checkpoints = [
            json!({"ref": "a/1", "rootId": "r", "messageId": 7, "createdAt": "2026-12-16T10:00:00Z"}),
            json!({"ref": "a/2", "rootId": "r", "createdAt": "2026-12-16T11:00:00Z", "undoesRestore": true}),
            json!({"ref": "a/3", "rootId": "other", "createdAt": "2026-12-16T12:00:00Z", "undoesRestore": true}),
        ];
        let backups = restore_backups(&checkpoints);
        let offered = |root: Option<&str>| {
            let root = root.map(|root| json!(root));
            backup_of_shown_folder(&backups, root.as_ref()).map(|backup| backup["ref"].clone())
        };
        assert_eq!(offered(Some("r")), Some(json!("a/2")));
        assert_eq!(offered(Some("other")), Some(json!("a/3")));
        assert_eq!(offered(Some("untouched")), None);
        assert_eq!(offered(None), None);
        assert_eq!(backup_of_shown_folder(&backups[..1], None), Some(&backups[0]));
        assert!(is_offered(&checkpoints[0], Some(7)) && !is_offered(&checkpoints[1], Some(7)));
        assert!(is_offered(&checkpoints[1], None));
    }

    #[test]
    fn restore_is_offered_only_when_something_would_change() {
        assert!(!is_restore_useful(Some(&Compared::Unchanged), false));
        assert!(!is_restore_useful(None, false));
        assert!(is_restore_useful(Some(&Compared::Raw("+a".into())), false));
        assert!(is_restore_useful(None, true));
    }

    #[test]
    fn listing_every_checkpoint_sends_no_message_id() {
        assert_eq!(list_input(None), json!({}));
        assert_eq!(list_input(Some(7)), json!({ "messageId": 7 }));
    }
}
