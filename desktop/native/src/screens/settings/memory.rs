use crate::design::{ViewStyle, WindowScope};
use crate::design::art::EmptyState;
use crate::screens::extensions::ui::IconButtonLabel;
use crate::screens::settings::ui::SettingsRequest;
use gpui_kit::component::button::{ButtonVariant, ButtonVariants as _};
use gpui_kit::component::dialog::{DialogButtonProps, DialogFooter};
use gpui_kit::component::input::{Input, InputState, Textarea, TextareaState};
use gpui_kit::component::notification::Notification;
use gpui_kit::component::switch::Switch;
use gpui_kit::component::{Disableable as _, WindowExt as _};
use gpui_kit::*;
use serde_json::{Value, json};

use super::ui;
use crate::design::art::{self, Art};
use crate::design::i18n::pick;
use crate::design::scope_select::{ScopeChoice, ScopeSelect};
use crate::host::model::{Model, ModelEvent};
use crate::shell::scope_choices::{applies_to_label, current_project_name};
use crate::shell::text_at;
use crate::design::theme::Theme;

const SUMMARY_MAX: usize = 240;
const BODY_MAX: usize = 16_000;

fn memory_save_input(scope: &str, note: Option<&Value>, summary: &str, body: &str) -> Option<Value> {
    if summary.trim().is_empty() {
        return None;
    }
    let cut = |text: &str, max| text.chars().take(max).collect::<String>();
    let mut input = json!({"scope": scope, "summary": cut(summary, SUMMARY_MAX), "body": cut(body, BODY_MAX)});
    if let Some(note) = note {
        input["id"] = note["id"].clone();
        input["revision"] = note["updatedAt"].clone();
    }
    Some(input)
}

pub struct Memory {
    model: Entity<Model>,
    scope: SharedString,
    memory_list: Option<Value>,
    is_busy: bool,
    error: Option<String>,
    request_generation: u64,
    workspace: String,
    _changes: Subscription,
}

fn workspace_key(model: &Entity<Model>, cx: &App) -> String {
    let store = &model.read(cx).store;
    format!("{}:{}", text_at(store, "/conversation/workspace/id"), text_at(store, "/conversation/workspace/activeRootId"))
}

impl Memory {
    pub fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let _changes = cx.subscribe_in(&model, window, |this, model, event: &ModelEvent, window, cx| {
            if let ModelEvent::Changed(changed) = event
                && (changed.snapshot || changed.ui)
            {
                let workspace = workspace_key(model, cx);
                if workspace != this.workspace {
                    this.workspace = workspace;
                    this.refresh(window, cx);
                }
                cx.notify();
            }
        });
        let workspace = workspace_key(&model, cx);
        let mut this = Self { model, scope: "project".into(), memory_list: None, is_busy: false, error: None, request_generation: 0, workspace, _changes };
        this.refresh(window, cx);
        this
    }

    fn refresh(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.request_generation += 1;
        self.memory_list = None;
        self.is_busy = false;
        self.send_memory_request("memoryList", json!({"scope": self.scope.as_ref()}), None, WindowScope { window, cx });
    }

    fn send_memory_request(
        &mut self,
        command: &str,
        input: Value,
        saved_notice: Option<&'static str>,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) {
        let generation = self.request_generation;
        self.error = None;
        ui::request(SettingsRequest { model: &self.model, command, input }, window, cx, move |this, answer, window, cx| {
            if this.request_generation != generation {
                return;
            }
            this.is_busy = false;
            match answer {
                Ok(data) if data.is_object() => {
                    this.memory_list = Some(data);
                    if let Some(text) = saved_notice {
                        window.close_dialog(cx);
                        window.push_notification(Notification::info(text), cx);
                    }
                }
                Ok(_) => {}
                Err(error) => {
                    if saved_notice.is_some() {
                        ui::toast_error(error.clone(), window, cx);
                    }
                    this.error = Some(error);
                }
            }
        });
        cx.notify();
    }

    fn mutate_if_idle(
        &mut self,
        command: &str,
        input: Value,
        saved_notice: Option<&'static str>,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) {
        if self.is_busy {
            return;
        }
        self.send_memory_request(command, input, saved_notice, WindowScope { window, cx });
        self.is_busy = true;
    }

    fn open_note_dialog(&mut self, note: Option<Value>, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.model.read(cx).store.locale().to_owned();
        let locale_code = locale.as_str();
        let title = if note.is_some() { pick(locale_code, "Editar", "Edit") } else { pick(locale_code, "Nova nota", "New note") };
        let (save, cancel) = (pick(locale_code, "Salvar", "Save"), pick(locale_code, "Cancelar", "Cancel"));
        let (summary_label, body_label, saved_notice) = (pick(locale_code, "Nota", "Note"), pick(locale_code, "Detalhes", "Details"), pick(locale_code, "Nota salva.", "Note saved."));
        let text = |key: &str| note.as_ref().and_then(|note| note[key].as_str()).unwrap_or_default().to_owned();
        let (summary_value, body_value) = (text("summary"), text("body"));
        let summary = cx.new(|cx| {
            let mut state = InputState::new(window, cx).placeholder(summary_label);
            state.set_value(summary_value, window, cx);
            state
        });
        let body = cx.new(|cx| {
            let mut state = TextareaState::new(window, cx).auto_grow(8, 16).placeholder(body_label);
            state.set_value(body_value, window, cx);
            state
        });
        let (view, scope) = (cx.entity().downgrade(), self.scope.clone());
        let summary_focus = summary.focus_handle(cx);
        window.open_dialog(cx, move |dialog, _, cx| {
            let (view, scope, note) = (view.clone(), scope.clone(), note.clone());
            let (summary_field, body_field) = (summary.clone(), body.clone());
            let submit = move |_: &ClickEvent, window: &mut Window, cx: &mut App| {
                let input = memory_save_input(&scope, note.as_ref(), &summary_field.read(cx).value(), &body_field.read(cx).value());
                let Some(input) = input else { return false };
                let _ = view.update(cx, |this, cx| this.mutate_if_idle("memorySave", input, Some(saved_notice), WindowScope { window, cx }));
                false
            };
            let is_summary_empty = summary.read(cx).value().trim().is_empty();
            let save_by_click = submit.clone();
            let footer = DialogFooter::new()
                .child(ui::button("memory-note-cancel", cancel).on_click(|_, window, cx| window.close_dialog(cx)))
                .child(ui::button("memory-note-save", save).primary().disabled(is_summary_empty).on_click(move |event, window, cx| {
                    save_by_click(event, window, cx);
                }));
            dialog
                .w(px(480.))
                .title(title)
                .on_ok(submit)
                .footer(footer)
                .child(div().flex().flex_col().gap(px(12.))
                    .child(div().flex().flex_col().gap(px(4.)).child(summary_label).child(Input::new(&summary)))
                    .child(div().flex().flex_col().gap(px(4.)).child(body_label).child(Textarea::new(&body))))
        });
        window.on_next_frame(move |window, cx| summary_focus.focus(window, cx));
    }

    fn confirm_note_removal(&mut self, note: Value, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.model.read(cx).store.locale().to_owned();
        let locale_code = locale.as_str();
        let (title, delete, cancel) = (pick(locale_code, "Excluir esta nota?", "Delete this note?"), pick(locale_code, "Excluir", "Delete"), pick(locale_code, "Cancelar", "Cancel"));
        let summary = note["summary"].as_str().unwrap_or_default().to_owned();
        let input = json!({"scope": self.scope.as_ref(), "id": note["id"], "revision": note["updatedAt"]});
        let view = cx.entity().downgrade();
        window.open_alert_dialog(cx, move |dialog, _, _| {
            let (view, input) = (view.clone(), input.clone());
            let buttons = DialogButtonProps::default()
                .show_cancel(true)
                .cancel_text(cancel)
                .ok_text(delete)
                .ok_variant(ButtonVariant::Danger)
                .on_ok(move |_, window, cx| {
                    let _ = view.update(cx, |this, cx| this.mutate_if_idle("memoryForget", input.clone(), None, WindowScope { window, cx }));
                    true
                });
            dialog.width(px(360.)).title(title).description(summary.clone()).button_props(buttons)
        });
    }
}

struct NoteOrigin<'a> {
    index: usize,
    note: &'a Value,
    date: String,
}

impl Memory {
    fn consolidation_panel(&self, data: &Value, locale_code: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let is_busy = self.is_busy;
        let scope = self.scope.clone();
        let daily = Switch::new("memory-daily").checked(data["daily"] == true).disabled(is_busy).on_click(cx.listener(
            move |this, on: &bool, window, cx| {
                this.mutate_if_idle(
                    "memoryDaily",
                    json!({"scope": scope.as_ref(), "enabled": on}),
                    None,
                    WindowScope { window, cx },
                )
            },
        ));
        let mut consolidate = ui::panel_header(pick(locale_code, "Consolidar diariamente", "Consolidate daily"), None, theme)
            .border_b_0()
            .child(ui::info_hint("memory-hint", pick(locale_code,
                "Vale para a memória do usuário e de todos os projetos: uma vez por dia, enquanto o CodeBun está aberto, funde duplicatas e remove notas antigas sem uso.",
                "Applies to user memory and every project: once a day, while CodeBun is open, merges duplicates and removes old unused notes."), theme));
        if data["canUndo"] == true {
            consolidate = consolidate.child(ui::icon_action(
                "memory-undo", IconButtonLabel { name: "Undo2", label: pick(locale_code, "Desfazer consolidação", "Undo consolidation"), is_disabled: is_busy, theme },
                cx.listener(|this, _, window, cx| this.mutate_if_idle("memoryUndo", json!({"scope": this.scope.as_ref()}), None, WindowScope { window, cx })),
            ));
        }
        ui::panel(theme).child(consolidate.child(daily))
    }

    fn note_origin(
        &self,
        NoteOrigin { index, note, date }: NoteOrigin<'_>,
        locale_code: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let line = div().flex().flex_wrap().gap(px(4.)).child(ui::mono(date, theme));
        let Some(title) = note["sessionTitle"].as_str() else {
            return line;
        };
        let session = note["session"].as_str().unwrap_or_default().to_owned();
        let source = pick(locale_code, "Sessão de origem: {session}", "Source session: {session}").replace("{session}", title);
        let link = div()
            .id(("memory-origin", index))
            .tab_index(0)
            .cursor_pointer()
            .hover(|style| style.underline())
            .child(ui::mono(format!("· {source}"), theme))
            .on_click(cx.listener(move |this, _, window, cx| {
                crate::shell::open_session(&this.model, &session, window, cx)
            }));
        line.child(link)
    }

    fn note_panel(
        &self,
        index: usize,
        note: Value,
        ViewStyle { locale: locale_code, theme }: ViewStyle<'_, '_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let is_busy = self.is_busy;
        let text = |key: &str| note[key].as_str().unwrap_or_default().to_owned();
        let date: String = text("createdAt").chars().take(10).collect();
        let (summary, body) = (text("summary"), text("body"));
        let (edit, remove) = (note.clone(), note.clone());
        let edit = ui::icon_action(
            ("memory-edit", index),
            IconButtonLabel { name: "Pencil", label: pick(locale_code, "Editar", "Edit"), is_disabled: is_busy, theme },
            cx.listener(move |this, _, window, cx| this.open_note_dialog(Some(edit.clone()), window, cx)),
        );
        let remove = ui::icon_action(
            ("memory-delete", index),
            IconButtonLabel { name: "Trash2", label: pick(locale_code, "Excluir", "Delete"), is_disabled: is_busy, theme },
            cx.listener(move |this, _, window, cx| this.confirm_note_removal(remove.clone(), window, cx)),
        );
        ui::panel(theme).child(ui::panel_header(summary, None, theme).child(edit).child(remove)).child(
            div().p(px(12.)).flex().flex_col().gap(px(8.)).child(body).child(self.note_origin(
                NoteOrigin { index, note: &note, date },
                locale_code,
                theme,
                cx,
            )),
        )
    }
}

impl Memory {
    fn memory_toolbar(&self, locale_code: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let is_busy = self.is_busy;
        let view = cx.weak_entity();
        let project_name = current_project_name(&self.model.read(cx).store.snapshot).to_owned();
        let scope = ScopeSelect::new("memory-scope", applies_to_label(locale_code), vec![
            ScopeChoice::global(SharedString::from("user"), locale_code),
            ScopeChoice::project("project".into(), project_name, locale_code),
        ], Some(self.scope.clone()))
            .disabled(is_busy)
            .render(theme, move |scope, window, cx| {
                let _ = view.update(cx, |this, cx| {
                    this.scope = scope;
                    this.refresh(window, cx);
                });
            });
        let refresh = ui::icon_action(
            "memory-refresh",
            IconButtonLabel { name: "RefreshCw", label: pick(locale_code, "Atualizar", "Refresh"), is_disabled: is_busy, theme },
            cx.listener(|this, _, window, cx| this.refresh(window, cx)),
        );
        let add = ui::icon_action(
            "memory-add",
            IconButtonLabel {
                name: "Plus",
                label: pick(locale_code, "Nova nota", "New note"),
                is_disabled: is_busy || self.memory_list.is_none(),
                theme,
            },
            cx.listener(|this, _, window, cx| this.open_note_dialog(None, window, cx)),
        );
        div().flex().flex_wrap().items_center().justify_between().gap(px(8.))
            .child(scope)
            .child(div().flex().gap(px(8.)).child(refresh).child(add))
    }
}

impl Render for Memory {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale().to_owned();
        let locale_code = locale.as_str();
        let bar = self.memory_toolbar(locale_code, &theme, cx);
        let mut column = div().flex().flex_col().gap(px(16.)).child(bar);
        if let Some(error) = &self.error {
            column = column.child(
                div().flex().flex_col().items_center().gap(px(8.))
                    .child(art::spot(Art::Error, true, &theme))
                    .child(div().text_color(theme.error).child(error.clone())),
            );
        }
        let Some(data) = &self.memory_list else {
            return if self.error.is_some() { column } else { column.child(ui::note(pick(locale_code, "Carregando…", "Loading…"), &theme)) };
        };
        column = column.child(self.consolidation_panel(data, locale_code, &theme, cx));
        let notes = data["notes"].as_array().cloned().unwrap_or_default();
        if notes.is_empty() {
            column = column.child(
                art::empty_state(
                    EmptyState {
                        art: Art::Conversation,
                        title: pick(locale_code, "Nenhuma nota salva.", "No saved notes."),
                        text: None,
                        is_compact: false,
                    },
                    &theme,
                )
                .h_auto(),
            );
        }
        for (index, note) in notes.into_iter().enumerate() {
            column = column.child(self.note_panel(index, note, ViewStyle { locale: locale_code, theme: &theme }, cx));
        }
        column
    }
}

#[cfg(test)]
mod tests {
    use super::{BODY_MAX, memory_save_input};
    use serde_json::json;

    #[test]
    fn a_note_needs_a_summary_and_keeps_its_revision() {
        assert_eq!(memory_save_input("user", None, "  ", "body"), None);
        let created = memory_save_input("user", None, "s", &"x".repeat(BODY_MAX + 5)).unwrap();
        assert_eq!(created["body"].as_str().unwrap().len(), BODY_MAX);
        assert!(created.get("id").is_none());
        let note = json!({"id": "n1", "updatedAt": "t1"});
        let edited = memory_save_input("project", Some(&note), "s", "b").unwrap();
        assert_eq!((edited["id"].clone(), edited["revision"].clone()), (json!("n1"), json!("t1")));
    }
}
