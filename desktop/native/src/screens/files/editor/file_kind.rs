use gpui_kit::ImageFormat;

pub(super) fn has_external_preview(name: &str) -> bool {
    let lower = name.to_lowercase();
    [".html", ".htm", ".xhtml", ".mmd", ".mermaid", ".excalidraw", ".csv", ".tsv"].iter().any(|suffix| lower.ends_with(suffix))
}

pub(super) fn is_markdown(name: &str) -> bool {
    let lower = name.to_lowercase();
    [".md", ".mdx", ".markdown"].iter().any(|suffix| lower.ends_with(suffix))
}

pub(super) fn picture_format(name: &str) -> Option<ImageFormat> {
    let lower = name.to_lowercase();
    let extension = lower.rsplit_once('.')?.1;
    Some(match extension {
        "png" => ImageFormat::Png,
        "jpg" | "jpeg" => ImageFormat::Jpeg,
        "gif" => ImageFormat::Gif,
        "webp" => ImageFormat::Webp,
        "bmp" => ImageFormat::Bmp,
        "svg" => ImageFormat::Svg,
        "ico" => ImageFormat::Ico,
        _ => return None,
    })
}

pub(super) fn is_pdf(name: &str) -> bool {
    name.to_lowercase().ends_with(".pdf")
}
