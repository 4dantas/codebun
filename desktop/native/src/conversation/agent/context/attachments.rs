use super::*;

pub fn text_attachment(name: &str, text: &str) -> Value {
    json!({ "id": uid(), "kind": "text", "name": name, "text": text })
}

pub fn is_long(text: &str) -> bool {
    text.chars().count() > 1200 || text.split('\n').count() > 12
}

pub fn is_image(name: &str) -> bool {
    crate::conversation::media::picture_format(name).is_some()
}

pub(super) fn is_whiteboard_image(attachment: &Value) -> bool {
    field(attachment, "kind") == "file" && field(attachment, "source") == "whiteboard"
}

pub(super) fn is_legacy_whiteboard_export(attachment: &Value, image: &Value) -> bool {
    if field(attachment, "kind") != "file" || attachment.get("source").is_some() {
        return false;
    }
    let path = Path::new(field(attachment, "path"));
    let Some(directory) = path.parent() else { return false };
    if !directory.ends_with("clipboard") || Some(directory) != Path::new(field(image, "path")).parent() {
        return false;
    }
    if !matches!(path.extension().and_then(|extension| extension.to_str()), Some("png" | "excalidraw")) {
        return false;
    }
    has_whiteboard_timestamp(path)
}

fn has_whiteboard_timestamp(path: &Path) -> bool {
    let Some(stem) = path.file_stem().and_then(|stem| stem.to_str()) else { return false };
    let Some((prefix, timestamp)) = stem.split_once('-') else { return false };
    matches!(prefix, "quadro" | "whiteboard" | "pizarra" | "tableau blanc" | "Whiteboard")
        && chrono::NaiveDateTime::parse_from_str(timestamp, "%Y-%m-%dT%H-%M-%S-%3f").is_ok()
}

pub fn is_same_attachment(held: &Value, incoming: &Value) -> bool {
    let attachment_id = field(incoming, "id");
    let path = field(incoming, "path");
    (!attachment_id.is_empty() && field(held, "id") == attachment_id)
        || (!path.is_empty() && field(held, "path") == path)
        || (is_whiteboard_image(held) && is_whiteboard_image(incoming))
}

pub(super) fn replace_whiteboard_image(current: &mut Vec<Value>, image: Value) {
    let replaces = |held: &Value| is_same_attachment(held, &image) || is_legacy_whiteboard_export(held, &image);
    let position = current.iter().position(replaces).unwrap_or(current.len());
    current.retain(|held| !replaces(held));
    current.insert(position, image);
}

pub fn merge_attachments(current: &mut Vec<Value>, incoming: impl IntoIterator<Item = Value>) {
    for attachment in incoming {
        if is_whiteboard_image(&attachment) {
            replace_whiteboard_image(current, attachment);
        } else if !current.iter().any(|held| is_same_attachment(held, &attachment)) {
            current.push(attachment);
        }
    }
}
