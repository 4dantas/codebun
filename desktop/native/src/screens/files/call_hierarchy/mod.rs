mod tree;
mod view;

use std::collections::HashMap;
use std::rc::Rc;

use gpui_kit::component::input::{EditorState, Rope, RopeExt as _, default_context_menu, spelling_context_menu};
use gpui_kit::component::native_menu::NativeMenu;
use gpui_kit::*;
use serde_json::{Value, json};

use self::tree::{Call, Direction, Entry, NodeId, Tree};
use super::lsp::Client;
use super::Files;
use crate::host::model::Model;

#[derive(Action, Clone, PartialEq)]
#[action(no_json)]
pub(crate) struct ShowCallHierarchy {
    pub offset: Option<usize>,
}

actions!(call_hierarchy, [Dismiss]);

pub(super) fn bind(cx: &mut App) {
    cx.bind_keys([KeyBinding::new("escape", Dismiss, Some("CallHierarchy"))]);
}

enum Contents {
    Loading,
    Unsupported,
    Failed,
    Ready(Tree),
}

pub(super) struct Hierarchy {
    source: Option<(String, Rc<Client>)>,
    contents: Contents,
    focus: FocusHandle,
    prepare_task: Option<Task<()>>,
    branch_tasks: HashMap<(Direction, NodeId), Task<()>>,
}

impl Hierarchy {
    fn tree_mut(&mut self) -> Option<&mut Tree> {
        match &mut self.contents {
            Contents::Ready(tree) => Some(tree),
            _ => None,
        }
    }
}

impl Files {
    pub(super) fn show_call_hierarchy(&mut self, action: &ShowCallHierarchy, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.active() else { return };
        if tab.read(cx).text(cx).is_none() {
            return;
        }
        let language_server = tab.read(cx).language_server();
        let source = language_server.as_ref().map(|(_, client)| (tab.read(cx).path.clone(), client.clone()));
        let focus = cx.focus_handle();
        focus.focus(window, cx);
        self.references = None;
        self.call_hierarchy = Some(Hierarchy {
            source,
            contents: Contents::Unsupported,
            focus,
            prepare_task: None,
            branch_tasks: HashMap::new(),
        });
        if let Some((editor, client)) = language_server {
            let editor = editor.read(cx);
            let offset = action.offset.unwrap_or_else(|| editor.cursor()).min(editor.text().len());
            let request = client.request_at("prepareCallHierarchy", editor.text(), offset, cx);
            self.prepare_call_hierarchy(request, window, cx);
        }
        cx.notify();
    }

    fn prepare_call_hierarchy(&mut self, request: Task<Result<Value, String>>, window: &mut Window, cx: &mut Context<Self>) {
        let model = self.model.clone();
        let texts = self.open_tab_texts(cx);
        let task = cx.spawn_in(window, async move |this, cx| {
            let contents = match request.await {
                Ok(reply) if reply["supported"] == false => Contents::Unsupported,
                Ok(reply) => match serde_json::from_value::<Vec<Value>>(reply["items"].clone()) {
                    Ok(items) => {
                        let entries = items.into_iter().filter_map(|item| Entry::from_call(Call { item, sites: vec![] })).collect();
                        Contents::Ready(Tree::new(load_snippets(entries, texts, &model, cx).await))
                    }
                    Err(_) => Contents::Failed,
                },
                Err(_) => Contents::Failed,
            };
            this.update_in(cx, |this, window, cx| {
                if let Some(panel) = &mut this.call_hierarchy {
                    panel.contents = contents;
                    panel.prepare_task = None;
                    this.expand_hierarchy_roots(window, cx);
                    cx.notify();
                }
            }).ok();
        });
        if let Some(panel) = &mut self.call_hierarchy {
            panel.contents = Contents::Loading;
            panel.prepare_task = Some(task);
        }
    }

    fn expand_hierarchy_roots(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tree) = self.call_hierarchy.as_mut().and_then(Hierarchy::tree_mut) else { return };
        for node_id in tree.unloaded_roots() {
            self.toggle_call_branch(node_id, window, cx);
        }
    }

    fn select_call_direction(&mut self, direction: Direction, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tree) = self.call_hierarchy.as_mut().and_then(Hierarchy::tree_mut) else { return };
        tree.direction = direction;
        self.expand_hierarchy_roots(window, cx);
        cx.notify();
    }

    fn toggle_call_branch(&mut self, node_id: NodeId, window: &mut Window, cx: &mut Context<Self>) {
        let Some(panel) = &mut self.call_hierarchy else { return };
        let Some((path, client)) = panel.source.clone() else { return };
        let Some(tree) = panel.tree_mut() else { return };
        let direction = tree.direction;
        cx.notify();
        let Some(item) = tree.toggle(node_id) else { return };
        let request = client.request(direction.method(), json!({ "path": path, "item": item }), cx);
        let task = self.load_call_branch((direction, node_id), request, window, cx);
        if let Some(panel) = &mut self.call_hierarchy {
            panel.branch_tasks.insert((direction, node_id), task);
        }
    }

    fn load_call_branch(
        &self,
        (direction, node_id): (Direction, NodeId),
        request: Task<Result<Value, String>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Task<()> {
        let model = self.model.clone();
        let texts = self.open_tab_texts(cx);
        cx.spawn_in(window, async move |this, cx| {
            let entries = match request.await.ok().and_then(|reply| serde_json::from_value::<Vec<Call>>(reply).ok()) {
                Some(calls) => {
                    let entries = calls.into_iter().filter_map(Entry::from_call).collect();
                    Some(load_snippets(entries, texts, &model, cx).await)
                }
                None => None,
            };
            this.update(cx, |this, cx| {
                let Some(panel) = &mut this.call_hierarchy else { return };
                if let Some(tree) = panel.tree_mut() {
                    tree.finish(node_id, direction, entries);
                }
                panel.branch_tasks.remove(&(direction, node_id));
                cx.notify();
            }).ok();
        })
    }

    fn close_call_hierarchy(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.call_hierarchy = None;
        self.focus_active(window, cx);
        cx.notify();
    }
}

async fn load_snippets(
    mut entries: Vec<Entry>,
    texts: HashMap<String, String>,
    model: &Entity<Model>,
    cx: &mut AsyncWindowContext,
) -> Vec<Entry> {
    let mut ropes: HashMap<String, Rope> = texts.into_iter().map(|(path, text)| (path, Rope::from(text.as_str()))).collect();
    for entry in &mut entries {
        let sites = if entry.sites.is_empty() { std::slice::from_mut(&mut entry.definition) } else { &mut entry.sites };
        for site in sites {
            if !ropes.contains_key(&site.path) {
                let text = read_call_site(&site.path, model, cx).await;
                ropes.insert(site.path.clone(), Rope::from(text.as_str()));
            }
            let rope = &ropes[&site.path];
            let row = site.range.start.line as usize;
            if row < rope.lines_len() {
                site.text = rope.slice_line(row).to_string();
            }
        }
    }
    entries
}

async fn read_call_site(path: &str, model: &Entity<Model>, cx: &mut AsyncWindowContext) -> String {
    let Ok(read) = cx.update(|_, cx| model.read(cx).call("fileRead", json!({ "path": path }), cx)) else { return String::new() };
    read.await.ok().and_then(|disk| disk["text"].as_str().map(str::to_owned)).unwrap_or_default()
}

pub(super) fn add_menu_item(
    menu: NativeMenu,
    editor: &EditorState,
    is_portuguese: bool,
    cx: &App,
) -> NativeMenu {
    let menu = spelling_context_menu(menu, editor.context_menu_misspelling(cx).as_ref());
    let menu = default_context_menu(menu, editor.context_menu_capabilities());
    menu.separator().menu(
        super::text::call_hierarchy(is_portuguese),
        Box::new(ShowCallHierarchy { offset: editor.context_menu_offset() }),
    )
}
