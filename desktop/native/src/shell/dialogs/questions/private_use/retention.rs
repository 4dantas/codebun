use super::*;

impl QuestionDialog {
    pub(in super::super) fn toggle_saved_secret(&mut self, mode: SecretMode, saved_index: usize) {
        let is_chosen = self.secret_mode == mode && self.secret_storage.saved_index == saved_index;
        self.secret_mode = if is_chosen { SecretMode::Once } else { mode };
        self.secret_storage.saved_index = saved_index;
    }

    pub(in super::super) fn render_saved_secrets(&self, context: &RenderContext) -> Option<Div> {
        let target = self.request.private_use.as_ref()?;
        if target.saved_secrets.is_empty() && !target.has_session_secret {
            return None;
        }
        let (locale, theme) = (context.locale, context.theme);
        let conversation_value = target.has_session_secret.then(|| {
            let label = pick(locale, "Valor desta conversa", "Value from this conversation").to_owned();
            self.render_saved_choice(("secret-reuse-conversation", 0), SecretMode::ReuseConversation, (0, label, None), context)
        });
        let saved = target.saved_secrets.iter().enumerate().map(|(index, saved)| {
            let scope = target.scope_label(&saved.scope, locale);
            self.render_saved_choice(
                ("secret-saved", index),
                SecretMode::Saved,
                (index, saved.name.clone(), Some(scope)),
                context,
            )
        });
        let is_reusing = !matches!(self.secret_mode, SecretMode::Once | SecretMode::Conversation | SecretMode::Device);
        let hint = is_reusing.then(|| {
            div().text_color(theme.muted).text_size(theme.text_sm.size).line_height(theme.text_sm.line).child(pick(
                locale,
                "O valor guardado será usado. Clique de novo para digitar outro.",
                "The stored value will be used. Click again to type another one.",
            ))
        });
        Some(
            section(pick(locale, "Segredos salvos", "Saved secrets"), theme)
                .child(div().flex().flex_wrap().gap(px(6.)).children(conversation_value).children(saved))
                .children(hint),
        )
    }

    pub(super) fn render_saved_choice(
        &self,
        id: (&'static str, usize),
        mode: SecretMode,
        (saved_index, name, scope): (usize, String, Option<String>),
        context: &RenderContext,
    ) -> Stateful<Div> {
        let theme = context.theme;
        let is_chosen = self.secret_mode == mode && self.secret_storage.saved_index == saved_index;
        let view = context.view.clone();
        kit::focusable_choice(div().id(id), name.clone(), is_chosen, theme)
            .flex()
            .items_center()
            .gap(px(6.))
            .h(theme.control.sm)
            .px(px(10.))
            .rounded(theme.radius)
            .border_1()
            .border_color(if is_chosen { theme.accent } else { theme.line })
            .bg(if is_chosen { theme.active } else { theme.surface })
            .cursor_pointer()
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .child(kit::icon("Lock", theme.icon.sm, if is_chosen { theme.accent } else { theme.muted }))
            .child(div().font_family(theme.mono.clone()).child(name))
            .children(scope.map(|scope| div().text_color(theme.muted).child(scope)))
            .on_click(move |_, window, cx| {
                change_question(&view, window, cx, |question, _, _| question.toggle_saved_secret(mode, saved_index));
            })
    }

    pub(in super::super) fn render_secret_retention(&self, context: &RenderContext) -> Option<Div> {
        let target = self.request.private_use.as_ref()?;
        if matches!(self.secret_mode, SecretMode::ReuseConversation | SecretMode::Saved) {
            return None;
        }
        let (locale, theme) = (context.locale, context.theme);
        let save_label = if target.stores_named_secrets() {
            pick(locale, "Salvar", "Save")
        } else {
            pick(locale, "Salvar no sistema", "Save to system")
        };
        let durations = [
            (SecretMode::Once, pick(locale, "Só agora", "Just now")),
            (SecretMode::Conversation, pick(locale, "Nesta conversa", "This conversation")),
            (SecretMode::Device, save_label),
        ];
        let view = context.view.clone();
        let duration = kit::segmented(
            SegmentOptions { id: "secret-retention", options: &durations, selected: Some(self.secret_mode) },
            theme,
            move |mode, window, cx| {
                change_question(&view, window, cx, |question, _, _| question.secret_mode = mode);
            },
        );
        let is_saving_named = self.secret_mode == SecretMode::Device && target.stores_named_secrets();
        Some(
            section(pick(locale, "Guardar", "Keep"), theme)
                .child(div().flex().child(duration))
                .when(is_saving_named, |section| section.children(self.render_save_details(target, context))),
        )
    }

    pub(super) fn render_save_details(&self, target: &PrivateUse, context: &RenderContext) -> Option<Div> {
        let (locale, theme) = (context.locale, context.theme);
        let name_input = self.secret_storage.name_input.as_ref()?;
        let is_name_valid = normalize_secret_name(&self.secret_storage.name).is_some();
        let choices = target
            .scopes
            .iter()
            .enumerate()
            .map(|(index, known)| ScopeChoice::at_level(index, &known.scope, known.label.clone(), locale))
            .collect();
        let view = context.view.clone();
        let scope = ScopeSelect::new(
            "secret-scope",
            pick(locale, "Disponível em", "Available in"),
            choices,
            Some(self.secret_storage.scope_index),
        )
        .render(theme, move |index, window, cx| {
            change_question(&view, window, cx, |question, _, _| question.secret_storage.scope_index = index);
        });
        let name = div()
            .w(theme.scale_with_text(SECRET_NAME_WIDTH))
            .max_w_full()
            .px(px(10.))
            .rounded(theme.radius)
            .border_1()
            .border_color(if is_name_valid { theme.line } else { theme.error })
            .bg(theme.raised)
            .font_family(theme.mono.clone())
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .child(Input::new(name_input).appearance(false).aria_label(pick(locale, "Nome do segredo", "Secret name")));
        let name_rule = (!is_name_valid).then(|| {
            div().text_color(theme.error).text_size(theme.text_sm.size).line_height(theme.text_sm.line).child(pick(
                locale,
                "Comece com uma letra e use letras, números e _.",
                "Start with a letter and use letters, digits and _.",
            ))
        });
        Some(
            div()
                .flex()
                .flex_col()
                .gap(px(8.))
                .child(div().flex().flex_wrap().items_center().gap(px(8.)).child(name).child(scope))
                .children(name_rule),
        )
    }
}
