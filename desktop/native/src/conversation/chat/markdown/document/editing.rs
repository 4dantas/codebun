mod fields;

use gpui_kit::base::StyledExt as _;
use gpui_kit::base::text::{MarkdownNode, MarkdownParseContext, MarkdownPlugin, markdown_ast::Node};
use gpui_kit::component::Sizable as _;
use gpui_kit::component::input::{InputEvent, InputHitArea, Textarea, TextareaState};
use gpui_kit::prelude::FluentBuilder as _;

use super::*;

const MAX_FIELD_ROWS: usize = 24;
const MIN_FIELD_HEIGHT: Pixels = px(22.);

#[derive(Clone)]
pub(in crate::conversation::chat::markdown) struct Field {
    range: Range<usize>,
    source: SharedString,
    heading: Option<u8>,
    is_cell: bool,
}

impl Field {
    pub(in crate::conversation::chat::markdown) fn from_node(node: &Node, context: &MarkdownParseContext<'_>) -> Option<Self> {
        let position = node.position()?;
        let children = node.children()?;
        let heading = match node {
            Node::Heading(heading) => Some(heading.depth),
            _ => None,
        };
        let is_cell = matches!(node, Node::TableCell(_));
        let range = if let (Some(first), Some(last)) = (children.first(), children.last()) {
            first.position()?.start.offset..last.position()?.end.offset
        } else {
            let at = if is_cell {
                position.start.offset + usize::from(context.node_source(node)?.starts_with('|'))
            } else {
                position.end.offset
            };
            at..at
        };
        let source = context.source().get(range.clone())?.to_owned().into();
        let range = context.offset() + range.start..context.offset() + range.end;
        Some(Self { range, source, heading, is_cell })
    }

    fn empty(at: usize) -> Self {
        Self { range: at..at, source: SharedString::default(), heading: None, is_cell: false }
    }

    fn rebase(&mut self, rendered: &str, current: &str) -> bool {
        let Some(previous) = rendered.get(self.range.clone()) else { return false };
        if previous != self.source.as_ref() {
            return false;
        }
        if current.starts_with(&rendered[..self.range.end]) {
            return true;
        }
        let suffix = &rendered[self.range.start..];
        if !current.ends_with(suffix) {
            return false;
        }
        let start = current.len() - suffix.len();
        self.range = start..start + self.source.len();
        true
    }

    fn is_single_line(&self) -> bool {
        self.is_cell || self.heading.is_some()
    }

    fn shown_source(&self) -> SharedString {
        if !self.is_cell {
            return self.source.clone();
        }
        breaks_outside_code(&self.source).into()
    }

    fn replacement(&self, text: &str) -> String {
        if self.heading.is_some() && self.source.is_empty() && !text.is_empty() {
            return format!(" {text}");
        }
        if !self.is_cell {
            return text.to_owned();
        }
        let mut escaped = String::new();
        let mut is_escaped = false;
        for character in text.chars() {
            if character == '|' && !is_escaped {
                escaped.push('\\');
            }
            is_escaped = character == '\\' && !is_escaped;
            match character {
                '\n' => escaped.push_str("<br>"),
                '\r' => {}
                _ => escaped.push(character),
            }
        }
        escaped
    }

    fn input(&self, active: &ActiveField, style: &gpui_kit::base::text::TextViewStyle, theme: &Theme) -> Textarea {
        Textarea::new(&active.input)
            .xsmall()
            .ml(px(-4.))
            .appearance(false)
            .bordered(false)
            .text_size(if self.is_cell { theme.text_sm.size } else { theme.text_md.size })
            .line_height(theme.text_md.size * 1.6)
            .when_some(self.heading, |input, level| input.refine_style(&style.heading(level)))
            .p_0()
            .bg(theme.accent.opacity(0.06))
            .rounded(theme.radius_sm)
    }

    fn render(&self, view: &MarkdownDocument, weak: WeakEntity<MarkdownDocument>, window: &Window, cx: &App) -> AnyElement {
        let theme = Theme::global(cx);
        let style = style::document(theme, window.rem_size(), view.scan.ordered);
        let surface = div()
            .id(("markdown-field", self.range.start))
            .w_full()
            .min_w_0()
            .min_h(MIN_FIELD_HEIGHT)
            .when_some(self.heading, |surface, level| surface.refine_style(&style.heading(level)));
        if let Some(active) = &view.active && self.range == active.original_range {
            return surface.child(self.input(active, &style, theme)).into_any_element();
        }
        let field = self.clone();
        let rendered = view.body.read(cx).rendered_text();
        let content = TextView::markdown(SharedString::from(format!("md-inline-{}-{}", view.host.view, self.range.start)), self.shown_source())
            .style(style)
            .markdown_extensions(view.inline_extensions.clone());
        surface
            .when(view.editor.read(cx).is_editable(), |surface| {
                let pressed = weak.clone();
                let pressed_source = self.source.clone();
                surface.cursor_text()
                    .on_mouse_down(MouseButton::Left, move |event, _, cx| {
                        let _ = pressed.update(cx, |view, _| view.pressed = Some((pressed_source.clone(), event.position)));
                    })
                    .on_mouse_up(MouseButton::Left, move |event, window, cx| {
                        let _ = weak.update(cx, |view, cx| {
                            let Some((pressed_field, start)) = view.pressed.take() else { return };
                            if !event.modifiers.modified() && pressed_field == field.source {
                                view.edit_field(field.clone(), (&rendered, start..event.position), window, cx);
                            }
                        });
                    })
            })
            .child(view.host.linked_view(content))
            .into_any_element()
    }
}

fn breaks_outside_code(source: &str) -> String {
    let mut shown = String::new();
    let mut rest = source;
    while let Some(start) = rest.find('`') {
        let fence = backtick_run(&rest[start..]);
        let code_start = start + fence;
        let end = closing_fence(&rest[code_start..], fence).map_or(code_start, |close| code_start + close + fence);
        shown.push_str(&breaks_as_markdown(&rest[..start]));
        shown.push_str(&rest[start..end]);
        rest = &rest[end..];
    }
    shown.push_str(&breaks_as_markdown(rest));
    shown.trim_end_matches("\\\n").to_owned()
}

fn backtick_run(text: &str) -> usize {
    text.bytes().take_while(|byte| *byte == b'`').count()
}

fn closing_fence(text: &str, fence: usize) -> Option<usize> {
    let mut offset = 0;
    while let Some(start) = text[offset..].find('`') {
        let position = offset + start;
        let length = backtick_run(&text[position..]);
        if length == fence {
            return Some(position);
        }
        offset = position + length;
    }
    None
}

fn breaks_as_markdown(text: &str) -> String {
    ["<br>", "<br/>", "<br />"].iter().fold(text.to_owned(), |text, tag| text.replace(tag, "\\\n"))
}

pub(super) struct EditableBlocks(pub WeakEntity<MarkdownDocument>);

impl MarkdownPlugin for EditableBlocks {
    fn name(&self) -> &str {
        "editable-prose"
    }

    fn is_block(&self) -> bool {
        true
    }

    fn parse(&self, node: &Node, context: &MarkdownParseContext<'_>) -> Option<MarkdownNode> {
        if !matches!(node, Node::Heading(_) | Node::Paragraph(_)) {
            return None;
        }
        let field = Field::from_node(node, context)?;
        Some(MarkdownNode::new(self.name(), field).text(node.to_string()).markdown(context.node_source(node)?.to_owned()))
    }

    fn render(&self, node: &MarkdownNode, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let Some(document) = self.0.upgrade() else { return Empty.into_any_element() };
        node.data::<Field>().map(|field| field.render(document.read(cx), document.downgrade(), window, cx)).unwrap_or_else(|| Empty.into_any_element())
    }
}

pub(super) struct ActiveField {
    field: Field,
    original_range: Range<usize>,
    input: Entity<TextareaState>,
    expected: SharedString,
    _events: Subscription,
}

pub(crate) struct DocumentTable<'a> {
    pub(crate) document: &'a Entity<MarkdownDocument>,
    pub(crate) id: SharedString,
    pub(crate) rows: &'a [Vec<Field>],
}

pub(in crate::conversation::chat::markdown) fn table_fields(
    DocumentTable { document, id, rows }: DocumentTable<'_>,
    window: &Window,
    cx: &App,
) -> AnyElement {
    let theme = Theme::global(cx);
    let (_, min_width) = style::table_body(theme, window);
    let columns = rows.first().map_or(0, Vec::len);
    div()
        .id(id)
        .w_full()
        .max_h(super::super::frames::MAX_TABLE_HEIGHT)
        .overflow_scroll()
        .children(rows.iter().enumerate().map(|(index, row)| {
            div()
                .flex()
                .w_full()
                .min_w(min_width * columns as f32)
                .border_b_1()
                .border_color(theme.line_subtle)
                .when(index == 0, |header| header.bg(theme.raised).font_weight(FontWeight::SEMIBOLD))
                .children(row.iter().map(|field| {
                    div().flex_1().min_w_0().px(px(12.)).py(px(8.))
                        .border_r_1().border_color(theme.line_subtle)
                        .child(field.render(document.read(cx), document.downgrade(), window, cx))
                }))
        }))
        .into_any_element()
}

#[cfg(test)]
mod tests;
