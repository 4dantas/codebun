use super::*;

impl BtwPanel {
    pub(super) fn model_picker(&self, cx: &mut Context<Self>) -> AnyElement {
        let theme = Theme::global(cx);
        let models = items_of(&self.side["models"]);
        let current = text_of(&self.side["model"]);
        let selected = models.iter().find(|model| model["id"] == current).map(|model| text_of(&model["name"])).unwrap_or(current);
        let label = if selected.is_empty() { bar_label(&self.locale, "btw.model") } else { selected };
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
                        menu.item(PopupMenuItem::new(text_of(&model["name"]).to_owned()).checked(id == side["model"]).on_click(
                            move |_, window, cx| {
                                let _ = owner.update(cx, |panel, cx| {
                                    if panel.idle() {
                                        panel.run_command("setSideConversationModel", json!({"model":id}), window, cx)
                                    }
                                });
                            },
                        ))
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

    pub(super) fn header(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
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
                kit::icon_button("btw-close", "X", close, theme).aria_label(close).on_click(
                    cx.listener(|this, _, window, cx| this.run_command("closeSideConversation", Value::Null, window, cx)),
                ),
            )
    }

    pub(super) fn ask_form(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = &self.locale;
        let enabled = self.idle() && !self.field.read(cx).value().trim().is_empty();
        let mut form =
            div().flex_shrink_0().border_t_1().border_color(theme.line_subtle).p(px(12.)).flex().flex_col().gap(px(8.));
        if let Some(error) = self.error.as_deref().or(self.side["error"].as_str()).filter(|error| !error.is_empty()) {
            form = form.child(div().text_color(theme.error).child(error.to_owned()));
        }
        if self.side["state"] != "idle" {
            form = form.child(
                div()
                    .text_color(theme.muted)
                    .child(bar_label(locale, if self.side["state"] == "connecting" { "btw.connecting" } else { "btw.thinking" })),
            );
        }
        let ask = bar_label(locale, "btw.ask");
        form = form.child(
            row()
                .gap(px(8.))
                .child(div().min_w_0().flex_1().child(Input::new(&self.field).aria_label(bar_label(locale, "btw.placeholder"))))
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
