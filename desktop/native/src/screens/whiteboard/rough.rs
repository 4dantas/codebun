use std::fmt::Write as _;

use roughr::core::{FillStyle, Op, OpSetType, OpType, OptionsBuilder, RoughJsSeed, RoughMathRandom, RoughRandomness};
use roughr::generator::Generator;
use serde_json::Value;

pub struct StrokeStyle<'a> {
    pub stroke: &'a str,
    pub fill: &'a str,
    pub width: f64,
    pub dash: &'a str,
}

fn svg_path_commands(operations: &[Op<f64>]) -> String {
    let mut path = String::new();
    for operation in operations {
        let values = &operation.data;
        let _ = match operation.op {
            OpType::Move => write!(path, "M{:.2} {:.2}", values[0], values[1]),
            OpType::LineTo => write!(path, "L{:.2} {:.2}", values[0], values[1]),
            OpType::BCurveTo => write!(path, "C{:.2} {:.2} {:.2} {:.2} {:.2} {:.2}", values[0], values[1], values[2], values[3], values[4], values[5]),
        };
    }
    path
}

pub fn draw(element: &Value, path: &str, ink: &StrokeStyle, svg: &mut String) {
    let StrokeStyle { stroke, fill, width, dash } = *ink;
    let roughness = element.get("roughness").and_then(Value::as_f64).unwrap_or(1.);
    let style = element.get("fillStyle").and_then(Value::as_str).unwrap_or("solid");
    let line = format!(r#"stroke="{stroke}" stroke-width="{width}" stroke-linecap="round" stroke-linejoin="round"{dash}"#);
    if roughness <= 0. && (fill == "none" || style == "solid") {
        let _ = write!(svg, r#"<path d="{path}" fill="{fill}" {line}/>"#);
        return;
    }
    let Some(options) = rough_path_options(element, &ink, roughness, style) else { return };
    let drawable = Generator::default().path::<f64>(path.to_owned(), &Some(options));
    for stroke_set in &drawable.sets {
        let path = svg_path_commands(&stroke_set.ops);
        let _ = match stroke_set.op_set_type {
            OpSetType::Path => write!(svg, r#"<path d="{path}" fill="none" {line}/>"#),
            OpSetType::FillPath => write!(svg, r#"<path d="{path}" fill="{fill}" stroke="none"/>"#),
            OpSetType::FillSketch => write!(svg, r#"<path d="{path}" fill="none" stroke="{fill}" stroke-width="{}" stroke-linecap="round"/>"#, width / 2.),
        };
    }
}

fn rough_path_options(element: &Value, ink: &StrokeStyle, roughness: f64, style: &str) -> Option<roughr::core::Options> {
    let StrokeStyle { stroke, fill, width, dash } = *ink;
    let seed = element.get("seed").and_then(Value::as_u64).unwrap_or(1).max(1);
    let size = |key: &str| element.get(key).and_then(Value::as_f64).unwrap_or(0.).abs();
    let (larger_side, smaller_side) = (size("width").max(size("height")), size("width").min(size("height")));
    let small_shape_damping = if larger_side >= 50. && smaller_side >= 15. { 1. } else if larger_side < 10. { 3. } else { 2. };
    let mut builder = OptionsBuilder::default();
    builder
        .randomness(RoughRandomness::new(RoughJsSeed::new(seed as f64), RoughMathRandom::new(seed)))
        .roughness((roughness / small_shape_damping).min(2.5) as f32)
        .bowing(1.)
        .max_randomness_offset(2.)
        .curve_tightness(0.)
        .curve_fitting(0.95)
        .curve_step_count(9.)
        .stroke_width(width as f32)
        .hachure_angle(-41.)
        .hachure_gap((width * 4.) as f32)
        .fill_weight((width / 2.) as f32)
        .preserve_vertices(roughness < 2.)
        .disable_multi_stroke(!dash.is_empty())
        .fill_style(match style {
            "hachure" => FillStyle::Hachure,
            "cross-hatch" => FillStyle::CrossHatch,
            "zigzag" => FillStyle::ZigZag,
            _ => FillStyle::Solid,
        });
    if stroke != "none" {
        builder.stroke(Default::default());
    }
    if fill != "none" {
        builder.fill(Default::default());
    }
    builder.build().ok()
}

pub fn polygon(corners: &[(f64, f64)], radius: f64) -> String {
    let count = corners.len();
    let toward = |start: (f64, f64), toward_point: (f64, f64)| {
        let length = (toward_point.0 - start.0).hypot(toward_point.1 - start.1).max(1e-6);
        let reach = (radius / length).min(0.5);
        (start.0 + (toward_point.0 - start.0) * reach, start.1 + (toward_point.1 - start.1) * reach)
    };
    let mut path = String::new();
    for corner_index in 0..count {
        let (previous, corner, next) = (corners[(corner_index + count - 1) % count], corners[corner_index], corners[(corner_index + 1) % count]);
        let (entry_point, exit_point) = (toward(corner, previous), toward(corner, next));
        let _ = write!(path, "{}{:.2} {:.2}", if corner_index == 0 { "M" } else { "L" }, entry_point.0, entry_point.1);
        if radius > 0. {
            let _ = write!(path, "Q{:.2} {:.2} {:.2} {:.2}", corner.0, corner.1, exit_point.0, exit_point.1);
        }
    }
    path.push('Z');
    path
}

pub fn ellipse(origin_x: f64, origin_y: f64, width: f64, height: f64) -> String {
    let (radius_x, radius_y) = (width.abs() / 2., height.abs() / 2.);
    let (center_x, center_y) = (origin_x + width / 2., origin_y + height / 2.);
    format!("M{} {center_y}A{radius_x} {radius_y} 0 1 1 {} {center_y}A{radius_x} {radius_y} 0 1 1 {} {center_y}Z", center_x - radius_x, center_x + radius_x, center_x - radius_x)
}

pub fn polyline(points: &[(f64, f64)], is_smooth: bool) -> String {
    let mut path = String::new();
    let Some(first) = points.first() else { return path };
    let _ = write!(path, "M{:.2} {:.2}", first.0, first.1);
    for point_index in 1..points.len() {
        let (segment_start, segment_end) = (points[point_index - 1], points[point_index]);
        if is_smooth && points.len() > 2 {
            let (previous_point, next_point) = (points[point_index.saturating_sub(2)], points[(point_index + 1).min(points.len() - 1)]);
            let (start_control_point, end_control_point) = ((segment_start.0 + (segment_end.0 - previous_point.0) / 6., segment_start.1 + (segment_end.1 - previous_point.1) / 6.), (segment_end.0 - (next_point.0 - segment_start.0) / 6., segment_end.1 - (next_point.1 - segment_start.1) / 6.));
            let _ = write!(path, "C{:.2} {:.2} {:.2} {:.2} {:.2} {:.2}", start_control_point.0, start_control_point.1, end_control_point.0, end_control_point.1, segment_end.0, segment_end.1);
        } else {
            let _ = write!(path, "L{:.2} {:.2}", segment_end.0, segment_end.1);
        }
    }
    path
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{StrokeStyle, draw, polygon};

    #[test]
    fn rough_paths_follow_roughness_seed_and_fill_style() {
        let path = polygon(&[(0., 0.), (100., 0.), (100., 80.), (0., 80.)], 0.);
        let ink = StrokeStyle { stroke: "#000", fill: "#f00", width: 2., dash: "" };
        let render = |roughness: i64, seed: u64, style: &str| {
            let mut svg = String::new();
            draw(&json!({"roughness": roughness, "seed": seed, "fillStyle": style, "width": 100, "height": 80}), &path, &ink, &mut svg);
            svg
        };
        assert!(render(0, 7, "solid").contains(&path), "clean at roughness 0");
        let drawn = render(1, 7, "solid");
        assert!(!drawn.contains(&path) && drawn.contains('C'));
        assert_eq!(drawn, render(1, 7, "solid"));
        assert_ne!(drawn, render(1, 8, "solid"));
        assert!(render(1, 7, "hachure").contains(r##"stroke="#f00""##));
    }
}
