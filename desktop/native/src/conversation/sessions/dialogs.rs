use crate::design::WindowScope;
use super::*;

pub fn confirm_delete(
    title: &str,
    locale: &str,
    WindowScope { window, cx }: WindowScope<'_, App>,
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

pub(super) fn project_removal_text(project: &ProjectSummary, locale: &str) -> String {
    let mut text = pick(
        locale,
        "Ao remover “{name}”, você apaga de vez as sessões, os checkpoints e as alterações de agentes ainda não aplicadas. Os arquivos da pasta do projeto são preservados.",
        "Removing “{name}” permanently deletes its sessions, checkpoints and unapplied agent changes. Files in the project folder are preserved.",
    ).replace("{name}", &project.name);
    if !project.archived {
        text.push(' ');
        text.push_str(pick(locale, "Para só ocultar o projeto, escolha Arquivar projeto.", "To hide it instead, choose Archive project."));
    }
    text
}

pub(super) fn confirm_remove_project(
    project: &ProjectSummary,
    locale: &str,
    WindowScope { window, cx }: WindowScope<'_, App>,
    remove: impl Fn(&mut Window, &mut App) + 'static,
) {
    let text = project_removal_text(project, locale);
    let confirmation = DestructiveConfirmation {
        heading: pick(locale, "Remover projeto?", "Remove project?"),
        text,
        confirm_label: pick(locale, "Remover", "Remove"),
        cancel_label: pick(locale, "Cancelar", "Cancel"),
    };
    confirm_destructive(confirmation, window, cx, remove);
}

pub(crate) fn confirm_goal_removal(
    locale: &str,
    window: &mut Window,
    cx: &mut App,
    remove: impl Fn(&mut Window, &mut App) + 'static,
) {
    let confirmation = DestructiveConfirmation {
        heading: pick(locale, "Remover este objetivo?", "Remove this goal?"),
        text: pick(
            locale,
            "O trabalho principal em andamento será interrompido e o progresso do objetivo será apagado.",
            "Current principal work will stop and the goal’s progress will be deleted.",
        ).into(),
        confirm_label: pick(locale, "Remover objetivo", "Remove goal"),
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

pub(super) fn confirm_space_removal(
    text: String,
    locale: &str,
    WindowScope { window, cx }: WindowScope<'_, App>,
    remove: impl Fn(&mut Window, &mut App) + 'static,
) {
    let confirmation = DestructiveConfirmation {
        heading: pick(locale, "Excluir espaço?", "Delete space?"),
        text,
        confirm_label: pick(locale, "Excluir", "Delete"),
        cancel_label: pick(locale, "Cancelar", "Cancel"),
    };
    confirm_destructive(confirmation, window, cx, remove);
}
