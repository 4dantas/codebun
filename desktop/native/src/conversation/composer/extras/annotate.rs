use crate::conversation::composer::extras::attachments::AttachmentRequest;
use crate::design::WindowScope;
use base64::Engine as _;

use super::*;

pub(crate) enum AttachmentAnnotationEvent {
    Open(String),
    Saved { attachment_id: String, path: String },
}

impl EventEmitter<AttachmentAnnotationEvent> for Composer {}

const ANNOTATABLE_EXTENSIONS: [&str; 3] = ["png", "jpg", "jpeg"];

pub(super) fn can_annotate(name: &str) -> bool {
    let extension = name.rsplit_once('.').map_or("", |(_, extension)| extension);
    ANNOTATABLE_EXTENSIONS.iter().any(|known| extension.eq_ignore_ascii_case(known))
}

fn annotated_name(name: &str, locale: &str) -> String {
    let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
    format!("{stem}-{}.png", pick(locale, "anotado", "annotated"))
}

impl Composer {
    pub(crate) fn attachment(&self, attachment_id: &str) -> Option<&Value> {
        self.attachments.iter().find(|attachment| field(attachment, "id") == attachment_id)
    }

    pub(crate) fn is_attachment_pending(&self, request_id: u64) -> bool {
        self.extras.pending.iter().any(|request| request.id == request_id)
    }

    pub(crate) fn save_image_annotation(
        &mut self, attachment_id: String, png: Vec<u8>, window: &mut Window, cx: &mut Context<Self>,
    ) -> Option<u64> {
        let attachment = self.attachment(&attachment_id)?;
        let name = annotated_name(field(attachment, "name"), &self.view.locale);
        let encoded = base64::engine::general_purpose::STANDARD.encode(png);
        Some(self.request_attachments(
            AttachmentRequest { name: name.clone(), inline: false, command: "attachBytes", input: json!({ "name": name, "base64": encoded }) },
            move |composer, origin, saved, window, cx| composer.replace_annotated_attachment(origin, attachment_id, saved, WindowScope { window, cx }),
            window, cx,
        ))
    }

    fn replace_annotated_attachment(
        &mut self,
        origin: &str,
        attachment_id: String,
        saved: Value,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) {
        if origin != self.view.conversation {
            self.extras.saved_annotations.entry(origin.to_owned()).or_default().push((attachment_id, saved));
            return;
        }
        let path = field(&saved, "path").to_owned();
        let saved_id = field(&saved, "id").to_owned();
        if replace_image(&mut self.attachments, &attachment_id, saved) {
            if self.extras.open_preview.as_ref().is_some_and(|(preview_id, _)| preview_id == &attachment_id) {
                self.extras.open_preview = Some((saved_id, Preview::Image));
            }
            cx.emit(AttachmentAnnotationEvent::Saved { attachment_id, path });
            self.changed_context(window, cx);
        }
    }
}

pub(super) fn replace_image(attachments: &mut [Value], attachment_id: &str, replacement: Value) -> bool {
    let Some(original) = attachments.iter_mut().find(|attachment| field(attachment, "id") == attachment_id) else { return false };
    *original = replacement;
    true
}

#[cfg(test)]
mod tests {
    use super::{annotated_name, can_annotate, replace_image};
    use serde_json::json;

    #[test]
    fn only_formats_the_encoder_can_read_are_offered() {
        assert!(can_annotate("a.PNG") && can_annotate("b.jpeg") && can_annotate("c.jpg"));
        assert!(!can_annotate("d.gif") && !can_annotate("e") && !can_annotate("f.svg"));
    }

    #[test]
    fn a_saved_annotation_replaces_only_its_original_attachment() {
        let document = json!({"id": "document"});
        let original = json!({"id": "photo"});
        let annotated = json!({"id": "annotated"});
        let mut draft = [document.clone(), original];
        assert!(replace_image(&mut draft, "photo", annotated.clone()));
        assert!(!replace_image(&mut draft, "photo", json!({"id": "stale"})));
        assert_eq!(draft, [document, annotated]);
    }

    #[test]
    fn the_annotated_copy_is_a_png_beside_the_original_name() {
        assert_eq!(annotated_name("tela.jpg", "pt"), "tela-anotado.png");
        assert_eq!(annotated_name("shot", "en"), "shot-annotated.png");
    }
}
