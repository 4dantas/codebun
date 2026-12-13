use std::sync::OnceLock;

use merman::diagram_theme::{DiagramTheme, DiagramThemeCompiler, ThemePreset};
use merman::{OperationControl, RenderOutput, RenderRequest, Renderer, SvgRequest};

use super::raster::{Pixels, render, tree};

pub const MIN_DIAGRAM_RESOLUTION: f32 = 1.5;

fn editor_theme(is_dark: bool) -> Option<DiagramTheme> {
    static DARK: OnceLock<Option<DiagramTheme>> = OnceLock::new();
    static LIGHT: OnceLock<Option<DiagramTheme>> = OnceLock::new();
    let (cache, preset) = if is_dark {
        (&DARK, ThemePreset::EditorDark)
    } else {
        (&LIGHT, ThemePreset::EditorLight)
    };
    cache.get_or_init(|| DiagramThemeCompiler::new().compile_preset(preset).ok()).clone()
}

pub fn to_svg(source: &str, is_dark: bool) -> Result<String, String> {
    let has_custom_theme = source.lines().any(|line| {
        let line = line.trim_start();
        line.starts_with("theme:") || (line.starts_with("%%{") && line.contains("theme"))
    });
    if !has_custom_theme && let Some(theme) = editor_theme(is_dark)
        && let Ok(svg) = render_svg(source, Some(theme))
    {
        return Ok(svg);
    }
    render_svg(source, None)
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

pub fn picture(svg: &str, scale: f32) -> Result<(Pixels, (f32, f32)), String> {
    let tree = tree(svg)?;
    let diagram_dimensions = (tree.size().width(), tree.size().height());
    Ok((render(&tree, scale, [255, 255, 255, 255])?.0, diagram_dimensions))
}

#[cfg(test)]
mod tests {
    use super::{picture, to_svg};

    const SAMPLE: &str = include_str!("../../tests/fixtures/sample.mmd");

    #[test]
    fn draws_a_flowchart_with_its_labels() {
        let drawing = to_svg(SAMPLE, false).unwrap();
        assert!(!drawing.contains("foreignObject"), "labels are SVG text resvg can draw");
        let (pixels, (width, height)) = picture(&drawing, 2.).unwrap();
        assert!(width > 100. && height > 20., "{width}x{height}");
        let dark_pixels = pixels.rgba.chunks(4).filter(|pixel| pixel[0] < 100 && pixel[1] < 100 && pixel[2] < 100).count();
        assert!(dark_pixels > 200, "text and edges are painted ({dark_pixels} dark pixels)");
        std::fs::write(std::env::temp_dir().join("codebun-preview-mermaid.png"), pixels.png().unwrap()).unwrap();
    }

    #[test]
    fn renders_flowcharts_and_sequences_for_both_appearances() {
        for source in [SAMPLE, "sequenceDiagram\n    Recorder->>Host: onPreview"] {
            let light = to_svg(source, false).unwrap();
            let dark = to_svg(source, true).unwrap();
            assert_ne!(picture(&light, 1.).unwrap().0.rgba, picture(&dark, 1.).unwrap().0.rgba);
        }
    }

    #[test]
    fn an_explicit_theme_takes_priority_over_the_editor() {
        let source = "---\nconfig:\n  theme: forest\n---\nflowchart LR\n    A --> B";
        assert_eq!(to_svg(source, true).unwrap(), to_svg(source, false).unwrap());
    }

    #[test]
    fn a_syntax_error_is_reported() {
        assert!(to_svg("not a diagram at all", true).is_err());
    }
}
