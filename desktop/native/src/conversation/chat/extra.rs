use crate::design::ViewStyle;
use std::sync::Arc;
use crate::host::store::Message;
use crate::design::glyph::Glyph;
use crate::design::kit;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::json;

use super::ChatView;
use super::links::{ChangedFile, changed_files};
use super::prefs::{self, Prefs};
use crate::conversation::agent::context::{basename, dirname, split_references};
use crate::conversation::agent::signal;
use crate::design::i18n::pick;
use crate::design::theme::Theme;

#[derive(Default)]
pub struct Extras {
    changed: Vec<ChangedFile>,
    activities: Vec<Arc<Message>>,
    turn: Option<i64>,
    root: String,
    changes_open: bool,
    pins_open: bool,
}

impl ChatView {
    pub(super) fn sync_changed(&mut self, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let workspace = &store.snapshot["conversation"]["workspace"];
        let folders = workspace["folders"].as_array().map_or(&[][..], Vec::as_slice);
        let root = folders
            .iter()
            .find(|folder| folder["id"] == workspace["activeRootId"])
            .or(folders.first())
            .and_then(|folder| folder["path"].as_str())
            .unwrap_or_default()
            .to_owned();
        let first = store.rows.iter().rposition(|row| row.role == "user" && row.sender.is_none()).unwrap_or(0);
        let turn = store.rows.get(first).map(|row| row.id);
        let activities = store.rows[first..].iter().filter(|row| row.role == "activity");
        let unchanged = self.extras.turn == turn && self.extras.root == root
            && self.extras.activities.iter().map(Arc::as_ptr).eq(activities.clone().map(Arc::as_ptr));
        if unchanged {
            return;
        }
        self.extras.activities = activities.cloned().collect();
        let changed = changed_files(&self.extras.activities, &root);
        if changed != self.extras.changed || root != self.extras.root || turn != self.extras.turn {
            if turn != self.extras.turn { self.extras.changes_open = false; }
            self.extras.turn = turn;
            self.extras.changed = changed;
            self.extras.root = root;
            self.remeasure_last(cx);
        }
    }

    fn remeasure_last(&mut self, cx: &mut Context<Self>) {
        let count = self.slots.len();
        if count > 0 {
            self.scroller.update(cx, |list, cx| list.remeasure_items(count - 1..count, cx));
        }
        cx.notify();
    }

    pub(super) fn file_summary(&self, chat: &Entity<Self>, cx: &App) -> Option<Div> {
        let files = &self.extras.changed;
        if files.is_empty() {
            return None;
        }
        let theme = Theme::global(cx);
        let locale = self.locale;
        let open = self.extras.changes_open;
        let head = self.render_changes_header(chat, files, open, ViewStyle { locale, theme });
        let rows = open.then(|| {
            div().flex().flex_col().gap(px(2.)).pb(px(4.)).children(
                files.iter().enumerate().map(|(index, file)| self.render_changed_file(index, file, locale, theme)),
            )
        });
        Some(
            div()
                .mt(px(16.))
                .px(px(8.))
                .py(px(4.))
                .rounded(theme.radius_xl)
                .border_1()
                .border_color(theme.line_subtle)
                .bg(theme.surface)
                .text_size(theme.text_sm.size)
                .child(head)
                .children(rows),
        )
    }

    fn render_changes_header(
        &self,
        chat: &Entity<Self>,
        files: &[ChangedFile],
        open: bool,
        ViewStyle { locale, theme }: ViewStyle<'_, '_>,
    ) -> Div {
        let created = files.iter().filter(|file| file.created).count();
        let edited = files.len() - created;
        let heading = SharedString::from(match (files.len(), locale) {
            (1, "pt") => "1 arquivo alterado".to_owned(),
            (1, "es") => "1 archivo modificado".to_owned(),
            (1, "fr") => "1 fichier modifié".to_owned(),
            (1, "de") => "1 Datei geändert".to_owned(),
            (count, "pt") => format!("{count} arquivos alterados"),
            (count, "es") => format!("{count} archivos modificados"),
            (count, "fr") => format!("{count} fichiers modifiés"),
            (count, "de") => format!("{count} Dateien geändert"),
            (1, _) => "1 file changed".to_owned(),
            (count, _) => format!("{count} files changed"),
        });
        let chat = chat.clone();
        let model = self.model.clone();
        let side = model.clone();
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .child(
                div()
                    .id("changes-summary")
                    .flex()
                    .flex_1()
                    .min_w_0()
                    .items_center()
                    .gap(px(8.))
                    .h(theme.control.sm)
                    .px(px(4.))
                    .cursor_pointer()
                    .tooltip(crate::design::key_badge::plain_tooltip(heading))
                    .child(kit::icon("FileDiff", theme.icon.sm, theme.warning))
                    .child(div().flex_1().min_w_0().font_weight(FontWeight::MEDIUM).child(files.len().to_string()))
                    .child(
                        div()
                            .flex()
                            .gap(px(8.))
                            .font_family(theme.mono.clone())
                            .text_size(theme.text_xs.size)
                            .line_height(theme.text_xs.line)
                            .when(edited > 0, |element| {
                                element.child(render_change_count(
                                    "changes-edited",
                                    ChangeCount {
                                        mark: kit::icon("Pencil", theme.icon.xs, theme.warning),
                                        count: edited,
                                        color: theme.warning,
                                        singular: pick(locale, "editado", "edited"),
                                        plural: pick(locale, "editados", "edited"),
                                    },
                                ))
                            })
                            .when(created > 0, |element| {
                                element.child(render_change_count(
                                    "changes-created",
                                    ChangeCount {
                                        mark: kit::icon("FilePlus", theme.icon.xs, theme.success),
                                        count: created,
                                        color: theme.success,
                                        singular: pick(locale, "criado", "created"),
                                        plural: pick(locale, "criados", "created"),
                                    },
                                ))
                            }),
                    )
                    .child(kit::icon(if open { "ChevronUp" } else { "ChevronDown" }, theme.icon.xs, theme.subtle))
                    .on_click(move |_, _, cx| {
                        chat.update(cx, |this, cx| {
                            this.extras.changes_open = !this.extras.changes_open;
                            this.remeasure_last(cx);
                        })
                    }),
            )
            .child(kit::icon_button("changes-side", "PanelRight", pick(locale, "Comparar sessão no painel", "Compare session in panel"), theme)
                .on_click(move |_, _, cx| signal(&side, "changes", json!({}), cx)))
            .child(
                kit::icon_button("changes-review", "GitCompareArrows", pick(locale, "Revisar alterações", "Review changes"), theme)
                    .on_click(move |_, window, cx| crate::conversation::agent::review::open(&model, None, window, cx)),
            )
    }

    fn render_changed_file(&self, index: usize, file: &ChangedFile, locale: &str, theme: &Theme) -> Stateful<Div> {
        let shown = file.path.strip_prefix(&format!("{}/", self.extras.root)).unwrap_or(&file.path);
        let (model, path) = (self.model.clone(), file.path.clone());
        div()
            .id(("changed", index))
            .flex()
            .items_center()
            .gap(px(8.))
            .min_h(theme.control.sm)
            .px(px(8.))
            .rounded(theme.radius_md)
            .cursor_pointer()
            .hover(|style| style.bg(theme.hover))
            .child(kit::icon("FileText", theme.icon.sm, theme.subtle))
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_w_0()
                    .gap(px(6.))
                    .font_family(theme.mono.clone())
                    .text_size(theme.text_xs.size)
                    .child(div().flex_shrink_0().child(basename(shown).to_owned()))
                    .child(div().min_w_0().truncate().text_color(theme.subtle).child(dirname(shown).to_owned())),
            )
            .child({
                let (glyph, color, hint) = if file.created {
                    ("FilePlus", theme.success, pick(locale, "Criado", "Created"))
                } else {
                    ("Pencil", theme.warning, pick(locale, "Editado", "Edited"))
                };
                div()
                    .id(("changed-kind", index))
                    .tooltip(crate::design::key_badge::plain_tooltip(hint))
                    .child(kit::icon(glyph, theme.icon.xs, color))
            })
            .on_click(move |_, _, cx| signal(&model, "file", json!({ "path": path }), cx))
    }

    pub(super) fn pinned(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        let conversation = self.conversation.clone()?;
        let pins = cx.try_global::<Prefs>()?.pins(&conversation).to_vec();
        if pins.is_empty() {
            return None;
        }
        let locale = self.locale;
        let open = self.extras.pins_open;
        let count = pins.len();
        let title = SharedString::from(match (count, locale) {
            (1, "pt") => "1 mensagem fixada".to_owned(),
            (1, "es") => "1 mensaje fijado".to_owned(),
            (1, "fr") => "1 message épinglé".to_owned(),
            (1, "de") => "1 angeheftete Nachricht".to_owned(),
            (n, "pt") => format!("{n} mensagens fixadas"),
            (n, "es") => format!("{n} mensajes fijados"),
            (n, "fr") => format!("{n} messages épinglés"),
            (count, "de") => format!("{count} angeheftete Nachrichten"),
            (1, _) => "1 pinned message".to_owned(),
            (n, _) => format!("{n} pinned messages"),
        });
        let rows: Vec<_> = pins
            .iter()
            .filter(|_| open)
            .map(|&id| {
                let row = self.model.read(cx).store.rows.iter().find(|row| row.id == id);
                let label = row.map_or_else(
                    || format!("{} {id}", pick(locale, "Mensagem ainda não carregada:", "Message not loaded yet:")),
                    |row| split_references(&row.text).0.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(220).collect(),
                );
                let conversation = conversation.clone();
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .child(
                        div()
                            .id(("pin", id as usize))
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .cursor_pointer()
                            .hover(|style| style.text_color(theme.fg))
                            .child(label)
                            .on_click(cx.listener(move |this, _, _, cx| this.reveal(id, cx))),
                    )
                    .child(
                        kit::icon_button(("unpin", id as usize), "X", pick(locale, "Desafixar mensagem", "Unpin message"), theme)
                            .on_click(move |_, _, cx| prefs::change(cx, |prefs| prefs.toggle_pin(&conversation, id))),
                    )
            })
            .collect();
        Some(
            div()
                .flex_shrink_0()
                .px(px(12.))
                .py(px(4.))
                .border_b_1()
                .border_color(theme.line_subtle)
                .text_size(theme.text_sm.size)
                .text_color(theme.muted)
                .child(
                    div()
                        .id("pins")
                        .flex()
                        .items_center()
                        .gap(px(6.))
                        .h(theme.control.xs)
                        .cursor_pointer()
                        .child(kit::icon("Pin", theme.icon.xs, theme.accent))
                        .tooltip(crate::design::key_badge::plain_tooltip(title))
                        .child(count.to_string())
                        .child(kit::icon(if open { "ChevronUp" } else { "ChevronDown" }, theme.icon.xs, theme.subtle))
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.extras.pins_open = !this.extras.pins_open;
                            cx.notify();
                        })),
                )
                .child(div().id("pin-list").max_h(px(160.)).overflow_y_scroll().children(rows)),
        )
    }
}

struct ChangeCount<'a> {
    mark: Glyph,
    count: usize,
    color: Hsla,
    singular: &'a str,
    plural: &'a str,
}

fn render_change_count(
    key: &'static str,
    ChangeCount { mark, count, color, singular, plural }: ChangeCount<'_>,
) -> Stateful<Div> {
    let hint = SharedString::from(format!("{count} {}", if count == 1 { singular } else { plural }));
    div()
        .id(key)
        .flex()
        .items_center()
        .gap(px(4.))
        .text_color(color)
        .tooltip(crate::design::key_badge::plain_tooltip(hint))
        .child(mark)
        .child(count.to_string())
}
