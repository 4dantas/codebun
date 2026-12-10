use crate::design::kit;
use gpui_kit::component::Icon;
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
    Parsed(Entity<DiffState>, Entity<LineComments>),
    Raw(SharedString),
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
    backup: Option<Value>,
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
    let locale: &'static str = if model.read(cx).store.locale() == "pt" { "pt" } else { "en" };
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
            backup: None,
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
                        let list = list.as_array().cloned().unwrap_or_default();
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

    fn compare(&mut self, cx: &mut Context<Self>) {
        self.patch = None;
        self.error = None;
        if self.restore_only {
            return;
        }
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

    fn restore(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let undo = self.backup.is_some();
        let Some(checkpoint) = self.backup.as_ref().or_else(|| self.target()) else { return };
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
                        if undo {
                            window.close_dialog(cx);
                        } else {
                            this.backup = Some(json!({ "ref": result["backup"]["ref"], "rootId": root }));
                        }
                    }
                    Ok(result) => {
                        let locale = this.model.read(cx).store.locale().to_owned();
                        let fallback = pick(
                            &locale,
                            "Não foi possível concluir. Inspecione os arquivos antes de continuar.",
                            "Could not finish. Inspect the files before continuing.",
                        );
                        this.error = Some(result["message"].as_str().unwrap_or(fallback).to_owned().into());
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
        let restored = self.backup.is_some();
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
        } else if self.confirming && self.target().is_some() {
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
            body = body.child(div().mt(px(8.)).text_size(theme.text_sm.size).text_color(theme.error).child(error.clone()));
        } else if self.items.is_none() || (!self.restore_only && has_checkpoints && self.patch.is_none()) {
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
        } else if let Some((compared, cut)) = &self.patch
            && !restored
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
        let can_restore = self.target().is_some() || restored;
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
                    .label(if self.confirming && !restored { pick(locale, "Cancelar", "Cancel") } else { pick(locale, "Fechar", "Close") })
                    .on_click(cx.listener(|this, _, window, cx| {
                        if this.confirming && !this.restore_only && this.backup.is_none() {
                            this.confirming = false;
                            cx.notify();
                        } else {
                            window.close_dialog(cx);
                        }
                    })),
            )
            .when(!self.confirming && !restored, |footer| {
                footer.child(
                    Button::new("checkpoint-refresh")
                        .small()
                        .ghost()
                        .icon(Icon::default().path(kit::icon_path("RefreshCw")).text_color(theme.muted))
                        .tooltip(pick(locale, "Atualizar comparação", "Refresh comparison"))
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.load(cx);
                            cx.notify();
                        })),
                )
            })
            .when(can_restore, |footer| footer.child(self.render_restore(locale, restored, blocked, cx)))
    }

    fn render_restore(&self, locale: &str, restored: bool, blocked: bool, cx: &mut Context<Self>) -> Button {
        let label = if restored {
            pick(locale, "Desfazer", "Undo")
        } else if self.confirming {
            pick(locale, "Restaurar", "Restore")
        } else {
            pick(locale, "Restaurar checkpoint…", "Restore checkpoint…")
        };
        Button::new("checkpoint-restore")
            .small()
            .when(self.confirming && !restored, |button| button.primary())
            .disabled(self.working || (blocked && (self.confirming || restored)))
            .label(label)
            .on_click(cx.listener(|this, _, window, cx| {
                if this.confirming || this.backup.is_some() {
                    this.restore(window, cx);
                } else {
                    this.confirming = true;
                    cx.notify();
                }
            }))
    }
}

fn review_note(text: &'static str, theme: &Theme) -> Div {
    div().mt(px(8.)).text_size(theme.text_sm.size).text_color(theme.muted).child(text)
}

fn render_checkpoint_patch(compared: &Compared, theme: &Theme, cx: &mut App) -> Div {
    let frame = div().mt(px(12.)).h(CHECKPOINT_PATCH_HEIGHT).rounded(theme.radius).border_1().border_color(theme.line_subtle).overflow_hidden();
    match compared {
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
                .text_color(theme.muted)
                .child(text.clone()),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::list_input;
    use serde_json::json;

    #[test]
    fn listing_every_checkpoint_sends_no_message_id() {
        assert_eq!(list_input(None), json!({}));
        assert_eq!(list_input(Some(7)), json!({ "messageId": 7 }));
    }
}
