
use crate::design::WindowScope;
use std::rc::{Rc, Weak};

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::notification::Notification;
use gpui_kit::component::{Disableable as _, Sizable as _, WindowExt as _};
use gpui_kit::*;

use crate::design::i18n::pick;
use crate::shell::{split_path, abbreviate_home};
use crate::design::theme::Theme;

#[derive(Clone, Debug, PartialEq)]
pub struct PendingDocument {
    pub id: String,
    pub path: String,
}

pub trait Unsaved {
    fn pending(&self, cx: &App) -> Vec<PendingDocument>;
    fn save(&self, id: &str, window: &mut Window, cx: &mut App) -> Task<bool>;
    fn discard(&self, id: &str, cx: &mut App) -> bool;
}

#[derive(Clone)]
pub struct Participant(pub Rc<dyn Unsaved>);
impl Global for Participant {}

#[derive(Default)]
pub struct Locale(pub String);
impl Global for Locale {}

#[derive(Default)]
struct Asking(Weak<()>);
impl Global for Asking {}

pub fn pending(cx: &App) -> Vec<PendingDocument> {
    cx.try_global::<Participant>().map_or_else(Vec::new, |participant| participant.0.pending(cx))
}

pub fn request_close(window: &mut Window, cx: &mut App) {
    if pending(cx).is_empty() {
        window.remove_window();
    } else {
        ask(window, cx);
    }
}

pub fn ask(window: &mut Window, cx: &mut App) {
    let Some(participant) = cx.try_global::<Participant>().cloned() else { return };
    let files = participant.0.pending(cx);
    let asked = window.has_active_dialog(cx) && cx.default_global::<Asking>().0.strong_count() > 0;
    if files.is_empty() || asked {
        return;
    }
    let open = Rc::new(());
    cx.default_global::<Asking>().0 = Rc::downgrade(&open);
    let locale = cx.try_global::<Locale>().map(|locale| locale.0.clone()).unwrap_or_default();
    let saving = cx.new(|_| false);
    window.open_dialog(cx, move |dialog, _, cx| {
        let theme = Theme::global(cx);
        let busy = *saving.read(cx);
        let text = match files.len() {
            1 => pick(&locale, "Um arquivo não foi salvo.", "One file is not saved.").to_owned(),
            count => format!("{count} {}", pick(&locale, "arquivos não foram salvos.", "files are not saved.")),
        };
        let rows = files.iter().map(|file| unsaved_row(&file.path, theme));
        dialog
            .w(px(520.))
            .centered()
            .bg(theme.overlay)
            .border_color(theme.line)
            .text_color(theme.fg)
            .title(pick(&locale, "Alterações não salvas", "Unsaved changes"))
            .child(div().text_color(theme.muted).child(text))
            .child(div().mt(px(12.)).font_family(theme.mono.clone()).text_size(theme.text_sm.size).children(rows))
            .footer(footer_buttons(
                SaveState { participant: &participant, saving: saving.clone(), dialog: Rc::downgrade(&open), busy },
                &locale,
                theme,
            ))
    });
}

fn discard_and_close(participant: &Participant, locale: &str, window: &mut Window, cx: &mut App) {
    let mut discarded = true;
    for file in participant.0.pending(cx) {
        discarded &= participant.0.discard(&file.id, cx);
    }
    if discarded {
        window.remove_window();
    } else {
        window.push_notification(
            Notification::error(pick(
                locale,
                "Não foi possível descartar os rascunhos. A janela continua aberta.",
                "Could not discard drafts. The window remains open.",
            )),
            cx,
        );
    }
}

struct SaveState<'a> {
    participant: &'a Participant,
    saving: Entity<bool>,
    dialog: Weak<()>,
    busy: bool,
}

fn footer_buttons(SaveState { participant, saving, dialog, busy }: SaveState<'_>, locale: &str, theme: &Theme) -> Div {
    let (discard, save) = (participant.clone(), participant.clone());
    let discard_locale = locale.to_owned();
    div()
        .w_full()
        .flex()
        .justify_end()
        .gap(px(8.))
        .child(
            Button::new("close-cancel")
                .ghost()
                .small()
                .h(theme.control.xs)
                .label(pick(locale, "Cancelar", "Cancel"))
                .on_click(|_, window, cx| window.close_dialog(cx)),
        )
        .child(
            Button::new("close-discard")
                .danger()
                .disabled(busy)
                .small()
                .h(theme.control.xs)
                .label(pick(locale, "Descartar e fechar", "Discard and close"))
                .on_click(move |_, window, cx| discard_and_close(&discard, &discard_locale, window, cx)),
        )
        .child(
            Button::new("close-save")
                .primary()
                .disabled(busy)
                .small()
                .h(theme.control.xs)
                .label(pick(locale, "Salvar tudo e fechar", "Save all and close"))
                .on_click(move |_, window, cx| save_and_close(save.clone(), saving.clone(), dialog.clone(), WindowScope { window, cx })),
        )
}

fn unsaved_row(file_path: &str, theme: &Theme) -> Div {
    let path = abbreviate_home(file_path);
    let (dir, name) = split_path(&path);
    div()
        .h(theme.control.sm)
        .flex()
        .items_center()
        .gap(px(12.))
        .child(div().flex_shrink_0().child(name.to_owned()))
        .child(div().flex_1().min_w_0().truncate().text_right().text_color(theme.muted).child(dir.to_owned()))
}

fn save_and_close(
    participant: Participant,
    saving: Entity<bool>,
    dialog: Weak<()>,
    WindowScope { window, cx }: WindowScope<'_, App>,
) {
    if *saving.read(cx) {
        return;
    }
    saving.update(cx, |saving, _| *saving = true);
    window.refresh();
    window
        .spawn(cx, async move |cx| {
            let Ok(files) = cx.update(|_, cx| participant.0.pending(cx)) else { return };
            let mut saved = true;
            for file in files {
                let Ok(task) = cx.update(|window, cx| participant.0.save(&file.id, window, cx)) else { return };
                if !task.await {
                    saved = false;
                    break;
                }
            }
            let _ = cx.update(|window, cx| {
                saving.update(cx, |saving, _| *saving = false);
                if dialog.strong_count() == 0 || !window.has_active_dialog(cx) {
                    return;
                }
                window.close_dialog(cx);
                if saved && participant.0.pending(cx).is_empty() {
                    window.remove_window();
                }
            });
        })
        .detach();
}
