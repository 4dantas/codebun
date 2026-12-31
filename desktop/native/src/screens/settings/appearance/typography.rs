use super::*;

impl Appearance {
    pub(super) fn font_picker(&self, code: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let (id, brand) = if code { ("code-font", "DM Mono") } else { ("ui-font", "DM Sans") };
        let value = if code { self.prefs.code_font.clone() } else { self.prefs.ui_font.clone() };
        let options = vec![
            ("brand".into(), format!("{brand} · {}", pick(locale, "padrão", "default")).into()),
            ("system".into(), pick(locale, "Do sistema", "System").into()),
            ("custom".into(), pick(locale, "Personalizada…", "Custom…").into()),
        ];
        let on_pick = ui::pick_handler(move |this: &mut Self, value: SharedString, _, cx| {
            this.edit_prefs(|prefs| *(if code { &mut prefs.code_font } else { &mut prefs.ui_font }) = value.to_string(), cx);
        });
        let input = if code { &self.code_custom_input } else { &self.ui_custom_input };
        div()
            .w(px(224.))
            .flex()
            .flex_col()
            .gap(px(4.))
            .child(ui::select(SelectOptions { id, options, selected_key: &value, is_disabled: false }, on_pick, cx))
            .when(value == "custom", |column| column.child(Input::new(input)))
    }

    pub(super) fn size_stepper(&self, code: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let (id, value, range) = if code {
            ("code-size", self.prefs.code_size, CODE_SIZE_RANGE)
        } else {
            ("ui-size", self.prefs.ui_size, UI_SIZE_RANGE)
        };
        let muted = Theme::global(cx).subtle;
        let on_change: ui::Change<Self> = std::rc::Rc::new(move |this: &mut Self, next, _, cx| {
            this.edit_prefs(|prefs| *(if code { &mut prefs.code_size } else { &mut prefs.ui_size }) = next, cx);
        });
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .child(ui::stepper(StepperValue { id, current_value: value, range }, locale, on_change, cx))
            .child(div().text_color(muted).child("px"))
    }
}

pub(super) fn typography_preview(locale_code: &str, theme: &Theme) -> Div {
    div()
        .px(px(12.))
        .py(px(8.))
        .flex()
        .flex_col()
        .gap(px(4.))
        .child(ui::note(pick(locale_code, "Prévia", "Preview"), theme))
        .child(div().truncate().child(pick(
            locale_code,
            "O agente leu 12 arquivos e propôs 3 mudanças.",
            "The agent read 12 files and proposed 3 changes.",
        )))
        .child(
            div()
                .truncate()
                .font_family(theme.mono.clone())
                .text_size(theme.text_code.size)
                .child("const total = price * 1.08; // 0O 1lI"),
        )
}
