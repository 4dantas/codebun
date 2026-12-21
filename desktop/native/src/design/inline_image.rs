use base64::Engine as _;
use gpui_kit::{Image, ImageFormat};

pub fn decode_inline_image(url: &str) -> Option<Image> {
    let image_url_contents = url.strip_prefix("data:image/")?;
    let (media_subtype, encoded_image) = image_url_contents.split_once(";base64,")?;
    let format = match media_subtype.to_ascii_lowercase().as_str() {
        "png" => ImageFormat::Png,
        "jpeg" | "jpg" => ImageFormat::Jpeg,
        "gif" => ImageFormat::Gif,
        "webp" => ImageFormat::Webp,
        "bmp" => ImageFormat::Bmp,
        _ => return None,
    };
    let base64_without_whitespace: String = encoded_image.chars().filter(|character| !character.is_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD.decode(base64_without_whitespace).ok()?;
    Some(Image::from_bytes(format, bytes))
}

#[cfg(test)]
mod tests {
    use super::decode_inline_image;

    #[test]
    fn only_inline_pictures_are_loaded() {
        let png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        assert!(decode_inline_image(png).is_some());
        assert!(decode_inline_image("https://example.com/a.png").is_none());
        assert!(decode_inline_image("/etc/passwd").is_none());
        assert!(decode_inline_image("data:image/svg+xml;base64,PHN2Zy8+").is_none(), "SVG can reference files");
        assert!(decode_inline_image("data:image/png;base64,***").is_none());
    }
}
