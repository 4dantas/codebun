use super::*;

impl Board {
    pub(super) fn choices(
        &self,
        key: &'static str,
        options: &[(&'static str, Value)],
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let labelled: Vec<(SegmentLabel, Value)> =
            options.iter().map(|(name, value)| (SegmentLabel::Text(name), value.clone())).collect();
        self.segments(key, &labelled, theme, cx)
    }

    pub(super) fn segments(
        &self,
        key: &'static str,
        options: &[(SegmentLabel, Value)],
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let current = self.current_style(key);
        let mut track = div().flex_shrink_0().flex().gap(px(2.)).w_full().rounded(theme.radius).bg(theme.hover).p(px(2.));
        for (index, (segment_label, value)) in options.iter().enumerate() {
            let is_selected = current.as_f64().zip(value.as_f64()).map_or(current == *value, |(a, b)| a == b);
            let (value, hover) = (value.clone(), theme.fg);
            let ink = if is_selected { theme.fg } else { theme.muted };
            let name = match *segment_label {
                SegmentLabel::Text(name) | SegmentLabel::Sample(_, name) | SegmentLabel::Icon(_, name) => name,
            };
            let segment =
                kit::focusable_choice(div().id(SharedString::from(format!("wb-{key}-{index}"))), name, is_selected, theme)
                    .flex_1()
                    .min_w_0()
                    .h(theme.control.xs)
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(theme.radius_sm)
                    .text_size(theme.text_xs.size)
                    .cursor_pointer()
                    .map(|segment| match is_selected {
                        true => segment.bg(theme.surface).shadow_sm().text_color(theme.fg),
                        false => segment.text_color(theme.muted).hover(move |style| style.text_color(hover)),
                    })
                    .on_click(cx.listener(move |this, _, _, cx| this.set_style(key, value.clone(), cx)));
            track = track.child(match *segment_label {
                SegmentLabel::Text(text) => segment.child(text),
                SegmentLabel::Sample(sample, text) => segment.tooltip(tooltip(text)).child(style_sample(sample, ink)),
                SegmentLabel::Icon(glyph, text) => segment.tooltip(tooltip(text)).child(kit::icon(glyph, theme.icon.sm, ink)),
            });
        }
        track
    }

    pub(super) fn swatches(&self, key: &'static str, colors: &[&'static str], theme: &Theme, cx: &mut Context<Self>) -> Div {
        let current = self.current_style(key);
        let is_dark = theme.mode.is_dark();
        let hover_ring = theme.line_strong;
        let mut line = div().flex_shrink_0().flex().flex_wrap().justify_between().items_center().gap(px(2.));
        for (index, &value) in colors.iter().enumerate() {
            let is_selected = current.as_str().is_some_and(|color| color.eq_ignore_ascii_case(value));
            let chip =
                div().size(SWATCH_SIZE).rounded_full().flex().items_center().justify_center().border_1().border_color(theme.line);
            let chip = match color(&paint(value, is_dark)) {
                Some(shown) => chip.bg(shown),
                None => chip.child(kit::icon("Ban", theme.icon.sm, theme.muted)),
            };
            line = line.child(
                kit::focusable_choice(div().id(SharedString::from(format!("wb-{key}-{index}"))), value, is_selected, theme)
                    .p(SWATCH_RING_GAP)
                    .rounded_full()
                    .bg(theme.surface)
                    .border_2()
                    .border_color(if is_selected { theme.accent } else { transparent_black() })
                    .cursor_pointer()
                    .when(!is_selected, |swatch| swatch.hover(move |style| style.border_color(hover_ring)))
                    .tooltip(tooltip(value))
                    .child(chip)
                    .on_click(cx.listener(move |this, _, _, cx| this.set_style(key, json!(value), cx))),
            );
        }
        line
    }

    pub(super) fn fill_controls(&self, body: Stateful<Div>, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let locale = self.locale.as_str();
        body.child(label(pick(locale, "Fundo", "Background"), theme).mt_0())
            .child(self.swatches("backgroundColor", &FILLS, theme, cx))
            .child(option_row(
                pick(locale, "Padrão", "Pattern"),
                self.segments(
                    "fillStyle",
                    &[
                        (SegmentLabel::Sample(StyleSample::Fill(0), pick(locale, "Hachura", "Hachure")), json!("hachure")),
                        (
                            SegmentLabel::Sample(StyleSample::Fill(1), pick(locale, "Cruzado", "Cross-hatch")),
                            json!("cross-hatch"),
                        ),
                        (SegmentLabel::Sample(StyleSample::Fill(2), pick(locale, "Sólido", "Solid")), json!("solid")),
                    ],
                    theme,
                    cx,
                ),
                theme,
            ))
    }

    fn style_choices(
        &self,
        (key, title): (&'static str, &'static str),
        options: &[(StyleSample, &'static str, i64)],
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let choices: Vec<_> = options.iter().map(|&(sample, label, number)| (SegmentLabel::Sample(sample, label), json!(number))).collect();
        option_row(title, self.segments(key, &choices, theme, cx), theme)
    }

    pub(super) fn stroke_controls(&self, body: Stateful<Div>, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let locale = self.locale.as_str();
        let body = body
            .child(self.style_choices(
                ("strokeWidth", pick(locale, "Espessura", "Width")),
                &[
                    (StyleSample::Width(1.), pick(locale, "Fina", "Thin"), 1),
                    (StyleSample::Width(2.), pick(locale, "Média", "Medium"), 2),
                    (StyleSample::Width(4.), pick(locale, "Grossa", "Thick"), 4),
                ],
                theme,
                cx,
            ))
            .child(option_row(
                pick(locale, "Linha", "Line"),
                self.segments(
                    "strokeStyle",
                    &[
                        (SegmentLabel::Icon("StrokeSolid", pick(locale, "Contínuo", "Solid")), json!("solid")),
                        (SegmentLabel::Icon("StrokeDashed", pick(locale, "Tracejado", "Dashed")), json!("dashed")),
                        (SegmentLabel::Icon("StrokeDotted", pick(locale, "Pontilhado", "Dotted")), json!("dotted")),
                    ],
                    theme,
                    cx,
                ),
                theme,
            ));
        if self.tool == Tool::Pen
            || !self.selection.is_empty()
                && self
                    .selection
                    .iter()
                    .all(|&index| self.scene.elements.get(index).is_some_and(|element| element["type"] == "freedraw"))
        {
            return body;
        }
        body.child(self.style_choices(
                ("roughness", pick(locale, "Desenho", "Drawing")),
                &[
                    (StyleSample::Roughness(0.), pick(locale, "Preciso", "Precise"), 0),
                    (StyleSample::Roughness(1.3), pick(locale, "À mão", "Hand-drawn"), 1),
                    (StyleSample::Roughness(2.8), pick(locale, "Esboço", "Sketch"), 2),
                ],
                theme,
                cx,
            ))
    }

    pub(super) fn opacity_control(&self, window: &mut Window, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let name = pick(&self.locale, "Opacidade", "Opacity");
        let percent = self.current_style("opacity").as_f64().unwrap_or(100.).clamp(0., 100.) as f32;
        if self.opacity_slider.read(cx).value().end() != percent {
            self.opacity_slider.update(cx, |slider, cx| slider.set_value(percent, window, cx));
        }
        div()
            .flex_shrink_0()
            .flex()
            .flex_col()
            .gap(px(2.))
            .child(
                div()
                    .flex()
                    .justify_between()
                    .items_center()
                    .child(label(name, theme))
                    .child(div().text_size(theme.text_xs.size).text_color(theme.fg).child(format!("{percent:.0}%"))),
            )
            .child(div().px(SLIDER_THUMB_INSET).child(Slider::new(&self.opacity_slider).accessibility_label(name).w_full()))
    }

    pub(super) fn text_style_controls(&self, body: Stateful<Div>, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let locale = self.locale.as_str();
        let sizes =
            self.choices("fontSize", &[("S", json!(16)), ("M", json!(20)), ("L", json!(28)), ("XL", json!(36))], theme, cx);
        let families = self.choices(
            "fontFamily",
            &[("Normal", json!(NORMAL_FONT_FAMILY)), (pick(locale, "Código", "Code"), json!(CODE_FONT_FAMILY))],
            theme,
            cx,
        );
        body.child(option_row(pick(locale, "Tamanho", "Size"), sizes, theme))
            .child(families.id("wb-font-family").role(Role::Group).aria_label(pick(locale, "Fonte", "Font family")))
            .child(option_row(
                pick(locale, "Alinhar", "Align"),
                self.segments(
                    "textAlign",
                    &[
                        (
                            SegmentLabel::Sample(StyleSample::Alignment(0.), pick(locale, "À esquerda", "Align left")),
                            json!("left"),
                        ),
                        (
                            SegmentLabel::Sample(StyleSample::Alignment(0.5), pick(locale, "Centralizar", "Center")),
                            json!("center"),
                        ),
                        (
                            SegmentLabel::Sample(StyleSample::Alignment(1.), pick(locale, "À direita", "Align right")),
                            json!("right"),
                        ),
                    ],
                    theme,
                    cx,
                ),
                theme,
            ))
    }

    pub(super) fn arrangement_controls(&self, body: Stateful<Div>, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let locale = self.locale.as_str();
        let is_locked = self.selection.iter().all(|&index| self.scene.elements.get(index).is_some_and(locked));
        let mut layers = action_row();
        for (button_id, glyph, name, order) in [
            (
                "wb-back",
                "ArrowDownToLine",
                pick(locale, "Enviar para trás (Ctrl+Shift+[)", "Send to back (Ctrl+Shift+[)"),
                Order::Back,
            ),
            ("wb-backward", "ArrowDown", pick(locale, "Recuar (Ctrl+[)", "Send backward (Ctrl+[)"), Order::Backward),
            ("wb-forward", "ArrowUp", pick(locale, "Avançar (Ctrl+])", "Bring forward (Ctrl+])"), Order::Forward),
            (
                "wb-front",
                "ArrowUpToLine",
                pick(locale, "Trazer para frente (Ctrl+Shift+])", "Bring to front (Ctrl+Shift+])"),
                Order::Front,
            ),
        ] {
            layers = layers.child(
                tool(ToolbarTool { id: button_id, name: glyph, label: name, is_active: false, is_enabled: true }, theme)
                    .on_click(cx.listener(move |board, _, _, cx| board.reorder(order, cx))),
            );
        }
        let actions = action_row()
            .child(
                tool(
                    ToolbarTool {
                        id: "wb-duplicate",
                        name: "Copy",
                        label: pick(locale, "Duplicar (Ctrl+D)", "Duplicate (Ctrl+D)"),
                        is_active: false,
                        is_enabled: true,
                    },
                    theme,
                )
                .on_click(cx.listener(|board, _, _, cx| board.duplicate(cx))),
            )
            .child(
                tool(
                    ToolbarTool {
                        id: "wb-lock",
                        name: "Lock",
                        label: pick(locale, "Travar (Ctrl+Shift+L)", "Lock (Ctrl+Shift+L)"),
                        is_active: is_locked,
                        is_enabled: true,
                    },
                    theme,
                )
                .on_click(cx.listener(|board, _, _, cx| board.toggle_lock(cx))),
            )
            .child(
                tool(
                    ToolbarTool {
                        id: "wb-remove",
                        name: "Trash2",
                        label: pick(locale, "Excluir (Delete)", "Delete (Delete)"),
                        is_active: false,
                        is_enabled: !is_locked,
                    },
                    theme,
                )
                .on_click(cx.listener(|board, _, _, cx| board.delete(cx))),
            );
        body.child(divider(theme)).child(option_row(pick(locale, "Camadas", "Layers"), layers, theme)).child(option_row(
            pick(locale, "Ações", "Actions"),
            actions,
            theme,
        ))
    }
}
