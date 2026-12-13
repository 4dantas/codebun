use std::collections::HashSet;

use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::component::scroll::Scrollbar;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::Value;

use crate::design::{i18n::pick, key_badge::tooltip, kit, theme::Theme};

const INDENT: Pixels = px(12.);
const MAX_VISUAL_DEPTH: usize = 6;
const KEY_FRACTION: f32 = 0.45;
const ROW_GUTTER: Pixels = px(8.);

#[derive(Clone, Copy)]
enum JsonKind {
    Object,
    Array,
    Null,
    Boolean,
    Number,
    String,
}

impl JsonKind {
    fn text_color(self, theme: &Theme) -> Hsla {
        match self {
            Self::Object | Self::Array | Self::Null => theme.muted,
            Self::Boolean => theme.reasoning,
            Self::Number => theme.info,
            Self::String => theme.fg,
        }
    }
}

struct JsonLabel {
    display: SharedString,
    lowercase: String,
}

impl JsonLabel {
    fn from_key(key: String) -> Self {
        Self {
            lowercase: key.to_lowercase(),
            display: Value::String(key).to_string().into(),
        }
    }

    fn from_index(index: usize) -> Self {
        Self {
            lowercase: index.to_string(),
            display: format!("[{index}]").into(),
        }
    }
}

struct Node {
    parent: Option<usize>,
    depth: usize,
    subtree_end: usize,
    label: JsonLabel,
    summary: SharedString,
    searchable_value: String,
    kind: JsonKind,
}

impl Node {
    fn has_children(&self, index: usize) -> bool {
        self.subtree_end > index + 1
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SearchMatch {
    Hidden,
    Ancestor,
    Direct,
}

struct Search {
    matches: Vec<SearchMatch>,
    expansion_overrides: HashSet<usize>,
    count: usize,
}

impl Search {
    fn for_query(nodes: &[Node], query: &str) -> Self {
        let mut matches = vec![SearchMatch::Hidden; nodes.len()];
        let mut count = 0;
        for (index, node) in nodes.iter().enumerate().rev() {
            if node.label.lowercase.contains(query) || node.searchable_value.contains(query) {
                matches[index] = SearchMatch::Direct;
                count += 1;
            }
            if matches[index] != SearchMatch::Hidden
                && let Some(parent) = node.parent
            {
                matches[parent] = SearchMatch::Ancestor;
            }
        }
        Self {
            matches,
            expansion_overrides: HashSet::new(),
            count,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct TreeRow {
    index: usize,
    is_expanded: bool,
    is_match: bool,
}

struct JsonTree {
    nodes: Vec<Node>,
    expanded: HashSet<usize>,
    search: Option<Search>,
    visible: Vec<TreeRow>,
}

impl JsonTree {
    fn from_root(root: Value, locale: &str) -> Self {
        let root_label = JsonLabel {
            display: pick(locale, "Raiz", "Root").into(),
            lowercase: String::new(),
        };
        let mut nodes = Vec::new();
        append_node(&mut nodes, root, root_label, None);
        let mut tree = Self {
            nodes,
            expanded: HashSet::from([0]),
            search: None,
            visible: Vec::new(),
        };
        tree.update_visible();
        tree
    }

    fn search_nodes(&mut self, query: &str) {
        let query = super::normalize_query(query);
        self.search = (!query.is_empty()).then(|| Search::for_query(&self.nodes, &query));
        self.update_visible();
    }

    fn set_expanded(&mut self, row: TreeRow, is_expanded: bool) {
        let (expansions, has_override) = match &mut self.search {
            Some(search) => (
                &mut search.expansion_overrides,
                is_expanded != (search.matches[row.index] != SearchMatch::Hidden),
            ),
            None => (&mut self.expanded, is_expanded),
        };
        if has_override {
            expansions.insert(row.index);
        } else {
            expansions.remove(&row.index);
        }
        self.update_visible();
    }

    fn update_visible(&mut self) {
        self.visible.clear();
        let mut index = 0;
        let mut matched_subtree_end = 0;
        while let Some(node) = self.nodes.get(index) {
            let (is_match, is_open) = if let Some(search) = &self.search {
                let membership = search.matches[index];
                if membership == SearchMatch::Hidden && index >= matched_subtree_end {
                    index = node.subtree_end;
                    continue;
                }
                if membership == SearchMatch::Direct {
                    matched_subtree_end = matched_subtree_end.max(node.subtree_end);
                }
                (
                    membership == SearchMatch::Direct,
                    (membership != SearchMatch::Hidden)
                        != search.expansion_overrides.contains(&index),
                )
            } else {
                (false, self.expanded.contains(&index))
            };
            let is_expanded = is_open && node.has_children(index);
            self.visible.push(TreeRow {
                index,
                is_expanded,
                is_match,
            });
            index = if is_expanded {
                index + 1
            } else {
                node.subtree_end
            };
        }
    }
}

fn append_node(nodes: &mut Vec<Node>, json: Value, label: JsonLabel, parent: Option<usize>) {
    let index = nodes.len();
    let depth = parent.map_or(0, |parent| nodes[parent].depth + 1);
    let (kind, summary, searchable_value) = describe_value(&json);
    nodes.push(Node {
        parent,
        depth,
        subtree_end: index + 1,
        label,
        summary,
        searchable_value,
        kind,
    });
    match json {
        Value::Object(entries) => {
            for (key, child) in entries {
                append_node(nodes, child, JsonLabel::from_key(key), Some(index));
            }
        }
        Value::Array(entries) => {
            for (position, child) in entries.into_iter().enumerate() {
                append_node(nodes, child, JsonLabel::from_index(position), Some(index));
            }
        }
        _ => {}
    }
    nodes[index].subtree_end = nodes.len();
}

fn describe_value(json: &Value) -> (JsonKind, SharedString, String) {
    match json {
        Value::Object(entries) => (
            JsonKind::Object,
            format!("{{}} · {}", entries.len()).into(),
            String::new(),
        ),
        Value::Array(entries) => (
            JsonKind::Array,
            format!("[] · {}", entries.len()).into(),
            String::new(),
        ),
        Value::String(text) => (
            JsonKind::String,
            json.to_string().into(),
            text.to_lowercase(),
        ),
        _ => {
            let kind = match json {
                Value::Null => JsonKind::Null,
                Value::Bool(_) => JsonKind::Boolean,
                _ => JsonKind::Number,
            };
            let text = json.to_string();
            (kind, text.clone().into(), text)
        }
    }
}

pub(super) struct JsonView {
    locale: String,
    tree: JsonTree,
    filter: Entity<InputState>,
    scroll: UniformListScrollHandle,
    _filter_subscription: Subscription,
}

impl JsonView {
    pub(super) fn new(
        root: Value,
        locale: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let prompt = pick(locale, "Buscar chaves e valores", "Search keys and values");
        let filter = cx.new(|cx| InputState::new(window, cx).placeholder(prompt));
        let subscription = cx.subscribe(&filter, |view, filter, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                view.tree.search_nodes(&filter.read(cx).value());
                view.scroll.scroll_to_item(0, ScrollStrategy::Top);
                cx.notify();
            }
        });
        Self {
            locale: locale.to_owned(),
            tree: JsonTree::from_root(root, locale),
            filter,
            scroll: UniformListScrollHandle::new(),
            _filter_subscription: subscription,
        }
    }

    fn render_tree(&self, theme: &Theme, cx: &Context<Self>) -> impl IntoElement + use<> {
        let entity = cx.entity().downgrade();
        let rows = uniform_list(
            "chat-json-nodes",
            self.tree.visible.len(),
            move |range, _, cx| {
                let Some(entity) = entity.upgrade() else {
                    return Vec::new();
                };
                let view = entity.read(cx);
                let theme = Theme::global(cx);
                range
                    .map(|index| {
                        view.render_node(view.tree.visible[index], theme, entity.downgrade())
                    })
                    .collect()
            },
        )
        .track_scroll(&self.scroll)
        .size_full();
        super::with_keyboard_scroll(
            div()
                .id("chat-json-tree")
                .role(Role::Tree)
                .aria_label(pick(&self.locale, "Árvore JSON", "JSON tree"))
                .relative()
                .flex_1()
                .min_h_0()
                .min_w_0()
                .text_color(theme.fg)
                .child(rows)
                .child(Scrollbar::vertical(&self.scroll)),
            &self.scroll,
            theme,
        )
    }

    fn render_node(&self, row: TreeRow, theme: &Theme, view: WeakEntity<Self>) -> Stateful<Div> {
        let node = &self.tree.nodes[row.index];
        let label = format!("{} · {}", node.label.display, node.summary);
        let element = div()
            .id(("chat-json-node", row.index))
            .role(Role::TreeItem)
            .aria_label(label.clone())
            .aria_level(node.depth + 1)
            .tooltip(tooltip(label))
            .h(theme.control.sm)
            .w_full()
            .flex()
            .items_center()
            .gap_1()
            .pr(ROW_GUTTER)
            .pl(ROW_GUTTER + INDENT * node.depth.min(MAX_VISUAL_DEPTH))
            .when(row.is_match, |element| element.bg(theme.active))
            .child(render_disclosure(node, row, theme))
            .child(
                div()
                    .min_w_0()
                    .max_w(relative(KEY_FRACTION))
                    .truncate()
                    .child(node.label.display.clone()),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_color(node.kind.text_color(theme))
                    .child(node.summary.clone()),
            );
        if !node.has_children(row.index) {
            return element;
        }
        let keyboard_view = view.clone();
        element
            .aria_expanded(row.is_expanded)
            .tab_index(0)
            .cursor_pointer()
            .focus_visible(|style| style.bg(theme.raised).shadow(kit::focus_ring(theme)))
            .hover(|style| style.bg(theme.hover))
            .on_click(move |_, _, cx| set_expanded(&view, row, !row.is_expanded, cx))
            .on_key_down(move |event, _, cx| match event.keystroke.key.as_str() {
                "left" => set_expanded(&keyboard_view, row, false, cx),
                "right" => set_expanded(&keyboard_view, row, true, cx),
                _ => {}
            })
    }
}

fn set_expanded(view: &WeakEntity<JsonView>, row: TreeRow, expanded: bool, cx: &mut App) {
    cx.stop_propagation();
    if expanded != row.is_expanded {
        let _ = view.update(cx, |view, cx| {
            view.tree.set_expanded(row, expanded);
            cx.notify();
        });
    }
}

fn render_disclosure(node: &Node, row: TreeRow, theme: &Theme) -> Div {
    let glyph = if row.is_expanded {
        "ChevronDown"
    } else {
        "ChevronRight"
    };
    div()
        .size(theme.icon.sm)
        .flex_shrink_0()
        .when(node.has_children(row.index), |icon| {
            icon.child(kit::icon(glyph, theme.icon.sm, theme.muted))
        })
}

impl Render for JsonView {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        let prompt = pick(
            &self.locale,
            "Buscar chaves e valores",
            "Search keys and values",
        );
        let empty = pick(
            &self.locale,
            "Nenhuma correspondência encontrada",
            "No matches found",
        );
        super::preview_surface(theme)
            .child(
                super::super::bar(theme)
                    .flex_col()
                    .items_start()
                    .child(
                        kit::search_input(&self.filter, theme)
                            .aria_label(prompt)
                            .w_full(),
                    )
                    .when_some(
                        self.tree.search.as_ref().filter(|search| search.count > 0),
                        |bar, search| {
                            let label = if search.count == 1 {
                                pick(&self.locale, "1 correspondência", "1 match").to_owned()
                            } else {
                                format!(
                                    "{} {}",
                                    search.count,
                                    pick(&self.locale, "correspondências", "matches")
                                )
                            };
                            bar.child(
                                div()
                                    .id("chat-json-match-count")
                                    .role(Role::Status)
                                    .aria_label(label.clone())
                                    .child(label),
                            )
                        },
                    ),
            )
            .when(self.tree.visible.is_empty(), |view| {
                view.child(super::super::notice(empty, theme))
            })
            .when(!self.tree.visible.is_empty(), |view| {
                view.child(self.render_tree(theme, cx))
            })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::JsonTree;

    #[test]
    fn finds_nested_keys_and_decoded_values_and_keeps_ancestors() {
        let mut tree = JsonTree::from_root(
            json!({"other": 9, "parent": [{"café": "Água\nFria"}, {"salt": true}]}),
            "pt",
        );
        assert_eq!(tree.visible.len(), 3);
        assert_eq!(tree.nodes[0].label.display.as_ref(), "Raiz");
        tree.search_nodes("  ÁGUA\nFRIA  ");
        let matched = *tree.visible.last().unwrap();
        assert_eq!(tree.visible.len(), 4);
        assert!(matched.is_match);
        assert_eq!(tree.nodes[matched.index].label.display.as_ref(), "\"café\"");
        tree.search_nodes("CAFÉ");
        assert_eq!(tree.visible.last(), Some(&matched));
        tree.search_nodes("absent");
        assert!(tree.visible.is_empty());
    }

    #[test]
    fn keeps_matching_branches_interactive_and_restores_expansion_after_search() {
        let mut tree = JsonTree::from_root(json!({"branch": [[1], 2], "other": [3]}), "en");
        tree.set_expanded(tree.visible[2], true);
        let original = tree.visible.clone();
        tree.search_nodes("branch");
        assert_eq!(tree.visible.len(), 4);
        tree.set_expanded(tree.visible[2], true);
        assert_eq!(tree.visible.len(), 5);
        tree.set_expanded(tree.visible[1], false);
        assert_eq!(tree.visible.len(), 2);
        tree.search_nodes(" ");
        assert_eq!(tree.visible, original);
    }

    #[test]
    fn handles_scalars_and_large_arrays_without_opening_nested_rows() {
        let mut scalar = JsonTree::from_root(json!(null), "en");
        scalar.search_nodes("null");
        assert!(scalar.visible[0].is_match);
        assert!(!scalar.visible[0].is_expanded);

        let entries: Vec<_> = (0..20_000).map(|number| json!([number])).collect();
        let mut tree = JsonTree::from_root(json!(entries), "en");
        assert_eq!(tree.visible.len(), 20_001);
        tree.search_nodes("19999");
        assert_eq!(tree.visible.len(), 3);
        assert_eq!(tree.search.unwrap().count, 2);
    }
}
