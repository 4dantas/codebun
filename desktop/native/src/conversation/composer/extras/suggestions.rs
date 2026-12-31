mod menus;

mod navigation;

use crate::conversation::composer::extras::attachments::AttachmentRequest;
use crate::design::WindowScope;
use crate::design::kit;
use crate::host::model::SlashCommand;
use super::*;
use super::feature_mentions;
use std::path::Path;

const MENTION_SEARCH_DELAY: Duration = Duration::from_millis(120);
const MENTION_LABEL_WIDTH_SHARE: f32 = 0.6;

impl Composer {
    fn mention_live(&self, cx: &App) -> bool {
        let input = self.input.read(cx);
        self.extras.mention.as_ref().is_some_and(|mention| {
            self.mention_query(&input.value(), input.cursor()) == Some((mention.start, mention.query.as_str()))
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
        let typed_mention = self.mention_query(&draft_text, caret)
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

    fn request_mention(&mut self, choice: Choice, label: &str, window: &mut Window, cx: &mut Context<Self>) {
        let name = label.to_owned();
        match choice {
            Choice::Feature(_) => return,
            Choice::Context(row) if row.kind == "changes" || row.kind == "branch" => {
                let Some(root) = self.repository(cx) else { return };
                let input = json!({ "id": "git", "name": "repositoryMention", "input": { "kind": row.kind, "rootId": root } });
                let label = label.to_owned();
                self.request_attachments(
                    AttachmentRequest { name, inline: true, command: "plugin", input },
                    move |this, origin, text, window, cx| {
                        let item = text_attachment(&label, text.as_str().unwrap_or_default());
                        this.attach_mention(origin, &label, vec![item], WindowScope { window, cx })
                    },
                    window,
                    cx,
                )
            }
            Choice::File(path) => self.request_attachments(
                AttachmentRequest { name, inline: true, command: "fileAttach", input: json!({ "paths": [path] }) },
                {
                    let label = label.to_owned();
                    move |this, origin, items, window, cx| {
                        this.attach_mention(
                            origin,
                            &label,
                            items.as_array().cloned().unwrap_or_default(),
                            WindowScope { window, cx },
                        )
                    }
                },
                window,
                cx,
            ),
            Choice::Context(row) => self.request_attachments(
                AttachmentRequest {
                    name,
                    inline: true,
                    command: "mentionRead",
                    input: json!({ "kind": row.kind, "id": row.id }),
                },
                {
                    let label = label.to_owned();
                    move |this, origin, item, window, cx| this.attach_mention(origin, &label, vec![item], WindowScope { window, cx })
                },
                window,
                cx,
            ),
        };
        self.extras.inline.insert(label.to_owned());
    }

    fn insert_mention(&mut self, start: usize, label: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.input.update(cx, |input, cx| {
            let caret = input.cursor();
            let after = if input.value()[caret..].starts_with(' ') { 1 } else { 0 };
            input.set_selected_range(start..caret + after, cx);
            input.replace(format!("@{label} "), window, cx);
        });
        self.highlight(cx);
        self.changed_context(window, cx);
    }

    pub(super) fn attach_mention(
        &mut self,
        origin: &str,
        label: &str,
        items: Vec<Value>,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) {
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

}
