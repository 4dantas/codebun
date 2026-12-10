use gpui_kit::*;
use serde_json::Value;

use super::context::{field, text_attachment, unique_label};

pub(crate) fn mention_draft(excerpts: &[Value], attachments: &[Value]) -> (Vec<Value>, Vec<String>) {
    let mut added: Vec<Value> = Vec::new();
    let mut names = Vec::new();
    for excerpt in excerpts {
        let text = field(excerpt, "text");
        let existing_attachment = attachments.iter().chain(&added)
            .find(|attachment| field(attachment, "kind") == "text" && field(attachment, "text") == text);
        if let Some(attachment) = existing_attachment {
            names.push(field(attachment, "name").to_owned());
            continue;
        }
        let used_attachments: Vec<Value> = attachments.iter().chain(&added).cloned().collect();
        let name = unique_label(field(excerpt, "label"), &used_attachments);
        added.push(text_attachment(&name, text));
        names.push(name);
    }
    (added, names)
}

pub(crate) fn mention_text(before: &str, names: &[String]) -> String {
    let mentions: Vec<String> = names.iter().map(|name| format!("@{name}")).collect();
    format!("{before}{} ", mentions.join(" "))
}

#[derive(Default)]
pub(crate) struct CopiedExcerpt(Option<(String, Value)>);

impl Global for CopiedExcerpt {}

pub(crate) fn read_copied_excerpt(cx: &App, text: &str) -> Option<Value> {
    let (copied_text, excerpt_json) = cx.try_global::<CopiedExcerpt>()?.0.as_ref()?;
    (copied_text == text).then(|| excerpt_json.clone())
}

pub(crate) fn remember_copied_excerpt(text: String, excerpt: Value, cx: &mut App) {
    cx.set_global(CopiedExcerpt(Some((text, excerpt))));
}
