use std::collections::BTreeMap;

use gpui_kit::Hsla;
use merman::diagram_theme::{DiagramTheme, DiagramThemeCompiler, DiagramThemeSpecWireV1};
use merman::{OperationControl, RenderOutput, RenderRequest, Renderer, SvgRequest};
use serde_json::json;

use super::raster::{Pixels, hex, render, tree};
use super::theme::Theme;

pub const MIN_DIAGRAM_RESOLUTION: f32 = 1.5;
const TRANSPARENT_PAPER: [u8; 4] = [0, 0, 0, 0];
const WHITE_PAPER: [u8; 4] = [255, 255, 255, 255];

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Palette {
    is_dark: bool,
    text: String,
    line: String,
    node: String,
    node_border: String,
    surface: String,
    highlight: String,
}

impl Palette {
    pub fn of(theme: &Theme) -> Self {
        let opaque = |color: Hsla| hex(theme.surface.blend(color));
        Self {
            is_dark: theme.mode.is_dark(),
            text: opaque(theme.fg),
            line: opaque(theme.muted),
            node: opaque(theme.raised),
            node_border: opaque(theme.line_strong),
            surface: opaque(theme.surface),
            highlight: opaque(theme.accent.opacity(0.2)),
        }
    }

    fn variables(&self) -> BTreeMap<&'static str, &str> {
        let groups: [(&str, &[&'static str]); 6] = [
            (&self.text, &[
                "primaryTextColor", "secondaryTextColor", "tertiaryTextColor", "textColor", "nodeTextColor",
                "titleColor", "actorTextColor", "signalTextColor", "labelTextColor", "loopTextColor",
                "noteTextColor", "classText", "sequenceNumberColor",
            ]),
            (&self.line, &["lineColor", "signalColor", "actorLineColor", "defaultLinkColor"]),
            (&self.node, &["primaryColor", "mainBkg", "actorBkg", "labelBoxBkgColor", "stateBkg"]),
            (&self.node_border, &[
                "primaryBorderColor", "secondaryBorderColor", "tertiaryBorderColor", "nodeBorder",
                "clusterBorder", "actorBorder", "labelBoxBorderColor", "noteBorderColor",
                "activationBorderColor",
            ]),
            (&self.surface, &["background", "tertiaryColor", "clusterBkg", "edgeLabelBackground"]),
            (&self.highlight, &["secondaryColor", "noteBkgColor", "activationBkgColor"]),
        ];
        groups.into_iter().flat_map(|(color, keys)| keys.iter().map(move |key| (*key, color))).collect()
    }

    fn compile(&self) -> Option<DiagramTheme> {
        let spec = json!({"mermaid": {"theme": "base", "dark_mode": self.is_dark, "variables": self.variables()}});
        let wire: DiagramThemeSpecWireV1 = serde_json::from_value(spec).ok()?;
        DiagramThemeCompiler::new().compile_spec_wire(wire).ok()
    }
}

pub struct Drawn {
    pub svg: String,
    pub paper: [u8; 4],
}

pub fn to_svg(source: &str, palette: &Palette) -> Result<Drawn, String> {
    let has_custom_theme = source.lines().any(|line| {
        let line = line.trim_start();
        line.starts_with("theme:") || (line.starts_with("%%{") && line.contains("theme"))
    });
    if !has_custom_theme && let Some(theme) = palette.compile()
        && let Ok(svg) = render_svg(source, Some(theme))
    {
        return Ok(Drawn { svg, paper: TRANSPARENT_PAPER });
    }
    render_svg(source, None).map(|svg| Drawn { svg, paper: WHITE_PAPER })
}

fn render_svg(source: &str, theme: Option<DiagramTheme>) -> Result<String, String> {
    let request = SvgRequest { pipeline: Some(merman::svg::SvgPipeline::resvg_safe()), ..SvgRequest::default() };
    let request = RenderRequest::svg(source, OperationControl::new(), request);
    let request = match theme {
        Some(theme) => request.with_theme(theme),
        None => request,
    };
    match Renderer::new().render(request) {
        Ok(RenderOutput::Svg(Some(svg))) => Ok(svg.svg().to_owned()),
        Ok(_) => Err("No Mermaid diagram found".into()),
        Err(error) => Err(error.to_string()),
    }
}

pub fn picture(drawn: &Drawn, scale: f32) -> Result<(Pixels, (f32, f32)), String> {
    let tree = tree(&drawn.svg)?;
    let diagram_dimensions = (tree.size().width(), tree.size().height());
    Ok((render(&tree, scale, drawn.paper)?.0, diagram_dimensions))
}

#[cfg(test)]
mod tests {
    use super::{Palette, picture, to_svg};
    use crate::design::theme::Theme;

    const SAMPLE: &str = include_str!("../../tests/fixtures/sample.mmd");

    fn palette(is_dark: bool) -> Palette {
        let (text, surface) = if is_dark { ("#eeeeee", "#101114") } else { ("#111111", "#ffffff") };
        Palette {
            is_dark,
            text: text.into(),
            line: text.into(),
            node: surface.into(),
            node_border: text.into(),
            surface: surface.into(),
            highlight: surface.into(),
        }
    }

    #[test]
    fn draws_a_flowchart_with_its_labels_on_a_transparent_background() {
        let drawing = to_svg(SAMPLE, &palette(false)).unwrap();
        assert!(!drawing.svg.contains("foreignObject"), "labels are SVG text resvg can draw");
        let (pixels, (width, height)) = picture(&drawing, 2.).unwrap();
        assert!(width > 100. && height > 20., "{width}x{height}");
        assert_eq!(pixels.rgba[3], 0, "the corner shows the card behind");
        let dark_pixels = pixels.rgba.chunks(4).filter(|pixel| pixel[3] > 200 && pixel[0] < 100).count();
        assert!(dark_pixels > 200, "text and edges are painted ({dark_pixels} dark pixels)");
        std::fs::write(std::env::temp_dir().join("codebun-preview-mermaid.png"), pixels.png().unwrap()).unwrap();
    }

    #[test]
    fn diagrams_take_the_colours_of_the_theme() {
        for source in [SAMPLE, "sequenceDiagram\n    Recorder->>Host: onPreview"] {
            let light = to_svg(source, &palette(false)).unwrap();
            let dark = to_svg(source, &palette(true)).unwrap();
            assert!(dark.svg.contains("#eeeeee") && !light.svg.contains("#eeeeee"));
        }
        assert_ne!(Palette::of(&Theme::default()).variables().len(), 0);
    }

    #[test]
    fn an_explicit_theme_takes_priority_over_the_editor() {
        let source = "---\nconfig:\n  theme: forest\n---\nflowchart LR\n    A --> B";
        let (light, dark) = (to_svg(source, &palette(false)).unwrap(), to_svg(source, &palette(true)).unwrap());
        assert_eq!(light.svg, dark.svg);
    }

    #[test]
    fn a_syntax_error_is_reported() {
        assert!(to_svg("not a diagram at all", &palette(true)).is_err());
    }
}
