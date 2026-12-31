use crate::shell::preview_controls::ToolbarTool;
use super::*;
use crate::conversation::agent::{context::text_attachment, signal};
use crate::screens::files::model::language;
use crate::screens::previews::{chat_data, mermaid::MermaidPreview};
use gpui_kit::component::input::{Editor, EditorState};

pub(super) struct Snippet {
    pub(super) icon: &'static str,
    pub(super) body: AnyView,
    labels: (&'static str, &'static str),
}

impl Snippet {
    pub(super) fn title(&self, locale: &str) -> &'static str {
        pick(locale, self.labels.0, self.labels.1)
    }

    pub(super) fn open(payload: &Value, model: &Entity<Model>, window: &mut Window, cx: &mut App) -> Option<Self> {
        let locale = model.read(cx).store.locale().to_owned();
        let source = field(payload, "source");
        let (icon, labels, body) = match field(payload, "kind") {
            "table" => {
                let rows = serde_json::from_value::<Vec<Vec<String>>>(payload["rows"].clone()).ok()?;
                if rows.first().is_none_or(Vec::is_empty) { return None; }
                ("Table", ("Tabela", "Table"), chat_data::open_table(rows, &locale, window, cx))
            }
            "diagram" => {
                let diagram = cx.new(|cx| MermaidPreview::from_chat(source, model.clone(), cx));
                ("Network", ("Diagrama", "Diagram"), diagram.into())
            }
            "code" | "diagnostic" => {
                let syntax = field(payload, "language");
                if syntax.eq_ignore_ascii_case("json")
                    && let Some(body) = chat_data::open_json(source, &locale, window, cx)
                {
                    return Some(Self { icon: "FileBraces", labels: ("JSON", "JSON"), body });
                }
                let preview = cx.new(|cx| CodePreview::new(payload, model, window, cx));
                let labels = if field(payload, "kind") == "diagnostic" { ("Diagnóstico", "Diagnostic") } else { ("Código", "Code") };
                ("Code2", labels, preview.into())
            }
            _ => return None,
        };
        Some(Self { icon, labels, body })
    }
}

struct CodePreview {
    model: Entity<Model>,
    editor: Entity<EditorState>,
    syntax: String,
    is_wrapped: bool,
    location: Option<Value>,
    conversation: String,
}

fn editor_language(syntax: &str) -> Option<&'static str> {
    match syntax.to_ascii_lowercase().as_str() {
        "typescript" => Some("typescript"),
        "javascript" => Some("javascript"),
        "rust" => Some("rust"),
        "python" => Some("python"),
        "shell" => Some("bash"),
        "diff" | "patch" => Some("diff"),
        extension => language(&format!("reply.{extension}")),
    }
}

impl CodePreview {
    fn new(payload: &Value, model: &Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let syntax = field(payload, "language").to_owned();
        let editor = cx.new(|cx| {
            let mut editor = EditorState::new(window, cx)
                .line_number(true)
                .soft_wrap(true)
                .default_value(field(payload, "source").to_owned());
            if let Some(grammar) = editor_language(&syntax) {
                editor = editor.language(grammar);
            }
            editor.set_readonly(true, cx);
            editor
        });
        Self {
            model: model.clone(),
            editor,
            syntax,
            is_wrapped: true,
            location: payload.get("location").filter(|location| location["path"].is_string()).cloned(),
            conversation: field(payload, "conversationId").to_owned(),
        }
    }

    fn toolbar(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.model.read(cx).store.locale();
        let wrap = pick(locale, "Quebra de linha", "Wrap lines");
        let copy = pick(locale, "Copiar conteúdo", "Copy contents");
        let attach = pick(locale, "Anexar ao rascunho", "Attach to draft");
        let open = pick(locale, "Abrir arquivo", "Open file");
        previews::bar(theme)
            .child(div().flex_1().min_w_0().truncate().child(self.syntax.clone()))
            .when_some(self.location.clone(), |bar, location| bar.child(
                kit::icon_button("snippet-file", "ExternalLink", open, theme)
                    .on_click(cx.listener(move |this, _, _, cx| signal(&this.model, "file", location.clone(), cx)))))
            .child(previews::tool(ToolbarTool { id: "snippet-wrap", name: "WrapText", label: wrap, is_active: self.is_wrapped, is_enabled: true }, theme)
                .on_click(cx.listener(|this, _, window, cx| {
                    this.is_wrapped = !this.is_wrapped;
                    this.editor.update(cx, |editor, cx| editor.set_soft_wrap(this.is_wrapped, window, cx));
                    cx.notify();
                })))
            .child(kit::icon_button("snippet-copy", "Copy", copy, theme).on_click(cx.listener(|this, _, _, cx| {
                cx.write_to_clipboard(ClipboardItem::new_string(this.editor.read(cx).value().to_string()));
            })))
            .child(kit::icon_button("snippet-attach", "Paperclip", attach, theme).on_click(cx.listener(|this, _, _, cx| {
                let label = pick(this.model.read(cx).store.locale(), "Trecho da resposta", "Reply excerpt");
                let attachment = text_attachment(label, &this.editor.read(cx).value());
                signal(&this.model, "draft", json!({
                    "conversationId": this.conversation, "kind":"quote", "draft":{"attachments":[attachment]}
                }), cx);
            })))
    }
}

impl Render for CodePreview {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let label = pick(self.model.read(cx).store.locale(), "Trecho da resposta", "Reply excerpt");
        div().flex().flex_col().size_full()
            .child(self.toolbar(&theme, cx))
            .child(div().flex_1().min_h_0().child(
                Editor::new(&self.editor).appearance(false).bordered(false).h_full()
                    .font_family(theme.mono).text_size(theme.text_code.size)
                    .line_height(theme.text_code.line).aria_label(label)))
    }
}

#[cfg(test)]
mod tests {
    use super::editor_language;

    #[test]
    fn syntax_uses_editor_languages_and_unknown_code_stays_plain() {
        assert_eq!(editor_language("TypeScript"), Some("typescript"));
        assert_eq!(editor_language("rs"), Some("rust"));
        assert_eq!(editor_language("unknown"), None);
    }
}
