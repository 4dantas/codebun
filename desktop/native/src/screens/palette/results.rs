use super::*;

impl Palette {
    pub(super) fn section_heading(title: String, theme: &Theme) -> Div {
        div()
            .flex_shrink_0()
            .px(px(8.))
            .pt(HEADING_TOP_PADDING)
            .pb(HEADING_BOTTOM_PADDING)
            .truncate()
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .font_weight(FontWeight::MEDIUM)
            .text_color(theme.muted)
            .child(title)
    }

    pub(super) fn result_row(
        &self,
        ResultFocus { here, selected }: ResultFocus,
        row: &Row,
        text: &str,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let theme = Theme::global(cx);
        let more = matches!(row.act, RowAction::Narrow(_));
        let color = if selected { theme.fg } else { theme.muted };
        div()
                .id(("palette-row", here))
                .h(theme.control.md)
                .flex_shrink_0()
                .px(px(8.))
                .flex()
                .items_center()
                .gap(px(10.))
                .rounded(theme.radius_md)
                .when(selected, |el| el.bg(theme.hover))
                .on_mouse_move(cx.listener(move |this, _, _, cx| {
                    if this.index != here {
                        this.index = here;
                        cx.notify();
                    }
                }))
                .on_click(cx.listener(move |this, _, window, cx| this.choose(here, window, cx)))
                .child(kit::icon(&row.icon, theme.icon.md, color))
                .child(
                    div()
                        .truncate()
                        .map(|el| match !row.detail.is_empty() && row.hint.is_empty() {
                            true => el.min_w_0().flex_1(),
                            false => el.flex_shrink_0().max_w(px(430.)),
                        })
                        .when(row.mono, |el| el.font_family(theme.mono.clone()).text_size(theme.text_sm.size))
                        .when(more, |el| el.text_color(theme.muted))
                        .child(highlighted_matches(&row.title, &text, row.loose, theme)),
                )
                .when(!row.hint.is_empty() || row.detail.is_empty(), |el| {
                    el.child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .truncate()
                            .text_color(theme.muted)
                            .text_size(theme.text_sm.size)
                            .child(highlighted_matches(&row.hint.replace('\n', " "), &text, false, theme)),
                    )
                })
                .when(!row.detail.is_empty(), |el| {
                    el.child(
                        div()
                            .flex_shrink_0()
                            .max_w(px(250.))
                            .truncate()
                            .when(row.mono, |el| el.font_family(theme.mono.clone()))
                            .text_size(theme.text_xs.size)
                            .text_color(theme.muted)
                            .child(row.detail.clone()),
                    )
                })
                .when_some(row.shortcut.as_deref(), |el, shortcut| el.child(keys(shortcut, theme)))
    }

    pub(super) fn result_list(
        &mut self,
        sections: &[Section],
        text: &str,
        locale: &str,
        cx: &mut Context<Self>,
    ) -> (Vec<AnyElement>, Vec<Pixels>) {
        let theme = Theme::global(cx).clone();
        let heading_height = HEADING_TOP_PADDING + HEADING_BOTTOM_PADDING + theme.text_xs.line;
        let mut content_height = px(0.);
        let mut row_bottoms = Vec::new();
        let count: usize = sections.iter().map(|section| section.rows.len()).sum();
        let active = self.index.min(count.saturating_sub(1));
        let mut children: Vec<AnyElement> = Vec::new();
        let mut places = Vec::with_capacity(count);
        let mut position = 0;
        for section in sections {
            if section.labelled && section.rows.first().is_some_and(|row| row.heading.is_empty()) {
                children.push(Self::section_heading(label(section.scope, locale).to_owned(), &theme).into_any_element());
                content_height += heading_height;
            }
            let mut last = "";
            for row in &section.rows {
                if !row.heading.is_empty() && row.heading != last {
                    children.push(Self::section_heading(row.heading.clone(), &theme).into_any_element());
                    content_height += heading_height;
                }
                last = &row.heading;
                places.push(children.len());
                children.push(
                    self.result_row(ResultFocus { here: position, selected: position == active }, row, text, cx)
                        .into_any_element(),
                );
                content_height += theme.control.md;
                row_bottoms.push(content_height);
                position += 1;
            }
        }
        self.places = places;
        (children, row_bottoms)
    }

    pub(super) fn empty_message(&self, text: &str, locale: &str) -> String {
        match text.is_empty() {
            _ if matches!(self.read_query(), Query::Line(_)) => match self.files.active {
                Some(_) => pick(locale, "Digite o número da linha.", "Type the line number.").to_owned(),
                None => pick(locale, "Nenhum arquivo aberto.", "No file open.").to_owned(),
            },
            _ if matches!(self.read_query(), Query::Search(Some(Scope::Text), _)) && text.chars().count() < 2 => {
                pick(locale, "Digite pelo menos 2 caracteres.", "Type at least 2 characters.").to_owned()
            }
            true if self.recent_only => pick(locale, "Nenhum projeto recente.", "No recent projects.").to_owned(),
            true => pick(locale, "Nada para mostrar.", "Nothing to show.").to_owned(),
            false => format!("{} “{text}”.", pick(locale, "Nada encontrado para", "Nothing found for")),
        }
    }

    pub(super) fn narrowed_chip(&self, scope: Scope, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        div()
            .id("palette-narrowed")
            .h(theme.control.xs)
            .px(px(8.))
            .flex()
            .items_center()
            .gap(px(4.))
            .rounded(theme.radius_pill)
            .bg(theme.hover)
            .text_size(theme.text_xs.size)
            .font_weight(FontWeight::MEDIUM)
            .text_color(theme.fg)
            .on_click(cx.listener(|this, _, _, cx| {
                this.widen(cx);
                cx.notify();
            }))
            .child(label(scope, locale))
            .child(kit::icon("X", theme.icon.xs, theme.muted))
    }

    pub(super) fn input_row(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let narrowed = match self.read_query() {
            Query::Search(None, _) => self.only,
            _ => None,
        };
        let input = Styled::h(kit::search_input(&self.field, theme).appearance(false), theme.control.lg);
        let input = input.when_some(narrowed, |input, scope| {
            input.prefix(
                div()
                    .flex()
                    .items_center()
                    .gap(px(10.))
                    .child(kit::icon("Search", theme.icon.md, theme.subtle))
                    .child(self.narrowed_chip(scope, locale, theme, cx)),
            )
        });
        div()
            .min_h(theme.control.lg)
            .py(INPUT_ROW_VERTICAL_PADDING)
            .flex_shrink_0()
            .px(px(16.))
            .flex()
            .items_center()
            .gap(px(10.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(div().flex_1().min_w_0().text_size(theme.text_md.size).child(input))
    }
}
