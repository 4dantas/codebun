use crate::conversation::chat::markdown::document::editing::DocumentTable;
use std::sync::Arc;
use std::time::Duration;

use gpui_kit::base::text::{
    MarkdownNode, MarkdownParseContext, MarkdownPlugin, TextView, TextViewStyle, markdown_ast::Node,
};
use gpui_kit::component::button::{Button, ButtonCustomVariant, ButtonVariants as _};
use gpui_kit::component::notification::Notification;
use gpui_kit::component::scroll::{ScrollableMask, Scrollbar};
use gpui_kit::component::{Icon, WindowExt as _};
use serde_json::{Value, json};
use gpui_kit::*;

use crate::design::i18n::pick;
use crate::design::kit;
use crate::conversation::media::Media;
use crate::design::mermaid::Palette;
use crate::host::model::Model;
use crate::design::theme::Theme;

use super::document::editing::Field;
use super::{document::Navigation, style, with_link_handling};

const COPY_CONFIRMATION_DURATION: Duration = Duration::from_millis(1500);
pub(super) const MAX_TABLE_HEIGHT: Pixels = px(320.);

#[derive(Clone)]
pub(super) struct Host {
    pub view: EntityId,
    pub model: Option<WeakEntity<Model>>,
    pub document: Option<Navigation>,
}

struct TableLayout {
    id: SharedString,
    source: SharedString,
    columns: usize,
    max_height: Pixels,
}

impl Host {
    pub(super) fn id(&self, part: &str, node: &MarkdownNode) -> SharedString {
        let start = node.source_range().map_or(0, |range| range.start);
        format!("md-{part}-{}-{start}", self.view).into()
    }

    pub(super) fn locale(&self, cx: &App) -> &'static str {
        let model = self.model.as_ref().and_then(WeakEntity::upgrade);
        match model {
            Some(model) => model.read(cx).store.locale(),
            _ => "en",
        }
    }

    fn body(&self, id: SharedString, source: SharedString, style: TextViewStyle) -> TextView {
        self.linked_view(TextView::markdown(id, source))
            .style(style)
            .markdown_extensions(super::plain_extensions().clone())
    }

    pub(super) fn linked_view(&self, view: TextView) -> TextView {
        with_link_handling(view, self.model.clone(), self.document.clone())
    }

    fn panel_button(
        &self,
        node: &MarkdownNode,
        label: &'static str,
        content: impl Fn() -> Value + 'static,
        cx: &App,
    ) -> Option<Button> {
        let model = self.model.as_ref()?.upgrade()?;
        let store = &model.read(cx).store;
        if store.ui.view != "agent" { return None; }
        let conversation = store.conversation_id()?.to_owned();
        Some(frame_button(self.id("side", node), "PanelRight", label, cx)
            .on_click(move |_, _, cx| {
                let mut payload = content();
                payload["conversationId"] = json!(conversation);
                crate::conversation::agent::signal(&model, "snippet", payload, cx);
            }))
    }

    fn table_body(
        &self,
        TableLayout { id, source, columns, max_height }: TableLayout,
        theme: &Theme,
        window: &Window,
    ) -> impl IntoElement {
        let (style, min_cell_width) = style::table_body(theme, window);
        let min_width = min_cell_width * columns as f32 + px(columns.saturating_sub(1) as f32);
        TableViewport {
            body: self.body(id.clone(), source, style).min_w(min_width),
            id,
            max_height,
        }
    }
}

#[derive(IntoElement)]
struct TableViewport {
    id: SharedString,
    body: TextView,
    max_height: Pixels,
}

impl RenderOnce for TableViewport {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let scroll = window
            .use_keyed_state(self.id.clone(), cx, |_, _| ScrollHandle::default())
            .read(cx)
            .clone();
        let viewport = div()
            .id("table-viewport")
            .flex()
            .flex_col()
            .w_full()
            .max_h(self.max_height)
            .overflow_hidden()
            .track_scroll(&scroll)
            .child(self.body.flex_none());
        div()
            .id(self.id)
            .relative()
            .w_full()
            .min_w_0()
            .child(viewport)
            .child(ScrollableMask::new(Axis::Vertical, &scroll))
            .child(ScrollableMask::new(Axis::Horizontal, &scroll))
            .child(Scrollbar::new(&scroll))
    }
}

struct Code {
    lang: SharedString,
    code: SharedString,
    fenced: SharedString,
}

pub(super) struct CodeFrame(pub Host);

impl MarkdownPlugin for CodeFrame {
    fn name(&self) -> &str {
        "code-frame"
    }

    fn is_block(&self) -> bool {
        true
    }

    fn parse(&self, node: &Node, cx: &MarkdownParseContext<'_>) -> Option<MarkdownNode> {
        let Node::Code(block) = node else {
            return None;
        };
        let lang = block.lang.clone().unwrap_or_default();
        let code_block = Code {
            fenced: fenced(&lang, &block.value).into(),
            lang: lang.into(),
            code: block.value.clone().into(),
        };
        Some(
            MarkdownNode::new(self.name(), code_block)
                .text(block.value.clone())
                .markdown(cx.node_source(node).unwrap_or_default().to_owned()),
        )
    }

    fn render(&self, node: &MarkdownNode, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let Some(code_block) = node.data::<Code>() else {
            return div().into_any_element();
        };
        if is_mermaid(&code_block.lang) {
            return self.diagram(node, code_block, window, cx).into_any_element();
        }
        let locale = self.0.locale(cx);
        let code = code_block.code.clone();
        let syntax = code_block.lang.clone();
        let open = if syntax.eq_ignore_ascii_case("json") {
            pick(locale, "Explorar JSON no painel", "Explore JSON in panel")
        } else {
            pick(locale, "Abrir no editor lateral", "Open in side editor")
        };
        let panel = self.0.panel_button(node, open, move || json!({
            "kind":"code", "source":code.as_ref(), "language":syntax.as_ref()
        }), cx);
        let copy = copy_button(CopyAction { id: self.0.id("copy-code", node), icon: "Copy", label: pick(locale, "Copiar código", "Copy code"),
            text: code_block.code.clone(), locale }, window, cx);
        let theme = Theme::global(cx);
        let label = if code_block.lang.is_empty() {
            pick(self.0.locale(cx), "Texto", "Text").into()
        } else {
            code_block.lang.clone()
        };
        let header = bar(theme, theme.control.md, theme.radius)
            .gap(px(6.))
            .child(div().flex_1().min_w_0().truncate().font_family(theme.mono.clone()).child(label))
            .children(panel)
            .child(copy);
        frame(theme, theme.radius)
            .child(header)
            .child(self.source(node, code_block, theme, window))
            .into_any_element()
    }
}

fn is_mermaid(language: &str) -> bool {
    language.eq_ignore_ascii_case("mermaid") || language.eq_ignore_ascii_case("mmd")
}

impl CodeFrame {
    fn source(&self, node: &MarkdownNode, block: &Code, theme: &Theme, window: &Window) -> TextView {
        self.0.body(
            self.0.id("code", node),
            block.fenced.clone(),
            style::code_body(theme, window.rem_size()),
        ).code_block_actions(|_, _, _| Empty)
    }

    fn diagram(&self, node: &MarkdownNode, block: &Code, window: &mut Window, cx: &mut App) -> Div {
        let locale = self.0.locale(cx);
        let drawing = diagram(&block.code, window, cx);
        let source_mode = window.use_keyed_state(self.0.id("diagram-mode", node), cx, |_, _| false);
        let is_source = *source_mode.read(cx);
        let copy = copy_button(
            CopyAction {
                id: self.0.id("copy-mermaid", node),
                icon: "Copy",
                label: pick(locale, "Copiar código", "Copy source"),
                text: block.code.clone(),
                locale,
            },
            window,
            cx,
        );
        let theme = Theme::global(cx);
        let mut header = bar(theme, theme.control.md, theme.radius)
            .gap(px(6.))
            .child(frame_icon("Network", theme).text_color(theme.subtle))
            .child(div().flex_1().min_w_0().truncate().text_size(theme.text_sm.size).child("Mermaid"));
        let Some(drawing) = drawing else {
            let error = pick(locale, "Não foi possível exibir o diagrama.", "Could not display the diagram.");
            return frame(theme, theme.radius)
                .child(header.child(copy))
                .child(div().px(px(12.)).pt(px(8.)).text_color(theme.warning).text_size(theme.text_sm.size).child(error))
                .child(self.source(node, block, theme, window));
        };
        let toggle = self.source_toggle(node, source_mode, cx);
        let source = block.code.clone();
        let side = self.0.panel_button(node, pick(locale, "Abrir diagrama no painel", "Open diagram in panel"),
            move || json!({"kind":"diagram", "source":source.as_ref()}), cx);
        header = header.child(toggle).child(copy).children(side);
        let media = self.0.model.as_ref().and_then(WeakEntity::upgrade)
            .map(|model| Media::diagram(&model, drawing.image.clone(), None));
        if let Some(viewer) = media.clone() {
            let label = pick(locale, "Ampliar diagrama", "Enlarge diagram");
            header = header.child(frame_button(self.0.id("enlarge", node), "Maximize2", label, cx)
                .on_click(move |_, window, cx| viewer.open_image(window, cx)));
        }
        let frame = frame(theme, theme.radius).child(header);
        if is_source {
            frame.child(self.source(node, block, theme, window))
        } else {
            frame.child(drawing.paper(self.0.id("diagram", node), media))
        }
    }

    fn source_toggle(&self, node: &MarkdownNode, source_mode: Entity<bool>, cx: &App) -> Button {
        let locale = self.0.locale(cx);
        let (icon, label) = if *source_mode.read(cx) {
            ("Network", pick(locale, "Ver diagrama", "Show diagram"))
        } else {
            ("Code2", pick(locale, "Ver código", "Show source"))
        };
        frame_button(self.0.id("toggle-mermaid", node), icon, label, cx)
            .on_click(move |_, _, cx| source_mode.update(cx, |is_source, cx| {
                *is_source = !*is_source;
                cx.notify();
            }))
    }
}

#[derive(Clone)]
struct Drawing {
    image: Arc<RenderImage>,
    width: Pixels,
}

impl Drawing {
    fn paper(self, id: SharedString, media: Option<Media>) -> AnyElement {
        let paper = div().id(id).flex().justify_center().overflow_hidden()
            .child(img(self.image).w(self.width).max_w_full().object_fit(ObjectFit::ScaleDown));
        let Some(media) = media else { return paper.into_any_element() };
        let viewer = media.clone();
        media.with_menu(paper.cursor_pointer().on_click(move |_, window, cx| viewer.open_image(window, cx)))
    }
}

#[derive(Default)]
struct Diagrams {
    cached: std::collections::HashMap<(SharedString, Palette, u32), Option<Drawing>>,
}

impl Global for Diagrams {}

fn diagram(code: &SharedString, window: &Window, cx: &mut App) -> Option<Drawing> {
    use crate::design::mermaid::{MIN_DIAGRAM_RESOLUTION, picture, to_svg};
    const MAX_CACHED_DIAGRAMS: usize = 16;
    let palette = Palette::of(Theme::global(cx));
    let scale = window.scale_factor().max(MIN_DIAGRAM_RESOLUTION);
    let key = (code.clone(), palette.clone(), scale.to_bits());
    if let Some(drawing) = cx.try_global::<Diagrams>().and_then(|all| all.cached.get(&key)) {
        return drawing.clone();
    }
    let drawing = to_svg(code, &palette)
        .and_then(|drawn| picture(&drawn, scale))
        .ok()
        .map(|(pixels, (width, _))| Drawing { image: pixels.image(), width: px(width) });
    if !cx.has_global::<Diagrams>() {
        cx.set_global(Diagrams::default());
    }
    let cache = &mut cx.global_mut::<Diagrams>().cached;
    if cache.len() >= MAX_CACHED_DIAGRAMS {
        cache.clear();
    }
    cache.insert(key, drawing.clone());
    drawing
}

#[cfg(test)]
mod tests {
    use super::is_mermaid;

    #[test]
    fn mermaid_fences_are_case_insensitive_and_leave_other_code_alone() {
        for language in ["mermaid", "Mermaid", "MMD"] {
            assert!(is_mermaid(language));
        }
        for language in ["", "md", "markdown", "rust", "mermaid-example"] {
            assert!(!is_mermaid(language));
        }
    }
}

struct Table {
    fields: Vec<Vec<Field>>,
    rows: Arc<Vec<Vec<String>>>,
    source: SharedString,
    markdown: SharedString,
    csv: SharedString,
}

fn table_size(rows: usize, columns: usize, locale: &str) -> String {
    let counted = |count: usize, one: &'static str, many: &'static str| {
        if count == 1 { one.to_owned() } else { many.replace("{count}", &count.to_string()) }
    };
    let rows = counted(rows, pick(locale, "1 linha", "1 row"), pick(locale, "{count} linhas", "{count} rows"));
    let columns = counted(columns, pick(locale, "1 coluna", "1 column"), pick(locale, "{count} colunas", "{count} columns"));
    format!("{rows} × {columns}")
}

pub(super) struct TableFrame(pub Host);

impl MarkdownPlugin for TableFrame {
    fn name(&self) -> &str {
        "table-frame"
    }

    fn is_block(&self) -> bool {
        true
    }

    fn parse(&self, node: &Node, cx: &MarkdownParseContext<'_>) -> Option<MarkdownNode> {
        let Node::Table(table) = node else {
            return None;
        };
        let columns = table.align.len();
        let rows: Vec<Vec<String>> = table
            .children
            .iter()
            .filter_map(Node::children)
            .map(|cells| {
                let mut row: Vec<String> = cells
                    .iter()
                    .map(|cell| {
                        let text = cell.to_string();
                        text.split_whitespace().collect::<Vec<_>>().join(" ")
                    })
                    .collect();
                row.resize(columns, String::new());
                row
            })
            .collect();
        let source = cx.node_source(node)?;
        let unquoted_lines: Vec<&str> = source
            .lines()
            .map(|line| line.trim_start_matches([' ', '\t', '>']))
            .collect();
        let text: Vec<String> = rows.iter().map(|row| row.join(" ")).collect();
        let fields = self.0.document.as_ref().map(|_| table.children.iter()
            .filter_map(Node::children)
            .map(|cells| cells.iter().filter_map(|cell| Field::from_node(cell, cx)).collect())
            .collect()).unwrap_or_default();
        let table_content = Table {
            fields,
            source: unquoted_lines.join("\n").into(),
            markdown: to_markdown(&rows).into(),
            csv: to_csv(&rows).into(),
            rows: Arc::new(rows),
        };
        Some(
            MarkdownNode::new(self.name(), table_content)
                .text(text.join("\n"))
                .markdown(source.to_owned()),
        )
    }

    fn render(&self, node: &MarkdownNode, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let Some(table_content) = node.data::<Table>() else {
            return div().into_any_element();
        };
        let locale = self.0.locale(cx);
        let rows = table_content.rows.len().saturating_sub(1);
        let columns = table_content.rows.first().map_or(0, Vec::len);
        let size = table_size(rows, columns, locale);
        let csv = table_content.csv.clone();
        let host = self.0.clone();
        let expanded_id = host.id("expanded-table", node);
        let expanded_source = table_content.source.clone();
        let cells = table_content.rows.clone();
        let explore = host.panel_button(node, pick(locale, "Filtrar, ordenar e gerar gráfico", "Filter, sort and chart"),
            move || json!({"kind":"table", "rows":cells.as_ref()}), cx);
        let copy_markdown = copy_button(
            CopyAction {
                id: self.0.id("copy-md", node),
                icon: "Code2",
                label: pick(locale, "Copiar Markdown", "Copy Markdown"),
                text: table_content.markdown.clone(),
                locale,
            },
            window,
            cx,
        );
        let copy_csv = copy_button(
            CopyAction {
                id: self.0.id("copy-csv", node),
                icon: "Copy",
                label: pick(locale, "Copiar CSV", "Copy CSV"),
                text: table_content.csv.clone(),
                locale,
            },
            window,
            cx,
        );
        let theme = Theme::global(cx);
        let header = bar(theme, theme.control.md, theme.radius)
            .gap(px(6.))
            .child(frame_icon("Table", theme).text_color(theme.subtle))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .font_family(theme.mono.clone())
                    .child(size),
            )
            .children(explore)
            .child(copy_markdown)
            .child(copy_csv)
            .child(
                frame_button(
                    self.0.id("download", node),
                    "Download",
                    pick(locale, "Baixar CSV", "Download CSV"),
                    cx,
                )
                .on_click(move |_, window, cx| save_csv(csv.clone(), locale, window, cx)),
            )
            .child(
                frame_button(self.0.id("expand", node), "Maximize2", pick(locale, "Expandir tabela", "Expand table"), cx)
                    .on_click(move |_, window, cx| {
                        let host = host.clone();
                        let id = expanded_id.clone();
                        let source = expanded_source.clone();
                        window.open_dialog(cx, move |dialog, window, cx| {
                            let theme = Theme::global(cx);
                            let viewport = window.viewport_size();
                            dialog
                                .w((viewport.width - px(80.)).clamp(px(0.), px(960.)))
                                .centered()
                                .title(pick(locale, "Tabela", "Table"))
                                .bg(theme.overlay)
                                .border_color(theme.line)
                                .text_color(theme.fg)
                                .child(frame(theme, theme.radius).child(host.table_body(
                                    TableLayout {
                                        id: id.clone(),
                                        source: source.clone(),
                                        columns,
                                        max_height: viewport.height * 0.68,
                                    },
                                    theme,
                                    window,
                                )))
                        });
                    }),
            );
        let id = self.0.id("table", node);
        let body = if let Some(document) = self.0.document.as_ref().and_then(|navigation| navigation.document.upgrade()) {
            super::document::editing::table_fields(
                DocumentTable { document: &document, id, rows: &table_content.fields },
                window,
                cx,
            )
        } else {
            self.0
                .table_body(
                    TableLayout { id, source: table_content.source.clone(), columns, max_height: MAX_TABLE_HEIGHT },
                    theme,
                    window,
                )
                .into_any_element()
        };
        frame(theme, theme.radius)
            .text_size(theme.text_sm.size)
            .child(header)
            .child(body)
            .into_any_element()
    }
}

fn frame_icon(name: &str, theme: &Theme) -> Icon {
    Icon::default().path(kit::icon_path(name)).size(theme.icon.sm)
}

pub(super) fn frame_button(id: SharedString, icon: &str, label: &'static str, cx: &App) -> Button {
    let theme = Theme::global(cx);
    Button::new(id)
        .custom(
            ButtonCustomVariant::new(cx)
                .color(theme.raised.opacity(0.))
                .foreground(theme.muted)
                .hover_foreground(theme.fg)
                .hover(theme.hover)
                .active(theme.active),
        )
        .size(theme.control.xs)
        .p_0()
        .rounded(theme.radius_md)
        .accessibility_label(label)
        .tooltip(label)
        .child(frame_icon(icon, theme))
}

struct CopyAction<'a> {
    id: SharedString,
    icon: &'a str,
    label: &'static str,
    text: SharedString,
    locale: &'a str,
}

fn copy_button(CopyAction { id, icon, label, text, locale }: CopyAction<'_>, window: &mut Window, cx: &mut App) -> Button {
    let copy_confirmation = window.use_keyed_state(id.clone(), cx, |_, _| false);
    if *copy_confirmation.read(cx) {
        frame_button(id, "Check", pick(locale, "Copiado", "Copied"), cx)
            .text_color(Theme::global(cx).success)
    } else {
        frame_button(id, icon, label, cx).on_click(move |_, _, cx| {
            cx.write_to_clipboard(ClipboardItem::new_string(text.to_string()));
            copy_confirmation.update(cx, |copied, cx| {
                *copied = true;
                cx.notify();
            });
            let copy_confirmation = copy_confirmation.clone();
            cx.spawn(async move |cx| {
                cx.background_executor()
                    .timer(COPY_CONFIRMATION_DURATION)
                    .await;
                let _ = copy_confirmation.update(cx, |copied, cx| {
                    *copied = false;
                    cx.notify();
                });
            })
            .detach();
        })
    }
}

fn save_csv(csv: SharedString, locale: &'static str, window: &mut Window, cx: &mut App) {
    let home = std::env::home_dir().unwrap_or_else(|| std::path::PathBuf::from("/"));
    let downloads = home.join("Downloads");
    let directory = if downloads.is_dir() {
        &downloads
    } else {
        &home
    };
    let filename = format!("table-{}.csv", chrono::Utc::now().timestamp_millis());
    let path = cx.prompt_for_new_path(directory, Some(&filename));
    let executor = cx.background_executor().clone();
    window
        .spawn(cx, async move |cx| {
            let result = async {
                if let Some(path) = path.await?? {
                    executor
                        .spawn(async move { std::fs::write(path, csv.as_bytes()) })
                        .await?;
                }
                anyhow::Ok(())
            }
            .await;
            if let Err(error) = result {
                let label = pick(locale, "Falha ao salvar o CSV", "Unable to save CSV");
                let _ = cx.update(|window, cx| {
                    window.push_notification(Notification::error(format!("{label}: {error}")), cx);
                });
            }
        })
        .detach();
}

fn frame(theme: &Theme, radius: Pixels) -> Div {
    div()
        .w_full()
        .min_w_0()
        .overflow_hidden()
        .rounded(radius)
        .border_1()
        .border_color(theme.line)
        .bg(theme.surface)
}

fn bar(theme: &Theme, height: Pixels, radius: Pixels) -> Div {
    div()
        .h(height)
        .flex()
        .items_center()
        .px(px(10.))
        .border_b_1()
        .border_color(theme.line_subtle)
        .bg(theme.raised)
        .rounded_t(radius - px(1.))
        .text_color(theme.muted)
        .text_size(theme.text_xs.size)
        .line_height(theme.text_xs.line)
}

pub(super) fn fenced(lang: &str, code: &str) -> String {
    let mut longest = 0;
    let mut run = 0;
    for c in code.chars() {
        run = if c == '`' { run + 1 } else { 0 };
        longest = longest.max(run);
    }
    let fence = "`".repeat((longest + 1).max(3));
    let lang = if lang.contains('`') { "" } else { lang };
    format!("{fence}{lang}\n{code}")
}

pub(super) fn to_csv(rows: &[Vec<String>]) -> String {
    let escape = |cell: &String| {
        if cell.contains(['"', ',', '\n', '\r']) {
            format!("\"{}\"", cell.replace('"', "\"\""))
        } else {
            cell.clone()
        }
    };
    let lines: Vec<String> = rows
        .iter()
        .map(|row| row.iter().map(escape).collect::<Vec<_>>().join(","))
        .collect();
    lines.join("\n")
}

pub(super) fn to_markdown(rows: &[Vec<String>]) -> String {
    let columns = rows.iter().map(Vec::len).max().unwrap_or(0);
    if columns == 0 {
        return String::new();
    }
    let line = |cell: &dyn Fn(usize) -> String| {
        let cells: Vec<String> = (0..columns).map(cell).collect();
        format!("| {} |", cells.join(" | "))
    };
    let mut lines = Vec::with_capacity(rows.len() + 1);
    for (index, row) in rows.iter().enumerate() {
        lines.push(line(&|column| {
            row.get(column)
                .map_or(String::new(), |cell| cell.replace('|', "\\|"))
        }));
        if index == 0 {
            lines.push(line(&|_| "---".to_owned()));
        }
    }
    lines.join("\n")
}

#[cfg(test)]
mod table_size_tests {
    #[test]
    fn a_table_with_one_row_or_column_is_named_in_the_singular() {
        assert_eq!(super::table_size(1, 2, "pt"), "1 linha × 2 colunas");
        assert_eq!(super::table_size(3, 1, "en"), "3 rows × 1 column");
    }
}
