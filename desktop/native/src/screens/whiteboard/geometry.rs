use serde_json::{Value, json};

use super::scene::{Area, bounds, linear, num, points, text};

pub type ScenePoint = (f64, f64);

pub fn rotate(point: ScenePoint, pivot: ScenePoint, angle: f64) -> ScenePoint {
    let (sin, cos) = angle.sin_cos();
    let (offset_x, offset_y) = (point.0 - pivot.0, point.1 - pivot.1);
    (pivot.0 + offset_x * cos - offset_y * sin, pivot.1 + offset_x * sin + offset_y * cos)
}

pub fn middle(area: Area) -> ScenePoint {
    (area.x + area.width / 2., area.y + area.height / 2.)
}

pub fn center(element: &Value) -> ScenePoint {
    middle(bounds(element))
}

pub fn screen_bounds(element: &Value) -> Area {
    let (area, angle) = (bounds(element), num(element, "angle"));
    if angle == 0. {
        return area;
    }
    let center_point = middle(area);
    let corners = [(area.x, area.y), (area.x + area.width, area.y), (area.x + area.width, area.y + area.height), (area.x, area.y + area.height)];
    bounding_area(&corners.map(|corner| rotate(corner, center_point, angle)))
}

pub fn bounding_area(points: &[ScenePoint]) -> Area {
    let (mut left, mut top, mut right, mut bottom) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
    for &(point_x, point_y) in points {
        (left, top, right, bottom) = (left.min(point_x), top.min(point_y), right.max(point_x), bottom.max(point_y));
    }
    Area { x: left, y: top, width: right - left, height: bottom - top }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Handle {
    TopLeft,
    Top,
    TopRight,
    Right,
    BottomRight,
    Bottom,
    BottomLeft,
    Left,
    Rotate,
    Start,
    End,
}

impl Handle {
    fn at(self) -> ScenePoint {
        match self {
            Handle::TopLeft => (0., 0.),
            Handle::Top => (0.5, 0.),
            Handle::TopRight => (1., 0.),
            Handle::Right => (1., 0.5),
            Handle::BottomRight => (1., 1.),
            Handle::Bottom => (0.5, 1.),
            Handle::BottomLeft => (0., 1.),
            Handle::Left => (0., 0.5),
            Handle::Rotate | Handle::Start | Handle::End => (0.5, 0.),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Frame {
    pub area: Area,
    pub angle: f64,
}

pub fn frame(elements: &[&Value]) -> Option<Frame> {
    match elements {
        [] => None,
        [element] => Some(Frame { area: bounds(element), angle: num(element, "angle") }),
        group => {
            let corners: Vec<ScenePoint> = group.iter().map(|element| screen_bounds(element)).flat_map(|bounds| [(bounds.x, bounds.y), (bounds.x + bounds.width, bounds.y + bounds.height)]).collect();
            Some(Frame { area: bounding_area(&corners), angle: 0. })
        }
    }
}

pub const SELECTION_PADDING: f64 = 6.;
const ROTATE: f64 = 28.;

pub fn handles(frame: Frame, zoom: f64) -> Vec<(Handle, ScenePoint)> {
    resize_handles(frame, zoom, false)
}

pub(super) fn resize_handles(frame: Frame, zoom: f64, is_free_text: bool) -> Vec<(Handle, ScenePoint)> {
    let padding = SELECTION_PADDING / zoom;
    let padded = Area { x: frame.area.x - padding, y: frame.area.y - padding, width: frame.area.width + 2. * padding, height: frame.area.height + 2. * padding };
    let center_point = middle(frame.area);
    let rotate_handle_position = |x: f64, y: f64| rotate((x, y), center_point, frame.angle);
    use Handle::*;
    let mut handles: Vec<(Handle, ScenePoint)> =
        [TopLeft, Top, TopRight, Right, BottomRight, Bottom, BottomLeft, Left].into_iter().map(|handle| (handle, rotate_handle_position(padded.x + padded.width * handle.at().0, padded.y + padded.height * handle.at().1))).collect();
    if padded.width * zoom < 40. || padded.height * zoom < 40. {
        handles.retain(|(handle, _)| matches!(handle, TopLeft | TopRight | BottomRight | BottomLeft) || is_free_text && matches!(handle, Left | Right));
    }
    handles.push((Rotate, rotate_handle_position(padded.x + padded.width / 2., padded.y - ROTATE / zoom)));
    handles
}

pub fn endpoints(element: &Value) -> Option<[(Handle, ScenePoint); 2]> {
    if !matches!(text(element, "type"), "line" | "arrow") {
        return None;
    }
    let points = world_points(element);
    (points.len() == 2).then(|| [(Handle::Start, points[0]), (Handle::End, points[1])])
}

pub fn world_points(element: &Value) -> Vec<ScenePoint> {
    let (origin_x, origin_y, center_point, angle) = (num(element, "x"), num(element, "y"), center(element), num(element, "angle"));
    points(element).into_iter().map(|(local_x, local_y)| rotate((origin_x + local_x, origin_y + local_y), center_point, angle)).collect()
}

pub fn handle_at(handles: &[(Handle, ScenePoint)], pointer: ScenePoint, zoom: f64) -> Option<Handle> {
    handles.iter().find(|(_, position)| (position.0 - pointer.0).hypot(position.1 - pointer.1) <= 7. / zoom).map(|(handle, _)| *handle)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Scale {
    pub anchor: ScenePoint,
    pub factors: ScenePoint,
    pub offset: ScenePoint,
    pub is_horizontal: bool,
}

impl Scale {
    fn map(&self, point: ScenePoint) -> ScenePoint {
        (self.anchor.0 + (point.0 - self.anchor.0) * self.factors.0, self.anchor.1 + (point.1 - self.anchor.1) * self.factors.1)
    }
}

pub fn resize(frame: Frame, handle: Handle, pointer: ScenePoint, keeps_aspect_ratio: bool) -> Scale {
    let (area, handle_fraction) = (frame.area, handle.at());
    let center_point = middle(area);
    let local_pointer = rotate(pointer, center_point, -frame.angle);
    let moving_corner = (area.x + area.width * handle_fraction.0, area.y + area.height * handle_fraction.1);
    let anchor = (area.x + area.width * (1. - handle_fraction.0), area.y + area.height * (1. - handle_fraction.1));
    let scale_factor = |should_scale_axis: bool, pointer: f64, moving_corner: f64, anchor: f64| {
        if !should_scale_axis || (moving_corner - anchor).abs() < 1e-6 {
            return 1.;
        }
        let scale_factor: f64 = (pointer - anchor) / (moving_corner - anchor);
        if scale_factor.abs() < 0.01 { 0.01 } else { scale_factor }
    };
    let mut factors = (scale_factor(handle_fraction.0 != 0.5, local_pointer.0, moving_corner.0, anchor.0), scale_factor(handle_fraction.1 != 0.5, local_pointer.1, moving_corner.1, anchor.1));
    if keeps_aspect_ratio && handle_fraction.0 != 0.5 && handle_fraction.1 != 0.5 {
        let ratio = factors.0.abs().max(factors.1.abs());
        factors = (ratio.copysign(factors.0), ratio.copysign(factors.1));
    }
    let mut scale = Scale { anchor, factors, offset: (0., 0.), is_horizontal: matches!(handle, Handle::Left | Handle::Right) };
    let new_center = scale.map(center_point);
    let rotated_center = rotate(new_center, center_point, frame.angle);
    scale.offset = (rotated_center.0 - new_center.0, rotated_center.1 - new_center.1);
    scale
}

pub fn apply_scale(element: &mut Value, scale: Scale) {
    let move_to = |point: ScenePoint| {
        let mapped = scale.map(point);
        (mapped.0 + scale.offset.0, mapped.1 + scale.offset.1)
    };
    let (origin_x, origin_y, width, height) = (num(element, "x"), num(element, "y"), num(element, "width"), num(element, "height"));
    if linear(text(element, "type")) {
        let origin = move_to((origin_x, origin_y));
        let scaled_points: Vec<Value> =
            points(element).into_iter().map(|(local_x, local_y)| json!([local_x * scale.factors.0, local_y * scale.factors.1])).collect();
        element["x"] = json!(origin.0);
        element["y"] = json!(origin.1);
        element["points"] = Value::Array(scaled_points);
        let area = bounds(element);
        element["width"] = json!(area.width);
        element["height"] = json!(area.height);
        return;
    }
    let (scaled_origin, scaled_opposite_corner) = (move_to((origin_x, origin_y)), move_to((origin_x + width, origin_y + height)));
    element["x"] = json!(scaled_origin.0.min(scaled_opposite_corner.0));
    element["y"] = json!(scaled_origin.1.min(scaled_opposite_corner.1));
    element["width"] = json!((scaled_opposite_corner.0 - scaled_origin.0).abs());
    element["height"] = json!((scaled_opposite_corner.1 - scaled_origin.1).abs());
    if text(element, "type") == "text" {
        if scale.is_horizontal {
            element["autoResize"] = json!(false);
            return;
        }
        let ratio = if scale.factors.1 == 1. { scale.factors.0.abs() } else { scale.factors.1.abs() };
        let font_size = element.get("fontSize").and_then(Value::as_f64).unwrap_or(20.);
        element["fontSize"] = json!((font_size * ratio).max(4.));
        element["width"] = json!(width.abs() * ratio);
        element["height"] = json!(height.abs() * ratio);
    }
}

pub fn apply_rotation(element: &mut Value, around: ScenePoint, delta: f64) {
    let center_point = center(element);
    let turned = rotate(center_point, around, delta);
    element["x"] = json!(num(element, "x") + turned.0 - center_point.0);
    element["y"] = json!(num(element, "y") + turned.1 - center_point.1);
    element["angle"] = json!((num(element, "angle") + delta).rem_euclid(std::f64::consts::TAU));
}

pub fn segment_distance(point: ScenePoint, start: ScenePoint, end: ScenePoint) -> f64 {
    let (segment_x, segment_y) = (end.0 - start.0, end.1 - start.1);
    let squared_length = segment_x * segment_x + segment_y * segment_y;
    let projection_fraction = if squared_length == 0. { 0. } else { (((point.0 - start.0) * segment_x + (point.1 - start.1) * segment_y) / squared_length).clamp(0., 1.) };
    (point.0 - start.0 - projection_fraction * segment_x).hypot(point.1 - start.1 - projection_fraction * segment_y)
}

pub fn inside(element: &Value, point: ScenePoint, padding: f64) -> bool {
    let area = bounds(element);
    let center_point = middle(area);
    let point = rotate(point, center_point, -num(element, "angle"));
    let (distance_x, distance_y) = ((point.0 - center_point.0).abs(), (point.1 - center_point.1).abs());
    let (half_width, half_height) = ((area.width / 2. + padding).max(0.1), (area.height / 2. + padding).max(0.1));
    match text(element, "type") {
        "ellipse" => (distance_x / half_width).powi(2) + (distance_y / half_height).powi(2) <= 1.,
        "diamond" => distance_x / half_width + distance_y / half_height <= 1.,
        _ => distance_x <= half_width && distance_y <= half_height,
    }
}

pub fn hit(element: &Value, point: ScenePoint, slack: f64, includes_interior: bool) -> bool {
    let kind = text(element, "type");
    let is_filled = !matches!(text(element, "backgroundColor"), "" | "transparent");
    if linear(kind) {
        let points = world_points(element);
        let is_closed = points.len() > 2 && points.first() == points.last();
        return points.windows(2).any(|segment| segment_distance(point, segment[0], segment[1]) <= slack)
            || (is_closed && is_filled && screen_bounds(element).contains(point.0, point.1, 0.));
    }
    if !inside(element, point, slack) {
        return false;
    }
    match kind {
        "rectangle" | "diamond" | "ellipse" => includes_interior || is_filled || !inside(element, point, -slack),
        "frame" | "magicframe" => !inside(element, point, -slack),
        _ => true,
    }
}

pub fn outline(shape: &Value, target_point: ScenePoint, approach_point: ScenePoint, gap: f64) -> ScenePoint {
    let (direction_x, direction_y) = (approach_point.0 - target_point.0, approach_point.1 - target_point.1);
    let length = direction_x.hypot(direction_y);
    if length < 1e-6 {
        return target_point;
    }
    let area = bounds(shape);
    let reach = area.width + area.height + 2. * gap + 1.;
    let point_at_distance = |distance: f64| (target_point.0 + direction_x / length * distance, target_point.1 + direction_y / length * distance);
    let (mut inside_distance, mut outside_distance) = (0., reach);
    for _ in 0..48 {
        let midpoint_distance = (inside_distance + outside_distance) / 2.;
        if inside(shape, point_at_distance(midpoint_distance), gap) { inside_distance = midpoint_distance } else { outside_distance = midpoint_distance }
    }
    point_at_distance(inside_distance)
}

#[cfg(test)]
mod tests {
    use super::{Frame, Handle, apply_rotation, apply_scale, frame, handle_at, handles, hit, outline, resize, rotate};
    use crate::screens::whiteboard::scene::Area;
    use serde_json::{Value, json};

    struct RectangleBounds {
        x: f64,
        y: f64,
        width: f64,
        height: f64,
    }

    fn rectangle(RectangleBounds { x, y, width, height }: RectangleBounds, angle: f64) -> Value {
        json!({"type": "rectangle", "x": x, "y": y, "width": width, "height": height, "angle": angle, "backgroundColor": "transparent"})
    }

    fn points_are_close(actual: (f64, f64), expected: (f64, f64)) -> bool {
        (actual.0 - expected.0).abs() < 1e-3 && (actual.1 - expected.1).abs() < 1e-3
    }

    #[test]
    fn selection_handles_follow_rotation_and_hide_edges_for_small_shapes() {
        let upright = handles(Frame { area: Area { x: 0., y: 0., width: 100., height: 50. }, angle: 0. }, 1.);
        assert_eq!(upright.len(), 9);
        assert_eq!(handle_at(&upright, (-6., -6.), 1.), Some(Handle::TopLeft));
        assert_eq!(handle_at(&upright, (50., -34.), 1.), Some(Handle::Rotate));
        assert_eq!(handle_at(&upright, (50., 25.), 1.), None);
        let quarter = handles(Frame { area: Area { x: 0., y: 0., width: 100., height: 100. }, angle: std::f64::consts::FRAC_PI_2 }, 1.);
        assert_eq!(handle_at(&quarter, (106., -6.), 1.), Some(Handle::TopLeft), "north-west turns to the top right");
        let tiny = handles(Frame { area: Area { x: 0., y: 0., width: 10., height: 10. }, angle: 0. }, 1.);
        assert_eq!(tiny.len(), 5);
    }

    #[test]
    fn resizing_keeps_the_opposite_corner_where_it_is() {
        for angle in [0., 0.7] {
            let mut element = rectangle(RectangleBounds { x: 10., y: 20., width: 100., height: 50. }, angle);
            let anchor = rotate((10., 20.), (60., 45.), angle);
            let pointer = rotate((210., 120.), (60., 45.), angle);
            let scale = resize(frame(&[&element]).unwrap(), Handle::BottomRight, pointer, false);
            apply_scale(&mut element, scale);
            assert_eq!((element["width"].as_f64().unwrap().round(), element["height"].as_f64().unwrap().round()), (200., 100.));
            let (origin_x, origin_y) = (element["x"].as_f64().unwrap(), element["y"].as_f64().unwrap());
            assert!(points_are_close(rotate((origin_x, origin_y), (origin_x + 100., origin_y + 50.), angle), anchor), "angle {angle}");
        }
        let mut element = rectangle(RectangleBounds { x: 0., y: 0., width: 10., height: 10. }, 0.);
        let scale = resize(frame(&[&element]).unwrap(), Handle::Right, (-20., 5.), false);
        apply_scale(&mut element, scale);
        assert_eq!((element["x"].as_f64(), element["width"].as_f64(), element["height"].as_f64()), (Some(-20.), Some(20.), Some(10.)));
    }

    #[test]
    fn lines_and_text_scale_their_content() {
        let mut arrow = json!({"type": "arrow", "x": 0, "y": 0, "points": [[0, 0], [10, 20]]});
        let scale = resize(frame(&[&arrow]).unwrap(), Handle::BottomRight, (20., 40.), false);
        apply_scale(&mut arrow, scale);
        assert_eq!(arrow["points"], json!([[0., 0.], [20., 40.]]));
        let mut label = json!({"type": "text", "x": 0, "y": 0, "width": 40, "height": 20, "fontSize": 16});
        let scale = resize(frame(&[&label]).unwrap(), Handle::BottomRight, (80., 40.), false);
        apply_scale(&mut label, scale);
        assert_eq!(label["fontSize"], json!(32.));
    }

    #[test]
    fn rotation_moves_the_shape_center_around_the_pivot() {
        let mut element = rectangle(RectangleBounds { x: 10., y: -5., width: 10., height: 10. }, 0.);
        apply_rotation(&mut element, (0., 0.), std::f64::consts::FRAC_PI_2);
        assert!(points_are_close(super::center(&element), (0., 15.)));
        assert!((element["angle"].as_f64().unwrap() - std::f64::consts::FRAC_PI_2).abs() < 1e-9);
    }

    #[test]
    fn hollow_shapes_are_hit_on_their_outline() {
        let hollow = rectangle(RectangleBounds { x: 0., y: 0., width: 100., height: 100. }, 0.);
        assert!(hit(&hollow, (0., 50.), 4., false));
        assert!(!hit(&hollow, (50., 50.), 4., false));
        assert!(hit(&hollow, (50., 50.), 4., true), "a label inside makes the surface count");
        let arrow = json!({"type": "arrow", "x": 0, "y": 0, "points": [[0, 0], [100, 100]]});
        assert!(hit(&arrow, (50., 52.), 4., false));
        assert!(!hit(&arrow, (90., 10.), 4., false), "inside the box but off the line");
        let ellipse = json!({"type": "ellipse", "x": 0, "y": 0, "width": 100, "height": 100, "backgroundColor": "#fff"});
        assert!(!hit(&ellipse, (3., 3.), 1., false));
    }

    #[test]
    fn arrow_binding_meets_shape_outline_with_the_requested_gap() {
        let shape = rectangle(RectangleBounds { x: 0., y: 0., width: 100., height: 100. }, 0.);
        assert!(points_are_close(outline(&shape, (50., 50.), (300., 50.), 8.), (108., 50.)));
        let ellipse = json!({"type": "ellipse", "x": 0, "y": 0, "width": 100, "height": 100});
        assert!(points_are_close(outline(&ellipse, (50., 50.), (50., -90.), 0.), (50., 0.)));
    }
}
