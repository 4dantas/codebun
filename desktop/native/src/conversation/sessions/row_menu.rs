use super::rows::session_status_tooltip;
use super::*;

#[derive(Clone)]
pub(super) struct SessionMenuTarget {
    pub(super) view: WeakEntity<SessionsView>,
    pub(super) id: String,
    pub(super) title: String,
    pub(super) locale: String,
    pub(super) is_starred: bool,
    pub(super) is_archived: bool,
}

pub(super) fn session_star_label(is_starred: bool, locale: &str) -> &'static str {
    if is_starred {
        pick(locale, "Remover dos favoritos", "Unstar session")
    } else {
        pick(locale, "Favoritar sessão", "Star session")
    }
}

pub(super) fn session_star_glyph(is_starred: bool) -> &'static str {
    if is_starred { "Star.active" } else { "Star" }
}

pub(super) fn session_row_tooltip(
    session: &ResolvedSession,
    names: (&str, &str),
    relative_time: &str,
    locale: &str,
    now_ms: i64,
) -> String {
    let mut parts = vec![names.0.to_owned(), names.1.to_owned()];
    parts.extend(session_status_tooltip(session, locale, now_ms));
    if session.is_held_locked() {
        parts.push(held_elsewhere_label(locale).to_owned());
    } else if !relative_time.is_empty() {
        parts.push(relative_time.to_owned());
    }
    parts.join(" · ")
}

pub(super) fn held_elsewhere_label(locale: &str) -> &'static str {
    pick(locale, "aberta em outra janela ou terminal", "open in another window or terminal")
}

fn menu_item(
    target: &SessionMenuTarget,
    label: &'static str,
    icon: Icon,
    run: impl Fn(&mut SessionsView, &SessionMenuTarget, &mut Window, &mut Context<SessionsView>) + 'static,
) -> PopupMenuItem {
    let target = target.clone();
    PopupMenuItem::new(label)
        .icon(icon)
        .on_click(move |_, window, cx| {
            if let Some(view) = target.view.upgrade() {
                view.update(cx, |this, cx| run(this, &target, window, cx));
            }
        })
}

fn delete_menu_item(target: &SessionMenuTarget, theme: &Theme) -> PopupMenuItem {
    let target = target.clone();
    PopupMenuItem::new(pick(&target.locale, "Excluir", "Delete"))
        .icon(Icon::default().path(kit::icon_path("Trash2")).with_size(theme.icon.md))
        .on_click(move |_, window, cx| {
            let (view, id) = (target.view.clone(), target.id.clone());
            confirm_delete(&target.title, &target.locale, window, cx, move |window, cx| {
                if let Some(view) = view.upgrade() {
                    view.update(cx, |this, cx| {
                        this.run_act("sessionDelete", json!({ "id": id }), window, cx);
                    });
                }
            });
        })
}

pub(super) fn session_actions_menu(menu: PopupMenu, target: &SessionMenuTarget, theme: &Theme) -> PopupMenu {
    let locale = target.locale.as_str();
    let archive_label = if target.is_archived {
        pick(locale, "Desarquivar", "Unarchive")
    } else {
        pick(locale, "Arquivar", "Archive")
    };
    let archive_icon = if target.is_archived { "ArchiveRestore" } else { "Archive" };
    let menu_icon = |name| Icon::default().path(kit::icon_path(name)).with_size(theme.icon.md);

    menu.item(menu_item(
        target,
        session_star_label(target.is_starred, locale),
        menu_icon(session_star_glyph(target.is_starred)),
        |this, target, window, cx| {
            this.run_change("setSessionStarred", json!({ "id": target.id, "starred": !target.is_starred }), window, cx);
        },
    ))
    .item(menu_item(target, pick(locale, "Renomear", "Rename"), menu_icon("Pencil"), |this, target, window, cx| {
        this.open_rename_dialog(target.id.clone(), target.title.clone(), window, cx);
    }))
    .item(menu_item(target, pick(locale, "Duplicar", "Duplicate"), menu_icon("Copy"), |this, target, window, cx| {
        this.run_act("sessionDuplicate", json!({ "id": target.id }), window, cx);
    }))
    .item(menu_item(
        target,
        pick(locale, "Analisar sessão", "Analyze session"),
        menu_icon("ScanSearch"),
        |this, target, window, cx| this.analyze(target.id.clone(), window, cx),
    ))
    .item(PopupMenuItem::separator())
    .item(menu_item(target, archive_label, menu_icon(archive_icon), |this, target, window, cx| {
        this.run_change("sessionArchive", json!({ "id": target.id, "archived": !target.is_archived }), window, cx);
    }))
    .item(delete_menu_item(target, theme))
}
