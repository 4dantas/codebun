use std::ops::Range;

use harfrust::{FontRef, ShapeOptions, Shaper, ShaperData, UnicodeBuffer};
use serde_json::{Value, json};
use unicode_segmentation::UnicodeSegmentation;

use super::geometry::{ScenePoint, center, rotate, world_points};
use super::scene::{Scene, bounds, linear, num, text};

pub(super) const BOUND_TEXT_PADDING: f64 = 5.;
const ARROW_LABEL_FRACTION: f64 = 0.7;
const FREE_TEXT_EMS: f64 = 14.;
const DEFAULT_FONT_SIZE: f64 = 20.;
const DEFAULT_LEADING: f64 = 1.25;

pub(super) fn original_text(element: &Value) -> &str {
    element["originalText"].as_str().unwrap_or_else(|| text(element, "text"))
}

pub(super) fn font_size(element: &Value) -> f64 {
    element["fontSize"].as_f64().unwrap_or(DEFAULT_FONT_SIZE).max(1.)
}

pub(super) fn line_height(element: &Value) -> f64 {
    font_size(element) * element["lineHeight"].as_f64().unwrap_or(DEFAULT_LEADING).max(0.1)
}

pub(super) fn alignment(element: &Value) -> f64 {
    match text(element, "textAlign") {
        "center" => 0.5,
        "right" => 1.,
        _ => 0.,
    }
}

pub(super) struct TextLine {
    pub range: Range<usize>,
    pub width: f64,
    pub stops: Vec<(usize, f64)>,
}

fn measure_paragraph(paragraph: &str, shaper: &Shaper<'_>, size: f64) -> Vec<(usize, f64)> {
    let mut buffer = UnicodeBuffer::new();
    buffer.push_str(paragraph);
    buffer.guess_segment_properties();
    let glyphs = shaper.shape(buffer, ShapeOptions::new());
    let scale = size / f64::from(shaper.units_per_em());
    let mut advances = vec![0.; paragraph.len()];
    for (glyph, position) in glyphs.glyph_infos().iter().zip(glyphs.glyph_positions()) {
        advances[glyph.cluster as usize] += f64::from(position.x_advance) * scale;
    }
    let mut stops = vec![(0, 0.)];
    let mut width = 0.;
    for (start, grapheme) in paragraph.grapheme_indices(true) {
        let end = start + grapheme.len();
        width += advances[start..end].iter().sum::<f64>();
        stops.push((end, width));
    }
    stops
}

fn wrap_paragraph(paragraph: &str, stops: &[(usize, f64)], limit: f64, offset: usize) -> Vec<TextLine> {
    let mut lines = Vec::new();
    let last = stops.len() - 1;
    let mut start = 0;
    loop {
        let mut end = start;
        let mut space = None;
        while end < last {
            if end > start && paragraph[stops[end].0..].starts_with(' ') {
                space = Some(end);
            }
            if end > start && stops[end + 1].1 - stops[start].1 > limit {
                break;
            }
            end += 1;
        }
        let mut next = end;
        if end < last
            && let Some(split) = space
        {
            end = split;
            next = split + 1;
        }
        let (first_byte, left) = stops[start];
        lines.push(TextLine {
            range: offset + first_byte..offset + stops[end].0,
            width: stops[end].1 - left,
            stops: stops[start..=end].iter().map(|&(byte, advance)| (offset + byte, advance - left)).collect(),
        });
        if next >= last {
            return lines;
        }
        start = next;
    }
}

fn break_lines(element: &Value, limit: f64) -> Vec<TextLine> {
    let bytes: &[u8] = match element["fontFamily"].as_i64() {
        Some(3 | 8) => include_bytes!("../../../assets/fonts/DMMono-Regular.ttf"),
        _ => include_bytes!("../../../assets/fonts/DMSans-Regular.ttf"),
    };
    let font = FontRef::new(bytes).expect("bundled whiteboard font");
    let metrics = ShaperData::new(&font);
    let shaper = metrics.shaper(&font).build();
    let mut offset = 0;
    let mut lines = Vec::new();
    for paragraph in original_text(element).split('\n') {
        let stops = measure_paragraph(paragraph, &shaper, font_size(element));
        lines.extend(wrap_paragraph(paragraph, &stops, limit, offset));
        offset += paragraph.len() + 1;
    }
    lines
}

fn interior_fraction(shape: &Value) -> f64 {
    match text(shape, "type") {
        "ellipse" => std::f64::consts::FRAC_1_SQRT_2,
        "diamond" => 0.5,
        _ => 1.,
    }
}

fn label_width(shape: &Value, size: f64) -> f64 {
    let area = bounds(shape);
    if linear(text(shape, "type")) {
        return (area.width.hypot(area.height) * ARROW_LABEL_FRACTION).max(size);
    }
    (area.width * interior_fraction(shape) - 2. * BOUND_TEXT_PADDING).max(1.)
}

fn connector_midpoint(shape: &Value) -> ScenePoint {
    let points = world_points(shape);
    if points.is_empty() {
        return center(shape);
    }
    let first = points[(points.len() - 1) / 2];
    let second = points[points.len() / 2];
    ((first.0 + second.0) / 2., (first.1 + second.1) / 2.)
}

fn place_label(shape: &mut Value, height: f64, offset: f64) -> (ScenePoint, f64) {
    if linear(text(shape, "type")) {
        return (connector_midpoint(shape), 0.);
    }
    let required_height = (height + 2. * BOUND_TEXT_PADDING) / interior_fraction(shape);
    if num(shape, "height") < required_height {
        shape["height"] = json!(required_height);
        Scene::touch(shape);
    }
    let middle = center(shape);
    let angle = num(shape, "angle");
    (rotate((middle.0 + offset, middle.1), middle, angle), angle)
}

impl Scene {
    pub(super) fn layout_text(&mut self, index: usize) -> Vec<TextLine> {
        self.flow_text(index, f64::INFINITY)
    }

    pub(super) fn layout_edited_text(&mut self, index: usize) -> Vec<TextLine> {
        let element = &self.elements[index];
        let limit = (font_size(element) * FREE_TEXT_EMS).max(num(element, "width"));
        self.flow_text(index, limit)
    }

    fn flow_text(&mut self, index: usize, free_limit: f64) -> Vec<TextLine> {
        let element = &self.elements[index];
        let owner = element["containerId"].as_str().and_then(|owner_id| self.index_of(owner_id));
        let has_fixed_width = element["autoResize"] == false && num(element, "width") > 0.;
        let limit = match owner {
            Some(owner) => label_width(&self.elements[owner], font_size(element)),
            None if has_fixed_width => num(element, "width"),
            None => free_limit,
        };
        let lines = break_lines(element, limit);
        let original = original_text(element);
        let content = lines.iter().map(|line| &original[line.range.clone()]).collect::<Vec<_>>().join("\n");
        let wraps_free_text = owner.is_none() && (has_fixed_width || lines.len() > original.split('\n').count());
        let width = if wraps_free_text { limit } else { lines.iter().map(|line| line.width).fold(0., f64::max) };
        let height = lines.len() as f64 * line_height(element);
        if let Some(owner) = owner {
            let offset = (limit - width).max(0.) * (alignment(element) - 0.5);
            let (middle, angle) = place_label(&mut self.elements[owner], height, offset);
            let element = &mut self.elements[index];
            element["x"] = json!(middle.0 - width / 2.);
            element["y"] = json!(middle.1 - height / 2.);
            element["angle"] = json!(angle);
        }
        let element = &mut self.elements[index];
        if !element["originalText"].is_string() {
            element["originalText"] = element["text"].clone();
        }
        if wraps_free_text {
            element["autoResize"] = json!(false);
        }
        element["text"] = json!(content);
        element["width"] = json!(width);
        element["height"] = json!(height);
        Self::touch(element);
        lines
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::screens::whiteboard::geometry::{Handle, apply_scale, frame, resize};
    use crate::screens::whiteboard::scene::parse;
    use serde_json::Map;

    const CAPTION: &str = "login, aprova ou reprova algo e faz comentários";

    fn resize_width(scene: &mut Scene, label: usize, width: f64) {
        let element = &mut scene.elements[label];
        let frame = frame(&[element]).unwrap();
        let pointer = (frame.area.x + width, frame.area.y);
        apply_scale(element, resize(frame, Handle::Right, pointer, false));
        scene.layout_text(label);
    }

    #[test]
    fn side_handles_reflow_free_text_and_keep_its_width_after_reopening() {
        let mut scene = Scene::empty();
        let label = scene.add_text(20., 30., CAPTION, "#000");
        resize_width(&mut scene, label, 170.);
        let element = &scene.elements[label];
        assert_eq!(font_size(element), 20.);
        assert_eq!(num(element, "width"), 170.);
        assert_eq!(element["autoResize"], false);
        assert!(num(element, "height") >= 3. * line_height(element));
        assert_eq!(text(element, "text").replace('\n', " "), CAPTION);
        let mut restored = parse(&scene.to_json()).unwrap();
        restored.set_text(label, "primeira linha\n\nsegunda linha com muitas palavras");
        assert_eq!(num(&restored.elements[label], "width"), 170.);
        assert!(text(&restored.elements[label], "text").contains("\n\n"));
        resize_width(&mut restored, label, 600.);
        let element = &restored.elements[label];
        assert_eq!(text(element, "text"), "primeira linha\n\nsegunda linha com muitas palavras");
        assert_eq!(original_text(element), text(element, "text"));
    }

    #[test]
    fn wrapping_uses_font_advances_and_keeps_graphemes_intact() {
        let mut scene = Scene::empty();
        let label = scene.add_text(0., 0., "iiiiii\nWWWWWW\n\nÁÁÁÁ", "#000");
        resize_width(&mut scene, label, 40.);
        let content = text(&scene.elements[label], "text");
        assert!(content.starts_with("iiiiii\nWW\nWW\nWW\n\n"), "{content}");
        assert!(!content.contains("\n\u{301}"));
        assert_eq!(content.replace('\n', ""), "iiiiiiWWWWWWÁÁÁÁ");
    }

    #[test]
    fn legacy_fixed_width_text_without_original_text_can_be_unwrapped() {
        let mut scene = parse(r#"{"elements":[{"id":"old","type":"text","text":"abcdefgh","autoResize":false,"width":37,"fontFamily":3}]}"#).unwrap();
        scene.layout_text(0);
        assert_eq!(text(&scene.elements[0], "text"), "abc\ndef\ngh");
        assert_eq!(original_text(&scene.elements[0]), "abcdefgh");
        resize_width(&mut scene, 0, 140.);
        assert_eq!(text(&scene.elements[0], "text"), "abcdefgh");
    }

    #[test]
    fn bound_text_reflows_with_its_owner_including_arrow_labels() {
        for kind in ["rectangle", "diamond", "ellipse", "arrow"] {
            let mut scene = Scene::empty();
            let owner = scene.add(kind, 0., 0., "#000");
            scene.stretch_to_pointer(owner, 180., if kind == "arrow" { 0. } else { 70. });
            let label = scene.add_bound_text(owner, CAPTION, &Map::new());
            let element = &scene.elements[label];
            assert_eq!(original_text(element), CAPTION);
            assert!(text(element, "text").contains('\n'));
            assert!(bounds(element).width <= label_width(&scene.elements[owner], font_size(element)));
            assert_eq!(center(element), center(&scene.elements[owner]));
            if kind != "arrow" {
                assert!(bounds(element).height <= bounds(&scene.elements[owner]).height * interior_fraction(&scene.elements[owner]));
            }
            scene.stretch_to_pointer(owner, 1200., 100.);
            scene.settle_after_change(&[owner]);
            assert_eq!(text(&scene.elements[label], "text"), CAPTION);
        }
    }
}
