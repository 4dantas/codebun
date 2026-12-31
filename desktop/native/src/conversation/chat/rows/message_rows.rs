use super::*;

pub(super) fn mention_badge(index: usize, mention: &crate::host::store::SentMention, theme: &Theme) -> Stateful<Div> {
    let glyph = match mention.machine_kind {
        Some(_) => "Server",
        None if mention.text.starts_with("Terminal output:") => "Terminal",
        None if mention.text.starts_with("Conversation:") => "MessageSquare",
        None if mention.text.starts_with("Working tree changes") || mention.text.starts_with("Branch ") => "GitBranch",
        None => "FileText",
    };
    div()
        .id(("sent-mention", index))
        .tooltip(crate::design::key_badge::plain_tooltip(mention.name.clone()))
        .flex()
        .items_center()
        .min_w_0()
        .max_w_full()
        .gap(px(6.))
        .px(px(8.))
        .py(px(4.))
        .rounded(theme.radius_md)
        .bg(theme.hover)
        .text_size(theme.text_sm.size)
        .text_color(theme.fg)
        .child(kit::icon(glyph, theme.icon.xs, theme.info))
        .child(div().min_w_0().truncate().child(mention.name.clone()))
        .when_some(mention.machine_kind.as_ref(), |badge, kind| {
            badge.child(div().flex_none().text_color(theme.muted).text_size(theme.text_xs.size).child(kind.to_uppercase()))
        })
}

pub(super) fn attached(
    model: &Entity<Model>,
    MessageAttachments { row, files, above_text }: MessageAttachments<'_>,
    theme: &Theme,
) -> Div {
    use crate::conversation::agent::context::{basename, is_image};
    let id = row.id;
    let items = files.iter().enumerate().map(|(index, path)| {
        let open = {
            let (model, path) = (model.clone(), path.clone());
            move |_: &ClickEvent, _: &mut Window, cx: &mut App| {
                let payload = serde_json::json!({ "path": path, "line": null });
                crate::conversation::agent::signal(&model, "file", payload, cx);
            }
        };
        let item = div().id(SharedString::from(format!("sent-{id}-{index}"))).cursor_pointer().on_click(open);
        let attachment = if is_image(path) {
            item.flex()
                .w(px(240.))
                .max_w_full()
                .h(px(180.))
                .items_center()
                .justify_center()
                .rounded(theme.radius_md)
                .overflow_hidden()
                .border_1()
                .border_color(theme.line_subtle)
                .child(img(std::path::PathBuf::from(path)).size_full().object_fit(ObjectFit::ScaleDown))
        } else {
            item.flex()
                .min_w_0()
                .max_w_full()
                .items_center()
                .gap(px(6.))
                .px(px(8.))
                .py(px(4.))
                .rounded(theme.radius_md)
                .bg(theme.hover)
                .text_size(theme.text_sm.size)
                .text_color(theme.muted)
                .child(kit::icon("File", theme.icon.xs, theme.muted))
                .child(div().min_w_0().truncate().child(basename(path).to_owned()))
        };
        crate::conversation::media::Media::new(model, path).with_menu(attachment)
    });
    div()
        .flex()
        .flex_wrap()
        .items_start()
        .gap(px(6.))
        .when(above_text, |this| this.mb(px(8.)))
        .children(row.mentions.iter().enumerate().map(|(index, mention)| mention_badge(index, mention, theme)))
        .children(items)
}

pub(super) fn sources(
    model: &Entity<Model>,
    row: &Message,
    ViewStyle { locale, theme }: ViewStyle<'_, '_>,
    cx: &App,
) -> Option<Div> {
    let sources = super::super::markdown::reachable_sources(&row.text, cx);
    if sources.is_empty() {
        return None;
    }
    let label = match (sources.len(), locale) {
        (1, "pt") => "1 fonte".to_owned(),
        (1, "es") => "1 fuente".to_owned(),
        (1, "fr") => "1 source".to_owned(),
        (1, "de") => "1 Quelle".to_owned(),
        (n, "pt") => format!("{n} fontes"),
        (n, "es") => format!("{n} fuentes"),
        (n, "fr") => format!("{n} sources"),
        (count, "de") => format!("{count} Quellen"),
        (1, _) => "1 source".to_owned(),
        (n, _) => format!("{n} sources"),
    };
    let entries: Vec<(SharedString, SharedString)> =
        sources.into_iter().map(|source| (source.label.into(), source.href.into())).collect();
    let model = model.clone();
    let button = Button::new(SharedString::from(format!("sources-{}", row.id)))
        .xsmall()
        .outline()
        .icon(Icon::default().path(kit::icon_path("Files")).text_color(theme.muted))
        .label(entries.len().to_string())
        .tooltip(label)
        .dropdown_menu(move |menu, _, _| {
            entries.iter().fold(menu, |menu, (label, href)| {
                let (model, href) = (model.clone(), href.clone());
                menu.item(PopupMenuItem::new(label.clone()).on_click(move |_, window, cx| {
                    super::super::markdown::follow(&model, &href, window, cx)
                }))
            })
        });
    Some(div().mt(px(6.)).flex().child(button))
}

pub(super) fn message_kind(row: &Message) -> Kind {
    if row.role == "user" && row.sender.is_none() {
        Kind::User
    } else if port::is_agent_row(row) {
        Kind::Agent
    } else {
        Kind::Log
    }
}

pub(super) fn step_icon(step: &blocks::ToolStep) -> &'static str {
    match step.server.as_deref() {
        Some("codebun") | None => kind_icon(step.kind.unwrap_or(ToolKind::Other)),
        Some(server) => mcp_server_glyph(server, false),
    }
}

pub(super) fn kind_icon(kind: ToolKind) -> &'static str {
    match kind {
        ToolKind::Read => "FileText",
        ToolKind::Search => "Search",
        ToolKind::List => "FolderTree",
        ToolKind::Run => "SquareTerminal",
        ToolKind::Edit => "Pencil",
        ToolKind::Write => "FilePlus",
        ToolKind::Web => "Globe",
        ToolKind::Delegate => "Bot",
        ToolKind::Other => "Wrench",
    }
}

pub(super) fn spinner(spin: u8, size: Pixels, color: Hsla) -> Glyph {
    kit::icon("loader-circle", size, color)
        .with_transformation(Transformation::rotate(radians(spin as f32 * std::f32::consts::TAU / 12.)))
}

pub(super) fn is_own_reply(row: &Message) -> bool {
    row.role == "assistant" && port::sender_field(row, "id").is_none_or(|id| id == row.actor_id)
}

pub(in super::super) fn pending_status(block: &Block, is_starting: bool, is_writing: bool, locale: &str) -> Option<&'static str> {
    if is_starting {
        return Some(pick(locale, "Preparando o agente…", "Preparing the agent…"));
    }
    match &block.body {
        BlockBody::Row(row) if is_writing && is_own_reply(row) && row.text.trim().is_empty() => {
            Some(pick(locale, "Preparando a resposta…", "Preparing the response…"))
        }
        _ => None,
    }
}

pub(super) fn render_pending_status(label: &'static str, spin: u8, theme: &Theme) -> Stateful<Div> {
    div()
        .id("chat-pending")
        .role(Role::Status)
        .aria_label(label)
        .flex()
        .items_center()
        .gap(px(8.))
        .min_h(theme.control.xs)
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
        .text_color(theme.muted)
        .font_weight(FontWeight::MEDIUM)
        .child(spinner(spin, theme.icon.sm, theme.accent))
        .child(label)
}

pub(super) fn chevron(open: bool, theme: &Theme) -> Glyph {
    kit::icon("ChevronDown", theme.icon.xs, theme.subtle).with_transformation(Transformation::rotate(radians(if open {
        std::f32::consts::PI
    } else {
        0.
    })))
}

impl BlockView {
    pub(super) fn user_row(&mut self, row: &Message, props: &BlockProps, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let (text, files) = crate::conversation::agent::context::split_references(&row.text);
        let long = port::is_long(text);
        let folded = long && !self.is_shown_whole;
        let mut bubble = div()
            .max_w(relative(0.9))
            .min_w_0()
            .rounded(theme.radius_xl)
            .rounded_br(theme.radius_sm)
            .border_1()
            .border_color(theme.line_subtle)
            .bg(theme.surface)
            .px(px(16.))
            .py(px(10.))
            .when(!files.is_empty() || !row.mentions.is_empty(), |this| {
                this.child(attached(&self.model, MessageAttachments { row, files: &files, above_text: !text.is_empty() }, theme))
            })
            .when(!text.is_empty(), |this| {
                this.child(
                    div()
                        .when(folded, |this| this.max_h(theme.text_md.line * 6.).overflow_hidden())
                        .children(self.markdown.clone()),
                )
            });
        if long {
            bubble = bubble.child(self.show_more(props.locale, theme, cx));
        }
        div()
            .flex()
            .flex_col()
            .items_end()
            .gap(px(2.))
            .child(bubble)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .when(props.is_persisted, |bar| {
                        bar.child(crate::conversation::agent::actions::bar(
                            &self.model,
                            MessageBar { row, locale: props.locale, review: None, body: self.markdown.as_ref() },
                            cx,
                        ))
                    })
                    .child(time(&row.recorded_at, props.locale, theme)),
            )
            .into_any_element()
    }

    pub(super) fn show_more(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
        let label = if self.is_shown_whole {
            pick(locale, "Mostrar menos", "Show less")
        } else {
            pick(locale, "Mostrar mais", "Show more")
        };
        div()
            .id("more")
            .mt(px(4.))
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .text_color(theme.info)
            .cursor_pointer()
            .hover(|style| style.underline())
            .child(label)
            .on_click(cx.listener(|this, _, _, cx| {
                this.is_shown_whole = !this.is_shown_whole;
                this.changed(cx);
            }))
    }

    pub(super) fn agent_row(&self, row: &Message, props: &BlockProps, theme: &Theme, cx: &App) -> AnyElement {
        let live = self.live(row);
        let some = !row.text.trim().is_empty();
        div()
            .when(props.head, |this| this.child(speaker(row, props, theme)))
            .when(some, |this| this.children(self.markdown.clone()))
            .when(some && !live && props.is_persisted, |this| {
                this.children(sources(&self.model, row, ViewStyle { locale: props.locale, theme }, cx)).child(
                    div()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .gap(px(8.))
                        .mt(px(2.))
                        .mb(px(-4.))
                        .min_h(theme.control.xs)
                        .child(crate::conversation::agent::actions::bar(
                            &self.model,
                            MessageBar { row, locale: props.locale, review: props.review, body: self.markdown.as_ref() },
                            cx,
                        ))
                        .children(super::super::reply::metrics(row, props.locale, theme)),
                )
            })
            .into_any_element()
    }
}
