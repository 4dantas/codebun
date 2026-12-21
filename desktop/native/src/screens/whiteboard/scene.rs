use std::fmt::Write as _;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};

use super::geometry::screen_bounds;
use super::rough::{self, StrokeStyle};

const PEN_DOT_LENGTH: f64 = 0.01;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Area {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Area {
    pub fn contains(&self, x: f64, y: f64, slack: f64) -> bool {
        x >= self.x - slack && x <= self.x + self.width + slack && y >= self.y - slack && y <= self.y + self.height + slack
    }

    fn union(self, other: Area) -> Area {
        let (x, y) = (self.x.min(other.x), self.y.min(other.y));
        let right = (self.x + self.width).max(other.x + other.width);
        let bottom = (self.y + self.height).max(other.y + other.height);
        Area { x, y, width: right - x, height: bottom - y }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Scene {
    properties: Map<String, Value>,
    pub elements: Vec<Value>,
}

pub fn parse(document_text: &str) -> Result<Scene, String> {
    if document_text.trim().is_empty() {
        return Ok(Scene::empty());
    }
    let document: Value = serde_json::from_str(document_text).map_err(|error| error.to_string())?;
    let Value::Object(mut properties) = document else { return Err("Expected a JSON object".into()) };
    if let Some(kind) = properties.get("type").and_then(Value::as_str)
        && kind != "excalidraw"
    {
        return Err(format!("Unsupported scene type \"{kind}\""));
    }
    let mut elements = match properties.remove("elements") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(elements)) => elements,
        Some(_) => return Err("Expected elements to be an array".into()),
    };
    for key in ["appState", "files"] {
        if !matches!(properties.get(key), None | Some(Value::Null | Value::Object(_))) {
            return Err(format!("Expected {key} to be an object"));
        }
    }
    elements.retain(Value::is_object);
    Ok(Scene { properties, elements })
}

pub(super) fn num(element: &Value, key: &str) -> f64 {
    element.get(key).and_then(Value::as_f64).unwrap_or(0.)
}

pub(super) fn text<'a>(element: &'a Value, key: &str) -> &'a str {
    element.get(key).and_then(Value::as_str).unwrap_or("")
}

pub(super) fn points(element: &Value) -> Vec<(f64, f64)> {
    let points_json = element.get("points").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
    points_json.iter()
        .filter_map(|point| Some((point.get(0)?.as_f64()?, point.get(1)?.as_f64()?)))
        .collect()
}

pub fn deleted(element: &Value) -> bool {
    element.get("isDeleted").and_then(Value::as_bool).unwrap_or(false)
}

pub fn id(element: &Value) -> &str {
    text(element, "id")
}

pub(super) fn linear(kind: &str) -> bool {
    matches!(kind, "line" | "arrow" | "freedraw")
}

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
    Area { x: origin_x + signed_width.min(0.), y: origin_y + signed_height.min(0.), width: signed_width.abs(), height: signed_height.abs() }
}

pub fn paint(color: &str, dark: bool) -> String {
    let color = color.trim();
    if color.is_empty() || color == "transparent" {
        return "none".into();
    }
    let hex = color.strip_prefix('#').unwrap_or("");
    let digits = match hex.len() {
        3 => hex.chars().flat_map(|channel_value| [channel_value, channel_value]).collect::<String>(),
        6 | 8 => match hex.get(..6) {
            Some(digits) => digits.to_owned(),
            None => return escape(color),
        },
        _ => return escape(color),
    };
    let Ok(rgb) = u32::from_str_radix(&digits, 16) else { return escape(color) };
    if !dark {
        return format!("#{digits}");
    }
    let channel = |shift: u32| f64::from((rgb >> shift) & 0xff) / 255.;
    let (red, green, blue) = (channel(16), channel(8), channel(0));
    let (highest_channel, lowest_channel) = (red.max(green).max(blue), red.min(green).min(blue));
    let lightness = (highest_channel + lowest_channel) / 2.;
    let flipped = 0.07 + 0.93 * (1. - lightness) - 0.035;
    let shift = flipped - lightness;
    let adjusted_byte = |channel_value: f64| ((channel_value + shift).clamp(0., 1.) * 255.).round() as u8;
    format!("#{:02x}{:02x}{:02x}", adjusted_byte(red), adjusted_byte(green), adjusted_byte(blue))
}

pub(super) fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn css_font_family(code: f64) -> &'static str {
    match code as i64 {
        3 | 8 => "DM Mono, Noto Sans Mono, DejaVu Sans Mono, monospace",
        _ => "DM Sans, Noto Sans, DejaVu Sans, Cantarell, sans-serif",
    }
}

impl Scene {
    pub fn empty() -> Self {
        let Value::Object(properties) = json!({
            "type": "excalidraw",
            "version": 2,
            "source": "https://github.com/excalidraw/excalidraw",
            "appState": {},
            "files": {},
        }) else {
            unreachable!()
        };
        Scene { properties, elements: Vec::new() }
    }

    pub(super) fn visible_drawing_json(&self) -> String {
        let mut drawing = Self::empty();
        drawing.properties.insert("appState".into(), self.properties.get("appState").cloned().unwrap_or_else(|| json!({})));
        let mut files = Map::new();
        for (_, element) in self.live() {
            if let Some(id) = element["fileId"].as_str() && let Some(file) = self.file(id) {
                files.entry(id).or_insert_with(|| file.clone());
            }
            drawing.elements.push(element.clone());
        }
        drawing.add_files(&files);
        drawing.to_json()
    }

    pub fn to_json(&self) -> String {
        let mut document = self.properties.clone();
        document.insert("elements".into(), Value::Array(self.elements.clone()));
        serde_json::to_string_pretty(&Value::Object(document)).unwrap_or_default()
    }

    pub fn live(&self) -> impl DoubleEndedIterator<Item = (usize, &Value)> {
        self.elements.iter().enumerate().filter(|(_, element)| !deleted(element))
    }

    pub fn background(&self) -> Option<&str> {
        let color = self.properties.get("appState")?.get("viewBackgroundColor")?.as_str()?;
        let plain = matches!(color.to_ascii_lowercase().as_str(), "#fff" | "#ffffff" | "transparent" | "");
        (!plain).then_some(color)
    }

    pub fn extent(&self) -> Option<Area> {
        self.live().map(|(_, element)| screen_bounds(element)).reduce(Area::union)
    }

    pub fn file(&self, id: &str) -> Option<&Value> {
        self.properties.get("files")?.get(id)
    }

    pub fn add_files(&mut self, files: &Map<String, Value>) {
        let held = self.properties.entry("files").or_insert_with(|| json!({}));
        if let Some(held) = held.as_object_mut() {
            for (id, file) in files {
                held.entry(id.clone()).or_insert_with(|| file.clone());
            }
        }
    }

    pub fn png(&self, dark: bool, background: &str) -> Result<Vec<u8>, String> {
        use crate::design::raster::{render, tree};
        let area = self.extent().ok_or("empty drawing")?;
        let view = Area { x: area.x - 24., y: area.y - 24., width: area.width + 48., height: area.height + 48. };
        let background = self.background().map_or_else(|| background.to_owned(), |color| paint(color, dark));
        let svg = self.to_svg(view, view.width, view.height, dark, &background);
        render(&tree(&svg)?, 1., [0, 0, 0, 0])?.0.png()
    }

    pub fn indexes_moving_with(&self, index: usize) -> Vec<usize> {
        let element = &self.elements[index];
        let group = element.get("groupIds").and_then(Value::as_array).and_then(|groups| groups.last()).cloned();
        let mut members: Vec<usize> = match group {
            Some(group) => self
                .live()
                .filter(|(_, other)| other.get("groupIds").and_then(Value::as_array).is_some_and(|ids| ids.contains(&group)))
                .map(|(index, _)| index)
                .collect(),
            None => vec![index],
        };
        let ids: Vec<String> = members.iter().map(|&index| id(&self.elements[index]).to_owned()).collect();
        for (bound, other) in self.live() {
            if ids.iter().any(|id| other.get("containerId").and_then(Value::as_str) == Some(id)) && !members.contains(&bound) {
                members.push(bound);
            }
        }
        members
    }

    pub(super) fn touch(element: &mut Value) {
        let version = element.get("version").and_then(Value::as_i64).unwrap_or(0) + 1;
        element["version"] = json!(version);
        element["versionNonce"] = json!(random() as u32);
        element["updated"] = json!(now());
    }

    pub fn translate(&mut self, indexes: &[usize], original_positions: &[(f64, f64)], offset_x: f64, offset_y: f64) {
        for (&index, &(original_x, original_y)) in indexes.iter().zip(original_positions) {
            let element = &mut self.elements[index];
            element["x"] = json!(original_x + offset_x);
            element["y"] = json!(original_y + offset_y);
            Self::touch(element);
        }
    }

    pub fn add(&mut self, kind: &str, x: f64, y: f64, stroke: &str) -> usize {
        let mut element = json!({
            "id": new_id(),
            "type": kind,
            "x": x, "y": y, "width": 0, "height": 0, "angle": 0,
            "strokeColor": stroke,
            "backgroundColor": "transparent",
            "fillStyle": "solid",
            "strokeWidth": 2,
            "strokeStyle": "solid",
            "roughness": 1,
            "opacity": 100,
            "groupIds": [],
            "frameId": null,
            "roundness": if matches!(kind, "rectangle" | "diamond") { json!({"type": 3}) } else if linear(kind) && kind != "freedraw" { json!({"type": 2}) } else { Value::Null },
            "seed": random() as u32,
            "version": 1,
            "versionNonce": random() as u32,
            "isDeleted": false,
            "boundElements": null,
            "updated": now(),
            "link": null,
            "locked": false,
        });
        if linear(kind) {
            element["points"] = json!([[0, 0]]);
            element["lastCommittedPoint"] = Value::Null;
            if kind == "freedraw" {
                element["pressures"] = json!([]);
                element["simulatePressure"] = json!(true);
            } else {
                element["startBinding"] = Value::Null;
                element["endBinding"] = Value::Null;
                element["startArrowhead"] = Value::Null;
                element["endArrowhead"] = if kind == "arrow" { json!("arrow") } else { Value::Null };
                element["elbowed"] = json!(false);
            }
        }
        self.elements.push(element);
        self.elements.len() - 1
    }

    pub fn add_text(&mut self, x: f64, y: f64, content: &str, stroke: &str) -> usize {
        let index = self.add("text", x, y, stroke);
        let size = 20.;
        let element = &mut self.elements[index];
        element["text"] = json!(content);
        element["originalText"] = json!(content);
        element["fontSize"] = json!(size);
        element["fontFamily"] = json!(5);
        element["textAlign"] = json!("left");
        element["verticalAlign"] = json!("top");
        element["containerId"] = Value::Null;
        element["autoResize"] = json!(true);
        element["lineHeight"] = json!(1.25);
        self.layout_text(index);
        self.elements[index]["version"] = json!(1);
        index
    }

    pub fn stretch_to_pointer(&mut self, index: usize, pointer_x: f64, pointer_y: f64) {
        let element = &mut self.elements[index];
        let (start_x, start_y) = (num(element, "x"), num(element, "y"));
        match text(element, "type") {
            "freedraw" => {
                let point = json!([pointer_x - start_x, pointer_y - start_y]);
                if let Some(stroke_points) = element.get_mut("points").and_then(Value::as_array_mut) {
                    stroke_points.push(point);
                }
            }
            "line" | "arrow" => element["points"] = json!([[0, 0], [pointer_x - start_x, pointer_y - start_y]]),
            _ => {
                element["width"] = json!(pointer_x - start_x);
                element["height"] = json!(pointer_y - start_y);
            }
        }
        let area = bounds(element);
        if linear(text(element, "type")) {
            element["width"] = json!(area.width);
            element["height"] = json!(area.height);
        }
    }

    pub fn finish_drawing(&mut self, index: usize) -> bool {
        let element = &mut self.elements[index];
        let area = bounds(element);
        if text(element, "type") == "freedraw" {
            if area.width == 0. && area.height == 0. {
                element["points"] = json!([[0, 0], [PEN_DOT_LENGTH, 0]]);
                element["width"] = json!(PEN_DOT_LENGTH);
            }
            return true;
        }
        if area.width < 2. && area.height < 2. {
            self.elements.remove(index);
            return false;
        }
        if !linear(text(element, "type")) {
            element["x"] = json!(area.x);
            element["y"] = json!(area.y);
            element["width"] = json!(area.width);
            element["height"] = json!(area.height);
        }
        true
    }

    pub fn to_svg(&self, view: Area, width: f64, height: f64, dark: bool, background: &str) -> String {
        self.to_svg_where(view, width, height, dark, background, |_| true)
    }

    pub fn to_svg_where(&self, view: Area, width: f64, height: f64, dark: bool, background: &str, keep: impl Fn(usize) -> bool) -> String {
        let mut svg = String::new();
        let _ = write!(
            svg,
            r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="{width}" height="{height}" viewBox="{} {} {} {}">"#,
            view.x, view.y, view.width, view.height
        );
        let _ = write!(svg, r#"<rect x="{}" y="{}" width="{}" height="{}" fill="{background}"/>"#, view.x, view.y, view.width, view.height);
        for (_, element) in self.live().filter(|(index, _)| keep(*index)) {
            let mut paint_bounds = bounds(element);
            let slack = paint_bounds.width.max(paint_bounds.height) * 0.25 + 16.;
            paint_bounds = Area { x: paint_bounds.x - slack, y: paint_bounds.y - slack, width: paint_bounds.width + 2. * slack, height: paint_bounds.height + 2. * slack };
            if !intersects(paint_bounds, view) {
                continue;
            }
            self.element_svg(element, dark, &mut svg);
        }
        svg.push_str("</svg>");
        svg
    }

    fn image_svg(&self, element: &Value, line: &str, svg: &mut String) {
        let (origin_x, origin_y, width, height) = (num(element, "x"), num(element, "y"), num(element, "width"), num(element, "height"));
        let url = element
            .get("fileId")
            .and_then(Value::as_str)
            .and_then(|file| self.properties.get("files")?.get(file)?.get("dataURL")?.as_str());
        match url.filter(|url| url.starts_with("data:image/")) {
            Some(url) => {
                let _ = write!(svg, r#"<image x="{origin_x}" y="{origin_y}" width="{width}" height="{height}" preserveAspectRatio="none" xlink:href="{}"/>"#, escape(url));
            }
            None => {
                let _ = write!(svg, r#"<rect x="{origin_x}" y="{origin_y}" width="{width}" height="{height}" fill="none" {line}/>"#);
            }
        }
    }

    fn element_svg(&self, element: &Value, dark: bool, svg: &mut String) {
        let kind = text(element, "type");
        let (origin_x, origin_y, shape_width, shape_height) = (num(element, "x"), num(element, "y"), num(element, "width"), num(element, "height"));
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
        let _ = write!(svg, r#"<g opacity="{opacity}" transform="rotate({angle} {} {})">"#, origin_x + shape_width / 2., origin_y + shape_height / 2.);
        let line = format!(r#"stroke="{stroke}" stroke-width="{stroke_width}" stroke-linecap="round" stroke-linejoin="round"{dash}"#);
        let has_roundness = !element.get("roundness").is_none_or(Value::is_null);
        let ink = StrokeStyle { stroke: &stroke, fill: &fill, width: stroke_width, dash: &dash };
        match kind {
            "rectangle" => {
                let radius = if has_roundness { (shape_width.abs().min(shape_height.abs()) * 0.25).min(32.) } else { 0. };
                rough::draw(element, &rough::polygon(&[(origin_x, origin_y), (origin_x + shape_width, origin_y), (origin_x + shape_width, origin_y + shape_height), (origin_x, origin_y + shape_height)], radius), &ink, svg);
            }
            "frame" | "magicframe" | "embeddable" | "iframe" => {
                let radius = if has_roundness { 8 } else { 0 };
                let _ = write!(svg, r#"<rect x="{origin_x}" y="{origin_y}" width="{shape_width}" height="{shape_height}" rx="{radius}" fill="none" {line}/>"#);
                let name = escape(element.get("name").and_then(Value::as_str).unwrap_or(kind));
                let _ = write!(svg, r#"<text x="{origin_x}" y="{}" font-size="14" font-family="{}" fill="{stroke}">{name}</text>"#, origin_y - 6., css_font_family(2.));
            }
            "diamond" => {
                let corners = [(origin_x + shape_width / 2., origin_y), (origin_x + shape_width, origin_y + shape_height / 2.), (origin_x + shape_width / 2., origin_y + shape_height), (origin_x, origin_y + shape_height / 2.)];
                let radius = if has_roundness { (shape_width.abs().min(shape_height.abs()) * 0.15).min(24.) } else { 0. };
                rough::draw(element, &rough::polygon(&corners, radius), &ink, svg);
            }
            "ellipse" => rough::draw(element, &rough::ellipse(origin_x, origin_y, shape_width, shape_height), &ink, svg),
            "freedraw" => {
                let path: String = points(element).iter().map(|(local_x, local_y)| format!("{},{} ", origin_x + local_x, origin_y + local_y)).collect();
                let _ = write!(
                    svg,
                    r#"<polyline points="{path}" fill="none" stroke="{stroke}" stroke-width="{}" stroke-linecap="round" stroke-linejoin="round"{dash}/>"#,
                    stroke_width * 1.5
                );
            }
            "line" | "arrow" => draw_linear_element(element, kind, (origin_x, origin_y), has_roundness, &ink, &line, svg),
            "text" => text_svg(element, &stroke, svg),
            "image" => self.image_svg(element, &line, svg),
            _ => {}
        }
        svg.push_str("</g>");
    }
}

fn intersects(first_area: Area, second_area: Area) -> bool {
    first_area.x <= second_area.x + second_area.width && second_area.x <= first_area.x + first_area.width && first_area.y <= second_area.y + second_area.height && second_area.y <= first_area.y + first_area.height
}

pub(super) fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_millis() as u64)
}

pub(super) fn random() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static STATE: AtomicU64 = AtomicU64::new(0);
    let mut mixed_seed = STATE.fetch_add(0x9e37_79b9_7f4a_7c15, Ordering::Relaxed) ^ now().wrapping_mul(0x2545_f491_4f6c_dd1d);
    mixed_seed ^= mixed_seed << 13;
    mixed_seed ^= mixed_seed >> 7;
    mixed_seed ^= mixed_seed << 17;
    mixed_seed
}

pub(super) fn new_id() -> String {
    const ALPHABET: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_-";
    let (mut first_seed, mut second_seed) = (random(), random());
    (0..21)
        .map(|character_index| {
            let source = if character_index < 10 { &mut first_seed } else { &mut second_seed };
            let character = ALPHABET[(*source & 63) as usize] as char;
            *source >>= 6;
            character
        })
        .collect()
}

fn text_svg(element: &Value, stroke: &str, svg: &mut String) {
    let (origin_x, origin_y, width) = (num(element, "x"), num(element, "y"), num(element, "width"));
    let font_size = element.get("fontSize").and_then(Value::as_f64).unwrap_or(20.);
    let line_height = element.get("lineHeight").and_then(Value::as_f64).unwrap_or(1.25) * font_size;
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

fn draw_linear_element(
    element: &Value, kind: &str, (origin_x, origin_y): (f64, f64), has_roundness: bool,
    ink: &StrokeStyle, line: &str, svg: &mut String,
) {
    let line_points: Vec<(f64, f64)> = points(element).iter().map(|(local_x, local_y)| (origin_x + local_x, origin_y + local_y)).collect();
    let is_closed = kind == "line" && line_points.len() > 2 && line_points.first() == line_points.last();
    let shaft = StrokeStyle { fill: if is_closed { ink.fill } else { "none" }, ..*ink };
    rough::draw(element, &rough::polyline(&line_points, has_roundness), &shaft, svg);
    if kind == "arrow" && line_points.len() >= 2 {
        draw_arrowheads(element, &line_points, ink, line, svg);
    }
}

fn draw_arrowheads(element: &Value, line_points: &[(f64, f64)], ink: &StrokeStyle, line: &str, svg: &mut String) {
    let count = line_points.len();
    if let Some(style) = element.get("endArrowhead").and_then(Value::as_str) {
        draw_arrowhead(element, line_points[count - 1], line_points[count - 2], style, ink, line, svg);
    }
    if let Some(style) = element.get("startArrowhead").and_then(Value::as_str) {
        draw_arrowhead(element, line_points[0], line_points[1], style, ink, line, svg);
    }
}

fn draw_arrowhead(element: &Value, tip: (f64, f64), previous_point: (f64, f64), style: &str, ink: &StrokeStyle, line: &str, svg: &mut String) {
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

#[cfg(test)]
mod tests {
    use super::{Area, Scene, bounds, paint, parse};
    use serde_json::json;

    const SAMPLE: &str = include_str!("../../../tests/fixtures/sample.excalidraw");

    #[test]
    fn scene_parser_validates_document_shape_and_preserves_deleted_elements() {
        assert!(parse("").unwrap().elements.is_empty());
        assert_eq!(parse("[]").unwrap_err(), "Expected a JSON object");
        assert_eq!(parse(r#"{"type":"tldraw"}"#).unwrap_err(), "Unsupported scene type \"tldraw\"");
        assert_eq!(parse(r#"{"elements":{}}"#).unwrap_err(), "Expected elements to be an array");
        assert_eq!(parse(r#"{"files":[]}"#).unwrap_err(), "Expected files to be an object");
        assert!(parse("{").is_err());
        let scene = parse(SAMPLE).unwrap();
        assert_eq!(scene.elements.len(), 7);
        assert_eq!(scene.live().count(), 6, "the deleted element stays in the file but is not drawn");
    }

    #[test]
    fn editable_chat_attachment_includes_only_live_shapes_and_their_assets() {
        let mut scene = parse(SAMPLE).unwrap();
        scene.add_files(json!({"unused": {"id":"unused"}}).as_object().unwrap());
        let attachment = parse(&scene.visible_drawing_json()).unwrap();
        assert_eq!(attachment.elements.len(), scene.live().count());
        assert!(attachment.elements.iter().all(|element| element["id"] != "old"));
        assert_eq!(attachment.file("img1"), scene.file("img1"));
        assert!(attachment.file("unused").is_none());
    }

    #[test]
    fn scene_parser_ignores_non_objects_and_paint_preserves_invalid_hex() {
        let mut scene = parse(r#"{"elements":[1,"x",null,{"id":"a","type":"rectangle"}]}"#).unwrap();
        assert_eq!(scene.elements.len(), 1);
        scene.translate(&[0], &[(0., 0.)], 1., 1.);
        assert_eq!(paint("#abcdeé", true), "#abcdeé");
        assert_eq!(paint("#abcde€", false), "#abcde€");
    }

    #[test]
    fn scene_serialization_preserves_unknown_fields_and_element_versions() {
        let mut scene = parse(SAMPLE).unwrap();
        let moved = scene.hit(15., 15., 0.).unwrap();
        scene.translate(&[moved], &[(10., 10.)], 5., 0.);
        let written: serde_json::Value = serde_json::from_str(&scene.to_json()).unwrap();
        assert_eq!(written["appState"]["viewBackgroundColor"], "#ffffff");
        assert_eq!(written["files"]["img1"]["mimeType"], "image/png");
        assert_eq!(written["elements"][0]["customData"]["keep"], true);
        assert_eq!(written["elements"][0]["x"], 15.);
        assert_eq!(written["elements"][0]["version"], 4);
        assert_eq!(written["elements"].as_array().unwrap().len(), 7);
    }

    #[test]
    fn bounds_and_hits_follow_points_and_negative_sizes() {
        let arrow = json!({"type": "arrow", "x": 100, "y": 100, "points": [[0, 0], [-50, 20]]});
        assert_eq!(bounds(&arrow), Area { x: 50., y: 100., width: 50., height: 20. });
        let backwards = json!({"type": "rectangle", "x": 10, "y": 10, "width": -10, "height": 5});
        assert_eq!(bounds(&backwards), Area { x: 0., y: 10., width: 10., height: 5. });
        let scene = parse(SAMPLE).unwrap();
        assert_eq!(scene.hit(-500., -500., 4.), None);
    }

    #[test]
    fn groups_and_bound_text_move_together() {
        let scene = parse(SAMPLE).unwrap();
        let rectangle = scene.elements.iter().position(|element| element["id"] == "rect").unwrap();
        let mut family = scene.indexes_moving_with(rectangle);
        family.sort();
        let label = scene.elements.iter().position(|element| element["id"] == "label").unwrap();
        assert_eq!(family, vec![rectangle, label]);
    }

    #[test]
    fn drawing_adds_an_element_excalidraw_can_read() {
        let mut scene = Scene::empty();
        let index = scene.add("rectangle", 50., 50., "#1e1e1e");
        scene.stretch_to_pointer(index, 10., 20.);
        assert!(scene.finish_drawing(index));
        let element = &scene.elements[index];
        assert_eq!((element["x"].as_f64(), element["width"].as_f64()), (Some(10.), Some(40.)));
        assert_eq!(element["id"].as_str().unwrap().len(), 21);
        let dot = scene.add("ellipse", 0., 0., "#000");
        assert!(!scene.finish_drawing(dot), "a click without a drag draws nothing");
        assert_eq!(scene.elements.len(), 1);
        let pen = scene.add("freedraw", 0., 0., "#000");
        scene.stretch_to_pointer(pen, 5., 5.);
        scene.stretch_to_pointer(pen, 10., 0.);
        assert_eq!(scene.elements[pen]["points"], json!([[0, 0], [5., 5.], [10., 0.]]));
        let text = scene.add_text(0., 0., "a\nbc", "#000");
        assert_eq!(scene.elements[text]["height"], json!(50.));
    }

    #[test]
    fn dark_mode_flips_lightness() {
        assert_eq!(paint("#1e1e1e", false), "#1e1e1e");
        let light = paint("#1e1e1e", true);
        assert!(u8::from_str_radix(&light[1..3], 16).unwrap() > 200, "{light}");
        assert_eq!(paint("transparent", true), "none");
        assert_eq!(paint("red", true), "red");
    }

    #[test]
    fn svg_has_every_kind_and_escapes_text() {
        let scene = parse(SAMPLE).unwrap();
        let area = scene.extent().unwrap();
        let svg = scene.to_svg(area, 400., 300., false, "#ffffff");
        for tag in ["<rect", "<path", "<text", "<image"] {
            assert!(svg.contains(tag), "{tag} missing");
        }
        assert!(svg.contains("a &lt;b&gt; &amp; c"));
        assert!(!svg.contains("gone"), "deleted elements are not drawn");
    }

    #[test]
    fn svg_layers_include_only_elements_selected_by_the_predicate() {
        let scene = parse(SAMPLE).unwrap();
        let view = scene.extent().unwrap();
        let rectangle_index = scene.index_of("rect").unwrap();
        let shape_layer = scene.to_svg_where(view, 400., 300., false, "none", |index| index == rectangle_index);
        let background_layer = scene.to_svg_where(view, 400., 300., false, "#fff", |index| index != rectangle_index);
        assert!(!shape_layer.contains("<image") && shape_layer.contains("<path"));
        assert!(background_layer.contains("<image"));
    }

    #[test]
    fn rasterizes_the_sample_scene() {
        use crate::design::raster::{render, tree};
        let scene = parse(SAMPLE).unwrap();
        let area = scene.extent().unwrap();
        let view = Area { x: area.x - 20., y: area.y - 20., width: area.width + 40., height: area.height + 40. };
        let svg = scene.to_svg(view, view.width, view.height, true, "#08090a");
        let (pixels, _) = render(&tree(&svg).unwrap(), 2., [8, 9, 10, 255]).unwrap();
        let bright_pixels = pixels.rgba.chunks(4).filter(|pixel| pixel[0] > 180 && pixel[1] > 180 && pixel[2] > 180).count();
        assert!(bright_pixels > 300, "dark mode draws the black text and arrow light ({bright_pixels})");
        std::fs::write(std::env::temp_dir().join("codebun-preview-scene.png"), pixels.png().unwrap()).unwrap();
    }
}
