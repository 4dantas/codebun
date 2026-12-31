use crate::design::WindowScope;
use std::borrow::Cow;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use arboard::{Clipboard, ImageData};
use base64::Engine as _;
use image::ImageDecoder as _;
use gpui_kit::component::{WindowExt as _, notification::Notification};
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::{i18n::pick, raster};
use crate::host::model::Model;
use crate::shell::toast_error;

static SYSTEM_CLIPBOARD: Mutex<Option<Clipboard>> = Mutex::new(None);

enum Contents {
    Files(Vec<PathBuf>),
    Image(ImageData<'static>),
}

fn publish(contents: Contents) -> anyhow::Result<()> {
    let mut owner = SYSTEM_CLIPBOARD.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if owner.is_none() {
        *owner = Some(Clipboard::new()?);
    }
    let clipboard = owner.as_mut().unwrap();
    match contents {
        Contents::Files(paths) => clipboard.set().file_list(&paths)?,
        Contents::Image(pixels) => clipboard.set_image(pixels)?,
    }
    Ok(())
}

fn rendered_pixels(picture: &RenderImage) -> Option<ImageData<'static>> {
    let dimensions = picture.size(0);
    let mut pixels = picture.as_bytes(0)?.to_vec();
    for channel in pixels.chunks_exact_mut(4) {
        channel.swap(0, 2);
    }
    Some(ImageData {
        width: dimensions.width.0 as usize,
        height: dimensions.height.0 as usize,
        bytes: Cow::Owned(pixels),
    })
}

pub(super) fn copy_rendered(model: &Entity<Model>, picture: Arc<RenderImage>, window: &mut Window, cx: &mut App) {
    let locale = model.read(cx).store.locale().to_owned();
    let unavailable = pick(&locale, "Imagem indisponível.", "Image unavailable.");
    let contents = cx.background_executor().spawn(async move {
        rendered_pixels(&picture).map(Contents::Image).ok_or_else(|| unavailable.to_owned())
    });
    write_contents(contents, pick(&locale, "Imagem copiada", "Image copied"), &locale, WindowScope { window, cx });
}

fn decode_pixels(bytes: &[u8], is_svg: bool) -> anyhow::Result<ImageData<'static>> {
    if is_svg {
        let tree = raster::tree(std::str::from_utf8(bytes)?).map_err(anyhow::Error::msg)?;
        let (pixels, _) = raster::render(&tree, 1., [0; 4]).map_err(anyhow::Error::msg)?;
        return Ok(ImageData {
            width: pixels.width as usize,
            height: pixels.height as usize,
            bytes: Cow::Owned(pixels.straight_rgba()),
        });
    }
    let mut decoder = image::ImageReader::new(std::io::Cursor::new(bytes)).with_guessed_format()?.into_decoder()?;
    let orientation = decoder.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut picture = image::DynamicImage::from_decoder(decoder)?;
    picture.apply_orientation(orientation);
    let pixels = picture.into_rgba8();
    Ok(ImageData {
        width: pixels.width() as usize,
        height: pixels.height() as usize,
        bytes: Cow::Owned(pixels.into_raw()),
    })
}

fn resolved_path(requested: &str, reply: &Value) -> Option<String> {
    let path = reply.get("path")?.as_str()?;
    let requested = Path::new(requested);
    let resolved = Path::new(path);
    if !resolved.is_absolute() || (requested.is_absolute() && requested != resolved) || !reply["directory"].is_boolean() {
        return None;
    }
    Some(path.to_owned())
}

fn resolve(model: &Entity<Model>, path: &str, cx: &App) -> Task<Result<Value, String>> {
    let model = model.read(cx);
    let root = model.store.snapshot.pointer("/conversation/workspace/activeRootId");
    model.call("fileResolve", json!({"path": path, "rootId": root}), cx)
}

pub(super) fn resolve_image(model: &Entity<Model>, path: &str, cx: &mut App) -> Task<Result<String, String>> {
    let request = resolve(model, path, cx);
    let requested = path.to_owned();
    let locale = model.read(cx).store.locale();
    let unavailable = pick(locale, "Imagem indisponível ou sem acesso.", "Image unavailable or access denied.");
    cx.spawn(async move |_| {
        let found = request.await?;
        resolved_path(&requested, &found)
            .filter(|path| found["directory"] == false && super::picture_format(path).is_some())
            .ok_or_else(|| unavailable.to_owned())
    })
}

pub(crate) fn copy_files(model: &Entity<Model>, paths: &[String], window: &mut Window, cx: &mut App) {
    if paths.is_empty() {
        return;
    }
    let requests = paths.iter().map(|path| (path.clone(), resolve(model, path, cx))).collect::<Vec<_>>();
    let locale = &model.read(cx).store.locale().to_owned();
    let unavailable = pick(locale, "Arquivo indisponível ou sem acesso.", "File unavailable or access denied.");
    let copied = if paths.len() == 1 {
        pick(locale, "Arquivo copiado", "File copied")
    } else {
        pick(locale, "Arquivos copiados", "Files copied")
    };
    let contents = cx.spawn(async move |_| {
        let mut files = Vec::with_capacity(requests.len());
        for (path, request) in requests {
            let file = resolved_path(&path, &request.await?).ok_or_else(|| unavailable.to_owned())?;
            files.push(PathBuf::from(file));
        }
        Ok(Contents::Files(files))
    });
    write_contents(contents, copied, locale, WindowScope { window, cx });
}

pub(super) fn copy_image(model: &Entity<Model>, path: &str, window: &mut Window, cx: &mut App) {
    let request = resolve_image(model, path, cx);
    let locale = model.read(cx).store.locale().to_owned();
    let unavailable = pick(&locale, "Não foi possível decodificar a imagem.", "Could not decode the image.");
    let model = model.clone();
    let contents = cx.spawn(async move |cx| {
        let path = request.await?;
        let read = cx.update(|cx| model.read(cx).call("readFileBase64", json!({"path": path}), cx));
        let encoded = read.await?;
        cx.background_executor().spawn(async move {
            let is_svg = matches!(super::picture_format(&path), Some(ImageFormat::Svg));
            let bytes = base64::engine::general_purpose::STANDARD.decode(encoded.as_str().unwrap_or_default()).map_err(|_| unavailable.to_owned())?;
            decode_pixels(&bytes, is_svg).map(Contents::Image).map_err(|_| unavailable.to_owned())
        }).await
    });
    write_contents(contents, pick(&locale, "Imagem copiada", "Image copied"), &locale, WindowScope { window, cx });
}

fn write_contents(
    contents: Task<Result<Contents, String>>,
    copied: &'static str,
    locale: &str,
    WindowScope { window, cx }: WindowScope<'_, App>,
) {
    let failure = pick(locale, "Não foi possível copiar para a área de transferência.", "Could not copy to the clipboard.");
    window.spawn(cx, async move |cx| {
        let outcome = match contents.await {
            Ok(contents) => cx.background_executor().spawn(async move {
                publish(contents).map_err(|error| format!("{failure} {error}"))
            }).await,
            Err(error) => Err(error),
        };
        let _ = cx.update(|window, cx| match outcome {
            Ok(()) => window.push_notification(Notification::success(copied), cx),
            Err(error) => toast_error(error, window, cx),
        });
    }).detach();
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::rust_2024::test;

    #[test]
    fn file_copies_require_an_absolute_path_from_the_host() {
        assert!(resolved_path("photo.png", &Value::Null).is_none());
        assert!(resolved_path("photo.png", &json!({"path":"photo.png","directory":false})).is_none());
        let path = std::env::temp_dir().join("foto 1.png");
        let other = std::env::temp_dir().join("other").join("foto 1.png");
        let reply = json!({"path":path,"directory":false});
        assert_eq!(resolved_path("foto 1.png", &reply).as_deref(), path.to_str());
        assert_eq!(resolved_path(path.to_str().unwrap(), &reply).as_deref(), path.to_str());
        assert!(resolved_path(other.to_str().unwrap(), &reply).is_none());
    }

    #[test]
    fn image_copy_preserves_color_and_alpha_and_rejects_corrupt_input() {
        let sample = raster::Pixels { width: 1, height: 1, rgba: vec![254, 0, 36, 128] };
        let image = decode_pixels(&sample.png().unwrap(), false).unwrap();
        assert_eq!((image.width, image.height), (1, 1));
        assert_eq!(image.bytes.as_ref(), sample.rgba);
        assert!(decode_pixels(b"not an image", false).is_err());
    }

    #[test]
    fn image_copy_rotates_a_portrait_jpeg_using_exif() {
        let mut jpeg = Vec::new();
        let mut encoder = image::codecs::jpeg::JpegEncoder::new(&mut jpeg);
        let orientation = b"II\x2a\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0";
        image::ImageEncoder::set_exif_metadata(&mut encoder, orientation.to_vec()).unwrap();
        encoder.encode(&[0; 6], 2, 1, image::ExtendedColorType::Rgb8).unwrap();
        let image = decode_pixels(&jpeg, false).unwrap();
        assert_eq!((image.width, image.height), (1, 2));
    }

    #[test]
    fn rendered_diagrams_copy_as_rgba() {
        let diagram = raster::Pixels { width: 1, height: 1, rgba: vec![240, 120, 16, 255] }.image();
        assert_eq!(rendered_pixels(&diagram).unwrap().bytes.as_ref(), &[240, 120, 16, 255]);
    }

    #[test]
    fn svg_copy_returns_straight_rgba() {
        let sample = br#"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="red" opacity="0.5"/></svg>"#;
        let image = decode_pixels(sample, true).unwrap();
        assert_eq!(image.bytes.as_ref(), &[255, 0, 0, 128]);
    }
}
