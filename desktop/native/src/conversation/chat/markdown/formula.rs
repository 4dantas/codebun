use std::sync::{Arc, Mutex, OnceLock};

use gpui_kit::base::text::{
    InlineElement, InlineRenderContext, MarkdownNode, MarkdownParseContext, MarkdownPlugin, markdown_ast::Node,
};
use gpui_kit::*;
use latex_rust::{Color, MathFont, SvgOptions, latex_to_svg};

use crate::design::{raster, theme::Theme};

pub(super) struct DisplayFormula;
pub(super) struct InlineFormula;

const MAX_FORMULA_BYTES: usize = 2048;
const MAX_NESTING: usize = 24;
const MAX_COMMANDS: usize = 96;
const MAX_DISPLAY_WIDTH: f32 = 1600.;
const MAX_DISPLAY_HEIGHT: f32 = 480.;
const FORMULA_SCALE: f32 = 2.;

struct Formula {
    source: String,
    display: bool,
    cached: Mutex<Option<RenderedFormula>>,
}

struct RenderedFormula {
    color: [u8; 4],
    image: Arc<RenderImage>,
    width: Pixels,
    height: Pixels,
}

fn supports_formula(source: &str, display: bool) -> bool {
    if source.is_empty() || source.len() > MAX_FORMULA_BYTES || source.matches('\\').count() > MAX_COMMANDS {
        return false;
    }
    if !display && (source.trim() != source || source.contains('$') || source.contains('\n')) {
        return false;
    }
    if !display && source.starts_with(|character: char| character.is_ascii_digit())
        && source.contains(' ') && !source.contains(['\\', '=', '+', '-', '*', '/', '^', '_'])
    {
        return false;
    }
    let mut depth = 0;
    for character in source.chars() {
        match character {
            '{' => depth += 1,
            '}' if depth > 0 => depth -= 1,
            _ => {}
        }
        if depth > MAX_NESTING { return false; }
    }
    true
}

fn draw_formula(source: &str, display: bool, color: [u8; 4]) -> Option<RenderedFormula> {
    static FONT: OnceLock<Option<MathFont>> = OnceLock::new();
    let font = FONT.get_or_init(|| MathFont::stix_two_math().ok()).as_ref()?;
    let options = SvgOptions { color: Color::rgb(color[0], color[1], color[2]), display, ..SvgOptions::new() };
    let svg = latex_to_svg(source, font, &options).ok()?;
    let tree = raster::tree(&svg).ok()?;
    let size = tree.size();
    if size.width() > MAX_DISPLAY_WIDTH || size.height() > MAX_DISPLAY_HEIGHT { return None; }
    let (image, _) = raster::render(&tree, FORMULA_SCALE, [0; 4]).ok()?;
    Some(RenderedFormula { color, image: image.image(), width: px(size.width()), height: px(size.height()) })
}

impl Formula {
    fn parse(name: &str, node: &Node, context: &MarkdownParseContext<'_>, display: bool) -> Option<MarkdownNode> {
        let source = match node {
            Node::Math(block) if display => &block.value,
            Node::Code(block) if display && matches!(block.lang.as_deref(), Some("math" | "latex")) => &block.value,
            Node::InlineMath(inline) if !display => &inline.value,
            _ => return None,
        };
        if !supports_formula(source, display) { return None; }
        let markdown = context.node_source(node)?.to_owned();
        let formula = Self { source: source.clone(), display, cached: Mutex::default() };
        Some(MarkdownNode::new(name.to_owned(), formula).text(markdown.clone()).markdown(markdown))
    }

    fn element(node: &MarkdownNode, cx: &App) -> Option<AnyElement> {
        let formula = node.data::<Self>()?;
        let color = raster::rgba(Theme::global(cx).fg);
        let mut cached = formula.cached.lock().ok()?;
        if cached.as_ref().is_none_or(|image| image.color != color) {
            *cached = draw_formula(&formula.source, formula.display, color);
        }
        let drawing = cached.as_ref()?;
        Some(div().id(("formula", node.source_range().map_or(0, |range| range.start))).w(drawing.width).h(drawing.height).aria_label(formula.source.clone())
            .child(img(drawing.image.clone()).size_full()).into_any_element())
    }
}

impl MarkdownPlugin for DisplayFormula {
    fn name(&self) -> &'static str { "display-formula" }
    fn is_block(&self) -> bool { true }
    fn parse(&self, node: &Node, context: &MarkdownParseContext<'_>) -> Option<MarkdownNode> {
        Formula::parse(self.name(), node, context, true)
    }

    fn render(&self, node: &MarkdownNode, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let start = node.source_range().map_or(0, |range| range.start);
        let body = Formula::element(node, cx).unwrap_or_else(|| div().child(node.as_text().to_owned()).into_any_element());
        div().id(("equation", start)).w_full().overflow_x_scroll().py(px(6.)).child(body)
    }
}

impl MarkdownPlugin for InlineFormula {
    fn name(&self) -> &'static str { "inline-formula" }
    fn parse(&self, node: &Node, context: &MarkdownParseContext<'_>) -> Option<MarkdownNode> {
        Formula::parse(self.name(), node, context, false)
    }

    fn render_inline(&self, node: &MarkdownNode, _: &InlineRenderContext, _: &mut Window, cx: &mut App) -> Option<InlineElement> {
        Formula::element(node, cx).map(InlineElement::new)
    }
}

#[cfg(test)]
mod tests {
    use super::{MAX_NESTING, draw_formula, supports_formula};

    #[test]
    fn math_has_a_visible_rendering_and_ordinary_prices_are_not_equations() {
        assert!(draw_formula(r"\frac{1}{2} \times x^2", true, [255; 4]).is_some());
        assert!(!supports_formula("10 e R", false));
        assert!(!supports_formula(" 10 e R", false));
        assert!(!supports_formula(&"{".repeat(MAX_NESTING + 1), true));
        assert!(draw_formula(r"\unknowncommand", true, [255; 4]).is_none());
    }
}
