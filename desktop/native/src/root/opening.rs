use gpui_kit::component::button::Button;
use gpui_kit::component::notification::{Notification, NotificationDelivery};
use gpui_kit::component::{Sizable as _, WindowExt as _};
use gpui_kit::*;
use serde_json::Value;

use super::Root;
use crate::design::i18n::pick;

impl Root {
    pub(super) fn offer_opening_count(&self, window: &mut Window, cx: &mut Context<Self>) {
        let offer = self.model.read(cx).call("$claimOpeningPrompt", Value::Null, cx);
        cx.spawn_in(window, async move |root, cx| {
            if matches!(offer.await, Ok(Value::Bool(true))) {
                let _ = root.update_in(cx, |root, window, cx| root.show_opening_prompt(window, cx));
            }
        }).detach();
    }

    fn show_opening_prompt(&self, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.model.read(cx).store.locale();
        let title = pick(locale, "Contar esta abertura?", "Count this launch?");
        let description = pick(
            locale,
            "O CodeBun soma uma abertura ao total diário na Cloudflare. Não envia ID do aplicativo nem conteúdo. Sua escolha não é salva.",
            "CodeBun adds one to the daily total on Cloudflare. No app ID or content is sent. Your choice is not saved.",
        );
        let label = pick(locale, "Contar uma vez", "Count once");
        let model = self.model.downgrade();
        let prompt = Notification::info(description).delivery(NotificationDelivery::InApp).title(title).action(move |_, _, cx| {
            let model = model.clone();
            Button::new("count-opening").small().label(label).on_click(cx.listener(move |notice, _, window, cx| {
                notice.dismiss(window, cx);
                if let Some(model) = model.upgrade() {
                    model.read(cx).call("$countOpening", Value::Bool(true), cx).detach();
                }
            }))
        });
        window.push_notification(prompt, cx);
    }
}
