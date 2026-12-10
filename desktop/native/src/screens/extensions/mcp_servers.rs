use std::time::Duration;

use gpui_kit::component::WindowExt as _;
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::notification::Notification;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::design::theme::Theme;

use super::catalog::{Extension, McpRegistry, PROXY_ID, State, Verb};
use super::hub_components::{area, form_input, items, list, row, text};
use super::registry_forms::McpForm;
use super::ui::{self, Tone, Variant};
use super::{ExtensionsScreen, dialog, footer, run_host_command};

const COPIED_NOTICE: Duration = Duration::from_millis(1500);

#[derive(Default)]
pub(super) struct McpServers {
    servers: Vec<Value>,
    curated: Vec<Value>,
    targets: Vec<Value>,
    snippet: String,
    busy_target: Option<String>,
    is_snippet_copied: bool,
    pending_load: Option<Task<()>>,
}

impl McpServers {
    pub(super) fn registry(&self) -> McpRegistry<'_> {
        McpRegistry { servers: &self.servers, curated: &self.curated, proxy_targets: &self.targets }
    }
}

fn setting_note(text: &'static str, theme: &Theme) -> Div {
    div().text_color(theme.muted).child(text)
}

impl ExtensionsScreen {
    pub(super) fn reload_mcp_registry(&mut self, cx: &mut Context<Self>) {
        let model = self.model.read(cx);
        let registry = model.call("mcpRegistryList", Value::Null, cx);
        let proxy = model.call("mcpProxyTargets", Value::Null, cx);
        self.mcp.pending_load = Some(cx.spawn(async move |this, cx| {
            let (registry, proxy) = (registry.await, proxy.await);
            let _ = this.update(cx, |this, cx| this.accept_mcp_registry(registry, proxy, cx));
        }));
    }

    fn accept_mcp_registry(&mut self, registry: Result<Value, String>, proxy: Result<Value, String>, cx: &mut Context<Self>) {
        if let Ok(mut registry) = registry {
            self.mcp.servers = items(registry["servers"].take());
            self.mcp.curated = items(registry["curated"].take());
        }
        if let Ok(mut proxy) = proxy {
            self.mcp.targets = items(proxy["targets"].take());
            self.mcp.snippet = text(&proxy, "snippet");
        }
        self.mcp.busy_target = None;
        cx.notify();
    }

    pub(super) fn run_mcp_verb(&mut self, extension: &Extension, verb: Verb, window: &mut Window, cx: &mut Context<Self>) {
        let Some(server) = extension.mcp_server.as_ref() else { return };
        let name = text(server, "name");
        let (command, input) = match verb {
            Verb::Install => return self.open_mcp_dialog(McpForm::curated(server), window, cx),
            Verb::Uninstall => ("mcpRegistryRemove", json!({ "name": name })),
            _ => ("mcpRegistryToggle", json!({ "name": name, "enabled": verb == Verb::Enable })),
        };
        if self.pending.is_some() {
            return;
        }
        self.pending = Some(extension.id.clone());
        let answer = run_host_command(&self.model, command, input, window, cx);
        cx.spawn(async move |this, cx| {
            answer.await;
            let _ = this.update(cx, |this, cx| {
                this.pending = None;
                this.reload_mcp_registry(cx);
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn open_mcp_dialog(&mut self, form: McpForm, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.shown.locale.clone();
        let add = pick(&locale, "Adicionar servidor MCP", "Add MCP server");
        let title: SharedString = if form.name.is_empty() { add.into() } else { format!("{add} · {}", form.name).into() };
        let (model, screen) = (self.model.clone(), cx.weak_entity());
        let view = cx.new(|cx| McpDialog::new(model, screen, form, locale, window, cx));
        dialog(title, 520., view.into(), window, cx);
    }

    fn connect_proxy_target(&mut self, target_id: String, is_connected: bool, window: &mut Window, cx: &mut Context<Self>) {
        let command = if is_connected { "mcpProxyDisconnect" } else { "mcpProxyConnect" };
        let answer = run_host_command(&self.model, command, json!({ "target": target_id }), window, cx);
        self.mcp.busy_target = Some(target_id);
        cx.spawn(async move |this, cx| {
            answer.await;
            let _ = this.update(cx, |this, cx| this.reload_mcp_registry(cx));
        })
        .detach();
        cx.notify();
    }

    fn copy_proxy_snippet(&mut self, cx: &mut Context<Self>) {
        cx.write_to_clipboard(ClipboardItem::new_string(self.mcp.snippet.clone()));
        self.mcp.is_snippet_copied = true;
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(COPIED_NOTICE).await;
            let _ = this.update(cx, |this, cx| {
                this.mcp.is_snippet_copied = false;
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn mcp_settings(&mut self, extension: &Extension, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.shown.locale.clone();
        if extension.id == PROXY_ID {
            return self.proxy_settings(theme, cx);
        }
        let Some(server) = extension.mcp_server.clone().filter(|_| extension.state != State::NotInstalled) else {
            return setting_note(pick(&locale, "Instale para configurar.", "Install it to configure."), theme);
        };
        div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .child(setting_note(
                pick(&locale, "Comando, argumentos, variáveis de ambiente e escopo.", "Command, arguments, environment variables and scope."),
                theme,
            ))
            .child(div().flex().child(ui::button_icon(
                "mcp-edit",
                "Pencil",
                pick(&locale, "Editar configuração", "Edit configuration"),
                Variant::Secondary,
                false,
                theme,
                cx.listener(move |this, _, window, cx| this.open_mcp_dialog(McpForm::edit(&server), window, cx)),
            )))
    }

    fn proxy_settings(&mut self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.shown.locale.clone();
        let copy = (!self.mcp.snippet.is_empty()).then(|| {
            let copied = self.mcp.is_snippet_copied;
            ui::button_icon(
                "mcp-snippet",
                if copied { "Check" } else { "Copy" },
                if copied { pick(&locale, "Copiado", "Copied") } else { pick(&locale, "Copiar JSON", "Copy JSON") },
                Variant::Ghost,
                false,
                theme,
                cx.listener(|this, _, _, cx| this.copy_proxy_snippet(cx)),
            )
        });
        let targets = self.mcp.targets.clone();
        let rows = targets.iter().enumerate().map(|(row_index, target)| self.proxy_target_row(row_index, target, theme, cx)).collect();
        div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(12.))
                    .child(setting_note(pick(&locale, "Conecte os agentes que vão usar o proxy.", "Connect the agents that will use the proxy."), theme).flex_1())
                    .children(copy),
            )
            .when(!targets.is_empty(), |body| body.child(list(rows, theme)))
    }

    fn proxy_target_row(&self, row_index: usize, target: &Value, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let locale = self.shown.locale.clone();
        let id = text(target, "id");
        let is_connected = target["connected"] == true;
        let busy = self.mcp.busy_target.as_deref() == Some(id.as_str());
        let (label, tone) = match (is_connected, target["detected"] == true) {
            (true, _) => (pick(&locale, "Conectado", "Connected"), Tone::Success),
            (false, true) => (pick(&locale, "Instalado", "Installed"), Tone::Neutral),
            (false, false) => (pick(&locale, "Não encontrado", "Not found"), Tone::Neutral),
        };
        let engine = id.clone();
        let toggle_proxy = cx.listener(move |this, _, window, cx| this.connect_proxy_target(engine.clone(), is_connected, window, cx));
        let button = if is_connected {
            ui::button(("mcp-proxy", row_index), pick(&locale, "Desconectar", "Disconnect"), Variant::Ghost, true, busy, theme, toggle_proxy)
        } else {
            ui::button_icon(("mcp-proxy", row_index), "Plug", pick(&locale, "Conectar", "Connect"), Variant::Secondary, busy, theme, toggle_proxy)
        };
        row()
            .child(
                div().size(theme.control.lg).flex_shrink_0().flex().items_center().justify_center().rounded(theme.radius_md)
                    .bg(theme.raised).child(ui::engine_mark(&id, theme.icon.md.into(), theme)),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(2.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .child(div().font_weight(FontWeight::MEDIUM).child(text(target, "name")))
                            .child(ui::badge(label, tone, theme)),
                    )
                    .child(ui::line(text(target, "configPath"), theme.subtle, theme).truncate().font_family(theme.mono.clone()))
                    .children(target["error"].as_str().map(|error| ui::line(error.to_owned(), theme.error, theme))),
            )
            .child(button)
            .into_any_element()
    }
}

struct McpDialog {
    model: Entity<Model>,
    screen: WeakEntity<ExtensionsScreen>,
    locale: String,
    form: McpForm,
    name: Entity<InputState>,
    command: Entity<InputState>,
    arguments: Entity<InputState>,
    url: Entity<InputState>,
    description: Entity<InputState>,
    environment: Entity<TextareaState>,
    saving: bool,
    _changes: Vec<Subscription>,
}

impl McpDialog {
    fn new(
        model: Entity<Model>,
        screen: WeakEntity<ExtensionsScreen>,
        form: McpForm,
        locale: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let name = form_input(&form.name, "context7", window, cx);
        let command = form_input(&form.command, "npx", window, cx);
        let arguments = form_input(&form.arguments, "-y @upstash/context7-mcp", window, cx);
        let url = form_input(&form.url, "https://mcp.example.com/mcp", window, cx);
        let description = form_input(&form.description, "", window, cx);
        let environment = area(&form.environment, "API_KEY=...", 3, window, cx);
        let _changes = [&name, &command, &url]
            .map(|input_state| {
                cx.subscribe(input_state, |_, _, event: &InputEvent, cx| {
                    if matches!(event, InputEvent::Change) {
                        cx.notify();
                    }
                })
            })
            .into();
        Self { model, screen, locale, form, name, command, arguments, url, description, environment, saving: false, _changes }
    }

    fn filled(&self, cx: &App) -> McpForm {
        let value = |state: &Entity<InputState>| state.read(cx).value().to_string();
        McpForm {
            name: value(&self.name),
            command: value(&self.command),
            arguments: value(&self.arguments),
            url: value(&self.url),
            description: value(&self.description),
            environment: self.environment.read(cx).value().to_string(),
            ..self.form.clone()
        }
    }

    fn save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let workspace = &store.snapshot["conversation"]["workspace"];
        let path = workspace["folders"]
            .as_array()
            .and_then(|folder| folder.iter().find(|folder| folder["id"] == workspace["activeRootId"]))
            .and_then(|folder| folder["path"].as_str());
        let input = self.filled(cx).input(path);
        let answer = self.model.read(cx).call("mcpRegistrySave", input, cx);
        self.saving = true;
        cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.saving = false;
                match answer {
                    Err(error) => window.push_notification(Notification::error(error), cx),
                    Ok(_) => {
                        window.close_dialog(cx);
                        let _ = this.screen.update(cx, |screen, cx| screen.reload_mcp_registry(cx));
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
}

impl McpDialog {
    fn transport_and_scope(&self, theme: &Theme, cx: &mut Context<Self>) -> (impl IntoElement + use<>, impl IntoElement + use<>) {
        let locale = self.locale.clone();
        let weak = cx.weak_entity();
        let transport = {
            let weak = weak.clone();
            ui::segmented("mcp-transport", &["stdio", "HTTP"], usize::from(self.form.uses_http), theme, move |selected_index, _, cx| {
                let _ = weak.update(cx, |this, cx| {
                    this.form.uses_http = selected_index == 1;
                    cx.notify();
                });
            })
        };
        let scope = ui::segmented(
            "mcp-scope",
            &["Global", pick(&locale, "Projeto", "Project")],
            usize::from(self.form.is_project_scoped),
            theme,
            move |selected_index, _, cx| {
                let _ = weak.update(cx, |this, cx| {
                    this.form.is_project_scoped = selected_index == 1;
                    cx.notify();
                });
            },
        );
        (transport, scope)
    }

    fn connection_fields(&self, body: Div, theme: &Theme) -> Div {
        let locale = self.locale.clone();
        if self.form.uses_http {
            body.child(ui::field(pick(&locale, "URL do servidor", "Server URL"), Input::new(&self.url), theme))
        } else {
            body.child(ui::field(pick(&locale, "Comando", "Command"), Input::new(&self.command), theme))
                .child(ui::field(
                    pick(&locale, "Argumentos (separados por espaço)", "Arguments (space-separated)"),
                    Input::new(&self.arguments),
                    theme,
                ))
                .child(ui::field(
                    pick(
                        &locale,
                        "Variáveis de ambiente (CHAVE=VALOR, uma por linha)",
                        "Environment variables (KEY=VALUE, one per line)",
                    ),
                    Textarea::new(&self.environment),
                    theme,
                ))
        }
    }
}

impl Render for McpDialog {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let theme = &theme;
        let locale = self.locale.clone();
        let complete = self.filled(cx).complete();
        let (transport, scope) = self.transport_and_scope(theme, cx);
        let mut body = div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .child(ui::field(pick(&locale, "Nome do servidor", "Server name"), Input::new(&self.name), theme))
            .child(
                div()
                    .flex()
                    .gap(px(12.))
                    .child(ui::field(pick(&locale, "Transporte", "Transport"), div().flex().child(transport), theme).flex_1())
                    .child(ui::field(pick(&locale, "Escopo", "Scope"), div().flex().child(scope), theme).flex_1()),
            );
        body = self.connection_fields(body, theme);
        body.child(ui::field(
            pick(&locale, "Descrição (opcional)", "Description (optional)"),
            Input::new(&self.description),
            theme,
        ))
        .child(
            footer()
                .child(ui::button(
                    "mcp-cancel",
                    pick(&locale, "Cancelar", "Cancel"),
                    Variant::Ghost,
                    false,
                    false,
                    theme,
                    |_, window, cx| window.close_dialog(cx),
                ))
                .child(ui::button(
                    "mcp-save",
                    pick(&locale, "Salvar", "Save"),
                    Variant::Primary,
                    false,
                    self.saving || !complete,
                    theme,
                    cx.listener(|this, _, window, cx| this.save(window, cx)),
                )),
        )
    }
}
