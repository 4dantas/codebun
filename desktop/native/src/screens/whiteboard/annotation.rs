use crate::screens::whiteboard::scene::SvgOptions;
use std::io::Cursor;

use base64::Engine as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::board::Board;
use super::scene::{Area, Scene};
use crate::design::raster::{render, tree};

const BASE_FILE_ID: &str = "annotation-base";

pub struct AnnotationBase {
    pub png: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

pub fn decode_base(encoded: &[u8]) -> Result<AnnotationBase, String> {
    let picture = image::load_from_memory(encoded).map_err(|error| error.to_string())?;
    let mut png = Vec::new();
    picture
        .write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)
        .map_err(|error| error.to_string())?;
    Ok(AnnotationBase { png, width: picture.width(), height: picture.height() })
}

pub fn scene_over_image(base: &AnnotationBase) -> Scene {
    let mut scene = Scene::empty();
    let data_url = format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&base.png));
    let Some(files) = json!({ BASE_FILE_ID: { "id": BASE_FILE_ID, "mimeType": "image/png", "dataURL": data_url } }).as_object().cloned() else {
        return scene;
    };
    scene.add_files(&files);
    let index = scene.add("image", 0., 0., "transparent");
    let element = &mut scene.elements[index];
    element["width"] = json!(base.width);
    element["height"] = json!(base.height);
    element["fileId"] = json!(BASE_FILE_ID);
    element["locked"] = json!(true);
    scene
}

pub fn render_annotated(scene: &Scene, base: &AnnotationBase, dark: bool) -> Result<Vec<u8>, String> {
    let view = Area { x: 0., y: 0., width: f64::from(base.width), height: f64::from(base.height) };
    let svg = scene.to_svg(view, SvgOptions { width: view.width, height: view.height, dark, background: "none" });
    render(&tree(&svg)?, 1., [0, 0, 0, 0])?.0.png()
}

impl Board {
    pub fn choose_stroke_color(&mut self, color: String, cx: &mut Context<Self>) {
        self.set_style("strokeColor", Value::String(color), cx);
    }

    pub fn export_annotation(&mut self, base: &AnnotationBase, dark: bool, cx: &mut Context<Self>) -> Result<Vec<u8>, String> {
        self.commit_text(cx);
        render_annotated(self.scene(), base, dark)
    }

    pub fn start_drawing_with(&mut self, color: String, cx: &mut Context<Self>) {
        self.style_collapsed = true;
        self.tool = super::board::Tool::Pen;
        self.choose_stroke_color(color, cx);
    }
}

#[cfg(test)]
mod tests {
    use super::{decode_base, render_annotated, scene_over_image};
    use serde_json::json;
    use std::io::Cursor;

    fn picture(width: u32, height: u32) -> Vec<u8> {
        let mut png = Vec::new();
        image::DynamicImage::new_rgba8(width, height)
            .write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        png
    }

    #[test]
    fn the_scene_holds_the_locked_picture_at_its_own_size() {
        let base = decode_base(&picture(40, 30)).unwrap();
        let scene = scene_over_image(&base);
        let layers: Vec<_> = scene.live().map(|(_, element)| element.clone()).collect();
        assert_eq!(layers.len(), 1);
        assert_eq!((layers[0]["type"].as_str(), layers[0]["width"].as_u64(), layers[0]["height"].as_u64()), (Some("image"), Some(40), Some(30)));
        assert_eq!(layers[0]["locked"], true);
    }

    #[test]
    fn the_export_keeps_the_picture_size_and_paints_strokes_over_it() {
        let base = decode_base(&picture(40, 30)).unwrap();
        let mut scene = scene_over_image(&base);
        let untouched = image::load_from_memory(&render_annotated(&scene, &base, false).unwrap()).unwrap().to_rgba8();
        assert_eq!(untouched.dimensions(), (40, 30));
        assert!(untouched.pixels().all(|pixel| pixel.0[3] == 0));
        let rectangle = scene.add("rectangle", 5., 5., "#ff0000");
        scene.elements[rectangle]["width"] = json!(20);
        scene.elements[rectangle]["height"] = json!(10);
        scene.elements[rectangle]["roughness"] = json!(0);
        let drawn = image::load_from_memory(&render_annotated(&scene, &base, false).unwrap()).unwrap().to_rgba8();
        assert_eq!(drawn.dimensions(), (40, 30));
        assert!(drawn.pixels().any(|pixel| pixel.0[3] > 0 && pixel.0[0] > 200 && pixel.0[1] < 60));
    }

    #[test]
    fn the_original_colors_are_visible_beneath_the_drawing_in_both_themes() {
        let original = image::Rgba([27, 142, 91, 255]);
        let picture = image::RgbaImage::from_pixel(40, 30, original);
        let mut png = Vec::new();
        picture.write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
        let base = decode_base(&png).unwrap();
        let scene = scene_over_image(&base);
        for dark in [false, true] {
            let exported = image::load_from_memory(&render_annotated(&scene, &base, dark).unwrap()).unwrap().to_rgba8();
            assert_eq!(exported, picture);
        }
    }

    #[test]
    fn a_stroke_outside_the_picture_does_not_grow_the_export() {
        let base = decode_base(&picture(40, 30)).unwrap();
        let mut scene = scene_over_image(&base);
        scene.add("rectangle", 500., 500., "#ff0000");
        let exported = image::load_from_memory(&render_annotated(&scene, &base, false).unwrap()).unwrap();
        assert_eq!((exported.width(), exported.height()), (40, 30));
    }

    #[test]
    fn something_that_is_not_a_picture_is_refused() {
        assert!(decode_base(b"not a picture").is_err());
    }
}
