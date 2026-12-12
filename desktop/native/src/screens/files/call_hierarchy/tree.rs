use lsp_types::{Range, SymbolKind};
use serde::Deserialize;
use serde_json::Value;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub(super) enum Direction {
    #[default]
    Incoming,
    Outgoing,
}

impl Direction {
    pub(super) fn method(self) -> &'static str {
        match self {
            Self::Incoming => "callHierarchy/incomingCalls",
            Self::Outgoing => "callHierarchy/outgoingCalls",
        }
    }
}

#[derive(Clone, Deserialize)]
pub(super) struct Site {
    pub path: String,
    pub range: Range,
    #[serde(skip)]
    pub text: String,
}

impl Site {
    pub(super) fn sort_key(&self) -> (&str, u32, u32, u32, u32) {
        let Range { start, end } = self.range;
        (&self.path, start.line, start.character, end.line, end.character)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Symbol {
    name: String,
    kind: SymbolKind,
    path: String,
    selection_range: Range,
}

#[derive(Deserialize)]
pub(super) struct Call {
    pub item: Value,
    pub sites: Vec<Site>,
}

pub(super) struct Entry {
    pub item: Value,
    pub name: String,
    pub kind: SymbolKind,
    pub definition: Site,
    pub sites: Vec<Site>,
}

impl Entry {
    pub(super) fn from_call(Call { item, mut sites }: Call) -> Option<Self> {
        let symbol = Symbol::deserialize(&item).ok()?;
        sites.sort_by(|first, second| first.sort_key().cmp(&second.sort_key()));
        sites.dedup_by(|first, second| first.sort_key() == second.sort_key());
        let definition = Site { path: symbol.path, range: symbol.selection_range, text: String::new() };
        Some(Self { item, name: symbol.name, kind: symbol.kind, definition, sites })
    }

    pub(super) fn primary_site(&self) -> &Site {
        self.sites.first().unwrap_or(&self.definition)
    }
}

pub(super) type NodeId = usize;

#[derive(Default)]
pub(super) enum Children {
    #[default]
    Unloaded,
    Loading,
    Loaded(Vec<NodeId>),
    Failed,
}

#[derive(Default)]
pub(super) struct Branch {
    pub is_expanded: bool,
    pub children: Children,
}

pub(super) struct Node {
    pub entry: Entry,
    incoming: Branch,
    outgoing: Branch,
}

impl Node {
    pub(super) fn branch(&self, direction: Direction) -> &Branch {
        match direction {
            Direction::Incoming => &self.incoming,
            Direction::Outgoing => &self.outgoing,
        }
    }

    fn branch_mut(&mut self, direction: Direction) -> &mut Branch {
        match direction {
            Direction::Incoming => &mut self.incoming,
            Direction::Outgoing => &mut self.outgoing,
        }
    }
}

#[derive(Default)]
pub(super) struct Tree {
    pub direction: Direction,
    pub roots: Vec<NodeId>,
    pub nodes: Vec<Node>,
}

impl Tree {
    pub(super) fn new(roots: Vec<Entry>) -> Self {
        let mut tree = Self::default();
        tree.roots = tree.insert(roots);
        tree
    }

    fn insert(&mut self, mut entries: Vec<Entry>) -> Vec<NodeId> {
        entries.sort_by(|first, second| {
            first.name.cmp(&second.name)
                .then_with(|| first.definition.sort_key().cmp(&second.definition.sort_key()))
        });
        let start = self.nodes.len();
        self.nodes.extend(entries.into_iter().map(|entry| Node {
            entry,
            incoming: Branch::default(),
            outgoing: Branch::default(),
        }));
        (start..self.nodes.len()).collect()
    }

    pub(super) fn unloaded_roots(&self) -> Vec<NodeId> {
        self.roots.iter().copied().filter(|&node_id| {
            matches!(self.nodes[node_id].branch(self.direction).children, Children::Unloaded)
        }).collect()
    }

    pub(super) fn toggle(&mut self, node_id: NodeId) -> Option<Value> {
        let node = self.nodes.get_mut(node_id)?;
        let branch = node.branch_mut(self.direction);
        branch.is_expanded = !branch.is_expanded;
        if branch.is_expanded && matches!(branch.children, Children::Unloaded | Children::Failed) {
            branch.children = Children::Loading;
            return Some(node.entry.item.clone());
        }
        None
    }

    pub(super) fn finish(&mut self, node_id: NodeId, direction: Direction, entries: Option<Vec<Entry>>) {
        let children = match entries {
            Some(entries) => Children::Loaded(self.insert(entries)),
            None => Children::Failed,
        };
        self.nodes[node_id].branch_mut(direction).children = children;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn entry(name: &str, path: &str, line: u32) -> Entry {
        let range = Range::new(lsp_types::Position::new(line, 0), lsp_types::Position::new(line, 2));
        Entry::from_call(Call {
            item: json!({ "name": name, "path": path, "kind": 12, "selectionRange": range }),
            sites: vec![],
        }).unwrap()
    }

    #[test]
    fn expansion_fetches_once_and_keeps_children_after_collapsing() {
        let mut tree = Tree::new(vec![entry("root", "/root.ts", 0)]);
        let root = tree.roots[0];
        assert!(tree.toggle(root).is_some());
        assert!(tree.toggle(root).is_none());
        assert!(tree.toggle(root).is_none());
        tree.finish(root, Direction::Incoming, Some(vec![entry("caller", "/caller.ts", 4)]));
        assert!(tree.toggle(root).is_none());
        assert!(!tree.nodes[root].incoming.is_expanded);
        assert!(tree.toggle(root).is_none());
        let Children::Loaded(children) = &tree.nodes[root].incoming.children else { panic!("missing children") };
        assert!(tree.toggle(children[0]).is_some());
    }

    #[test]
    fn directions_keep_independent_expansions_and_route_replies() {
        let mut tree = Tree::new(vec![entry("root", "/root.ts", 0)]);
        let root = tree.roots[0];
        assert!(tree.toggle(root).is_some());
        tree.direction = Direction::Outgoing;
        assert_eq!(tree.unloaded_roots(), [root]);
        assert!(tree.toggle(root).is_some());
        tree.finish(root, Direction::Incoming, Some(vec![entry("caller", "/caller.ts", 0)]));
        assert!(matches!(tree.nodes[root].outgoing.children, Children::Loading));
        tree.finish(root, Direction::Outgoing, Some(vec![]));
        tree.direction = Direction::Incoming;
        let Children::Loaded(children) = &tree.nodes[root].branch(tree.direction).children else { panic!("missing callers") };
        assert_eq!(tree.nodes[children[0]].entry.name, "caller");
        assert!(tree.unloaded_roots().is_empty());
    }

    #[test]
    fn entries_sort_by_symbol_name_then_definition_and_sites_sort_by_position() {
        let mut root = entry("a", "/a.ts", 4);
        let site = |line| Site {
            path: "/calls.ts".into(),
            range: Range::new(lsp_types::Position::new(line, 0), lsp_types::Position::new(line, 1)),
            text: String::new(),
        };
        root = Entry::from_call(Call { item: root.item, sites: vec![site(3), site(1), site(3)] }).unwrap();
        assert_eq!(root.sites.iter().map(|site| site.range.start.line).collect::<Vec<_>>(), [1, 3]);
        let tree = Tree::new(vec![entry("z", "/a.ts", 0), root, entry("a", "/a.ts", 1), entry("a", "/z.ts", 0)]);
        let order = tree.roots.iter().map(|&node_id| {
            let entry = &tree.nodes[node_id].entry;
            (entry.name.as_str(), entry.definition.path.as_str(), entry.definition.range.start.line)
        }).collect::<Vec<_>>();
        assert_eq!(order, [("a", "/a.ts", 1), ("a", "/a.ts", 4), ("a", "/z.ts", 0), ("z", "/a.ts", 0)]);
    }
}
