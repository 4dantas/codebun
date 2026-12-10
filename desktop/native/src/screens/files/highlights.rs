use gpui_kit::component::highlighter::LanguageRegistry;

pub(super) fn register_tsx_highlights() {
    let registry = LanguageRegistry::singleton();
    let (Some(mut tsx), Some(typescript)) =
        (registry.language("tsx"), registry.language("typescript"))
    else {
        return;
    };
    tsx.highlights = format!(
        "{}\n{}",
        typescript.highlights,
        r#"
        (jsx_opening_element name: (identifier) @tag)
        (jsx_self_closing_element name: (identifier) @tag)
        (jsx_closing_element name: (identifier) @tag)
        (jsx_attribute (property_identifier) @attribute)
        "#,
    )
    .into();
    registry.register("tsx", &tsx);
}

#[cfg(test)]
mod tests {
    use gpui_kit::component::highlighter::SyntaxHighlighter;
    use gpui_kit::component::input::Rope;

    #[test]
    fn tsx_highlights_functions_variables_types_and_markup() {
        super::register_tsx_highlights();
        let source =
            "class Basket {} function render() { const total = 1; return <span title={total} />; }";
        let mut highlighter = SyntaxHighlighter::new("tsx");
        highlighter.update(None, &Rope::from(source), None);
        let theme = crate::design::theme::highlight_theme(&crate::design::theme::Theme::default());
        let styles = highlighter.styles(&(0..source.len()), &theme);
        for (identifier, token) in [
            ("Basket", "type"),
            ("render", "function"),
            ("total", "variable"),
            ("span", "tag"),
            ("title", "attribute"),
        ] {
            let start = source.find(identifier).unwrap();
            let end = start + identifier.len();
            let style = styles
                .iter()
                .find(|(range, _)| range.start <= start && range.end >= end);
            assert_eq!(
                style.and_then(|(_, style)| style.color),
                theme.style(token).unwrap().color,
                "{identifier}"
            );
        }
    }
}
