use std::collections::HashMap;

use gpui_kit::component::{Disableable as _, WindowExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::ui::{Tone, button};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::Model;
use crate::design::theme::Theme;

mod diff;

use diff::{Hunk, LineKind, diff_history, hunks, restore_hunk};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    Unavailable,
    Changed,
    Dirty,
}

pub enum Restored {
    Done,
    Failed(Failure),
}

#[derive(Clone, Debug, PartialEq)]
struct Round {
    number: u64,
    root: String,
    session_title: String,
}

#[derive(Debug, PartialEq)]
struct Revision {
    id: String,
    saved_at: f64,
    size: u64,
    round: Option<Round>,
}

fn saves(saved_revisions: &[Value]) -> Vec<Revision> {
    saved_revisions
        .iter()
        .filter_map(|revision_json| {
            Some(Revision {
                id: revision_json.get("id")?.as_str()?.to_owned(),
                saved_at: revision_json.get("savedAt").and_then(Value::as_f64).unwrap_or(0.),
                size: revision_json.get("size").and_then(Value::as_u64).unwrap_or(0),
                round: None,
            })
        })
        .collect()
}

fn rounds(agent_rounds: &[Value]) -> Vec<Revision> {
    agent_rounds
        .iter()
        .filter_map(|revision_json| {
            let created_at = chrono::DateTime::parse_from_rfc3339(revision_json.get("createdAt")?.as_str()?).ok()?;
            Some(Revision {
                id: revision_json.get("checkpointRef")?.as_str()?.to_owned(),
                saved_at: created_at.timestamp_millis() as f64,
                size: 0,
                round: Some(Round {
                    number: revision_json.get("number")?.as_u64()?,
                    root: revision_json.get("rootId")?.as_str()?.to_owned(),
                    session_title: revision_json.get("sessionTitle").and_then(Value::as_str).unwrap_or_default().to_owned(),
                }),
            })
        })
        .collect()
}

fn merge(mut saves: Vec<Revision>, rounds: Vec<Revision>) -> Vec<Revision> {
    saves.extend(rounds);
    saves.sort_by(|left, right| right.saved_at.total_cmp(&left.saved_at).then(left.round.is_some().cmp(&right.round.is_some())));
    saves
}

pub struct HistoryView {
    model: Entity<Model>,
    path: String,
    current: String,
    blocked: bool,
    ui_locale: &'static str,
    list: Option<Vec<Revision>>,
    selected: Option<String>,
    text: Option<Option<String>>,
    diff: Vec<(LineKind, String)>,
    failure: Option<Failure>,
    confirming: bool,
    restore: Box<dyn Fn(String, &mut Window, &mut App) -> Restored>,
    restore_part: Box<dyn Fn(String, &mut Window, &mut App) -> Restored>,
    hunks: Vec<Hunk>,
}

impl HistoryView {
    pub fn new(
        model: Entity<Model>,
        path: String,
        current: String,
        blocked: bool,
        restore: Box<dyn Fn(String, &mut Window, &mut App) -> Restored>,
        restore_part: Box<dyn Fn(String, &mut Window, &mut App) -> Restored>,
        cx: &mut Context<Self>,
    ) -> Self {
        let ui_locale = model.read(cx).store.locale();
        Self::load_revisions(&model, &path, cx);
        Self {
            model,
            path,
            current,
            blocked,
            ui_locale,
            list: None,
            selected: None,
            text: None,
            diff: Vec::new(),
            failure: None,
            confirming: false,
            restore,
            restore_part,
            hunks: Vec::new(),
        }
    }

    fn load_revisions(model: &Entity<Model>, path: &str, cx: &mut Context<Self>) {
        let saves_request = model.read(cx).call("fileHistoryList", json!({ "path": path }), cx);
        let rounds_request = model.read(cx).call("fileCheckpoints", json!({ "path": path }), cx);
        cx.spawn(async move |this, cx| {
            let (saved_revisions, agent_rounds) = (saves_request.await, rounds_request.await);
            this.update(cx, |this, cx| {
                match saved_revisions {
                    Ok(Value::Array(saved_revisions_json)) => {
                        let agent_rounds = agent_rounds.ok().and_then(|rounds_json| rounds_json.as_array().map(|rounds_json| rounds(rounds_json))).unwrap_or_default();
                        let revisions = merge(saves(&saved_revisions_json), agent_rounds);
                        let newest_id = revisions.first().map(|revision| revision.id.clone());
                        this.list = Some(revisions);
                        if let Some(id) = newest_id {
                            this.select(id, cx);
                        }
                    }
                    _ => this.failure = Some(Failure::Unavailable),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn select(&mut self, id: String, cx: &mut Context<Self>) {
        self.selected = Some(id.clone());
        self.text = None;
        self.confirming = false;
        if self.failure == Some(Failure::Unavailable) {
            self.failure = None;
        }
        self.hunks.clear();
        let round = self.list.iter().flatten().find(|revision| revision.id == id).and_then(|revision| revision.round.as_ref());
        let (command, input) = match round {
            Some(round) => ("readFileCheckpoint", json!({ "path": self.path, "rootId": round.root, "checkpointRef": id })),
            None => ("fileHistoryRead", json!({ "path": self.path, "id": id })),
        };
        let task = self.model.read(cx).call(command, input, cx);
        cx.spawn(async move |this, cx| {
            let reply = task.await;
            this.update(cx, |this, cx| {
                if this.selected.as_deref() != Some(&id) {
                    return;
                }
                match reply {
                    Ok(revision_json) => {
                        let text = revision_json.as_str().map(str::to_owned);
                        this.diff = match &text {
                            Some(text) if this.current.len() <= MAX_COMPARED_TEXT_BYTES => diff_history(text, &this.current),
                            _ => Vec::new(),
                        };
                        this.hunks = text.as_ref().map_or_else(Vec::new, |text| hunks(text, &this.current, &this.diff));
                        this.text = Some(text);
                    }
                    Err(_) => this.failure = Some(Failure::Unavailable),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    fn label(&self, key: &str) -> &'static str {
        let translate = |portuguese, english| pick(self.ui_locale, portuguese, english);
        match key {
            "revision" => translate("Revisões e rodadas do agente", "Revisions and agent rounds"),
            "hunk" => translate("Restaurar este trecho", "Restore this hunk"),
            "before" => translate("Antes da rodada", "Before round"),
            "loading" => translate("Carregando histórico…", "Loading history…"),
            "empty" => translate("Nenhuma revisão salva.", "No saved revisions yet."),
            "unavailable" => translate("Não foi possível carregar o histórico. Reabra para tentar novamente.", "Could not load this history. Reopen it to try again."),
            "expired" => translate("Esta revisão não está mais disponível.", "This revision is no longer available."),
            "identical" => translate("Esta revisão é igual ao texto do editor.", "This revision matches the editor text."),
            "compare" => translate("Comparação com o texto do editor ao abrir o histórico", "Comparison with the editor text when history was opened"),
            "removed" => translate("− Revisão salva", "− Saved revision"),
            "added" => translate("+ Texto do editor", "+ Editor text"),
            "omitted" => translate("Algumas linhas estão ocultas nesta comparação.", "Some lines are hidden in this comparison."),
            "dirty" => translate("Salve ou descarte as alterações pendentes antes de restaurar uma revisão.", "Save or discard your unsaved changes before restoring a revision."),
            "changed" => translate("O arquivo ou o editor mudou. Reabra o histórico para comparar de novo.", "The file or editor changed. Reopen history to compare again."),
            "restore" => translate("Restaurar no editor", "Restore in editor"),
            "confirm" => translate("Substituir o texto no editor por esta revisão? Salve para gravar no disco.", "Replace the editor text with this revision? Save to write it to disk."),
            _ => translate("Cancelar", "Cancel"),
        }
    }
}

impl HistoryView {
    fn restore_hunk_at(&mut self, at: usize, window: &mut Window, cx: &mut Context<Self>) {
        let (Some(Some(saved)), Some(hunk)) = (&self.text, self.hunks.get(at)) else { return };
        let text = restore_hunk(saved, &self.current, hunk);
        match (self.restore_part)(text, window, cx) {
            Restored::Done => window.close_dialog(cx),
            Restored::Failed(failure) => {
                self.failure = Some(failure);
                cx.notify();
            }
        }
    }
}

const MAX_COMPARED_TEXT_BYTES: usize = 512 * 1024;
const CLIPPED_DIFF_SIDE: usize = 300;

fn date(ms: f64) -> String {
    use chrono::{Local, TimeZone as _};
    Local.timestamp_millis_opt(ms as i64).single().map_or_else(String::new, |at| at.format("%d/%m/%Y %H:%M:%S").to_string())
}

impl Render for HistoryView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let muted = |text: &str| muted_text(text, &theme);
        let text = self.text.clone();
        let mut body = div().flex().flex_col().gap(px(12.)).min_w_0();
        if let Some(failure) = self.failure {
            let key = match failure {
                Failure::Unavailable => "unavailable",
                Failure::Changed => "changed",
                Failure::Dirty => "dirty",
            };
            body = body.child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.error).child(self.label(key)));
        }
        if self.blocked {
            body = body.child(muted(self.label("dirty")));
        }
        match &self.list {
            None if self.failure.is_none() => body = body.child(muted(self.label("loading"))),
            Some(list) if list.is_empty() => body = body.child(muted(self.label("empty"))),
            Some(list) => {
                body = body.child(self.revision_list(list, &theme, cx));
            }
            None => {}
        }
        match &text {
            None if self.selected.is_some() && self.failure.is_none() => body = body.child(muted(self.label("loading"))),
            Some(None) => body = body.child(muted(self.label("expired"))),
            Some(Some(text)) if *text == self.current => body = body.child(muted(self.label("identical"))),
            Some(Some(_)) => {
                body = body.child(self.comparison(&theme, cx));
            }
            _ => {}
        }
        div().flex().flex_col().gap(px(16.)).child(body).child(self.footer_buttons(&theme, cx))
    }
}

impl HistoryView {
    fn revision_list(&self, list: &[Revision], theme: &Theme, cx: &mut Context<Self>) -> Div {
        let rows: Vec<_> = list.iter().enumerate().map(|(index, revision)| self.revision_row(index, revision, theme, cx)).collect();
        div()
            .flex()
            .flex_col()
            .gap(px(4.))
            .child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).child(self.label("revision")))
            .child(div().id("revisions").max_h(px(120.)).overflow_y_scroll().px(px(6.)).children(rows))
    }

    fn revision_row(&self, index: usize, revision: &Revision, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let id = revision.id.clone();
        let is_chosen = self.selected.as_deref() == Some(&revision.id);
        div()
            .id(("revision", index))
            .relative()
            .min_h(theme.control.sm)
            .px(px(8.))
            .py(px(2.))
            .rounded(theme.radius_md)
            .cursor_pointer()
            .font_family(theme.mono.clone())
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .text_color(if is_chosen { theme.fg } else { theme.muted })
            .when(is_chosen, |this| this.bg(theme.chrome).child(super::ui::selection_marker(theme)))
            .hover(|style| style.bg(theme.hover))
            .active(|style| style.bg(theme.active))
            .flex()
            .items_center()
            .gap(px(6.))
            .child(kit::icon(if revision.round.is_some() { "Bot" } else { "Save" }, theme.icon.sm, if revision.round.is_some() { theme.accent } else { theme.subtle }))
            .child(match &revision.round {
                Some(round) => format!("{} · {} {} · {}", date(revision.saved_at), self.label("before"), round.number, round.session_title),
                None => format!("{} · {} B", date(revision.saved_at), revision.size),
            })
            .on_click(cx.listener(move |this, _, _, cx| this.select(id.clone(), cx)))
    }

    fn is_diff_clipped(&self) -> bool {
        self.diff.len() > 2 * CLIPPED_DIFF_SIDE
    }

    fn comparison(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let muted = |text: &str| muted_text(text, theme);
        div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .min_w_0()
            .child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).child(self.label("compare")))
            .child(
                div()
                    .flex()
                    .gap(px(16.))
                    .text_size(theme.text_sm.size)
                    .line_height(theme.text_sm.line)
                    .child(div().text_color(theme.error).child(self.label("removed")))
                    .child(div().text_color(theme.success).child(self.label("added"))),
            )
            .child(
                div()
                    .id("history-diff")
                    .max_h(px(360.))
                    .overflow_scroll()
                    .rounded(theme.radius)
                    .bg(theme.surface)
                    .py(px(4.))
                    .font_family(theme.mono.clone())
                    .text_size(theme.text_code.size)
                    .line_height(theme.text_code.line)
                    .children(self.diff_rows(theme, cx)),
            )
            .when(self.is_diff_clipped() || self.current.len() > MAX_COMPARED_TEXT_BYTES, |this| this.child(muted(self.label("omitted"))))
    }

    fn diff_rows(&self, theme: &Theme, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let hunk_at_line: HashMap<usize, usize> = self.hunks.iter().enumerate().map(|(position, hunk)| (hunk.row, position)).collect();
        let is_clipped = self.is_diff_clipped();
        let numbered = || self.diff.iter().enumerate();
        let shown: Vec<Option<(usize, &(LineKind, String))>> = if is_clipped {
            numbered().take(CLIPPED_DIFF_SIDE).map(Some).chain([None]).chain(numbered().skip(self.diff.len() - CLIPPED_DIFF_SIDE).map(Some)).collect()
        } else {
            numbered().map(Some).collect()
        };
        let mut rows: Vec<AnyElement> = Vec::new();
        for line in shown {
            if let Some((row, _)) = line
                && let Some(&position) = hunk_at_line.get(&row)
            {
                rows.push(
                    div()
                        .flex()
                        .px(px(8.))
                        .py(px(2.))
                        .child(
                            button(("history-hunk", position), self.label("hunk"), Tone::Default, true, theme)
                                .on_click(cx.listener(move |this, _, window, cx| this.restore_hunk_at(position, window, cx))),
                        )
                        .into_any_element(),
                );
            }
            rows.push(diff_line(line, theme));
        }
        rows
    }

    fn footer_buttons(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let text = self.text.clone();
        let muted = |text: &str| muted_text(text, theme);
        let restorable = !self.blocked
            && self.failure != Some(Failure::Changed)
            && matches!(&text, Some(Some(text)) if *text != self.current);
        div()
            .flex()
            .flex_wrap()
            .items_center()
            .justify_end()
            .gap(px(8.))
            .when(self.confirming, |this| this.child(div().mr_auto().child(muted(self.label("confirm")))))
            .child(button("history-cancel", self.label("cancel"), Tone::Default, false, theme).on_click(cx.listener(
                |this, _, window, cx| {
                    if this.confirming {
                        this.confirming = false;
                        cx.notify();
                    } else {
                        window.close_dialog(cx);
                    }
                },
            )))
            .child(
                button(
                    "history-restore",
                    self.label("restore"),
                    if self.confirming { Tone::Danger } else { Tone::Primary },
                    false,
                    theme,
                )
                .disabled(!restorable)
                .when(restorable, |button| button.on_click(cx.listener(|this, _, window, cx| this.confirm_restore(window, cx)))),
            )
    }

    fn confirm_restore(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Some(text)) = self.text.clone() else { return };
        if !self.confirming {
            self.confirming = true;
            cx.notify();
            return;
        }
        self.confirming = false;
        match (self.restore)(text, window, cx) {
            Restored::Done => window.close_dialog(cx),
            Restored::Failed(failure) => {
                self.failure = Some(failure);
                cx.notify();
            }
        }
    }
}

fn muted_text(text: &str, theme: &Theme) -> Div {
    div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(text.to_owned())
}

fn diff_line(line: Option<(usize, &(LineKind, String))>, theme: &Theme) -> AnyElement {
    match line {
        None => div().px(px(8.)).text_color(theme.muted).child("…"),
        Some((_, (kind, text))) => {
            let (mark, background) = match kind {
                LineKind::Removed => ("− ", Some(theme.error.opacity(0.1))),
                LineKind::Added => ("+ ", Some(theme.success.opacity(0.1))),
                LineKind::Context => ("  ", None),
            };
            div()
                .px(px(8.))
                .whitespace_nowrap()
                .when_some(background, |this, background| this.bg(background))
                .child(format!("{mark}{}", text.trim_end_matches(['\n', '\r'])))
        }
    }
    .into_any_element()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{LineKind, diff_history, hunks, merge, restore_hunk, rounds, saves};

    #[test]
    fn saves_and_rounds_make_one_list_newest_first() {
        let saved = saves(&[json!({ "id": "s2", "savedAt": 3_000, "size": 1 }), json!({ "id": "s1", "savedAt": 1_000, "size": 1 })]);
        let agent = rounds(&[
            json!({ "checkpointRef": "r2", "rootId": "a", "number": 2, "createdAt": "1970-01-01T00:00:03Z", "sessionTitle": "S" }),
            json!({ "checkpointRef": "r1", "rootId": "a", "number": 1, "createdAt": "1970-01-01T00:00:02+00:00", "sessionTitle": "S" }),
        ]);
        let ids: Vec<String> = merge(saved, agent).into_iter().map(|revision| revision.id).collect();
        assert_eq!(ids, ["s2", "r2", "r1", "s1"]);
    }

    #[test]
    fn restoring_one_hunk_preserves_edits_in_other_hunks() {
        let saved = "1\n2\n3\n4\nold\n6\n7\n8\n9\n10\ngone\n11\n";
        let current = "1\n2\n3\n4\nnew\n6\n7\n8\n9\n10\n11\nadded\n";
        let found = hunks(saved, current, &diff_history(saved, current));
        assert_eq!(found.len(), 3);
        assert_eq!(restore_hunk(saved, current, &found[0]), current.replace("new", "old"));
        assert_eq!(restore_hunk(saved, current, &found[1]), current.replace("10\n", "10\ngone\n"));
        assert_eq!(restore_hunk(saved, current, &found[2]), current.replace("added\n", ""));
        for (saved, current) in [("a\nb", "a\n"), ("a\n", "a\nb"), ("a\nb\n", "a\nb"), ("x\nc\n", "c\n")] {
            let found = hunks(saved, current, &diff_history(saved, current));
            assert_eq!(restore_hunk(saved, current, &found[0]), saved, "{saved:?} {current:?}");
        }
    }

    #[test]
    fn diffs_keep_three_lines_of_context_and_mark_changes() {
        assert!(diff_history("a\n", "a\n").is_empty());
        let rows = diff_history("1\n2\n3\n4\n5\nold\n6\n", "1\n2\n3\n4\n5\nnew\n6\n");
        let kinds: Vec<_> = rows.iter().map(|(kind, text)| (*kind, text.trim_end().to_owned())).collect();
        assert_eq!(
            kinds,
            [
                (LineKind::Context, "3".into()),
                (LineKind::Context, "4".into()),
                (LineKind::Context, "5".into()),
                (LineKind::Removed, "old".into()),
                (LineKind::Added, "new".into()),
                (LineKind::Context, "6".into()),
            ]
        );
        let kinds = |rows: Vec<(LineKind, String)>| rows.into_iter().map(|(kind, _)| kind).collect::<Vec<_>>();
        assert_eq!(kinds(diff_history("a\nc", "a\nb\nc")), [LineKind::Context, LineKind::Added, LineKind::Context]);
        assert_eq!(kinds(diff_history("a\nb", "a\nb\n")), [LineKind::Context, LineKind::Removed, LineKind::Added]);
    }

    #[test]
    fn large_blocks_fall_back_to_a_replacement() {
        let before: String = (0..600).map(|line| format!("a{line}\n")).collect();
        let after: String = (0..600).map(|line| format!("b{line}\n")).collect();
        let rows = diff_history(&before, &after);
        assert_eq!(rows.len(), 1200);
        assert!(rows[..600].iter().all(|(kind, _)| *kind == LineKind::Removed));
    }
}
