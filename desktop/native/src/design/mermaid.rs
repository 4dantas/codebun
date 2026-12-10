use super::raster::{Pixels, render, tree};

pub fn to_svg(source: &str) -> Result<String, String> {
    use merman::{OperationControl, RenderOutput, RenderRequest, Renderer, SvgRequest};
    let request = SvgRequest { pipeline: Some(merman::svg::SvgPipeline::resvg_safe()), ..SvgRequest::default() };
    match Renderer::new().render(RenderRequest::svg(source, OperationControl::new(), request)) {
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
        let drawing = to_svg(SAMPLE).unwrap();
        assert!(!drawing.contains("foreignObject"), "labels are SVG text resvg can draw");
        let (pixels, (width, height)) = picture(&drawing, 2.).unwrap();
        assert!(width > 100. && height > 20., "{width}x{height}");
        let dark_pixels = pixels.rgba.chunks(4).filter(|pixel| pixel[0] < 100 && pixel[1] < 100 && pixel[2] < 100).count();
        assert!(dark_pixels > 200, "text and edges are painted ({dark_pixels} dark pixels)");
        std::fs::write(std::env::temp_dir().join("codebun-preview-mermaid.png"), pixels.png().unwrap()).unwrap();
    }

    #[test]
    fn a_syntax_error_is_reported() {
        assert!(to_svg("not a diagram at all").is_err());
    }
}
