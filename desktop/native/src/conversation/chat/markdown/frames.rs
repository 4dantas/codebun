use crate::design::kit;
use std::sync::Arc;
use std::time::Duration;

use gpui_kit::base::text::{
    MarkdownNode, MarkdownParseContext, MarkdownPlugin, TextView, TextViewStyle, markdown_ast::Node,
};
use gpui_kit::component::button::{Button, ButtonCustomVariant, ButtonVariants as _};
use gpui_kit::component::notification::Notification;
use gpui_kit::component::{Icon, WindowExt as _, clipboard::Clipboard};
use gpui_kit::*;

use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::design::theme::Theme;

use super::{with_message_link_handling, style};

const COPY_CONFIRMATION_DURATION: Duration = Duration::from_millis(1500);
const MAX_TABLE_HEIGHT: Pixels = px(320.);

#[derive(Clone)]
pub(super) struct Host {
    pub view: EntityId,
    pub model: Option<WeakEntity<Model>>,
}

impl Host {
    pub(super) fn id(&self, part: &str, node: &MarkdownNode) -> SharedString {
        let start = node.source_range().map_or(0, |range| range.start);
        format!("md-{part}-{}-{start}", self.view).into()
    }

    pub(super) fn locale(&self, cx: &App) -> &'static str {
        let model = self.model.as_ref().and_then(WeakEntity::upgrade);
        match model {
            Some(model) if model.read(cx).store.locale() == "pt" => "pt",
            _ => "en",
        }
    }

    fn body(&self, id: SharedString, source: SharedString, style: TextViewStyle) -> TextView {
        with_message_link_handling(TextView::markdown(id, source), self.model.clone())
            .style(style)
            .markdown_extensions(super::plain_extensions().clone())
    }

    fn table_body(
        &self,
        id: SharedString,
        source: SharedString,
        columns: usize,
        max_height: Pixels,
        theme: &Theme,
        window: &Window,
    ) -> impl IntoElement {
        let (style, min_cell_width) = style::table_body(theme, window);
        let min_width = min_cell_width * columns as f32 + px(columns.saturating_sub(1) as f32);
        div()
            .id(id.clone())
            .w_full()
            .min_w_0()
            .max_h(max_height)
            .overflow_scroll()
            .child(self.body(id, source, style).min_w(min_width))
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
        let theme = Theme::global(cx);
        let label = if code_block.lang.is_empty() {
            pick(self.0.locale(cx), "Texto", "Text").into()
        } else {
            code_block.lang.clone()
        };
        let header_label = label.clone();
        let header = header_of(theme, label, self.0.id("copy-code", node), code_block.code.clone());
        let theme = theme.clone();
        let theme = &theme;
        if code_block.lang.as_ref() == "mermaid"
            && let Some((image, width)) = diagram(&code_block.code, window, cx)
        {
            return frame(theme, theme.radius)
                .child(header_of(theme, header_label, self.0.id("copy-code", node), code_block.code.clone()))
                .child(
                    div()
                        .flex()
                        .justify_center()
                        .p(px(12.))
                        .bg(white())
                        .child(img(ImageSource::Render(image)).w(width).max_w_full().object_fit(ObjectFit::ScaleDown)),
                )
                .into_any_element();
        }
        let body = self
            .0
            .body(
                self.0.id("code", node),
                code_block.fenced.clone(),
                style::code_body(theme, window.rem_size()),
            )
            .code_block_actions(|_, _, _| Empty);
        frame(theme, theme.radius)
            .child(header)
            .child(body)
            .into_any_element()
    }
}

fn header_of(theme: &Theme, label: SharedString, id: SharedString, code: SharedString) -> Div {
    bar(theme, px(28.), theme.radius)
        .gap(px(8.))
        .child(div().flex_1().min_w_0().truncate().font_family(theme.mono.clone()).child(label))
        .child(Clipboard::new(id).value(code))
}

#[derive(Default)]
struct Diagrams(std::collections::HashMap<SharedString, Option<(Arc<RenderImage>, Pixels)>>);

impl Global for Diagrams {}

fn diagram(code: &SharedString, window: &Window, cx: &mut App) -> Option<(Arc<RenderImage>, Pixels)> {
    use crate::design::mermaid::{picture, to_svg};
    if let Some(drawn) = cx.try_global::<Diagrams>().and_then(|all| all.0.get(code)) {
        return drawn.clone();
    }
    let scale = window.scale_factor();
    let drawn = to_svg(code)
        .and_then(|svg| picture(&svg, scale))
        .ok()
        .map(|(pixels, (width, _))| (pixels.image(), px(width)));
    if !cx.has_global::<Diagrams>() {
        cx.set_global(Diagrams::default());
    }
    let all = &mut cx.global_mut::<Diagrams>().0;
    if all.len() > 64 {
        all.clear();
    }
    all.insert(code.clone(), drawn.clone());
    drawn
}

struct Table {
    rows: Vec<Vec<String>>,
    source: SharedString,
    markdown: SharedString,
    csv: SharedString,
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
        let table_content = Table {
            source: unquoted_lines.join("\n").into(),
            markdown: to_markdown(&rows).into(),
            csv: to_csv(&rows).into(),
            rows,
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
        let size = if locale == "pt" {
            format!("{rows} linhas × {columns} colunas")
        } else {
            format!("{rows} rows × {columns} columns")
        };
        let csv = table_content.csv.clone();
        let host = self.0.clone();
        let expanded_id = host.id("expanded-table", node);
        let expanded_source = table_content.source.clone();
        let copy_markdown = copy_table_button(
            self.0.id("copy-md", node),
            "Code2",
            pick(locale, "Copiar Markdown", "Copy Markdown"),
            table_content.markdown.clone(),
            locale,
            window,
            cx,
        );
        let copy_csv = copy_table_button(
            self.0.id("copy-csv", node),
            "Copy",
            pick(locale, "Copiar CSV", "Copy CSV"),
            table_content.csv.clone(),
            locale,
            window,
            cx,
        );
        let theme = Theme::global(cx);
        let header = bar(theme, px(32.), theme.radius_xl)
            .gap(px(6.))
            .child(table_icon("Table", theme).text_color(theme.subtle))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .font_family(theme.mono.clone())
                    .child(size),
            )
            .child(copy_markdown)
            .child(copy_csv)
            .child(
                table_button(
                    self.0.id("download", node),
                    "Download",
                    pick(locale, "Baixar CSV", "Download CSV"),
                    cx,
                )
                .on_click(move |_, window, cx| save_csv(csv.clone(), locale, window, cx)),
            )
            .child(
                table_button(
                    self.0.id("expand", node),
                    "Maximize2",
                    pick(locale, "Expandir tabela", "Expand table"),
                    cx,
                )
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
                            .child(
                                frame(theme, theme.radius_xl)
                                    .border_color(theme.line_subtle)
                                    .child(host.table_body(
                                        id.clone(),
                                        source.clone(),
                                        columns,
                                        viewport.height * 0.68,
                                        theme,
                                        window,
                                    )),
                            )
                    });
                }),
            );
        let body = self.0.table_body(
            self.0.id("table", node),
            table_content.source.clone(),
            columns,
            MAX_TABLE_HEIGHT,
            theme,
            window,
        );
        frame(theme, theme.radius_xl)
            .border_color(theme.line_subtle)
            .text_size(theme.text_sm.size)
            .child(header)
            .child(body)
            .into_any_element()
    }
}

fn table_icon(name: &str, theme: &Theme) -> Icon {
    Icon::default().path(kit::icon_path(name)).size(theme.icon.sm)
}

fn table_button(id: SharedString, icon: &str, label: &'static str, cx: &App) -> Button {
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
        .rounded(theme.radius)
        .accessibility_label(label)
        .tooltip(label)
        .child(table_icon(icon, theme))
}

fn copy_table_button(
    id: SharedString,
    icon: &str,
    label: &'static str,
    text: SharedString,
    locale: &str,
    window: &mut Window,
    cx: &mut App,
) -> Button {
    let copy_confirmation = window.use_keyed_state(id.clone(), cx, |_, _| false);
    if *copy_confirmation.read(cx) {
        table_button(id, "Check", pick(locale, "Copiado", "Copied"), cx)
            .text_color(Theme::global(cx).success)
    } else {
        table_button(id, icon, label, cx).on_click(move |_, _, cx| {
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
