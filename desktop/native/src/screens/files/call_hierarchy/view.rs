use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use lsp_types::SymbolKind;

use super::super::model::relative as relative_path;
use super::super::references::{byte_of_utf16_column, relative_height, snippet};
use super::super::{Files, text};
use super::tree::{Children, Direction, NodeId, Site, Tree};
use super::{Contents, Dismiss, Hierarchy};
use crate::design::{kit, theme::Theme};

const TREE_INDENT: f32 = 16.;
const ROW_PADDING: f32 = 8.;

struct HierarchyView<'a> {
    theme: &'a Theme,
    is_portuguese: bool,
    root: &'a str,
}

impl Files {
    pub(in super::super) fn call_hierarchy_panel(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let panel = self.call_hierarchy.as_ref()?;
        let theme = Theme::global(cx).clone();
        let view = HierarchyView { theme: &theme, is_portuguese: self.is_portuguese(cx), root: &self.active_root };
        Some(div()
            .id("call-hierarchy")
            .key_context("CallHierarchy")
            .track_focus(&panel.focus)
            .tab_group()
            .flex()
            .flex_col()
            .flex_shrink_0()
            .h(relative_height())
            .border_t_1()
            .border_color(view.theme.line_subtle)
            .bg(view.theme.surface)
            .on_action(cx.listener(|this, _: &Dismiss, window, cx| this.close_call_hierarchy(window, cx)))
            .child(view.header(panel, cx))
            .child(view.list(&panel.contents, cx))
            .into_any_element())
    }
}

impl HierarchyView<'_> {
    fn header(&self, panel: &Hierarchy, cx: &mut Context<Files>) -> Div {
        let direction = match &panel.contents {
            Contents::Ready(tree) => Some(tree.direction),
            _ => None,
        };
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(8.))
            .h(self.theme.control.lg)
            .px(px(8.))
            .border_b_1()
            .border_color(self.theme.line_subtle)
            .child(div().flex_1().min_w_0().truncate().text_size(self.theme.text_sm.size).font_weight(FontWeight::MEDIUM)
                .child(text::call_hierarchy_title(self.is_portuguese)))
            .when_some(direction, |header, direction| header
                .child(self.direction_button(Direction::Incoming, direction, cx))
                .child(self.direction_button(Direction::Outgoing, direction, cx)))
            .child(kit::icon_button("call-hierarchy-close", "X", text::call_hierarchy_close(self.is_portuguese), self.theme)
                .on_click(cx.listener(|this, _, window, cx| this.close_call_hierarchy(window, cx))))
    }

    fn direction_button(&self, direction: Direction, selected: Direction, cx: &mut Context<Files>) -> Stateful<Div> {
        let (id, label) = match direction {
            Direction::Incoming => ("call-hierarchy-incoming", text::callers(self.is_portuguese)),
            Direction::Outgoing => ("call-hierarchy-outgoing", text::callees(self.is_portuguese)),
        };
        div()
            .id(id)
            .role(Role::Button)
            .aria_selected(direction == selected)
            .tab_index(0)
            .cursor_pointer()
            .rounded(self.theme.radius_sm)
            .px(px(8.))
            .py(px(4.))
            .text_size(self.theme.text_sm.size)
            .text_color(if direction == selected { self.theme.fg } else { self.theme.subtle })
            .when(direction == selected, |button| button.bg(self.theme.raised))
            .hover(|button| button.bg(self.theme.hover))
            .focus_visible(|button| button.bg(self.theme.hover))
            .child(label)
            .on_click(cx.listener(move |this, _, window, cx| this.select_call_direction(direction, window, cx)))
    }

    fn list(&self, contents: &Contents, cx: &mut Context<Files>) -> Stateful<Div> {
        let list = div().id("call-hierarchy-list").flex_1().min_h_0().overflow_y_scroll().py(px(4.));
        let message = match contents {
            Contents::Loading => text::loading(self.is_portuguese),
            Contents::Unsupported => text::call_hierarchy_unsupported(self.is_portuguese),
            Contents::Failed => text::call_hierarchy_failed(self.is_portuguese),
            Contents::Ready(tree) if tree.roots.is_empty() => text::call_hierarchy_no_symbol(self.is_portuguese),
            Contents::Ready(tree) => return list.children(tree.roots.iter().map(|&node_id| self.node(tree, node_id, 0, cx))),
        };
        list.child(self.note(message, 0))
    }

    fn node(&self, tree: &Tree, node_id: NodeId, depth: usize, cx: &mut Context<Files>) -> Div {
        let node = &tree.nodes[node_id];
        let entry = &node.entry;
        let branch = node.branch(tree.direction);
        let row = div()
            .flex()
            .items_center()
            .pl(indent(depth))
            .child(self.expand_button(node_id, branch.is_expanded, cx))
            .child(self.site_row((node_id, 0), entry.primary_site(), Some((&entry.name, entry.kind)), cx));
        let sites = entry.sites.iter().enumerate().skip(1).map(|(index, site)| {
            div().flex().pl(indent(depth + 1)).child(self.site_row((node_id, index), site, None, cx))
        });
        let group = div().child(row).children(sites);
        if !branch.is_expanded {
            return group;
        }
        let child_depth = depth + 1;
        match &branch.children {
            Children::Unloaded | Children::Loading => group.child(self.note(text::loading(self.is_portuguese), child_depth)),
            Children::Failed => group.child(self.note(text::call_hierarchy_failed(self.is_portuguese), child_depth)),
            Children::Loaded(children) if children.is_empty() => {
                let message = match tree.direction {
                    Direction::Incoming => text::no_callers(self.is_portuguese),
                    Direction::Outgoing => text::no_callees(self.is_portuguese),
                };
                group.child(self.note(message, child_depth))
            }
            Children::Loaded(children) => group.children(children.iter().map(|&child| self.node(tree, child, child_depth, cx))),
        }
    }

    fn expand_button(&self, node_id: NodeId, is_expanded: bool, cx: &mut Context<Files>) -> Stateful<Div> {
        let (icon, label) = if is_expanded {
            ("ChevronDown", text::collapse_call_branch(self.is_portuguese))
        } else {
            ("ChevronRight", text::expand_call_branch(self.is_portuguese))
        };
        div()
            .id(("call-hierarchy-branch", node_id))
            .role(Role::Button)
            .aria_label(label)
            .aria_expanded(is_expanded)
            .tab_index(0)
            .flex()
            .flex_shrink_0()
            .items_center()
            .justify_center()
            .size(self.theme.control.sm)
            .cursor_pointer()
            .hover(|button| button.bg(self.theme.hover))
            .focus_visible(|button| button.bg(self.theme.hover))
            .child(kit::icon(icon, self.theme.icon.xs, self.theme.subtle))
            .on_click(cx.listener(move |this, _, window, cx| this.toggle_call_branch(node_id, window, cx)))
    }

    fn site_row(&self, id: (NodeId, usize), site: &Site, symbol: Option<(&str, SymbolKind)>, cx: &mut Context<Files>) -> Stateful<Div> {
        let line = site.range.start.line + 1;
        let column = byte_of_utf16_column(&site.text, site.range.start.character);
        let target = (site.path.clone(), line, site.text[..column].chars().count() as u32 + 1);
        let label = format!("{}:{line}", relative_path(&site.path, self.root));
        div()
            .id(SharedString::from(format!("call-site-{}-{}", id.0, id.1)))
            .role(Role::Button)
            .aria_label(symbol.map_or_else(|| label.clone(), |(name, _)| format!("{name} {label}")))
            .tab_index(0)
            .flex()
            .flex_1()
            .min_w_0()
            .items_center()
            .gap(px(8.))
            .h(self.theme.control.sm)
            .pr(px(8.))
            .cursor_pointer()
            .hover(|row| row.bg(self.theme.hover))
            .focus_visible(|row| row.bg(self.theme.hover))
            .text_size(self.theme.text_sm.size)
            .when_some(symbol, |row, (name, kind)| row
                .child(kit::icon(symbol_icon(kind), self.theme.icon.sm, self.theme.accent))
                .child(div().max_w(relative(0.3)).truncate().child(name.to_owned())))
            .child(div().max_w(relative(0.4)).truncate().text_color(self.theme.subtle).child(label))
            .child(self.snippet(site))
            .on_click(cx.listener(move |this, _, window, cx| this.show_place(target.clone(), false, None, window, cx).detach()))
    }

    fn snippet(&self, site: &Site) -> Div {
        let start = site.range.start.character;
        let end = if site.range.start.line == site.range.end.line { site.range.end.character } else { u32::MAX };
        let (line, range) = snippet(&site.text, start, end.max(start));
        let highlight = (!range.is_empty()).then(|| (range, HighlightStyle {
            background_color: Some(self.theme.warning.opacity(0.25)),
            ..Default::default()
        }));
        div().flex_1().min_w_0().truncate().font_family(self.theme.mono.clone())
            .child(StyledText::new(line).with_highlights(highlight))
    }

    fn note(&self, message: &'static str, depth: usize) -> Div {
        div().pl(indent(depth)).py(px(4.)).text_size(self.theme.text_sm.size)
            .text_color(self.theme.subtle).child(message)
    }
}

fn indent(depth: usize) -> Pixels {
    px(ROW_PADDING + TREE_INDENT * depth as f32)
}

fn symbol_icon(kind: SymbolKind) -> &'static str {
    match kind {
        SymbolKind::FILE => "File",
        SymbolKind::MODULE | SymbolKind::NAMESPACE | SymbolKind::PACKAGE => "FolderTree",
        SymbolKind::CLASS | SymbolKind::INTERFACE | SymbolKind::STRUCT => "Layers",
        SymbolKind::METHOD | SymbolKind::CONSTRUCTOR | SymbolKind::FUNCTION => "Code2",
        SymbolKind::PROPERTY | SymbolKind::FIELD | SymbolKind::VARIABLE | SymbolKind::CONSTANT => "Diamond",
        SymbolKind::ENUM | SymbolKind::ENUM_MEMBER => "List",
        SymbolKind::STRING => "Type",
        SymbolKind::NUMBER | SymbolKind::BOOLEAN | SymbolKind::OPERATOR => "Hash",
        SymbolKind::ARRAY | SymbolKind::OBJECT => "FileBraces",
        SymbolKind::EVENT => "Zap",
        _ => "Circle",
    }
}
