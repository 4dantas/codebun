use gpui_kit::*;
use std::collections::HashMap;
use gpui_kit::component::button::Button;
use gpui_kit::component::input::Input;
use gpui_kit::component::input::InputEvent;
use gpui_kit::component::input::InputState;
use gpui_kit::component::menu::PopupMenuItem;
use crate::design::art::engine_mark;
use crate::conversation::chat::markdown::MarkdownView;
use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::host::model::ModelEvent;
use crate::design::kit;
use crate::design::theme::Theme;
use serde_json::Value;
use serde_json::json;
use super::labels::bar_label;
use super::widgets::status_mark;
use super::widgets::row;
use super::items_of;
use super::text_of;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::component::{Disableable as _, Sizable as _};
use gpui_kit::component::menu::DropdownMenu as _;

pub struct BtwPanel {
    pub id: String,
    model: Entity<Model>,
    side: Value,
    locale: String,
    field: Entity<InputState>,
    markdown: HashMap<i64, Entity<MarkdownView>>,
    scroll: ScrollHandle,
    pending: bool,
    error: Option<String>,
    _subscriptions: [Subscription; 2],
}
impl BtwPanel {
    pub fn mount<V: 'static>(model: &Entity<Model>, window: &mut Window, cx: &mut Context<V>) -> Option<Entity<Self>> {
        let id = model.read(cx).store.snapshot.pointer("/sideConversation/id")?.as_str()?.to_owned();
        Some(cx.new(|cx| {
            let locale = model.read(cx).store.locale().to_owned();
            let field = cx.new(|cx| InputState::new(window, cx).placeholder(bar_label(&locale, "btw.placeholder")));
            let changes = cx.subscribe_in(model, window, |this: &mut Self, _, event: &ModelEvent, window, cx| {
                if let ModelEvent::Changed(changed) = event
                    && changed.snapshot
                {
                    this.refresh(window, cx);
                }
            });
            let typing = cx.subscribe_in(
                &field,
                window,
                |this, _field, event: &InputEvent, window, cx| match event {
                    InputEvent::PressEnter { shift: false, .. } => this.ask(window, cx),
                    InputEvent::Change => cx.notify(),
                    _ => {}
                },
            );
            field.update(cx, |field, cx| field.focus(window, cx));
            let mut panel = Self {
                id,
                model: model.clone(),
                side: Value::Null,
                locale,
                field,
                markdown: Default::default(),
                scroll: ScrollHandle::new(),
                pending: false,
                error: None,
                _subscriptions: [changes, typing],
            };
            panel.refresh(window, cx);
            panel
        }))
    }

    pub fn wide(window: &Window, theme: &Theme) -> bool {
        window.viewport_size().width - window.client_inset().unwrap_or_default() * 2. - theme.sidebar_width
            >= px(900.)
    }

    fn refresh(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let next = &store.snapshot["sideConversation"];
        if next["id"] != self.id || (&self.side == next && self.locale == store.locale()) {
            return;
        }
        let locale = store.locale().to_owned();
        let next = next.clone();
        if locale != self.locale {
            self.field.update(cx, |field, cx| {
                field.set_placeholder(bar_label(&locale, "btw.placeholder"), window, cx)
            });
            self.locale = locale;
        }
        if self.side["rows"] != next["rows"] {
            if self.scroll.max_offset().y + self.scroll.offset().y < px(40.) {
                self.scroll.scroll_to_bottom();
            }
            let previous: HashMap<_, _> = items_of(&self.side["rows"]).iter().map(|row| (row["id"].as_i64(), row)).collect();
            let mut next_views = HashMap::new();
            for row in items_of(&next["rows"]) {
                if row["role"] == "user" {
                    continue;
                }
                let Some(id) = row["id"].as_i64() else { continue };
                let text = text_of(&row["text"]);
                let view = match self.markdown.remove(&id) {
                    Some(view) => {
                        if previous.get(&Some(id)).is_none_or(|old| old["text"] != row["text"]) {
                            view.update(cx, |markdown, cx| markdown.set_text(text, cx));
                        }
                        view
                    }
                    None => cx.new(|cx| MarkdownView::new(text, cx).with_model(&self.model)),
                };
                next_views.insert(id, view);
            }
            self.markdown = next_views;
        }
        self.side = next;
        cx.notify();
    }

    fn idle(&self) -> bool {
        !self.pending && self.side["state"] == "idle"
    }

    fn ask(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let question = self.field.read(cx).value().to_string();
        if !self.idle() || question.trim().is_empty() {
            return;
        }
        self.pending = true;
        self.error = None;
        let reply = self.model.read(cx).call("askSideConversation", json!({"question":question}), cx);
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let reply = reply.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.pending = false;
                match reply {
                    Ok(_) => {
                        this.field.update(cx, |field, cx| {
                            if field.value().as_str() == question {
                                field.set_value("", window, cx);
                            }
                            field.focus(window, cx);
                        });
                        this.scroll.scroll_to_bottom();
                    }
                    Err(error) => this.error = Some(error),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn run_command(&self, name: &'static str, input: Value, window: &mut Window, cx: &mut Context<Self>) {
        crate::shell::run_view_command(&self.model, name, input, window, cx);
    }

    fn model_picker(&self, cx: &mut Context<Self>) -> AnyElement {
        let theme = Theme::global(cx);
        let models = items_of(&self.side["models"]);
        let current = text_of(&self.side["model"]);
        let selected = models
            .iter()
            .find(|model| model["id"] == current)
            .map(|model| text_of(&model["name"]))
            .unwrap_or(current);
        let label = if selected.is_empty() {
            bar_label(&self.locale, "btw.model")
        } else {
            selected
        };
        let enabled = self.idle() && !models.is_empty();
        let owner = cx.weak_entity();
        let trigger = Button::new("btw-model")
            .small()
            .w_full()
            .tooltip(bar_label(&self.locale, "btw.model"))
            .child(
                row()
                    .w_full()
                    .justify_between()
                    .gap(px(6.))
                    .child(div().min_w_0().truncate().child(label.to_owned()))
                    .child(kit::icon("ChevronDown", theme.icon.xs, theme.muted)),
            )
            .disabled(!enabled);
        let picker = if enabled {
            trigger
                .dropdown_menu(move |menu, _, cx| {
                    let Some(panel) = owner.upgrade() else { return menu };
                    let side = &panel.read(cx).side;
                    items_of(&side["models"]).iter().fold(menu, |menu, model| {
                        let id = model["id"].clone();
                        let owner = owner.clone();
                        menu.item(
                            PopupMenuItem::new(text_of(&model["name"]).to_owned())
                                .checked(id == side["model"])
                                .on_click(move |_, window, cx| {
                                    let _ = owner.update(cx, |panel, cx| {
                                        if panel.idle() {
                                            panel.run_command("setSideConversationModel", json!({"model":id}), window, cx)
                                        }
                                    });
                                }),
                        )
                    })
                })
                .into_any_element()
        } else {
            trigger.into_any_element()
        };
        row()
            .gap(px(8.))
            .child(engine_mark(text_of(&self.side["engine"]), theme.icon.sm.into(), theme))
            .child(div().min_w_0().flex_1().child(picker))
            .into_any_element()
    }

    fn bring_into_conversation(&self, id: i64, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let Some(row) = items_of(&store.snapshot["sideConversation"]["rows"]).iter().find(|row| row["id"] == id) else {
            return;
        };
        if store.conversation_id() != row["conversationId"].as_str() {
            return;
        }
        let draft = side_quote(id, text_of(&row["text"]), &self.locale);
        self.model.update(cx, |_, cx| cx.emit(ModelEvent::Other("restoreDraft".into(), draft)));
    }

    fn transcript_row(&self, id: i64, row_data: &Value, last: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let theme = Theme::global(cx);
        let line = div()
            .id(("btw-row", id as usize))
            .py(px(12.))
            .when(!last, |el| el.border_b_1().border_color(theme.line_subtle));
        let Some(view) = self.markdown.get(&id) else {
            return line.child(div().text_color(theme.muted).child(text_of(&row_data["text"]).to_owned()));
        };
        let enabled = !(last && self.side["state"] == "thinking") && !text_of(&row_data["text"]).trim().is_empty();
        let bring = bar_label(&self.locale, "btw.bring");
        line.child(view.clone()).child(
            kit::icon_button("btw-bring", "CornerDownLeft", bring, theme)
                .aria_label(bring)
                .mt(px(6.))
                .when(!enabled, |el| el.opacity(0.5).tab_stop(false))
                .when(enabled, |el| {
                    el.on_click(cx.listener(move |this, _, _, cx| this.bring_into_conversation(id, cx)))
                }),
        )
    }

    fn transcript(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let theme = Theme::global(cx);
        let mut body = div()
            .id("btw-transcript")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .track_scroll(&self.scroll)
            .px(px(12.));
        let rows = items_of(&self.side["rows"]);
        if rows.is_empty() {
            return body.child(
                div()
                    .py(px(16.))
                    .text_color(theme.muted)
                    .child(bar_label(&self.locale, "btw.empty")),
            );
        }
        for (position, row) in rows.iter().enumerate() {
            let Some(id) = row["id"].as_i64() else { continue };
            body = body.child(self.transcript_row(id, row, position + 1 == rows.len(), cx));
        }
        body
    }
}
pub(super) fn side_quote(id: i64, text: &str, locale: &str) -> Value {
    use std::sync::atomic::{AtomicU64, Ordering};
    static QUOTES: AtomicU64 = AtomicU64::new(0);
    let name = pick(locale, "Citação · mensagem", "Quote · message");
    let source = pick(locale, "Trecho da mensagem", "Excerpt from message");
    let excerpt = text
        .split('\n')
        .map(|line| format!("> {line}"))
        .collect::<Vec<_>>()
        .join("\n");
    json!({"text":"","attachments":[{"id":format!("btw-{}-{id}-{}",std::process::id(),QUOTES.fetch_add(1,Ordering::Relaxed)),"kind":"text","name":format!("{name} {id}"),"text":format!("{source} {id}:\n{excerpt}")}]})
}
impl BtwPanel {
    fn header(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = &self.locale;
        let close = pick(locale, "Fechar", "Close");
        row()
            .h(theme.control.lg)
            .flex_shrink_0()
            .gap(px(8.))
            .px(px(12.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(kit::icon("MessageSquareText", theme.icon.sm, theme.subtle))
            .child(div().flex_1().font_weight(FontWeight::MEDIUM).child(bar_label(locale, "btw.title")))
            .child(status_mark("btw-help", kit::icon("ShieldCheck", theme.icon.sm, theme.subtle), bar_label(locale, "btw.help")))
            .child(
                kit::icon_button("btw-close", "X", close, theme)
                    .aria_label(close)
                    .on_click(cx.listener(|this, _, window, cx| this.run_command("closeSideConversation", Value::Null, window, cx))),
            )
    }

    fn ask_form(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = &self.locale;
        let enabled = self.idle() && !self.field.read(cx).value().trim().is_empty();
        let mut form = div()
            .flex_shrink_0()
            .border_t_1()
            .border_color(theme.line_subtle)
            .p(px(12.))
            .flex()
            .flex_col()
            .gap(px(8.));
        if let Some(error) = self
            .error
            .as_deref()
            .or(self.side["error"].as_str())
            .filter(|error| !error.is_empty())
        {
            form = form.child(div().text_color(theme.error).child(error.to_owned()));
        }
        if self.side["state"] != "idle" {
            form = form.child(div().text_color(theme.muted).child(bar_label(
                locale,
                if self.side["state"] == "connecting" {
                    "btw.connecting"
                } else {
                    "btw.thinking"
                },
            )));
        }
        let ask = bar_label(locale, "btw.ask");
        form = form.child(
            row()
                .gap(px(8.))
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .child(Input::new(&self.field).aria_label(bar_label(locale, "btw.placeholder"))),
                )
                .child(
                    kit::icon_button("btw-ask", "ArrowUp", ask, theme)
                        .aria_label(ask)
                        .when(!enabled, |el| el.opacity(0.5))
                        .when(enabled, |el| el.on_click(cx.listener(|this, _, window, cx| this.ask(window, cx)))),
                ),
        );
        form
    }
}

impl Render for BtwPanel {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let wide = Self::wide(window, &theme);
        let header = self.header(&theme, cx);
        let info = div().px(px(12.)).py(px(8.)).child(self.model_picker(cx));
        let form = self.ask_form(&theme, cx);
        div()
            .flex()
            .flex_col()
            .min_w_0()
            .flex_shrink_0()
            .overflow_hidden()
            .bg(theme.surface)
            .border_color(theme.line_subtle)
            .when(wide, |el| el.w(px(340.)).h_full().border_l_1())
            .when(!wide, |el| el.w_full().h(relative(0.4)).min_h(px(192.)).border_b_1())
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .child(header)
            .child(info)
            .child(self.transcript(cx))
            .child(form)
    }
}
