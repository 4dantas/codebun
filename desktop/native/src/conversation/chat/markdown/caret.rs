use gpui_kit::base::text::{
    InlineElement, InlineRenderContext, MarkdownNode, MarkdownParseContext, MarkdownPlugin,
    markdown_ast::Node,
};
use gpui_kit::*;

use crate::design::theme::Theme;

const URL: &str = "codebun:caret";

pub(super) const MAX_BYTES: usize = 4 * 1024 - 3 - URL.len();

pub(super) struct Caret;

impl MarkdownPlugin for Caret {
    fn name(&self) -> &str {
        "caret"
    }

    fn parse(&self, node: &Node, _: &MarkdownParseContext<'_>) -> Option<MarkdownNode> {
        let Node::Link(link) = node else { return None };
        let marked = link.url == URL
            && matches!(link.children.as_slice(), [Node::Text(text)] if text.value == URL);
        marked.then(|| MarkdownNode::new(self.name(), ()))
    }

    fn render_inline(
        &self,
        _: &MarkdownNode,
        context: &InlineRenderContext,
        _: &mut Window,
        cx: &mut App,
    ) -> Option<InlineElement> {
        let bar = div()
            .ml(px(2.))
            .w(px(2.))
            .h(context.font_size())
            .rounded(px(1.))
            .bg(Theme::global(cx).accent);
        Some(InlineElement::new(bar))
    }
}

pub(super) fn mark(source: &mut String) {
    let spaced = source.trim_end_matches(['\n', '\r']).ends_with([' ', '\t']);
    source.truncate(source.trim_end().len());
    if spaced {
        source.push(' ');
    } else if (source.len() - source.trim_end_matches('\\').len()) % 2 == 1 {
        source.push('\\');
    }
    source.push('<');
    source.push_str(URL);
    source.push('>');
}
