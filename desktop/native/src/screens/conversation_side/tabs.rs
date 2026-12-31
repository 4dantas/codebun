use super::*;

impl ChatSide {
    pub(crate) fn panel_width(&self, window: &Window, cx: &App) -> Pixels {
        let sidebar = if self.model.read(cx).store.ui.sidebar { Theme::global(cx).sidebar_width } else { px(0.) };
        let chat_width = if self.shows_question_preview() { MIN_QUESTION_CHAT_WIDTH } else { MIN_CHAT_WIDTH };
        let room = window.viewport_size().width - window.client_inset().unwrap_or_default() * 2. - sidebar - chat_width;
        px(self.width).min(room).max(px(320.))
    }

    pub(super) fn panel(&self, theme: &Theme, window: &Window, cx: &mut Context<Self>) -> Div {
        let locale = self.model.read(cx).store.locale().to_owned();
        let locale = locale.as_str();
        let tabs = self.panel_tabs(locale, theme, cx);
        let wide = BtwPanel::wide(window, theme);
        let width = self.panel_width(window, cx);
        let is_compact = wide && !self.maximized && width < COMPACT_PREVIEW_WIDTH;
        let section = match (self.section, self.items.get(self.active)) {
            (Some(Section::Resources), _) => self.resource_home(locale, theme, cx).into_any_element(),
            (Some(Section::Preview), Some(_)) => self.preview(is_compact, locale, theme, cx).into_any_element(),
            (Some(Section::Question), _) => self.render_question_preview(is_compact, cx),
            (Some(Section::Snippet), _) => self.snippet.as_ref().map_or_else(|| Empty.into_any_element(), |snippet| snippet.body.clone().into_any_element()),
            (Some(Section::Browser), _) => self.browser.clone().into_any_element(),
            (Some(Section::Whiteboard), _) => whiteboard::docked(&self.model, cx).map_or_else(|| Empty.into_any_element(), IntoElement::into_any_element),
            (Some(Section::Annotation(board_id)), _) => self.annotation_panel(board_id, locale, theme, cx).into_any_element(),
            (Some(Section::Changes), _) => self.changes.clone().into_any_element(),
            _ => Empty.into_any_element(),
        };
        div()
            .flex_shrink_0()
            .flex()
            .flex_col()
            .bg(theme.surface)
            .map(|panel| match (self.maximized, wide) {
                (true, _) => panel.size_full(),
                (false, true) => panel.h_full().w(width),
                (false, false) => panel.size_full().border_b_1().border_color(theme.line_subtle),
            })
            .child(tabs)
            .child(div().flex_1().min_h_0().flex().flex_col().overflow_hidden().child(section))
    }

    pub(super) fn preview(&self, is_compact: bool, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let item = &self.items[self.active];
        let title = (!is_compact || !has_source_view(&item.path)).then(|| self.preview_title(item, theme, cx));
        let header =
            Media::new(&self.model, &item.path).with_menu(self.preview_header(title, locale, theme, cx).id("preview-header"));
        let body = self.preview_body(item, locale, theme, cx);
        div().size_full().flex().flex_col().child(header).child(div().flex_1().min_h_0().overflow_hidden().child(body))
    }

    pub(super) fn preview_title(&self, item: &Item, theme: &Theme, cx: &App) -> Div {
        let store = &self.model.read(cx).store;
        let roots: Vec<&str> = store
            .snapshot
            .pointer("/conversation/workspace/folders")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|folder| folder["path"].as_str())
            .collect();
        let name = basename(&item.path);
        div().flex().flex_1().min_w_0().items_center().gap(px(8.)).child(file_icon(name, theme.icon.md, theme)).child(
            div()
                .flex()
                .flex_col()
                .min_w_0()
                .child(
                    div()
                        .truncate()
                        .text_size(theme.text_sm.size)
                        .line_height(theme.text_sm.line)
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(theme.fg)
                        .child(name.to_owned()),
                )
                .child(
                    div()
                        .truncate()
                        .text_size(theme.text_xs.size)
                        .line_height(theme.text_xs.line)
                        .text_color(theme.subtle)
                        .child(folder(&item.path, &roots)),
                ),
        )
    }

    pub(super) fn preview_header(&self, title: Option<Div>, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let item = &self.items[self.active];
        let (path, line) = (item.path.clone(), item.line);
        let button = |id: &'static str, glyph: &str, label: &'static str| kit::icon_button(id, glyph, label, theme);
        let is_compact = title.is_none();
        let switch = has_source_view(&item.path).then(|| {
            let choices = [
                (false, "preview-mode-preview", "Eye", pick(locale, "Prévia", "Preview")),
                (true, "preview-mode-code", "FileCode", pick(locale, "Código", "Code")),
            ];
            div().flex().flex_shrink_0().gap(px(2.)).children(choices.map(|(code, id, glyph, label)| {
                toggle_icon_button(IconToggle { id, icon_name: glyph, label, is_selected: item.code == code }, theme)
                    .on_click(cx.listener(move |this, _, _, cx| this.set_code(code, cx)))
            }))
        });
        let contents = self.current_markdown(cx).map(|tab| tab.update(cx, |tab, cx| tab.panel_buttons(!item.code, theme, cx)));
        let attachment_path = item.path.clone();
        let attach = button("preview-attach", "Paperclip", pick(locale, "Anexar ao rascunho", "Attach to draft")).on_click(
            cx.listener(move |this, _, _, cx| {
                crate::conversation::agent::signal(
                    &this.model,
                    "attachFile",
                    json!({
                        "conversationId": this.conversation, "path": attachment_path,
                    }),
                    cx,
                );
            }),
        );
        let copy = (!matches!(item.body, Body::Image(_) | Body::Note(_)) && !has_binary_preview(&item.path)).then(|| {
            let (glyph, label) = if self.copied {
                ("Check", pick(locale, "Copiado", "Copied"))
            } else {
                ("Copy", pick(locale, "Copiar conteúdo", "Copy contents"))
            };
            button("preview-copy", glyph, label).on_click(cx.listener(|this, _, _, cx| this.copy(cx)))
        });
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(6.))
            .h(if is_compact { theme.control.lg } else { theme.control.lg + theme.text_xs.line })
            .border_b_1()
            .border_color(theme.line_subtle)
            .pl(px(12.))
            .pr(px(8.))
            .children(title)
            .children(switch)
            .children(contents)
            .when(is_compact, |header| header.child(div().flex_1()))
            .child(
                div()
                    .flex()
                    .flex_shrink_0()
                    .items_center()
                    .gap(px(2.))
                    .child(attach)
                    .children(copy)
                    .child(button("preview-open", "ExternalLink", pick(locale, "Abrir em Arquivos", "Open in Files")).on_click(
                        cx.listener(move |this, _, _, cx| {
                            let document = DocumentRef { path: path.clone(), line, reveal: false };
                            open_document(document, &this.model, cx);
                        }),
                    ))
                    .child(button("preview-reload", "RefreshCw", pick(locale, "Recarregar", "Reload")).on_click(cx.listener(
                        |this, _, window, cx| {
                            let path = this.items[this.active].path.clone();
                            this.load(path, window, cx);
                            cx.notify();
                        },
                    ))),
            )
    }

    pub(super) fn panel_tabs(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let snippet = self.snippet.as_ref().map(|snippet| self.section_tab(SectionTab { section: Section::Snippet, glyph: snippet.icon, label: snippet.title(locale) }, theme, cx));
        let changes = self.has_changes_tab.then(|| self.section_tab(SectionTab { section: Section::Changes, glyph: "GitCompareArrows", label: pick(locale, "Alterações", "Changes") }, theme, cx));
        let browser = self.has_browser_tab.then(|| self.section_tab(SectionTab { section: Section::Browser, glyph: "Globe", label: pick(locale, "Navegador", "Browser") }, theme, cx));
        let board = whiteboard::docked(&self.model, cx).is_some().then(|| self.section_tab(SectionTab { section: Section::Whiteboard, glyph: "PenTool", label: pick(locale, "Quadro", "Whiteboard") }, theme, cx));
        let files: Vec<AnyElement> = (0..self.items.len()).map(|index| self.file_tab(index, locale, theme, cx)).collect();
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(4.))
            .h(theme.control.lg)
            .px(px(8.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(
                kit::focusable_choice(
                    panel_tab("panel-resources".into(), self.section == Some(Section::Resources), theme)
                        .px(px(8.))
                        .child(kit::icon("LayoutGrid", theme.icon.sm, theme.accent))
                        .when(self.section == Some(Section::Resources), |tab| tab.child(pick(locale, "Recursos", "Resources"))),
                    pick(locale, "Recursos da conversa", "Conversation resources"),
                    self.section == Some(Section::Resources),
                    theme,
                )
                .tooltip(crate::design::key_badge::plain_tooltip(pick(locale, "Recursos da conversa", "Conversation resources")))
                .on_click(cx.listener(|this, _, _, cx| this.activate(Section::Resources, cx))),
            )
            .child(
                div()
                    .id("preview-tabs")
                    .flex()
                    .flex_1()
                    .min_w_0()
                    .gap(px(4.))
                    .px(px(8.))
                    .overflow_x_scroll()
                    .track_scroll(&self.tabs_scroll)
                    .children(self.question_tab.as_ref().map(|_| {
                        self.section_tab(
                            SectionTab { section: Section::Question, glyph: "Eye", label: pick(locale, "Prévia", "Preview") },
                            theme,
                            cx,
                        )
                    }))
                    .children(snippet)
                    .children(changes)
                    .children(browser)
                    .children(board)
                    .children(self.annotations.iter().map(|annotation| self.section_tab(SectionTab { section: annotation.section(), glyph: "PenTool", label: annotation.name.clone() }, theme, cx)))
                    .children(files),
            )
            .child(self.panel_controls(locale, theme, cx))
    }

    pub(super) fn section_tab(
        &self,
        SectionTab { section, glyph, label }: SectionTab<'_, impl Into<SharedString>>,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let id: SharedString = match section {
            Section::Resources => "panel-resources".into(),
            Section::Question => "panel-question".into(),
            Section::Snippet => "panel-snippet".into(),
            Section::Changes => "panel-changes".into(),
            Section::Browser => "panel-browser".into(),
            Section::Preview => "panel-preview".into(),
            Section::Whiteboard => "panel-whiteboard".into(),
            Section::Annotation(board_id) => format!("panel-annotation-{board_id}").into(),
        };
        let locale = self.model.read(cx).store.locale();
        let close_label = match section {
            Section::Whiteboard => pick(locale, "Fechar quadro", "Close whiteboard"),
            _ => pick(locale, "Fechar aba", "Close tab"),
        };
        panel_tab(id.clone().into(), self.section == Some(section), theme)
            .pl(px(8.))
            .pr(px(2.))
            .child(kit::icon(glyph, theme.icon.sm, theme.muted))
            .child(label.into())
            .on_click(cx.listener(move |this, _, _, cx| this.activate(section, cx)))
            .child(kit::icon_button(SharedString::from(format!("{id}-close")), "X", close_label, theme).on_click(cx.listener(
                move |this, _, window, cx| {
                    cx.stop_propagation();
                    this.close_section(section, window, cx);
                },
            )))
    }

    pub(super) fn close_section(&mut self, section: Section, window: &mut Window, cx: &mut Context<Self>) {
        match section {
            Section::Question => self.discard_question_preview(),
            Section::Snippet => self.snippet = None,
            Section::Changes => self.has_changes_tab = false,
            Section::Browser => {
                self.has_browser_tab = false;
                self.browser.update(cx, |browser, cx| browser.reset(window, cx));
            }
            Section::Annotation(_) => self.annotations.retain(|annotation| annotation.section() != section),
            Section::Whiteboard => whiteboard::close_dock(&self.model, cx),
            Section::Resources | Section::Preview => return,
        }
        self.changed(cx);
    }

    pub(super) fn file_tab(&self, index: usize, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let name = basename(&self.items[index].path).to_owned();
        let tab = panel_tab(("preview-tab", index).into(), self.section == Some(Section::Preview) && index == self.active, theme)
            .pl(px(8.))
            .pr(px(2.))
            .child(file_icon(&name, theme.icon.sm, theme))
            .child(name)
            .on_click(cx.listener(move |this, _, _, cx| {
                this.active = index;
                this.activate(Section::Preview, cx);
            }))
            .child(kit::icon_button(("preview-close", index), "X", pick(locale, "Fechar", "Close"), theme).on_click(
                cx.listener(move |this, _, _, cx| {
                    cx.stop_propagation();
                    this.close(index, cx);
                }),
            ));
        Media::new(&self.model, &self.items[index].path).with_menu(tab)
    }

    pub(super) fn panel_controls(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let (maximize_glyph, maximize_label) = match self.maximized {
            true => ("Minimize2", pick(locale, "Restaurar tamanho", "Restore size")),
            false => ("Maximize2", pick(locale, "Maximizar", "Maximize")),
        };
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(2.))
            .child(kit::icon_button("preview-max", maximize_glyph, maximize_label, theme).on_click(cx.listener(|this, _, _, cx| {
                this.maximized = !this.maximized;
                this.changed(cx);
            })))
            .child(kit::icon_button("preview-hide", "X", pick(locale, "Fechar painel", "Close panel"), theme).on_click(cx.listener(
                |this, _, _, cx| {
                    this.open = false;
                    this.changed(cx);
                },
            )))
    }

    pub(super) fn preview_body(&self, item: &Item, locale: &str, theme: &Theme, cx: &App) -> AnyElement {
        let text_view = |text: String| {
            div()
                .size_full()
                .p(px(12.))
                .text_size(theme.text_sm.size)
                .child(
                    source_view(SharedString::from(format!("source:{}", item.path)), text.into(), &self.model).scrollable(true),
                )
                .into_any_element()
        };
        match (&item.body, item.code, &item.source) {
            (Body::Markdown, _, _) => {
                let Some(tab) = self.current_markdown(cx) else { return Empty.into_any_element() };
                if item.code
                    && let Some(text) = tab.read(cx).text(cx)
                {
                    return text_view(fenced(&item.path, &text));
                }
                tab.into_any_element()
            }
            (_, true, Some(source)) => text_view(fenced(&item.path, source)),
            (_, true, None) | (Body::Loading, _, _) => note(pick(locale, "Carregando…", "Loading…").into(), theme).into_any_element(),
            (Body::Note(text), _, _) => note(text.clone(), theme).into_any_element(),
            (Body::Document(view), _, _) => div().size_full().child(view.clone()).into_any_element(),
            (Body::Image(viewer), _, _) => viewer.clone().into_any_element(),
            (Body::Text(text), _, _) => text_view(text.to_string()),
        }
    }
}
