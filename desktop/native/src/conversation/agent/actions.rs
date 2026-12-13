use crate::design::kit;
use gpui_kit::component::menu::{DropdownMenu, PopupMenu, PopupMenuItem};
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{Disableable as _, Sizable as _, WindowExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::json;

use super::{context, signal};
use crate::conversation::chat::markdown::MarkdownView;
use crate::conversation::chat::prefs;
use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::host::store::Message;
use crate::design::theme::Theme;

pub fn bar(model: &Entity<Model>, row: &Message, locale: &'static str, review: Option<i64>, body: Option<&Entity<MarkdownView>>, cx: &App) -> Div {
    let theme = Theme::global(cx).clone();
    let user = row.role == "user" && row.sender.is_none();
    let id = row.id;
    let key = |name: &str| SharedString::from(format!("{name}-{id}"));
    let button = |name: &str, glyph: &str, label: &'static str| kit::icon_button(key(name), glyph, label, &theme);
    let text = if user { context::split_references(&row.text).0.to_owned() } else { row.text.trim().to_owned() };
    let conversation = row.conversation_id.clone();
    let mut bar = div().flex().items_center().gap(px(2.)).flex_wrap();
    if user && row.actor_id.starts_with("principal:") {
        let model = model.clone();
        bar = bar.child(
            button("checkpoint", "RotateCcw", pick(locale, "Voltar a este ponto", "Return to this point"))
                .on_click(move |_, window, cx| super::review::open_restore(&model, Some(id), window, cx)),
        );
    }
    if !text.is_empty() {
        let copy = text.clone();
        let selection = body.map(Entity::downgrade);
        bar = bar.child(
            button("copy", "Copy", pick(locale, "Copiar", "Copy"))
                .on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(selected_text(&selection, &copy, cx)))),
        );
    }
    {
        let (model, text, conversation) = (model.clone(), row.text.clone(), conversation.clone());
        let body = body.map(Entity::downgrade);
        bar = bar.child(
            button("quote", "ClipboardList", pick(locale, "Citar o texto", "Quote the text")).on_click(move |_, _, cx| {
                let text = selected_text(&body, &text, cx);
                let draft = context::quote_draft(id, text.trim(), locale);
                signal(&model, "draft", json!({ "conversationId": conversation, "kind": "quote", "draft": draft }), cx);
            }),
        );
    }
    {
        let pinned = prefs::pinned(&conversation, id, cx);
        let conversation = conversation.clone();
        let label = if pinned { pick(locale, "Desafixar mensagem", "Unpin message") } else { pick(locale, "Fixar mensagem", "Pin message") };
        bar = bar.child(
            button("pin", "Pin", label)
                .when(pinned, |this| this.bg(theme.hover))
                .on_click(move |_, _, cx| prefs::change(cx, |prefs| prefs.toggle_pin(&conversation, id))),
        );
    }
    if !user && body.is_some() && !text.is_empty() {
        let selection = body.map(Entity::downgrade);
        let model = model.clone();
        let origin = conversation.clone();
        let interrupted = row.sender.as_ref().is_some_and(|sender| sender["reply"]["interrupted"] == true);
        let hint = pick(locale, "Usar seleção ou resposta", "Use selection or reply");
        bar = bar.child(Button::new(key("selection")).ghost().with_size(theme.control.xs)
            .accessibility_label(hint).tooltip(hint).icon(gpui_kit::component::Icon::default().path(kit::icon_path("Ellipsis")).size(theme.icon.sm))
            .dropdown_menu_with_anchor(Anchor::BottomRight, move |mut menu: PopupMenu, _, cx| {
                let selected = selected_text(&selection, &text, cx);
                for (label, prompt) in selection_actions(locale) {
                    let (model, origin) = (model.clone(), origin.clone());
                    let draft = selection_draft(id, &selected, prompt, locale);
                    menu = menu.item(PopupMenuItem::new(label).on_click(move |_, _, cx| {
                        signal(&model, "draft", json!({"conversationId": origin, "kind":"edit", "draft":draft}), cx);
                    }));
                }
                if interrupted {
                    let (model, origin) = (model.clone(), origin.clone());
                    let prompt = pick(locale,
                        "Confira o que foi concluído antes da interrupção e continue do ponto em que parou. Evite repetir ações já executadas.",
                        "Check what completed before the interruption and continue from there. Avoid repeating completed actions.");
                    menu = menu.item(PopupMenuItem::new(pick(locale, "Retomar resposta", "Resume reply")).on_click(move |_, _, cx| {
                        signal(&model, "draft", json!({"conversationId": origin, "kind": "append", "draft": {"text": prompt}}), cx);
                    }));
                }
                menu
            }));
    }
    if user {
        let (model, text, conversation) = (model.clone(), row.text.clone(), conversation.clone());
        bar = bar.child(
            button("edit", "Pencil", pick(locale, "Editar e reenviar", "Edit and resend")).on_click(move |_, _, cx| {
                let draft = context::message_draft(&text);
                signal(&model, "draft", json!({ "conversationId": conversation, "kind": "edit", "draft": draft }), cx);
            }),
        );
    }
    {
        let (model, text, conversation) = (model.clone(), row.text.clone(), conversation.clone());
        bar = bar.child(
            button("derive", "GitBranch", pick(locale, "Criar conversa a partir daqui", "Create conversation from here"))
                .on_click(move |_, window, cx| confirm_derive(&model, &conversation, id, &text, locale, window, cx)),
        );
    }
    bar.when_some(review, |bar, request| {
        let model = model.clone();
        bar.child(
            button("review", "GitCompareArrows", pick(locale, "Revisar alterações", "Review changes"))
                .on_click(move |_, window, cx| super::review::open(&model, Some(request), window, cx)),
        )
    })
}

fn selected_text(body: &Option<WeakEntity<MarkdownView>>, fallback: &str, cx: &App) -> String {
    body.as_ref().and_then(WeakEntity::upgrade).map(|body| body.read(cx).selected_text(cx))
        .filter(|selected| !selected.trim().is_empty()).unwrap_or_else(|| fallback.to_owned())
}

fn selection_actions(locale: &str) -> [(&'static str, &'static str); 3] {
    [
        (pick(locale, "Explicar trecho", "Explain excerpt"), pick(locale, "Explique o trecho citado.", "Explain the quoted excerpt.")),
        (pick(locale, "Criar tarefa", "Create task"), pick(locale, "Crie uma tarefa com base no trecho citado.", "Create a task from the quoted excerpt.")),
        (pick(locale, "Perguntar em paralelo", "Ask on the side"), pick(locale, "/btw Explique este trecho", "/btw Explain this excerpt")),
    ]
}

fn selection_draft(id: i64, text: &str, prompt: &str, locale: &str) -> serde_json::Value {
    if prompt.starts_with("/btw ") {
        return json!({"text":format!("{prompt}\n\n{}", text.trim())});
    }
    let mut draft = context::quote_draft(id, text.trim(), locale);
    draft["text"] = json!(prompt);
    draft
}

fn confirm_derive(
    model: &Entity<Model>,
    conversation: &str,
    id: i64,
    text: &str,
    locale: &'static str,
    window: &mut Window,
    cx: &mut App,
) {
    if model.read(cx).store.conversation_id() != Some(conversation) {
        return super::toast(
            pick(locale, "Abra esta conversa para usar as ações da mensagem.", "Open this conversation to use message actions."),
            window,
            cx,
        );
    }
    let (model, conversation, text) = (model.clone(), conversation.to_owned(), SharedString::from(text.to_owned()));
    window.open_dialog(cx, move |dialog, _, cx| {
        let theme = Theme::global(cx);
        let (model, conversation) = (model.clone(), conversation.clone());
        let busy = model.read(cx).store.snapshot["switching"] == true;
        dialog
            .w(px(480.))
            .title(pick(locale, "Nova conversa com este contexto", "New conversation with this context"))
            .child(
                div()
                    .text_size(theme.text_sm.size)
                    .line_height(theme.text_sm.line)
                    .text_color(theme.muted)
                    .child(pick(
                        locale,
                        "A nova conversa recebe o histórico até aqui no rascunho e usa os mesmos arquivos. A original fica como está.",
                        "The new conversation gets the history up to here in its draft and uses the same files. The original stays as it is.",
                    )),
            )
            .child(
                div()
                    .id("derive-text")
                    .mt(px(12.))
                    .max_h(px(160.))
                    .overflow_y_scroll()
                    .rounded(theme.radius)
                    .bg(theme.surface)
                    .p(px(12.))
                    .font_family(theme.mono.clone())
                    .text_size(theme.text_code.size)
                    .line_height(theme.text_code.line)
                    .child(text.clone()),
            )
            .child(
                div()
                    .mt(px(16.))
                    .flex()
                    .justify_end()
                    .gap(px(8.))
                    .child(
                        Button::new("derive-cancel")
                            .small()
                            .ghost()
                            .label(pick(locale, "Cancelar", "Cancel"))
                            .on_click(|_, window, cx| window.close_dialog(cx)),
                    )
                    .child(
                        Button::new("derive-create")
                            .small()
                            .primary()
                            .disabled(busy)
                            .label(pick(locale, "Criar conversa", "Create conversation"))
                            .on_click(move |_, window, cx| {
                                window.close_dialog(cx);
                                signal(&model, "derive", json!({ "conversationId": conversation, "messageId": id }), cx);
                            }),
                    ),
            )
    });
}
