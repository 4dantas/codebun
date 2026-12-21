use crate::design::kit;
use crate::host::model::SlashCommand;
use super::*;
use std::path::Path;

const MENTION_SEARCH_DELAY: Duration = Duration::from_millis(120);
const MENTION_LABEL_WIDTH_SHARE: f32 = 0.6;

impl Composer {
    fn mention_live(&self, cx: &App) -> bool {
        let input = self.input.read(cx);
        self.extras.mention.as_ref().is_some_and(|mention| {
            mention_at(&input.value(), input.cursor()) == Some((mention.start, mention.query.as_str()))
        })
    }

    pub(super) fn drop_stale_mention(&mut self, cx: &mut Context<Self>) {
        if self.extras.mention.is_some() && !self.mention_live(cx) {
            self.extras.mention = None;
            self.extras.search = None;
            cx.notify();
        }
    }

    pub(super) fn start_mention(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.view.connected {
            return;
        }
        self.extras.dismissed_list_text = None;
        self.insert_at_caret("@", true, window, cx);
    }

    pub(in crate::conversation::composer) fn typed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (draft_text, caret) = {
            let input = self.input.read(cx);
            (input.value().to_string(), input.cursor())
        };
        let removed_mentions: Vec<String> = self
            .extras
            .inline
            .iter()
            .filter(|name| !draft_text.contains(&format!("@{name}")) && !self.extras.pending.iter().any(|pending| pending.name == **name))
            .cloned()
            .collect();
        for name in removed_mentions {
            self.extras.inline.remove(&name);
            self.attachments.retain(|item| field(item, "name") != name);
        }
        let typed_mention = mention_at(&draft_text, caret)
            .filter(|_| self.extras.dismissed_list_text.as_deref() != Some(&draft_text))
            .filter(|(_, query)| !self.extras.inline.contains(*query))
            .map(|(start, query)| (start, query.to_owned()));
        let Some((start, query)) = typed_mention else {
            self.extras.mention = None;
            self.extras.search = None;
            return;
        };
        if self.extras.mention.as_ref().is_some_and(|mention| mention.start == start && mention.query == query) {
            return;
        }
        if self.extras.mention.is_none() {
            self.extras.sources = Value::Null;
            let sources = self.model.read(cx).call("mentionSources", Value::Null, cx);
            cx.spawn(async move |this, cx| {
                if let Ok(sources) = sources.await {
                    let _ = this.update(cx, |this, cx| {
                        this.extras.sources = sources;
                        cx.notify();
                    });
                }
            })
            .detach();
        }
        self.search_mentions(start, query, window, cx);
    }

    fn search_mentions(&mut self, start: usize, query: String, window: &mut Window, cx: &mut Context<Self>) {
        let conversation = self.view.conversation.clone();
        self.extras.mention = Some(Mention { start, query: query.clone(), files: None, index: 0 });
        self.extras.search = Some(cx.spawn_in(window, async move |this, cx| {
            cx.background_executor().timer(MENTION_SEARCH_DELAY).await;
            let Ok(answer) = this.update(cx, |this, cx| {
                this.model.read(cx).call("fileSearch", json!({ "query": query, "folders": true }), cx)
            }) else {
                return;
            };
            let answer = answer.await.unwrap_or_default();
            let _ = this.update(cx, |this, cx| {
                if this.view.conversation != conversation || !this.mention_live(cx) {
                    return;
                }
                if let Some(mention) = this.extras.mention.as_mut().filter(|mention| mention.start == start && mention.query == query) {
                    let paths = list(&answer, "").iter().filter_map(|path| path.as_str().map(str::to_owned));
                    mention.files = Some(paths.collect());
                    mention.index = 0;
                    cx.notify();
                }
            });
        }));
    }

    fn repository(&self, cx: &App) -> Option<String> {
        let snapshot = &self.model.read(cx).store.snapshot;
        if snapshot.pointer("/features/git").and_then(Value::as_bool) == Some(false) {
            return None;
        }
        let workspace = snapshot.pointer("/conversation/workspace")?;
        list(workspace, "/folders")
            .iter()
            .find(|folder| {
                folder["id"] == workspace["activeRootId"]
                    && folder["available"] != false
                    && folder.get("repository").is_some_and(|repository| !repository.is_null() && repository != false)
            })
            .and_then(|folder| folder["id"].as_str().map(str::to_owned))
    }

    fn suggestions<'a>(&self, cx: &'a App) -> (Vec<&'a SlashCommand>, Vec<slash::Extra>) {
        let input = self.input.read(cx);
        let value = input.value();
        if !self.view.connected || self.extras.mention.is_some() || self.extras.dismissed_list_text.as_deref() == Some(&value) {
            return Default::default();
        }
        let before = value.get(..input.cursor()).unwrap_or_default();
        let catalog = &self.model.read(cx).slash_commands.commands;
        let commands = if before.len() == value.len() { slash::commands(before, catalog) } else { Vec::new() };
        let resources = self.resources.get(&self.view.toolkit).unwrap_or(&Value::Null);
        (commands, slash::extras(before, resources, catalog))
    }

    fn slash_index(&self, count: usize, cx: &App) -> usize {
        let (index, text) = &self.extras.active_slash_row;
        if *text == self.input.read(cx).value().as_ref() { (*index).min(count.saturating_sub(1)) } else { 0 }
    }

    fn choose_slash(&mut self, at: usize, tab: bool, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let (commands, extras) = self.suggestions(cx);
        if let Some(command) = commands.get(at) {
            let name = &command.name;
            if tab || !command.opens_menu {
                self.replace_all(format!("{name} "), window, cx);
            } else {
                let submission = json!({ "text": name });
                self.fill(String::new(), window, cx);
                self.run("submit", submission, window, cx);
            }
        } else if let Some(extra) = at.checked_sub(commands.len()).and_then(|at| extras.get(at)) {
            let caret = self.input.read(cx).cursor();
            self.input.update(cx, |input, cx| {
                input.set_selected_range(extra.start..caret, cx);
                input.replace(extra.insertion.clone(), window, cx);
            });
        } else {
            return false;
        }
        self.changed_context(window, cx);
        true
    }

    fn replace_all(&mut self, value: String, window: &mut Window, cx: &mut Context<Self>) {
        let end = value.len();
        self.fill(value, window, cx);
        self.input.update(cx, |input, cx| input.set_selected_range(end..end, cx));
    }

    pub(in crate::conversation::composer) fn highlight(&mut self, cx: &mut Context<Self>) {
        let value = self.input.read(cx).value();
        let ranges = mention_ranges(&value, self.extras.inline.iter().map(String::as_str));
        let held: Vec<_> = self.input.read(cx).tokens().iter().map(|span| span.range()).collect();
        if ranges == held {
            return;
        }
        let mut content = InputContent::new(value.clone());
        for range in ranges {
            let token = InlineToken::new(format!("mention-{}", range.start), value[range.clone()].to_owned());
            match content.clone().with_token(range, token) {
                Ok(next) => content = next,
                Err(_) => continue,
            }
        }
        let _ = self.input.update(cx, |input, cx| input.set_tokens(content, cx));
    }

    fn choices(&self, cx: &App) -> Vec<Choice> {
        let Some(mention) = &self.extras.mention else { return Vec::new() };
        context_rows(&mention.query, &self.extras.sources, &self.view.locale, self.repository(cx).is_some())
            .into_iter()
            .map(Choice::Context)
            .chain(mention.files.iter().flatten().cloned().map(Choice::File))
            .collect()
    }

    pub(in crate::conversation::composer) fn popup_move(&mut self, step: isize, cx: &mut Context<Self>) {
        self.drop_stale_mention(cx);
        if self.extras.mention.is_none() {
            let (commands, extras) = self.suggestions(cx);
            let count = commands.len() + extras.len();
            if count > 0 {
                let next = (self.slash_index(count, cx) as isize + step).rem_euclid(count as isize) as usize;
                self.extras.active_slash_row = (next, self.input.read(cx).value().to_string());
                cx.stop_propagation();
                cx.notify();
            }
            return;
        }
        let count = self.choices(cx).len() as isize;
        if count == 0 {
            return;
        }
        if let Some(mention) = &mut self.extras.mention {
            mention.index = (mention.index as isize + step).rem_euclid(count) as usize;
            cx.stop_propagation();
            cx.notify();
        }
    }

    pub(in crate::conversation::composer) fn popup_close(&mut self, window: &Window, cx: &mut Context<Self>) {
        self.drop_stale_mention(cx);
        let (commands, extras) = self.suggestions(cx);
        if self.extras.mention.take().is_some() || commands.len() + extras.len() > 0 {
            self.extras.search = None;
            self.extras.dismissed_list_text = Some(self.input.read(cx).value().to_string());
            cx.stop_propagation();
            cx.notify();
        } else if self.prompt_suffix(window, cx).is_some() {
            self.dismiss_prompt(cx);
            self.prompt_dismissed = true;
            cx.stop_propagation();
            cx.notify();
        }
    }

    pub(in crate::conversation::composer) fn popup_choose(&mut self, selected_index: Option<usize>, pressed_tab: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.drop_stale_mention(cx);
        if self.extras.mention.is_none() {
            let (commands, extras) = self.suggestions(cx);
            let count = commands.len() + extras.len();
            if count > 0 {
                let selected_index = selected_index.unwrap_or_else(|| self.slash_index(count, cx));
                if self.choose_slash(selected_index, pressed_tab, window, cx) {
                    cx.stop_propagation();
                }
            } else if pressed_tab {
                self.accept_prompt_suggestion(window, cx);
            }
            return;
        }
        let mut choices = self.choices(cx);
        let Some(mention) = &self.extras.mention else { return };
        let index = selected_index.unwrap_or(mention.index);
        if index >= choices.len() {
            if mention.files.is_none() {
                cx.stop_propagation();
            }
            return;
        }
        cx.stop_propagation();
        let start = mention.start;
        let choice = choices.swap_remove(index);
        let label = match &choice {
            Choice::Context(row) => unique_label(&row.label, &self.attachments),
            Choice::File(path) => file_label(path, &self.attachments),
        };
        self.extras.mention = None;
        self.extras.search = None;
        self.extras.inline.insert(label.clone());
        let name = label.clone();
        match choice {
            Choice::Context(row) if row.kind == "changes" || row.kind == "branch" => {
                let Some(root) = self.repository(cx) else { return };
                let input = json!({ "id": "git", "name": "repositoryMention", "input": { "kind": row.kind, "rootId": root } });
                let label = label.clone();
                self.request_attachments(
                    name,
                    true,
                    "plugin",
                    input,
                    move |this, origin, text, window, cx| {
                        let item = text_attachment(&label, text.as_str().unwrap_or_default());
                        this.attach_mention(origin, &label, vec![item], window, cx)
                    },
                    window,
                    cx,
                )
            }
            Choice::File(path) => self.request_attachments(
                name,
                true,
                "fileAttach",
                json!({ "paths": [path] }),
                {
                    let label = label.clone();
                    move |this, origin, items, window, cx| {
                        this.attach_mention(origin, &label, items.as_array().cloned().unwrap_or_default(), window, cx)
                    }
                },
                window,
                cx,
            ),
            Choice::Context(row) => self.request_attachments(
                name,
                true,
                "mentionRead",
                json!({ "kind": row.kind, "id": row.id }),
                {
                    let label = label.clone();
                    move |this, origin, item, window, cx| this.attach_mention(origin, &label, vec![item], window, cx)
                },
                window,
                cx,
            ),
        };
        self.input.update(cx, |input, cx| {
            let caret = input.cursor();
            let after = if input.value()[caret..].starts_with(' ') { 1 } else { 0 };
            input.set_selected_range(start..caret + after, cx);
            input.replace(format!("@{label} "), window, cx);
        });
        self.highlight(cx);
        self.changed_context(window, cx);
    }

    pub(super) fn attach_mention(&mut self, origin: &str, label: &str, items: Vec<Value>, window: &mut Window, cx: &mut Context<Self>) {
        let kept = origin != self.view.conversation || mentions(&self.input.read(cx).value(), label);
        if kept {
            let items = items
                .into_iter()
                .map(|mut item| {
                    item["name"] = label.into();
                    item
                })
                .collect();
            self.receive(origin, items, window, cx);
        }
    }

    fn slash_popup(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<Deferred> {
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
                let (glyph, kind) = if extra.skill { ("Zap", "Skill") } else { ("SquareSlash", pick(locale, "Comando", "Command")) };
                let origin = format!("{kind} · {agent}");
                (Some(glyph), extra.label.clone(), String::new(), extra.description.clone(), origin)
            }))
            .enumerate()
            .map(|(index, (glyph, label, hint, description, origin))| {
                let small = |text: String| {
                    div().min_w_0().truncate().text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.muted).child(text)
                };
                option(("slash", index), index == active, theme)
                    .children(glyph.map(|glyph| kit::icon(glyph, theme.icon.sm, theme.subtle)))
                    .child(div().min_w_0().truncate().text_color(theme.accent).child(label.clone()))
                    .tooltip(crate::design::key_badge::plain_tooltip(label))
                    .when(!hint.is_empty(), |row| row.child(small(hint)))
                    .child(
                        div().flex_1().min_w_0().truncate().text_right().font_family(theme.sans.clone())
                            .text_color(theme.muted).child(description),
                    )
                    .when(!origin.is_empty(), |row| row.child(small(origin)))
                    .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, window, cx| {
                        window.prevent_default();
                        this.popup_choose(Some(index), false, window, cx);
                    }))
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
        let roots = list(&self.model.read(cx).store.snapshot, "/conversation/workspace/folders");
        let rows = choices.iter().enumerate().map(|(index, choice)| {
            let (glyph, label, detail) = match choice {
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
                Choice::File(path) => file_mention_row(path, roots),
            };
            let mark = match choice {
                Choice::File(path) if !path.ends_with('/') => kit::file_icon(&label, theme.icon.sm, theme),
                _ => kit::icon(glyph, theme.icon.sm, theme.subtle),
            };
            option(("mention", index), index == active, theme)
                .when_some(match choice { Choice::File(path) => Some(path.clone()), _ => None }, |row, path| {
                    row.tooltip(crate::design::key_badge::tooltip(path))
                })
                .child(mark)
                .child(div().min_w_0().max_w(relative(MENTION_LABEL_WIDTH_SHARE)).truncate().child(label))
                .child(div().flex_1().min_w_0().truncate().text_size(theme.text_xs.size).line_height(theme.text_xs.line)
                    .text_color(theme.muted).child(detail))
                .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, window, cx| {
                    window.prevent_default();
                    this.popup_choose(Some(index), false, window, cx);
                }))
        });
        let searching = mention.files.is_none().then(|| {
            div().h(theme.control.sm).px(px(8.)).flex().items_center().text_size(theme.text_xs.size).line_height(theme.text_xs.line)
                .text_color(theme.subtle)
                .child(pick(&self.view.locale, "Buscando arquivos…", "Searching files…"))
        });
        let mut rows: Vec<AnyElement> = rows.map(IntoElement::into_any_element).collect();
        rows.extend(searching.map(IntoElement::into_any_element));
        self.follow(active, rows.len());
        Some(floating_list(rows, &self.extras.scroll, theme))
    }

    fn follow(&self, active: usize, count: usize) {
        if self.extras.last_scrolled_to.replace(Some((active, count))) != Some((active, count)) {
            self.extras.scroll.scroll_to_item(active);
        }
    }
}

fn file_mention_row(path: &str, roots: &[Value]) -> (&'static str, String, String) {
    let (glyph, suffix) = if path.ends_with('/') { ("Folder", "/") } else { ("FileText", "") };
    let root = roots.iter().filter_map(|root| {
        let root_path = field(root, "path");
        let relative = Path::new(path).strip_prefix(root_path).ok()?;
        Some((root, root_path, relative))
    }).max_by_key(|(_, root_path, _)| root_path.len());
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

fn option(id: (&'static str, usize), active: bool, theme: &Theme) -> Stateful<Div> {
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

fn floating(rows: Vec<Stateful<Div>>, scroll: &ScrollHandle, theme: &Theme) -> Deferred {
    floating_list(rows.into_iter().map(IntoElement::into_any_element).collect(), scroll, theme)
}

fn floating_list(rows: Vec<AnyElement>, scroll: &ScrollHandle, theme: &Theme) -> Deferred {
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
