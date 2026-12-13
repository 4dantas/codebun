use std::sync::{Arc, OnceLock};

use gpui_kit::RenderImage;
use resvg::{tiny_skia, usvg};

const RGBA_CHANNEL_COUNT: usize = 4;
const OPAQUE_ALPHA_BYTE: u16 = 255;

pub const MAX_PIXELS: f32 = 16_000_000.;

pub struct Pixels {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

impl Pixels {
    pub fn png(&self) -> Result<Vec<u8>, String> {
        let image = image::RgbaImage::from_raw(self.width, self.height, self.rgba.clone()).ok_or("bad size")?;
        let mut encoded_png = std::io::Cursor::new(Vec::new());
        image.write_to(&mut encoded_png, image::ImageFormat::Png).map_err(|error| error.to_string())?;
        Ok(encoded_png.into_inner())
    }

    pub fn straight_rgba(mut self) -> Vec<u8> {
        for pixel in self.rgba.chunks_exact_mut(RGBA_CHANNEL_COUNT) {
            let alpha = u16::from(pixel[3]);
            if alpha > 0 && alpha < OPAQUE_ALPHA_BYTE {
                for channel in &mut pixel[..3] {
                    *channel = (u16::from(*channel) * OPAQUE_ALPHA_BYTE / alpha).min(OPAQUE_ALPHA_BYTE) as u8;
                }
            }
        }
        self.rgba
    }

    pub fn image(self) -> Arc<RenderImage> {
        let (width, height) = (self.width, self.height);
        let mut bgra = self.straight_rgba();
        for pixel in bgra.chunks_exact_mut(RGBA_CHANNEL_COUNT) {
            pixel.swap(0, 2);
        }
        let image_buffer = image::RgbaImage::from_raw(width, height, bgra).unwrap_or_default();
        Arc::new(RenderImage::new(vec![image::Frame::new(image_buffer)]))
    }
}

fn fonts() -> Arc<usvg::fontdb::Database> {
    static FONTS: OnceLock<Arc<usvg::fontdb::Database>> = OnceLock::new();
    FONTS
        .get_or_init(|| {
            let mut font_database = usvg::fontdb::Database::new();
            font_database.load_system_fonts();
            let assets = std::env::var_os("CODEBUN_UI_ASSETS")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("assets"));
            font_database.load_fonts_dir(assets.join("fonts"));
            let first_available_family = |names: &[&str]| {
                names
                    .iter()
                    .find(|name| font_database.faces().any(|face| face.families.iter().any(|(family, _)| family == *name)))
                    .map(|name| name.to_string())
            };
            let sans = first_available_family(&["DM Sans", "Noto Sans", "DejaVu Sans", "Liberation Sans", "Cantarell"]);
            let mono = first_available_family(&["DM Mono", "Noto Sans Mono", "DejaVu Sans Mono", "Liberation Mono"]);
            if let Some(sans) = sans {
                font_database.set_sans_serif_family(sans);
            }
            if let Some(mono) = mono {
                font_database.set_monospace_family(mono);
            }
            Arc::new(font_database)
        })
        .clone()
}

pub fn tree(svg: &str) -> Result<usvg::Tree, String> {
    let options = usvg::Options {
        fontdb: fonts(),
        image_href_resolver: usvg::ImageHrefResolver {
            resolve_data: usvg::ImageHrefResolver::default_data_resolver(),
            resolve_string: Box::new(|_, _| None),
        },
        ..usvg::Options::default()
    };
    usvg::Tree::from_str(svg, &options).map_err(|error| error.to_string())
}

pub fn render(tree: &usvg::Tree, scale: f32, background: [u8; 4]) -> Result<(Pixels, f32), String> {
    let size = tree.size();
    let scale = scale.min((MAX_PIXELS / (size.width() * size.height()).max(1.)).sqrt());
    let (width, height) = ((size.width() * scale).ceil().max(1.) as u32, (size.height() * scale).ceil().max(1.) as u32);
    let mut pixmap = tiny_skia::Pixmap::new(width, height).ok_or("empty picture")?;
    let [red, green, blue, alpha] = background;
    pixmap.fill(tiny_skia::Color::from_rgba8(red, green, blue, alpha));
    resvg::render(tree, tiny_skia::Transform::from_scale(scale, scale), &mut pixmap.as_mut());
    Ok((Pixels { width, height, rgba: pixmap.take() }, scale))
}

pub fn rgba(color: gpui_kit::Hsla) -> [u8; 4] {
    let color = color.to_rgb();
    [color.r, color.g, color.b, color.a].map(|channel| (channel.clamp(0., 1.) * 255.).round() as u8)
}

pub fn hex(color: gpui_kit::Hsla) -> String {
    let [red, green, blue, _] = rgba(color);
    format!("#{red:02x}{green:02x}{blue:02x}")
}

#[cfg(test)]
mod tests {
    use super::{render, tree};

    #[test]
    fn renders_svg_text_and_refuses_files() {
        let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" width="80" height="20"><text x="2" y="15" font-size="14" font-family="sans-serif">Hi</text></svg>"#;
        let (pixels, scale) = render(&tree(svg).unwrap(), 2., [255, 255, 255, 255]).unwrap();
        assert_eq!((pixels.width, pixels.height, scale), (160, 40, 2.));
        assert!(pixels.rgba.chunks(4).any(|pixel| pixel[0] < 128), "the text is drawn: a system font was found");
        let local = r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="10" height="10"><image width="10" height="10" xlink:href="/etc/hostname"/></svg>"#;
        let (pixels, _) = render(&tree(local).unwrap(), 1., [255, 255, 255, 255]).unwrap();
        assert!(pixels.rgba.iter().all(|&channel| channel == 255), "no local file is read");
    }

    #[test]
    fn huge_pictures_are_scaled_down() {
        let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" width="10000" height="10000"></svg>"#;
        let (pixels, scale) = render(&tree(svg).unwrap(), 1., [0, 0, 0, 255]).unwrap();
        assert!(scale < 0.41 && (pixels.width * pixels.height) as f32 <= super::MAX_PIXELS + 1e5);
    }
}
