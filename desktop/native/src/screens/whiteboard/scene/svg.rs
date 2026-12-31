use super::*;

impl Scene {
    pub fn to_svg(&self, view: Area, SvgOptions { width, height, dark, background }: SvgOptions<'_>) -> String {
        self.to_svg_where(view, SvgOptions { width, height, dark, background }, |_| true)
    }

    pub fn to_svg_where(
        &self,
        view: Area,
        SvgOptions { width, height, dark, background }: SvgOptions<'_>,
        keep: impl Fn(usize) -> bool,
    ) -> String {
        let mut svg = String::new();
        let _ = write!(
            svg,
            r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="{width}" height="{height}" viewBox="{} {} {} {}">"#,
            view.x, view.y, view.width, view.height
        );
        let _ = write!(
            svg,
            r#"<rect x="{}" y="{}" width="{}" height="{}" fill="{background}"/>"#,
            view.x, view.y, view.width, view.height
        );
        let labels: HashMap<_, _> = self
            .live()
            .filter(|(_, element)| element["type"] == "text" && !text(element, "text").is_empty())
            .filter_map(|(_, element)| Some((element["containerId"].as_str()?, element)))
            .collect();
        for (index, element) in self.live().filter(|(index, _)| keep(*index)) {
            let mut paint_bounds = bounds(element);
            let slack = paint_bounds.width.max(paint_bounds.height) * 0.25 + 16.;
            paint_bounds = Area {
                x: paint_bounds.x - slack,
                y: paint_bounds.y - slack,
                width: paint_bounds.width + 2. * slack,
                height: paint_bounds.height + 2. * slack,
            };
            if !intersects(paint_bounds, view) {
                continue;
            }
            if element["type"] == "arrow"
                && let Some(label) = labels.get(id(element))
            {
                clip_arrow_label(&mut svg, index, view, bounds(label));
                self.element_svg(element, dark, &mut svg);
                svg.push_str("</g>");
            } else {
                self.element_svg(element, dark, &mut svg);
            }
        }
        svg.push_str("</svg>");
        svg
    }

    pub(super) fn image_svg(&self, element: &Value, line: &str, svg: &mut String) {
        let (origin_x, origin_y, width, height) =
            (num(element, "x"), num(element, "y"), num(element, "width"), num(element, "height"));
        let url = element
            .get("fileId")
            .and_then(Value::as_str)
            .and_then(|file| self.properties.get("files")?.get(file)?.get("dataURL")?.as_str());
        match url.filter(|url| url.starts_with("data:image/")) {
            Some(url) => {
                let _ = write!(
                    svg,
                    r#"<image x="{origin_x}" y="{origin_y}" width="{width}" height="{height}" preserveAspectRatio="none" xlink:href="{}"/>"#,
                    escape(url)
                );
            }
            None => {
                let _ =
                    write!(svg, r#"<rect x="{origin_x}" y="{origin_y}" width="{width}" height="{height}" fill="none" {line}/>"#);
            }
        }
    }

    pub(super) fn element_svg(&self, element: &Value, dark: bool, svg: &mut String) {
        let kind = text(element, "type");
        let (origin_x, origin_y, shape_width, shape_height) =
            (num(element, "x"), num(element, "y"), num(element, "width"), num(element, "height"));
        let stroke = paint(text(element, "strokeColor"), dark);
        let stroke_width = element.get("strokeWidth").and_then(Value::as_f64).unwrap_or(2.);
        let dash = match text(element, "strokeStyle") {
            "dashed" => format!(r#" stroke-dasharray="{} {}""#, stroke_width * 4., stroke_width * 3.),
            "dotted" => format!(r#" stroke-dasharray="{} {}""#, stroke_width, stroke_width * 2.5),
            _ => String::new(),
        };
        let opacity = element.get("opacity").and_then(Value::as_f64).unwrap_or(100.) / 100.;
        let fill = paint(text(element, "backgroundColor"), dark);
        let angle = num(element, "angle").to_degrees();
        let _ = write!(
            svg,
            r#"<g opacity="{opacity}" transform="rotate({angle} {} {})">"#,
            origin_x + shape_width / 2.,
            origin_y + shape_height / 2.
        );
        let line =
            format!(r#"stroke="{stroke}" stroke-width="{stroke_width}" stroke-linecap="round" stroke-linejoin="round"{dash}"#);
        let has_roundness = !element.get("roundness").is_none_or(Value::is_null);
        let ink = StrokeStyle { stroke: &stroke, fill: &fill, width: stroke_width, dash: &dash };
        match kind {
            "rectangle" => {
                let radius = if has_roundness { (shape_width.abs().min(shape_height.abs()) * 0.25).min(32.) } else { 0. };
                rough::draw(
                    element,
                    &rough::polygon(
                        &[
                            (origin_x, origin_y),
                            (origin_x + shape_width, origin_y),
                            (origin_x + shape_width, origin_y + shape_height),
                            (origin_x, origin_y + shape_height),
                        ],
                        radius,
                    ),
                    &ink,
                    svg,
                );
            }
            "frame" | "magicframe" | "embeddable" | "iframe" => {
                let radius = if has_roundness { 8 } else { 0 };
                let _ = write!(
                    svg,
                    r#"<rect x="{origin_x}" y="{origin_y}" width="{shape_width}" height="{shape_height}" rx="{radius}" fill="none" {line}/>"#
                );
                let name = escape(element.get("name").and_then(Value::as_str).unwrap_or(kind));
                let _ = write!(
                    svg,
                    r#"<text x="{origin_x}" y="{}" font-size="14" font-family="{}" fill="{stroke}">{name}</text>"#,
                    origin_y - 6.,
                    css_font_family(2.)
                );
            }
            "diamond" => {
                let corners = [
                    (origin_x + shape_width / 2., origin_y),
                    (origin_x + shape_width, origin_y + shape_height / 2.),
                    (origin_x + shape_width / 2., origin_y + shape_height),
                    (origin_x, origin_y + shape_height / 2.),
                ];
                let radius = if has_roundness { (shape_width.abs().min(shape_height.abs()) * 0.15).min(24.) } else { 0. };
                rough::draw(element, &rough::polygon(&corners, radius), &ink, svg);
            }
            "ellipse" => rough::draw(element, &rough::ellipse(origin_x, origin_y, shape_width, shape_height), &ink, svg),
            "freedraw" => {
                let path: String = points(element)
                    .iter()
                    .map(|(local_x, local_y)| format!("{},{} ", origin_x + local_x, origin_y + local_y))
                    .collect();
                let _ = write!(
                    svg,
                    r#"<polyline points="{path}" fill="none" stroke="{stroke}" stroke-width="{}" stroke-linecap="round" stroke-linejoin="round"{dash}/>"#,
                    stroke_width * 1.5
                );
            }
            "line" | "arrow" => draw_linear_element(
                element,
                kind,
                (origin_x, origin_y),
                StrokeOutput { has_roundness, ink: &ink, line: &line, svg },
            ),
            "text" => text_svg(element, &stroke, svg),
            "image" => self.image_svg(element, &line, svg),
            _ => {}
        }
        svg.push_str("</g>");
    }
}

pub(super) fn text_svg(element: &Value, stroke: &str, svg: &mut String) {
    let (origin_x, origin_y, width) = (num(element, "x"), num(element, "y"), num(element, "width"));
    let line_height = line_height(element);
    let font_size = font_size(element);
    let (anchor, left) = match text(element, "textAlign") {
        "center" => ("middle", origin_x + width / 2.),
        "right" => ("end", origin_x + width),
        _ => ("start", origin_x),
    };
    let font = css_font_family(num(element, "fontFamily"));
    for (line_index, content) in text(element, "text").split('\n').enumerate() {
        let baseline = origin_y + line_height * line_index as f64 + (line_height + font_size * 0.7) / 2.;
        let _ = write!(
            svg,
            r#"<text x="{left}" y="{baseline}" font-size="{font_size}" font-family="{font}" text-anchor="{anchor}" fill="{stroke}" xml:space="preserve">{}</text>"#,
            escape(content)
        );
    }
}

pub(super) fn clip_arrow_label(svg: &mut String, index: usize, view: Area, label: Area) {
    let gap = Area {
        x: label.x - BOUND_TEXT_PADDING,
        y: label.y - BOUND_TEXT_PADDING,
        width: label.width + 2. * BOUND_TEXT_PADDING,
        height: label.height + 2. * BOUND_TEXT_PADDING,
    };
    let outline = |area: Area| format!("M{} {}h{}v{}h-{}Z", area.x, area.y, area.width, area.height, area.width);
    let _ = write!(
        svg,
        r#"<clipPath id="arrow-gap-{index}"><path clip-rule="evenodd" d="{}{}"/></clipPath><g clip-path="url(#arrow-gap-{index})">"#,
        outline(view.union(gap)),
        outline(gap)
    );
}

pub(super) fn draw_linear_element(
    element: &Value,
    kind: &str,
    (origin_x, origin_y): (f64, f64),
    StrokeOutput { has_roundness, ink, line, svg }: StrokeOutput<'_>,
) {
    let line_points: Vec<(f64, f64)> =
        points(element).iter().map(|(local_x, local_y)| (origin_x + local_x, origin_y + local_y)).collect();
    let is_closed = kind == "line" && line_points.len() > 2 && line_points.first() == line_points.last();
    let shaft = StrokeStyle { fill: if is_closed { ink.fill } else { "none" }, ..*ink };
    rough::draw(element, &rough::polyline(&line_points, has_roundness), &shaft, svg);
    if kind == "arrow" && line_points.len() >= 2 {
        draw_arrowheads(element, &line_points, ArrowStroke { ink, line }, svg);
    }
}

pub(super) fn draw_arrowheads(
    element: &Value,
    line_points: &[(f64, f64)],
    ArrowStroke { ink, line }: ArrowStroke<'_>,
    svg: &mut String,
) {
    let count = line_points.len();
    if let Some(style) = element.get("endArrowhead").and_then(Value::as_str) {
        draw_arrowhead(
            element,
            ArrowHead { tip: line_points[count - 1], previous_point: line_points[count - 2], style, ink, line },
            svg,
        );
    }
    if let Some(style) = element.get("startArrowhead").and_then(Value::as_str) {
        draw_arrowhead(element, ArrowHead { tip: line_points[0], previous_point: line_points[1], style, ink, line }, svg);
    }
}

pub(super) fn draw_arrowhead(
    element: &Value,
    ArrowHead { tip, previous_point, style, ink, line }: ArrowHead<'_>,
    svg: &mut String,
) {
    let (stroke, width) = (ink.stroke, ink.width);
    let angle = (tip.1 - previous_point.1).atan2(tip.0 - previous_point.0);
    let size = (width * 6.).max(12.);
    let wing = |wing_angle: f64| (tip.0 - size * (angle + wing_angle).cos(), tip.1 - size * (angle + wing_angle).sin());
    let (left_wing, right_wing) = (wing(0.45), wing(-0.45));
    let open = StrokeStyle { fill: "none", dash: "", ..*ink };
    let solid = StrokeStyle { fill: &stroke, dash: "", ..*ink };
    match style {
        "triangle" => rough::draw(element, &rough::polygon(&[left_wing, tip, right_wing], 0.), &solid, svg),
        "dot" | "circle" => {
            let _ = write!(svg, r#"<circle cx="{}" cy="{}" r="{}" fill="{stroke}" {line}/>"#, tip.0, tip.1, size / 3.);
        }
        "bar" => rough::draw(element, &rough::polyline(&[left_wing, right_wing], false), &open, svg),
        _ => rough::draw(element, &rough::polyline(&[left_wing, tip, right_wing], false), &open, svg),
    }
}
