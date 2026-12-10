use super::*;

pub fn confirm_delete(
    title: &str,
    locale: &str,
    window: &mut Window,
    cx: &mut App,
    delete: impl Fn(&mut Window, &mut App) + 'static,
) {
    let text = pick(
        locale,
        "“{title}” e todo o histórico dela serão apagados de vez. Os arquivos do projeto não mudam.",
        "“{title}” and its whole history will be deleted for good. The project's files do not change.",
    )
    .replace("{title}", title);
    let confirmation = DestructiveConfirmation {
        heading: pick(locale, "Excluir sessão?", "Delete session?"),
        text,
        confirm_label: pick(locale, "Excluir", "Delete"),
        cancel_label: pick(locale, "Cancelar", "Cancel"),
    };
    confirm_destructive(confirmation, window, cx, delete);
}

pub(super) fn confirm_remove_project(
    name: &str,
    locale: &str,
    window: &mut Window,
    cx: &mut App,
    remove: impl Fn(&mut Window, &mut App) + 'static,
) {
    let text = pick(
        locale,
        "“{name}” sai da barra lateral e todas as sessões dele serão apagadas de vez. Os arquivos no disco não mudam. Para só esconder, use Arquivar.",
        "“{name}” leaves the sidebar and all of its sessions will be deleted for good. Files on disk do not change. To just hide it, use Archive.",
    )
    .replace("{name}", name);
    let confirmation = DestructiveConfirmation {
        heading: pick(locale, "Remover projeto?", "Remove project?"),
        text,
        confirm_label: pick(locale, "Remover", "Remove"),
        cancel_label: pick(locale, "Cancelar", "Cancel"),
    };
    confirm_destructive(confirmation, window, cx, remove);
}

struct DestructiveConfirmation {
    heading: &'static str,
    text: String,
    confirm_label: &'static str,
    cancel_label: &'static str,
}

fn confirm_destructive(
    confirmation: DestructiveConfirmation,
    window: &mut Window,
    cx: &mut App,
    confirm: impl Fn(&mut Window, &mut App) + 'static,
) {
    let confirm = Rc::new(confirm);
    window.open_alert_dialog(cx, move |alert, _, _| {
        let confirm = confirm.clone();
        let buttons = DialogButtonProps::default()
            .show_cancel(true)
            .cancel_text(confirmation.cancel_label)
            .ok_text(confirmation.confirm_label)
            .ok_variant(ButtonVariant::Danger)
            .on_ok(move |_, window, cx| {
                confirm(window, cx);
                true
            });
        alert.width(px(400.)).title(confirmation.heading).description(confirmation.text.clone()).button_props(buttons)
    });
}

impl SessionsView {
    pub(super) fn open_rename_dialog(
        &mut self,
        session_id: String,
        current_title: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let locale = self.sidebar_snapshot.locale.clone();
        let title_text = pick(&locale, "Renomear", "Rename");
        let save_text = pick(&locale, "Salvar", "Save");
        let cancel_text = pick(&locale, "Cancelar", "Cancel");
        let label_text = pick(&locale, "Título da sessão", "Session title");

        let input = cx.new(|cx| {
            let mut state = InputState::new(window, cx).placeholder(label_text);
            state.set_value(current_title, window, cx);
            state
        });
        let view_weak = cx.entity().downgrade();
        let submit_input = input.clone();

        let initial_focus = Cell::new(true);
        window.open_dialog(cx, move |dialog, window, cx| {
            if initial_focus.replace(false) {
                input.focus_handle(cx).focus(window, cx);
            }
            let ok_input = submit_input.clone();
            let ok_id = session_id.clone();
            let ok_view = view_weak.clone();
            let props = DialogButtonProps::default()
                .show_cancel(true)
                .cancel_text(cancel_text)
                .ok_text(save_text)
                .on_ok(move |_, window, cx| {
                    let next_name = ok_input.read(cx).value().trim().to_owned();
                    if !next_name.is_empty() {
                        let trimmed: String = next_name.chars().take(60).collect();
                        if let Some(view) = ok_view.upgrade() {
                            view.update(cx, |this, cx| {
                                this.run_change(
                                    "sessionRename",
                                    json!({ "id": ok_id, "title": trimmed }),
                                    window,
                                    cx,
                                );
                            });
                        }
                    }
                    true
                });

            dialog
                .w(px(360.0))
                .title(title_text)
                .button_props(props)
                .child(Input::new(&input))
        });
    }

    pub(super) fn analyze(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        let view = cx.entity().downgrade();
        let session = id.clone();
        let show: ShowAnalysisMessage = Rc::new(move |_, window, cx| {
            let _ = view.update(cx, |this, cx| {
                if this.sidebar_snapshot.conversation_id.as_deref() != Some(session.as_str()) {
                    this.run_act("sessionOpen", json!({ "id": session }), window, cx);
                }
            });
        });
        (self.open_session_analysis)(self.model.clone(), id, Some(show), window, cx);
    }
}
