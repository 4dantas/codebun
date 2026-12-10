use gpui_kit::component::highlighter::HighlightTheme;

use super::Theme;

pub(crate) fn highlight_theme(theme: &Theme) -> HighlightTheme {
    let mut syntax = serde_json::Map::new();
    for (token, names, fallback) in [
        ("keyword", &["keyword"][..], theme.reasoning),
        ("string", &["string"], theme.success),
        (
            "string2",
            &[
                "string.escape",
                "string.regex",
                "string.special",
                "string.special.symbol",
            ],
            theme.success,
        ),
        ("number", &["number", "boolean", "constant"], theme.accent),
        ("type", &["type", "constructor", "enum", "variant", "tag"], theme.warning),
        ("link", &["link_text", "link_uri"], theme.info),
        ("operator", &["operator"], theme.muted),
        (
            "punctuation",
            &[
                "punctuation",
                "punctuation.bracket",
                "punctuation.delimiter",
                "punctuation.list_marker",
                "punctuation.special",
            ],
            theme.muted,
        ),
        ("variable", &["variable"], theme.fg),
        ("variable2", &["variable.special"], theme.fg),
        ("definition", &["function"], theme.info),
        ("property", &["property", "label", "attribute"], theme.teal),
    ] {
        let style = serde_json::json!({ "color": theme.syntax_color(token, fallback) });
        for &name in names {
            syntax.insert(name.to_owned(), style.clone());
        }
    }
    let comment = serde_json::json!({
        "color": theme.syntax_color("comment", theme.subtle),
        "font_style": "italic",
    });
    syntax.insert("comment.doc".to_owned(), comment.clone());
    syntax.insert("comment".to_owned(), comment);
    serde_json::from_value(serde_json::json!({
        "name": "codebun",
        "appearance": theme.mode,
        "style": {
            "syntax": syntax,
            "deleted": theme.syntax_color("deleted", theme.error),
            "error": theme.syntax_color("invalid", theme.error),
        },
    }))
    .expect("the highlight theme is built above")
}
