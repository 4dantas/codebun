use gpui_kit::component::button::Button;
use gpui_kit::component::notification::Notification;
use gpui_kit::component::{Sizable as _, WindowExt as _};
use gpui_kit::*;
use serde_json::{Value, json};

use super::ChatSide;
use crate::conversation::agent::toast;
use crate::conversation::chat::links::FileLink;
use crate::design::i18n::pick;

impl ChatSide {
    pub(super) fn offer_to_locate_file(&self, link: FileLink, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.model.read(cx).store.locale();
        let title = pick(locale, "Não foi possível abrir o link", "Could not open the file link");
        let label = pick(locale, "Localizar arquivo…", "Locate file…");
        let conversation = self.conversation.clone();
        let panel = cx.weak_entity();
        let notice = Notification::warning(link.path).title(title).id::<FileLink>().action(move |_, _, cx| {
            let panel = panel.clone();
            let conversation = conversation.clone();
            Button::new("locate-chat-file").small().label(label).on_click(cx.listener(move |notice, _, window, cx| {
                notice.dismiss(window, cx);
                let _ = panel.update(cx, |panel, cx| {
                    if panel.conversation == conversation {
                        panel.pick_linked_file(link.line, window, cx);
                    }
                });
            }))
        });
        window.push_notification(notice, cx);
    }

    fn pick_linked_file(&self, line: Option<u32>, window: &mut Window, cx: &mut Context<Self>) {
        let selection = self.model.read(cx).call("filePick", Value::Null, cx);
        let conversation = self.conversation.clone();
        cx.spawn_in(window, async move |panel, cx| {
            let selection = selection.await;
            let _ = panel.update_in(cx, |panel, window, cx| {
                if panel.conversation != conversation {
                    return;
                }
                match selection {
                    Ok(Value::Array(paths)) => {
                        for path in paths.iter().filter_map(Value::as_str) {
                            panel.follow(&json!({ "path": path, "line": line.filter(|_| paths.len() == 1) }), false, window, cx);
                        }
                    }
                    Err(error) => toast(error, window, cx),
                    _ => {}
                }
            });
        }).detach();
    }
}
