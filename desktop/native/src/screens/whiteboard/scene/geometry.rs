use super::*;

pub fn bounds(element: &Value) -> Area {
    let (origin_x, origin_y) = (num(element, "x"), num(element, "y"));
    if linear(text(element, "type")) {
        let relative_points = points(element);
        if !relative_points.is_empty() {
            let (mut left, mut top, mut right, mut bottom) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
            for (point_x, point_y) in relative_points {
                (left, top, right, bottom) = (left.min(point_x), top.min(point_y), right.max(point_x), bottom.max(point_y));
            }
            return Area { x: origin_x + left, y: origin_y + top, width: right - left, height: bottom - top };
        }
    }
    let (signed_width, signed_height) = (num(element, "width"), num(element, "height"));
    Area {
        x: origin_x + signed_width.min(0.),
        y: origin_y + signed_height.min(0.),
        width: signed_width.abs(),
        height: signed_height.abs(),
    }
}

pub(super) fn intersects(first_area: Area, second_area: Area) -> bool {
    first_area.x <= second_area.x + second_area.width
        && second_area.x <= first_area.x + first_area.width
        && first_area.y <= second_area.y + second_area.height
        && second_area.y <= first_area.y + first_area.height
}
