pub(super) fn has_external_preview(name: &str) -> bool {
    let lower = name.to_lowercase();
    [".html", ".htm", ".xhtml", ".mmd", ".mermaid", ".excalidraw", ".csv", ".tsv", ".xlsx", ".xlsm", ".xlsb", ".xls", ".ods"].iter().any(|suffix| lower.ends_with(suffix))
}

pub(super) fn is_markdown(name: &str) -> bool {
    let lower = name.to_lowercase();
    [".md", ".mdx", ".markdown"].iter().any(|suffix| lower.ends_with(suffix))
}

pub(super) fn is_pdf(name: &str) -> bool {
    name.to_lowercase().ends_with(".pdf")
}
