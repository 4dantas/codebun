use super::*;
use serde::Deserialize;
use std::collections::HashSet;

const COLLAPSED_RESOURCE_COUNT: usize = 4;

#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum ResourceKind {
    File,
    Page,
}

#[derive(Clone, Deserialize, PartialEq)]
struct ConversationResource {
    kind: ResourceKind,
    target: String,
    line: Option<u32>,
}

#[derive(Default, Deserialize, PartialEq)]
struct ResourceGroups {
    outputs: Vec<ConversationResource>,
    attachments: Vec<ConversationResource>,
}

#[derive(Default)]
pub(super) struct ResourceLibrary {
    groups: ResourceGroups,
    request: Option<Task<()>>,
    needs_refresh: bool,
    loaded: bool,
    expanded: HashSet<&'static str>,
    error: Option<String>,
}

struct ResourceGroup<'a> {
    group: &'static str,
    label: &'static str,
    files: &'a [ConversationResource],
}

impl ChatSide {
    pub(super) fn refresh_resources(&mut self, cx: &mut Context<Self>) {
        if self.conversation.is_empty() {
            return;
        }
        if self.resources.request.is_some() {
            self.resources.needs_refresh = true;
            return;
        }
        let reply = self.model.read(cx).call("conversationResources", json!({"conversationId": self.conversation}), cx);
        self.resources.request = Some(cx.spawn(async move |this, cx| {
            let groups = reply.await.and_then(|reply| serde_json::from_value(reply).map_err(|error| error.to_string()));
            let _ = this.update(cx, |this, cx| {
                this.resources.request = None;
                match groups {
                    Ok(groups) => {
                        this.resources.groups = groups;
                        this.resources.loaded = true;
                        this.resources.error = None;
                    }
                    Err(error) => this.resources.error = Some(error),
                }
                if std::mem::take(&mut this.resources.needs_refresh) && this.open && this.section == Some(Section::Resources) {
                    this.refresh_resources(cx);
                }
                cx.notify();
            });
        }));
    }

    pub(super) fn resource_home(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let groups = &self.resources.groups;
        let library = div()
            .flex()
            .flex_col()
            .gap(px(16.))
            .children(self.resource_group(
                ResourceGroup {
                    group: "outputs",
                    label: pick(locale, "Saídas do agente", "Agent outputs"),
                    files: &groups.outputs,
                },
                theme,
                cx,
            ))
            .children(self.resource_group(
                ResourceGroup {
                    group: "attachments",
                    label: pick(locale, "Enviados nesta conversa", "Sent in this conversation"),
                    files: &groups.attachments,
                },
                theme,
                cx,
            ));
        let status = match &self.resources.error {
            Some(error) => Some(error.clone()),
            None if !self.resources.loaded && self.resources.request.is_some() => Some(pick(locale, "Carregando…", "Loading…").into()),
            None if groups.outputs.is_empty() && groups.attachments.is_empty() => Some(pick(locale,
                "Os arquivos enviados por você e as saídas do agente aparecem aqui.",
                "Files you send and outputs from your agent appear here.").into()),
            _ => None,
        };
        let status_color = if self.resources.error.is_some() { theme.error } else { theme.muted };
        div().id("conversation-resources").size_full().overflow_y_scroll()
            .child(div().w_full().max_w(px(640.)).mx_auto().flex().flex_col().gap(px(16.)).p(px(16.))
                .child(div().text_size(theme.text_lg.size).line_height(theme.text_lg.line).font_weight(FontWeight::SEMIBOLD).text_color(theme.fg)
                    .child(pick(locale, "Recursos da conversa", "Conversation resources")))
                .when_some(status, |column, message: String| column.child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(status_color).child(message)))
                .when(!groups.outputs.is_empty() || !groups.attachments.is_empty(), |column| column.child(library))
                .child(self.creation_tools(locale, theme, cx))
                .child(self.resource_tools(locale, theme, cx)))
    }

    fn resource_group(
        &self,
        ResourceGroup { group, label, files }: ResourceGroup<'_>,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Option<Div> {
        if files.is_empty() {
            return None;
        }
        let locale = self.model.read(cx).store.locale().to_owned();
        let expanded = self.resources.expanded.contains(group);
        let count = if expanded { files.len() } else { COLLAPSED_RESOURCE_COUNT };
        let heading = section_heading(label, theme)
            .child(div().text_color(theme.subtle).child(files.len().to_string()));
        let rows = files.iter().take(count).enumerate().map(|(index, resource)| {
            self.resource_row((group, index).into(), resource, theme, cx)
        }).collect::<Vec<_>>();
        let toggle = (files.len() > COLLAPSED_RESOURCE_COUNT).then(|| {
            let label = if expanded { pick(&locale, "Mostrar menos", "Show less") } else { pick(&locale, "Mostrar todos", "Show all") };
            resource_button(SharedString::from(format!("{group}-expand")).into(), label, theme)
                .child(kit::icon(if expanded { "ChevronUp" } else { "ChevronDown" }, theme.icon.xs, theme.muted))
                .child(label).on_click(cx.listener(move |this, _, _, cx| {
                    if !this.resources.expanded.remove(group) { this.resources.expanded.insert(group); }
                    cx.notify();
                }))
        });
        Some(div().flex().flex_col().gap(px(4.)).child(heading).children(rows).children(toggle))
    }

    fn resource_row(&self, id: ElementId, resource: &ConversationResource, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let target = resource.target.clone();
        let (name, parent) = match resource.kind {
            ResourceKind::File => target.trim_end_matches(['/', '\\']).rsplit_once(['/', '\\'])
                .map_or((target.as_str(), ""), |(parent, name)| (name, parent)),
            ResourceKind::Page => (target.as_str(), ""),
        };
        let glyph = match resource.kind {
            ResourceKind::Page => kit::icon("Globe", theme.icon.md, theme.teal),
            ResourceKind::File => file_icon(name, theme.icon.md, theme),
        };
        let line = resource.line;
        let kind = resource.kind.clone();
        let row = resource_button(id, target.clone(), theme).min_h(theme.control.lg).child(glyph)
            .child(div().min_w_0().flex_1().flex().flex_col()
                .child(div().truncate().text_color(theme.fg).child(name.to_owned()))
                .when(!parent.is_empty(), |column| column.child(div().truncate().text_color(theme.muted)
                    .text_size(theme.text_xs.size).line_height(theme.text_xs.line).child(parent.to_owned()))))
            .tooltip(crate::design::key_badge::plain_tooltip(SharedString::from(target.clone())))
            .on_click(cx.listener(move |this, _, window, cx| match kind {
                ResourceKind::Page => this.browse(Some(&target), window, cx),
                ResourceKind::File => this.follow(&json!({"path": target, "line": line}), false, window, cx),
            }));
        match resource.kind {
            ResourceKind::File => Media::new(&self.model, &resource.target).with_menu(row),
            ResourceKind::Page => row.into_any_element(),
        }
    }

    fn creation_tools(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let has_board = self.model.read(cx).store.snapshot.pointer("/features/excalidraw") != Some(&Value::Bool(false));
        let requests = [
            ("document", "FileText", theme.info, pick(locale, "Documento", "Document"),
                pick(locale, "Crie um documento sobre ", "Create a document about ")),
            ("spreadsheet", "Table", theme.success, pick(locale, "Planilha", "Spreadsheet"),
                pick(locale, "Crie uma planilha para ", "Create a spreadsheet for ")),
            ("presentation", "AppWindow", theme.warning, pick(locale, "Apresentação", "Presentation"),
                pick(locale, "Crie uma apresentação sobre ", "Create a presentation about ")),
            ("chart", "ChartColumn", theme.error, pick(locale, "Gráfico", "Chart"),
                pick(locale, "Crie um gráfico para visualizar ", "Create a chart to visualize ")),
            ("design", "Palette", theme.reasoning, "Design",
                pick(locale, "Crie um design para ", "Create a design for ")),
        ];
        let tiles = requests.into_iter().map(|(id, glyph, tint, label, prompt)| {
            tool_tile(ToolTile { id, glyph, label, tint }, theme)
                .tooltip(crate::design::key_badge::plain_tooltip(pick(locale, "Preparar pedido no chat", "Draft a request in chat")))
                .on_click(cx.listener(move |this, _, _, cx| {
                    crate::conversation::agent::signal(&this.model, "draft", json!({
                        "conversationId": this.conversation, "kind": "append", "draft": {"text": prompt}
                    }), cx);
                }))
        });
        div().flex().flex_col().gap(px(6.))
            .child(section_heading(pick(locale, "Criar com o chat", "Create with chat"), theme))
            .child(div().grid().grid_cols(2).gap(px(6.)).children(tiles)
                .when(has_board, |tools| tools.child(tool_tile(ToolTile { id: "open-board", glyph: "PenTool", label: pick(locale, "Quadro branco", "Whiteboard"), tint: theme.accent }, theme)
                    .on_click(cx.listener(|this, _, _, cx| whiteboard::open_dock(&this.model, cx))))))
    }

    fn resource_tools(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        div().flex().flex_col().gap(px(6.)).child(section_heading(pick(locale, "Ferramentas", "Tools"), theme)).child(
            div()
                .grid()
                .grid_cols(2)
                .gap(px(6.))
                .child(
                    tool_tile(
                        ToolTile {
                            id: "open-browser",
                            glyph: "Globe",
                            label: pick(locale, "Navegador", "Browser"),
                            tint: theme.teal,
                        },
                        theme,
                    )
                    .on_click(cx.listener(|this, _, window, cx| this.browse(None, window, cx))),
                )
                .child(
                    tool_tile(
                        ToolTile {
                            id: "open-changes",
                            glyph: "GitCompareArrows",
                            label: pick(locale, "Alterações", "Changes"),
                            tint: theme.warning,
                        },
                        theme,
                    )
                    .on_click(cx.listener(|this, _, _, cx| this.show_changes(cx))),
                ),
        )
    }
}

fn section_heading(label: &'static str, theme: &Theme) -> Div {
    div().flex().items_center().gap(px(8.)).text_size(theme.text_sm.size).line_height(theme.text_sm.line)
        .font_weight(FontWeight::MEDIUM).text_color(theme.muted).child(label)
}

fn resource_button(id: ElementId, label: impl Into<SharedString>, theme: &Theme) -> Stateful<Div> {
    let (hover, focus) = (theme.hover, theme.accent);
    div().id(id).role(Role::Button).aria_label(label).tab_index(0).cursor_pointer()
        .flex().items_center().gap(px(8.)).px(px(8.)).py(px(4.)).rounded(theme.radius_md)
        .border_1().border_color(transparent_black()).text_size(theme.text_sm.size).line_height(theme.text_sm.line)
        .hover(move |button| button.bg(hover)).focus_visible(move |button| button.border_color(focus))
}

struct ToolTile<'a> {
    id: &'static str,
    glyph: &'a str,
    label: &'static str,
    tint: Hsla,
}

fn tool_tile(ToolTile { id, glyph, label, tint }: ToolTile<'_>, theme: &Theme) -> Stateful<Div> {
    resource_button(id.into(), label, theme).min_w_0().min_h(theme.control.lg)
        .child(div().size(theme.control.sm).flex_shrink_0().flex().items_center().justify_center()
            .rounded(theme.radius_md).bg(tint.opacity(0.12)).child(kit::icon(glyph, theme.icon.sm, tint)))
        .child(div().min_w_0().truncate().child(label))
}
