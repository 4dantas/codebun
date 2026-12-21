use crate::shell::screen_requests::ScreenRequest;
use crate::design::kit;
use crate::conversation::media::{Media, playback_type};
use super::*;

const PICTURE_CORNER_BUTTON_GAP: f32 = 8.;

impl Composer {
    pub(in crate::conversation::composer) fn receive(&mut self, origin: &str, items: Vec<Value>, window: &mut Window, cx: &mut Context<Self>) {
        if origin == self.view.conversation {
            merge_attachments(&mut self.attachments, items);
            self.changed_context(window, cx);
        } else {
            merge_attachments(self.extras.items_for_closed_conversations.entry(origin.to_owned()).or_default(), items);
        }
    }

    pub(super) fn request_attachments(
        &mut self,
        name: String,
        inline: bool,
        command: &'static str,
        input: Value,
        done: impl FnOnce(&mut Self, &str, Value, &mut Window, &mut Context<Self>) + 'static,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> u64 {
        self.extras.next += 1;
        let id = self.extras.next;
        self.extras.pending.push(Pending { id, name, inline });
        let origin = self.view.conversation.clone();
        let answer = self.model.read(cx).call(command, input, cx);
        cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.extras.pending.retain(|pending| pending.id != id);
                match answer {
                    Ok(value) => done(this, &origin, value, window, cx),
                    Err(error) => crate::conversation::agent::toast(error, window, cx),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
        id
    }

    pub(in crate::conversation::composer) fn attach_paths(&mut self, paths: Vec<String>, window: &mut Window, cx: &mut Context<Self>) {
        if paths.is_empty() {
            return;
        }
        let name = paths.iter().map(|path| basename(path)).collect::<Vec<_>>().join(", ");
        self.request_attachments(
            name,
            false,
            "fileAttach",
            json!({ "paths": paths }),
            |this, origin, items, window, cx| {
                this.receive(origin, items.as_array().cloned().unwrap_or_default(), window, cx)
            },
            window,
            cx,
        );
    }

    pub(in crate::conversation::composer) fn dropped(&mut self, paths: &ExternalPaths, window: &mut Window, cx: &mut Context<Self>) {
        if self.view.connected {
            let paths = paths.paths().iter().map(|path| path.to_string_lossy().into_owned()).collect();
            self.attach_paths(paths, window, cx);
        }
    }

    fn from_computer(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let answer = self.model.read(cx).call("filePick", Value::Null, cx);
        let origin = self.view.conversation.clone();
        cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update_in(cx, |this, window, cx| match answer {
                Ok(paths) if this.view.conversation == origin => {
                    let paths = list(&paths, "").iter().filter_map(|path| path.as_str().map(str::to_owned)).collect();
                    this.attach_paths(paths, window, cx);
                }
                Ok(_) => {}
                Err(error) => crate::conversation::agent::toast(error, window, cx),
            });
        })
        .detach();
    }

    fn from_clipboard(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.view.locale.clone();
        self.request_attachments(
            pick(&locale, "Da área de transferência", "From the clipboard").to_owned(),
            false,
            "clipboardRead",
            Value::Null,
            move |this, origin, got, window, cx| {
                if let Some(items) = got.get("attachments").and_then(Value::as_array) {
                    return this.receive(origin, items.clone(), window, cx);
                }
                let text = field(&got, "text");
                if text.is_empty() {
                    let note = pick(&locale, "A área de transferência está vazia.", "The clipboard is empty.");
                    window.push_notification(Notification::info(note), cx);
                } else if is_long(text) || origin != this.view.conversation {
                    let item = text_attachment(pick(&locale, "Texto colado", "Pasted text"), text);
                    this.receive(origin, vec![item], window, cx);
                } else {
                    this.insert_at_caret(text, false, window, cx);
                }
            },
            window,
            cx,
        );
    }

    pub(in crate::conversation::composer) fn paste(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.view.connected {
            return;
        }
        match cx.read_from_clipboard().and_then(|item| item.text()).filter(|text| !text.is_empty()) {
            Some(text) if !is_long(&text) && !names_only_files(&text) => return,
            Some(text) if !names_only_files(&text) => {
                let item = text_attachment(pick(&self.view.locale, "Texto colado", "Pasted text"), &text);
                let origin = self.view.conversation.clone();
                self.receive(&origin, vec![item], window, cx);
            }
            _ => self.from_clipboard(window, cx),
        }
        cx.stop_propagation();
    }

    fn snippet(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let locale: &'static str = crate::design::i18n::detect_locale(&self.view.locale);
        let field = cx.new(|cx| TextareaState::new(window, cx).auto_grow(8, 14));
        let composer = cx.entity().downgrade();
        let origin = self.view.conversation.clone();
        let typing = field.clone();
        window.open_dialog(cx, move |dialog, _, cx| {
            let theme = Theme::global(cx);
            let (field_add, composer, origin) = (field.clone(), composer.clone(), origin.clone());
            dialog
                .w(px(480.))
                .title(pick(locale, "Adicionar trecho de texto", "Add text excerpt"))
                .child(Textarea::new(&field).font_family(theme.mono.clone()))
                .child(
                    div()
                        .mt(px(16.))
                        .flex()
                        .justify_end()
                        .gap(px(8.))
                        .child(
                            Button::new("snippet-cancel")
                                .small()
                                .ghost()
                                .label(pick(locale, "Cancelar", "Cancel"))
                                .on_click(|_, window, cx| window.close_dialog(cx)),
                        )
                        .child(
                            Button::new("snippet-add")
                                .small()
                                .primary()
                                .label(pick(locale, "Adicionar ao contexto", "Add to context"))
                                .on_click(move |_, window, cx| {
                                    let text = field_add.read(cx).value();
                                    if text.trim().is_empty() {
                                        return;
                                    }
                                    window.close_dialog(cx);
                                    let item = text_attachment(pick(locale, "Trecho de texto", "Text excerpt"), &text);
                                    let _ = composer.update(cx, |this, cx| this.receive(&origin, vec![item], window, cx));
                                }),
                        ),
                )
        });
        typing.update(cx, |field, cx| field.focus(window, cx));
    }

    pub(in crate::conversation::composer) fn attach_menu(&self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let locale = self.view.locale.clone();
        let connected = self.view.connected;
        let btw = self.view.busy && !self.view.calling;
        let sketch = self.model.read(cx).store.snapshot.pointer("/features/excalidraw") != Some(&Value::Bool(false));
        let model = self.model.clone();
        let composer = cx.entity().downgrade();
        let icon_size = theme.icon.sm;
        let chip = Chip::new("composer-attach", theme, theme.muted)
            .w(theme.control.xs)
            .px(px(0.))
            .justify_center()
            .rounded(theme.radius_pill)
            .child(icon("Plus", theme.icon.sm))
            .tooltip(tip(pick(&locale, "Anexar", "Attach")));
        if !connected {
            return div().opacity(0.5).child(chip).into_any_element();
        }
        chip.toolbar_focus(pick(&locale, "Anexar", "Attach"), theme).dropdown_menu_with_anchor(Anchor::BottomLeft, move |menu: PopupMenu, _, _| {
            let item = |label: &'static str, glyph: &str, run: fn(&mut Composer, &mut Window, &mut Context<Composer>)| {
                let composer = composer.clone();
                PopupMenuItem::new(label).icon(icon(glyph, icon_size)).on_click(move |_, window, cx| {
                    let _ = composer.update(cx, |this, cx| run(this, window, cx));
                })
            };
            let menu = menu
                .item({
                    let composer = composer.clone();
                    crate::shell::entry(pick(&locale, "Arquivos do projeto", "Project files"), "Ctrl+O", Some("FileText"), move |window, cx| {
                        let _ = composer.update(cx, |_, cx| cx.defer_in(window, |this, window, cx| this.start_mention(window, cx)));
                    })
                })
                .item(item(pick(&locale, "Adicionar trecho de texto", "Add text excerpt"), "ClipboardList", |_, window, cx| {
                    cx.defer_in(window, |this, window, cx| this.snippet(window, cx));
                }))
                .item(item(pick(&locale, "Do computador…", "From this computer…"), "FolderOpen", |this, window, cx| {
                    this.from_computer(window, cx)
                }))
                .item(item(pick(&locale, "Da área de transferência", "From the clipboard"), "ClipboardPaste", |this, window, cx| {
                    this.from_clipboard(window, cx)
                }));
            let menu = match sketch {
                true => {
                    let model = model.clone();
                    menu.item(
                        PopupMenuItem::new(pick(&locale, "Desenhar no quadro…", "Draw on the whiteboard…"))
                            .icon(icon("PenTool", icon_size))
                            .on_click(move |_, _, cx| ScreenRequest::OpenWhiteboard.emit(&model, cx)),
                    )
                }
                false => menu,
            };
            if !btw {
                return menu;
            }
            menu.item(item(pick(&locale, "Perguntar à parte", "Ask on the side"), "MessageSquareText", |this, window, cx| {
                this.run("openSideConversation", Value::Null, window, cx)
            }))
        })
        .into_any_element()
    }

    fn remove(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.attachments.retain(|item| field(item, "id") != id);
        self.extras.open_preview = None;
        self.changed_context(window, cx);
    }

    pub(super) fn edit_excerpt(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(at) = self.attachments.iter().position(|item| field(item, "id") == id) else { return };
        let item = self.attachments.remove(at);
        self.extras.open_preview = None;
        let typed = self.input.read(cx).value();
        let next = if typed.is_empty() {
            field(&item, "text").to_owned()
        } else {
            format!("{typed}\n{}", field(&item, "text"))
        };
        self.fill(next, window, cx);
        self.input.update(cx, |input, cx| input.focus(window, cx));
        self.changed_context(window, cx);
    }

    fn preview(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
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

    fn attachment_chip(&self, index: usize, item: &Value, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.view.locale.as_str();
        let id = field(item, "id").to_owned();
        let name = field(item, "name").to_owned();
        let kind = field(item, "kind").to_owned();
        let path = field(item, "path").to_owned();
        let picture = kind == "file" && is_image(&name);
        let annotatable = picture && super::annotate::can_annotate(&name);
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
                img(std::path::PathBuf::from(&path)).size(picture_size - px(2.)).rounded(theme.radius).object_fit(ObjectFit::Cover),
            )
        } else {
            let mut label = div().flex().flex_col().min_w_0().max_w(px(200.)).child(
                div().truncate().font_family(theme.mono.clone()).text_size(theme.text_xs.size).line_height(theme.text_xs.line)
                    .text_color(theme.fg).child(name.clone()),
            );
            if excerpt {
                label = label.child(
                    div().font_family(theme.mono.clone()).text_size(theme.text_xs.size).line_height(theme.text_xs.line)
                        .child(file_size(field(item, "text").len(), locale)),
                );
            }
            let glyph = if folder || excerpt {
                kit::icon(if folder { "Folder" } else { "ClipboardList" }, theme.icon.sm, theme.muted)
            } else {
                kit::file_icon(&name, theme.icon.sm, theme)
            };
            face.child(glyph).child(label)
        };
        let face = if kind == "file" && !folder {
            Media::new(&self.model, &path).with_menu(face)
        } else {
            face.into_any_element()
        };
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

    fn open_attachment_preview(&self, theme: &Theme) -> Option<Div> {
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
                    div().min_w_0().truncate().font_family(theme.mono.clone()).text_size(theme.text_xs.size).line_height(theme.text_xs.line)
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
                let picture = div().id("draft-picture").cursor_pointer().w_full().h(px(192.)).flex().items_center().justify_center()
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
                        pick(locale, "A prévia mostra apenas o início do arquivo.", "This preview only shows the beginning of the file.").into(),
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

fn pending_chip(pending: &Pending, theme: &Theme) -> Div {
        div()
            .h(theme.control.xs)
            .flex()
            .items_center()
            .gap(px(6.))
            .px(px(8.))
            .rounded(theme.radius_pill)
            .border_1()
            .border_dashed()
            .border_color(theme.line)
            .font_family(theme.mono.clone())
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .text_color(theme.subtle)
            .child(icon("loader-circle", theme.icon.xs))
            .child(truncated(pending.name.clone()))
}

fn names_only_files(text: &str) -> bool {
    let mut lines = text.lines().map(str::trim).filter(|line| !line.is_empty()).peekable();
    lines.peek().is_some()
        && lines.all(|line| line.starts_with("file://") || (line.starts_with('/') && std::path::Path::new(line).is_file()))
}

#[cfg(test)]
mod tests {
    use super::names_only_files;

    #[test]
    fn copied_files_are_told_apart_from_typed_text() {
        let manifest = concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml");
        assert!(names_only_files(manifest));
        assert!(names_only_files(&format!("{manifest}\n{manifest}\n")));
        assert!(names_only_files("file:///tmp/a.png"));
        assert!(!names_only_files("/no/such/file.png"));
        assert!(!names_only_files(env!("CARGO_MANIFEST_DIR")));
        assert!(!names_only_files(&format!("veja {manifest}")));
        assert!(!names_only_files("\n"));
    }
}
