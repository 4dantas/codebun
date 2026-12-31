use super::*;

impl Composer {
    pub(super) fn slash_popup(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<Deferred> {
        let (commands, extras) = self.suggestions(cx);
        let count = commands.len() + extras.len();
        if count == 0 {
            self.extras.last_scrolled_to.set(None);
            return None;
        }
        let active = self.slash_index(count, cx);
        let locale = self.view.locale.as_str();
        let agent = self.view.agents.iter().find(|agent| agent.id == self.view.engine).map_or("", |agent| &agent.name);
        let rows = commands
            .iter()
            .map(|command| {
                let hint = command.argument_hint.for_locale(locale);
                (None, command.name.clone(), hint.to_owned(), command.description.for_locale(locale).to_owned(), String::new())
            })
            .chain(extras.iter().map(|extra| {
                let (glyph, kind) =
                    if extra.skill { ("Zap", "Skill") } else { ("SquareSlash", pick(locale, "Comando", "Command")) };
                let origin = format!("{kind} · {agent}");
                (Some(glyph), extra.label.clone(), String::new(), extra.description.clone(), origin)
            }))
            .enumerate()
            .map(|(index, (glyph, label, hint, description, origin))| {
                let small = |text: String| {
                    div()
                        .min_w_0()
                        .truncate()
                        .text_size(theme.text_xs.size)
                        .line_height(theme.text_xs.line)
                        .text_color(theme.muted)
                        .child(text)
                };
                option(("slash", index), index == active, theme)
                    .children(glyph.map(|glyph| kit::icon(glyph, theme.icon.sm, theme.subtle)))
                    .child(div().min_w_0().truncate().text_color(theme.accent).child(label.clone()))
                    .tooltip(crate::design::key_badge::plain_tooltip(label))
                    .when(!hint.is_empty(), |row| row.child(small(hint)))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_right()
                            .font_family(theme.sans.clone())
                            .text_color(theme.muted)
                            .child(description),
                    )
                    .when(!origin.is_empty(), |row| row.child(small(origin)))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _, window, cx| {
                            window.prevent_default();
                            this.popup_choose(Some(index), false, window, cx);
                        }),
                    )
            });
        self.follow(active, count);
        Some(floating(rows.collect(), &self.extras.scroll, theme))
    }

    pub(in crate::conversation::composer) fn popup(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<Deferred> {
        let Some(mention) = self.extras.mention.as_ref() else { return self.slash_popup(theme, cx) };
        if !self.mention_live(cx) {
            return None;
        }
        let choices = self.choices(cx);
        if choices.is_empty() && mention.files.is_some() {
            return None;
        }
        let active = mention.index.min(choices.len().saturating_sub(1));
        let rows = choices.iter().enumerate().map(|(index, choice)| {
            self.mention_row(choice, index, index == active, cx).on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _, window, cx| {
                    window.prevent_default();
                    this.popup_choose(Some(index), false, window, cx);
                }),
            )
        });
        let searching = mention.files.is_none().then(|| {
            div()
                .h(theme.control.sm)
                .px(px(8.))
                .flex()
                .items_center()
                .text_size(theme.text_xs.size)
                .line_height(theme.text_xs.line)
                .text_color(theme.subtle)
                .child(pick(&self.view.locale, "Buscando arquivos…", "Searching files…"))
        });
        let mut rows: Vec<AnyElement> = rows.map(IntoElement::into_any_element).collect();
        rows.extend(searching.map(IntoElement::into_any_element));
        self.follow(active, rows.len());
        Some(floating_list(rows, &self.extras.scroll, theme))
    }

    pub(super) fn mention_row(&self, choice: &Choice, index: usize, active: bool, cx: &App) -> Stateful<Div> {
        let theme = Theme::global(cx);
        let (glyph, label, detail) = match choice {
            Choice::Feature(feature) => feature.suggestion(&self.view.locale),
            Choice::Context(row) => (
                match row.kind {
                    "machine" => "Server",
                    "terminal" => "SquareTerminal",
                    "changes" => "FileDiff",
                    "branch" => "GitBranch",
                    _ => "MessageSquareText",
                },
                row.label.clone(),
                if row.title == row.label { String::new() } else { row.title.clone() },
            ),
            Choice::File(path) => file_mention_row(path, list(&self.model.read(cx).store.snapshot, "/conversation/workspace/folders")),
        };
        let mark = match choice {
            Choice::File(path) if !path.ends_with('/') => kit::file_icon(&label, theme.icon.sm, theme),
            _ => kit::icon(glyph, theme.icon.sm, theme.subtle),
        };
        option(("mention", index), active, theme)
            .when_some(match choice { Choice::File(path) => Some(path.clone()), _ => None }, |row, path| {
                row.tooltip(crate::design::key_badge::tooltip(path))
            })
            .child(mark)
            .child(div().min_w_0().max_w(relative(MENTION_LABEL_WIDTH_SHARE)).truncate().child(label))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(theme.text_xs.size)
                    .line_height(theme.text_xs.line)
                    .text_color(theme.muted)
                    .child(detail),
            )
    }

    pub(super) fn follow(&self, active: usize, count: usize) {
        if self.extras.last_scrolled_to.replace(Some((active, count))) != Some((active, count)) {
            self.extras.scroll.scroll_to_item(active);
        }
    }
}

pub(super) fn file_mention_row(path: &str, roots: &[Value]) -> (&'static str, String, String) {
    let (glyph, suffix) = if path.ends_with('/') { ("Folder", "/") } else { ("FileText", "") };
    let root = roots
        .iter()
        .filter_map(|root| {
            let root_path = field(root, "path");
            let relative = Path::new(path).strip_prefix(root_path).ok()?;
            Some((root, root_path, relative))
        })
        .max_by_key(|(_, root_path, _)| root_path.len());
    let parent = dirname(path);
    let Some((root, _, relative)) = root else {
        return (glyph, format!("{}{suffix}", basename(path)), parent.to_owned());
    };
    let root_name = field(root, "name");
    if relative.as_os_str().is_empty() {
        return (glyph, format!("{root_name}{suffix}"), parent.to_owned());
    }
    let relative_parent = relative.parent().and_then(Path::to_str).unwrap_or_default();
    let detail = if relative_parent.is_empty() { root_name.to_owned() } else { format!("{root_name}/{relative_parent}") };
    (glyph, format!("{}{suffix}", basename(path)), detail)
}

pub(super) fn option(id: (&'static str, usize), active: bool, theme: &Theme) -> Stateful<Div> {
    let hover = theme.hover;
    div()
        .id(id)
        .h(theme.control.sm)
        .flex_shrink_0()
        .flex()
        .items_center()
        .gap(px(8.))
        .px(px(8.))
        .rounded(theme.radius_md)
        .when(active, |row| row.bg(hover))
        .hover(move |style| style.bg(hover))
        .font_family(theme.mono.clone())
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
}

pub(super) fn floating(rows: Vec<Stateful<Div>>, scroll: &ScrollHandle, theme: &Theme) -> Deferred {
    floating_list(rows.into_iter().map(IntoElement::into_any_element).collect(), scroll, theme)
}

pub(super) fn floating_list(rows: Vec<AnyElement>, scroll: &ScrollHandle, theme: &Theme) -> Deferred {
    deferred(
        div()
            .absolute()
            .bottom(relative(1.))
            .left_0()
            .mb(px(4.))
            .w_full()
            .max_w(px(520.))
            .occlude()
            .rounded(theme.radius)
            .border_1()
            .border_color(theme.line)
            .bg(theme.overlay)
            .shadow_lg()
            .child(
                div()
                    .id("composer-popup")
                    .track_scroll(scroll)
                    .max_h(px(256.))
                    .overflow_y_scroll()
                    .p(px(4.))
                    .flex()
                    .flex_col()
                    .children(rows),
            ),
    )
}
