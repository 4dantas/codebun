use super::*;

impl Composer {
    pub(super) fn preview(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.extras.open_preview.as_ref().is_some_and(|(shown, _)| shown == id) {
            self.extras.open_preview = None;
            return cx.notify();
        }
        let Some(item) = self.attachments.iter().find(|item| field(item, "id") == id) else { return };
        let id = id.to_owned();
        if field(item, "kind") == "text" {
            self.extras.open_preview = Some((id, Preview::Text(field(item, "text").to_owned().into(), false)));
        } else if playback_type(field(item, "path")).is_some() {
            self.extras.open_preview = None;
            crate::conversation::agent::signal(&self.model, "file", json!({ "path": field(item, "path") }), cx);
        } else if is_image(field(item, "name")) {
            self.extras.open_preview = Some((id, Preview::Image));
        } else {
            self.extras.open_preview = Some((id.clone(), Preview::Loading));
            let answer = self.model.read(cx).call("fileRead", json!({ "path": field(item, "path") }), cx);
            cx.spawn_in(window, async move |this, cx| {
                let answer = answer.await;
                let _ = this.update(cx, |this, cx| {
                    if let Some((shown, content)) = &mut this.extras.open_preview
                        && *shown == id
                    {
                        *content = match answer {
                            Ok(value) if value["binary"] == true => Preview::Binary,
                            Ok(value) => Preview::Text(field(&value, "text").to_owned().into(), value["truncated"] == true),
                            Err(error) => Preview::Failed(error.into()),
                        };
                        cx.notify();
                    }
                });
            })
            .detach();
        }
        cx.notify();
    }

    pub(in crate::conversation::composer) fn context_chips(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        let locale = self.view.locale.as_str();
        let value = self.input.read(cx).value();
        let chips: Vec<&Value> = self
            .attachments
            .iter()
            .filter(|item| {
                let name = field(item, "name");
                !(self.extras.inline.contains(name) && mentions(&value, name))
            })
            .collect();
        let waiting: Vec<&Pending> = self.extras.pending.iter().filter(|pending| !pending.inline).collect();
        if chips.is_empty() && waiting.is_empty() {
            return None;
        }
        let count = chips.len();
        let mut row = div().flex().flex_wrap().items_center().gap(px(6.));
        for (index, item) in chips.into_iter().enumerate() {
            row = row.child(self.attachment_chip(index, item, theme, cx));
        }
        for pending in waiting {
            row = row.child(pending_chip(pending, theme));
        }
        let preview = self.open_attachment_preview(theme);
        Some(
            div()
                .px(px(8.))
                .pt(px(8.))
                .child(
                    div()
                        .id("context-count")
                        .mb(px(6.))
                        .flex()
                        .items_center()
                        .gap(px(4.))
                        .font_family(theme.mono.clone())
                        .text_size(theme.text_xs.size)
                        .line_height(theme.text_xs.line)
                        .text_color(theme.subtle)
                        .child(icon("Paperclip", theme.icon.xs))
                        .child(count.to_string())
                        .tooltip(tip(pick(locale, "Contexto a enviar", "Context to send"))),
                )
                .child(row)
                .children(preview),
        )
    }

    pub(super) fn attachment_chip(&self, index: usize, item: &Value, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.view.locale.as_str();
        let id = field(item, "id").to_owned();
        let name = field(item, "name").to_owned();
        let kind = field(item, "kind").to_owned();
        let path = field(item, "path").to_owned();
        let picture = kind == "file" && is_image(&name);
        let annotatable = picture && super::super::annotate::can_annotate(&name);
        let excerpt = kind == "text";
        let folder = kind == "file" && name.ends_with('/');
        let key = |part: &str| SharedString::from(format!("chip-{part}-{index}"));
        let open = id.clone();
        let picture_size = theme.control.xs * 2. + px(PICTURE_CORNER_BUTTON_GAP);
        let mut face = div()
            .id(key("face"))
            .flex()
            .min_w_0()
            .items_center()
            .gap(px(8.))
            .px(px(8.))
            .h_full()
            .rounded(theme.radius)
            .hover(|style| style.bg(theme.hover))
            .on_click(cx.listener(move |this, _, window, cx| this.preview(&open, window, cx)));
        face = if picture {
            face.px(px(0.)).justify_center().size_full().child(
                img(std::path::PathBuf::from(&path))
                    .size(picture_size - px(2.))
                    .rounded(theme.radius)
                    .object_fit(ObjectFit::Cover),
            )
        } else {
            let mut label = div().flex().flex_col().min_w_0().max_w(px(200.)).child(
                div()
                    .truncate()
                    .font_family(theme.mono.clone())
                    .text_size(theme.text_xs.size)
                    .line_height(theme.text_xs.line)
                    .text_color(theme.fg)
                    .child(name.clone()),
            );
            if excerpt {
                label = label.child(
                    div()
                        .font_family(theme.mono.clone())
                        .text_size(theme.text_xs.size)
                        .line_height(theme.text_xs.line)
                        .child(file_size(field(item, "text").len(), locale)),
                );
            }
            let glyph = attachment_glyph(&name, folder, excerpt, theme);
            face.child(glyph).child(label)
        };
        let face =
            if kind == "file" && !folder { Media::new(&self.model, &path).with_menu(face) } else { face.into_any_element() };
        let small = |part: &str, glyph: &str, label: &'static str| {
            kit::icon_button(key(part), glyph, label, theme).rounded(theme.radius_pill)
        };
        let mut chip = div()
            .relative()
            .flex()
            .items_center()
            .rounded(theme.radius)
            .border_1()
            .border_color(theme.line)
            .bg(theme.raised)
            .text_color(theme.muted)
            .map(|chip| if picture { chip.size(picture_size) } else { chip.h(theme.control.lg).pr(px(4.)) })
            .child(face);
        if excerpt {
            let id = id.clone();
            chip = chip.child(
                small("edit", "Pencil", pick(locale, "Editar trecho no rascunho", "Edit excerpt in draft"))
                    .on_click(cx.listener(move |this, _, window, cx| this.edit_excerpt(&id, window, cx))),
            );
        }
        if annotatable {
            let id = id.clone();
            chip = chip.child(
                small("annotate", "PenTool", pick(locale, "Anotar…", "Annotate…"))
                    .occlude()
                    .absolute()
                    .bottom(px(2.))
                    .right(px(2.))
                    .bg(theme.surface)
                    .border_1()
                    .border_color(theme.line)
                    .on_click(cx.listener(move |_, _, _, cx| {
                        cx.stop_propagation();
                        cx.emit(AttachmentAnnotationEvent::Open(id.clone()));
                    })),
            );
        }
        let remove = small("remove", "X", pick(locale, "Remover do contexto", "Remove from context"))
            .on_click(cx.listener(move |this, _, window, cx| this.remove(&id, window, cx)));
        chip.child(if picture {
            remove.absolute().top(px(2.)).right(px(2.)).bg(theme.surface).border_1().border_color(theme.line)
        } else {
            remove
        })
    }

    pub(super) fn open_attachment_preview(&self, theme: &Theme) -> Option<Div> {
        let locale = self.view.locale.as_str();
        let (id, content) = self.extras.open_preview.as_ref()?;
        let item = self.attachments.iter().find(|item| field(item, "id") == id)?;
        let note = |text: SharedString, color: Hsla| {
            div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(color).child(text)
        };
        let mut body = div().mt(px(8.)).rounded(theme.radius).bg(theme.app).p(px(12.));
        let name = field(item, "name").to_owned();
        let file = field(item, "kind") == "file";
        body = body.child(
            div()
                .mb(px(4.))
                .flex()
                .items_center()
                .gap(px(6.))
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .font_family(theme.mono.clone())
                        .text_size(theme.text_xs.size)
                        .line_height(theme.text_xs.line)
                        .text_color(theme.muted)
                        .child(if file { field(item, "path").to_owned() } else { name.clone() }),
                )
                .when(file, |head| {
                    head.child(
                        div()
                            .id("context-reference")
                            .flex_shrink_0()
                            .text_color(theme.subtle)
                            .child(icon("Info", theme.icon.xs))
                            .tooltip(tip(pick(
                                locale,
                                "Referência: o agente lê o arquivo ao receber a mensagem",
                                "Reference: the agent reads the file when it gets the message",
                            ))),
                    )
                }),
        );
        Some(match content {
            Preview::Image => {
                let path = field(item, "path");
                let media = Media::new(&self.model, path);
                let zoom = media.clone();
                let picture = div()
                    .id("draft-picture")
                    .cursor_pointer()
                    .w_full()
                    .h(px(192.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(img(std::path::PathBuf::from(path)).size_full().object_fit(ObjectFit::ScaleDown))
                    .on_click(move |_, window, cx| zoom.open_image(window, cx));
                body.child(media.with_menu(picture))
            }
            Preview::Loading => body.child(note(pick(locale, "Carregando prévia", "Loading preview").into(), theme.muted)),
            Preview::Binary => body.child(note(
                pick(locale, "Arquivo binário: prévia de texto indisponível.", "Binary file: text preview unavailable.").into(),
                theme.muted,
            )),
            Preview::Failed(error) => body.child(note(error.clone(), theme.error)),
            Preview::Text(text, cut) => body
                .when(*cut, |body| {
                    body.child(note(
                        pick(
                            locale,
                            "A prévia mostra apenas o início do arquivo.",
                            "This preview only shows the beginning of the file.",
                        )
                        .into(),
                        theme.muted,
                    ))
                })
                .child(
                    div()
                        .id("context-preview")
                        .max_h(px(192.))
                        .overflow_y_scroll()
                        .font_family(theme.mono.clone())
                        .text_size(theme.text_code.size)
                        .line_height(theme.text_code.line)
                        .child(text.clone()),
                ),
        })
    }
}

fn attachment_glyph(name: &str, folder: bool, excerpt: bool, theme: &Theme) -> crate::design::glyph::Glyph {
    if folder {
        kit::icon("Folder", theme.icon.sm, theme.muted)
    } else if excerpt {
        kit::icon("ClipboardList", theme.icon.sm, theme.muted)
    } else {
        kit::file_icon(name, theme.icon.sm, theme)
    }
}
