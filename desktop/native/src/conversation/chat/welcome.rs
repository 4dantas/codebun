use super::*;

impl ChatView {
    pub(super) fn empty(&self, theme: &Theme, cx: &Context<Self>) -> Stateful<Div> {
        let store = &self.model.read(cx).store;
        let locale = store.locale();
        let connected = store
            .snapshot
            .get("plugins")
            .and_then(|plugins| plugins.as_array())
            .is_some_and(|plugins| plugins.iter().any(|plugin| plugin.get("connected").and_then(Value::as_bool) == Some(true)));
        let (title, text) = empty_chat_copy(locale, connected, &store.agents);
        let compact = self.empty_height < MIN_HEIGHT_FOR_EMPTY_DESCRIPTION;
        let measure = crate::shell::preview_controls::measure(cx.entity().downgrade(), Self::measure_empty_chat);
        div().id("empty-chat").size_full().overflow_y_scroll().child(measure).child(
            div()
                .w_full()
                .mx_auto()
                .max_w(theme.read_width)
                .min_h(relative(1.))
                .flex()
                .flex_col()
                .justify_center()
                .px(px(24.))
                .py(if compact { px(8.) } else { px(24.) })
                .when(self.empty_height >= MIN_HEIGHT_FOR_EMPTY_ART, |this| {
                    let art = if connected { Art::Conversation } else { Art::ConnectAgents };
                    this.child(div().mb(px(16.)).child(art::spot(art, false, theme)))
                })
                .when(self.empty_height >= MIN_HEIGHT_FOR_EMPTY_LOGO, |body| body.child(
                    svg()
                        .path("brand/codebun-logo.svg")
                        .h(px(EMPTY_CHAT_LOGO_HEIGHT))
                        .w(px(EMPTY_CHAT_LOGO_WIDTH))
                        .mb(px(20.))
                        .text_color(theme.accent),
                ))
                .child(
                    div()
                        .text_size(theme.text_xl.size)
                        .line_height(theme.text_xl.line)
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(theme.fg)
                        .child(title),
                )
                .when(!compact, |body| body.child(div().mt(px(4.)).text_color(theme.muted).child(text)))
                .when(!connected, |body| body.child(self.render_connect_button(locale)))
                .child(self.render_example_prompts(locale, theme)),
        )
    }

    pub(super) fn measure_empty_chat(&mut self, bounds: Bounds<Pixels>, cx: &mut Context<Self>) {
        if self.empty_height != bounds.size.height {
            self.empty_height = bounds.size.height;
            cx.notify();
        }
    }

    pub(super) fn render_connect_button(&self, locale: &str) -> Div {
        div().mt(px(12.)).flex().child(
            Button::new("connect")
                .label(pick(locale, "Conectar agentes", "Connect agents"))
                .on_click({
                    let model = self.model.clone();
                    move |_, _, cx| crate::conversation::agent::navigate(&model, "plugins", cx)
                })
                .primary(),
        )
    }

    pub(super) fn render_example_prompts(&self, locale: &str, theme: &Theme) -> Div {
        let examples = [
            (
                "Compass",
                pick(locale, "Explicar o projeto", "Explain the project"),
                pick(
                    locale,
                    "Explique como este projeto está organizado e por onde começar.",
                    "Explain how this project is organized and where to start.",
                ),
            ),
            (
                "Bug",
                pick(locale, "Corrigir o teste que falha", "Fix the failing test"),
                pick(locale, "Encontre e corrija o teste que está falhando.", "Find and fix the failing test."),
            ),
            (
                "GitCompareArrows",
                pick(locale, "Revisar as alterações", "Review the changes"),
                pick(
                    locale,
                    "Revise as alterações ainda não commitadas e aponte os riscos.",
                    "Review the uncommitted changes and point out the risks.",
                ),
            ),
            (
                "ListChecks",
                pick(locale, "Planejar uma funcionalidade", "Plan a feature"),
                pick(
                    locale,
                    "Planeje a próxima funcionalidade antes de escrever código.",
                    "Plan the next feature before writing any code.",
                ),
            ),
        ];
        div().mt(px(20.)).flex().flex_col().gap(px(8.)).children(examples.chunks_exact(2).map(|pair| {
            div().flex().gap(px(8.)).children(
                pair.iter().map(|&(icon_name, label, prompt)| {
                    self.render_example_prompt(icon_name, label, prompt, theme).flex_1().w_0()
                }),
            )
        }))
    }

    pub(super) fn render_example_prompt(
        &self,
        name: &'static str,
        label: &'static str,
        prompt: &'static str,
        theme: &Theme,
    ) -> Stateful<Div> {
        let model = self.model.clone();
        div()
            .id(name)
            .flex()
            .items_center()
            .gap(px(8.))
            .min_w_0()
            .rounded(theme.radius)
            .border_1()
            .border_color(theme.line)
            .bg(theme.surface)
            .px(px(12.))
            .py(px(10.))
            .cursor_pointer()
            .hover(|style| style.border_color(theme.line_strong).bg(theme.hover))
            .tooltip(crate::design::key_badge::plain_tooltip(prompt))
            .on_click(move |_, _, cx| {
                model.update(cx, |_, cx| cx.emit(ModelEvent::Other("restoreDraft".into(), json!({ "text": prompt }))));
            })
            .child(kit::icon(name, theme.icon.md, theme.muted))
            .child(
                div()
                    .min_w_0()
                    .text_size(theme.text_sm.size)
                    .line_height(theme.text_sm.line)
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(theme.fg)
                    .child(label),
            )
    }
}

pub(super) fn empty_chat_copy(locale: &str, is_connected: bool, agents: &Agents) -> (&'static str, String) {
    if is_connected {
        (
            pick(locale, "O que vamos construir?", "What are we building?"),
            pick(
                locale,
                "O principal lê o projeto, planeja e delega o que for preciso.",
                "The principal reads the project, plans and delegates what is needed.",
            )
            .to_owned(),
        )
    } else {
        (
            pick(locale, "Conecte um agente para começar", "Connect an agent to get started"),
            pick(locale, "{agents}, com as contas que você já tem.", "{agents}, with the accounts you already have.")
                .replace("{agents}", &agents.product_list(locale)),
        )
    }
}
