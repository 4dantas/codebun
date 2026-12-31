use crate::design::WindowScope;
use crate::screens::extensions::ui::{ButtonStyle, IconButtonStyle, SegmentSelection};
use gpui_kit::component::{WindowExt as _, switch::Switch};
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::notification::Notification;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::design::scope_select::{ScopeChoice, ScopeSelect};
use crate::design::theme::Theme;
use crate::shell::scope_choices::{applies_to_label, current_project_name};

use super::catalog::{Extension, McpRegistry, State, Verb};
use super::hub_components::{area, form_input, items, text};
use super::registry_forms::{McpForm, McpFormError};
use super::ui::{self, Variant};
use super::{ExtensionsScreen, footer, style_dialog};

#[derive(Default)]
pub(super) struct McpServers {
    servers: Vec<Value>,
    pub(super) access: Value,
    curated: Vec<Value>,
    pub(super) warnings: Vec<Value>,
    pub(super) registry_error: Option<String>,
    has_loaded_registry: bool,
    pending_load: Option<Task<()>>,
}

impl McpServers {
    pub(super) fn is_loading(&self) -> bool {
        self.pending_load.is_some() && !self.has_loaded_registry
    }

    pub(super) fn registry<'a>(&'a self, discovered: &'a [Value]) -> McpRegistry<'a> {
        let discovered = if self.is_loading() { &[] } else { discovered };
        McpRegistry { servers: &self.servers, curated: &self.curated, discovered }
    }
}

fn setting_note(text: &'static str, theme: &Theme) -> Div {
    div().text_color(theme.muted).child(text)
}

impl ExtensionsScreen {
    pub(super) fn reload_mcp_registry(&mut self, cx: &mut Context<Self>) {
        self.mcp.registry_error = None;
        let model = self.model.read(cx);
        let registry = model.call("mcpRegistryList", Value::Null, cx);
        self.mcp.pending_load = Some(cx.spawn(async move |this, cx| {
            let registry = registry.await;
            let _ = this.update(cx, |this, cx| this.accept_mcp_registry(registry, cx));
        }));
        cx.notify();
    }

    fn accept_mcp_registry(&mut self, registry: Result<Value, String>, cx: &mut Context<Self>) {
        self.mcp.pending_load = None;
        self.mcp.access = Value::Null;
        self.mcp.registry_error = match registry {
            Ok(mut registry) if registry["servers"].is_array() => {
                self.mcp.has_loaded_registry = true;
                self.mcp.access = registry["access"].take();
                self.mcp.warnings = items(registry["warnings"].take());
                let servers = items(registry["servers"].take());
                self.tests.retain_unchanged_servers(&self.mcp.servers, &servers);
                self.mcp.servers = servers;
                self.mcp.curated = items(registry["curated"].take());
                None
            }
            Ok(_) => Some(pick(&self.shown.locale, "Lista de servidores indisponível.", "Server list unavailable.").into()),
            Err(error) => Some(error),
        };
        cx.notify();
    }

    pub(super) fn run_mcp_verb(&mut self, extension: &Extension, verb: Verb, window: &mut Window, cx: &mut Context<Self>) {
        let Some(server) = extension.mcp_server.as_ref() else { return };
        let name = text(server, "name");
        let (command, input) = match verb {
            Verb::Install if server["agents"].is_array() => return self.open_mcp_dialog(McpForm::discovered(server), window, cx),
            Verb::Install => return self.open_mcp_dialog(McpForm::curated(server), window, cx),
            Verb::Uninstall => ("mcpRegistryRemove", json!({ "name": name })),
            _ => ("mcpRegistryToggle", json!({ "name": name, "enabled": verb == Verb::Enable })),
        };
        self.change_registry(command, input, window, cx);
    }

    pub(super) fn open_mcp_dialog(&mut self, form: McpForm, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.shown.locale.clone();
        let add = if form.is_editing {
            pick(&locale, "Editar servidor MCP", "Edit MCP server")
        } else {
            pick(&locale, "Adicionar servidor MCP", "Add MCP server")
        };
        let title: SharedString = if form.name.is_empty() { add.into() } else { format!("{add} · {}", form.name).into() };
        let (model, screen) = (self.model.clone(), cx.weak_entity());
        let view = cx.new(|cx| McpDialog::new(FormOwner { model, screen, form }, locale, window, cx));
        window.open_dialog(cx, move |dialog, _, cx| {
            let save_on_enter = view.downgrade();
            style_dialog(dialog, 520., Theme::global(cx))
                .title(title.clone())
                .child(AnyView::from(view.clone()))
                .on_ok(move |_, window, cx| {
                    let _ = save_on_enter.update(cx, |form, cx| form.save(false, window, cx));
                    false
                })
        });
    }

    pub(super) fn mcp_settings(&mut self, extension: &Extension, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.shown.locale.clone();
        let Some(server) = extension.mcp_server.clone().filter(|_| extension.state != State::NotInstalled) else {
            return setting_note(pick(&locale, "Instale para configurar.", "Install it to configure."), theme);
        };
        let summary = if server["transport"] == "http" {
            pick(&locale, "URL, cabeçalhos, OAuth e escopo.", "URL, headers, OAuth and scope.")
        } else {
            pick(&locale, "Comando, argumentos, variáveis de ambiente e escopo.", "Command, arguments, environment variables and scope.")
        };
        div().flex().flex_col().gap(px(12.)).child(setting_note(summary, theme)).child(div().flex().child(ui::button_icon(
            "mcp-edit",
            IconButtonStyle {
                glyph: "Pencil",
                label: pick(&locale, "Editar configuração", "Edit configuration"),
                variant: Variant::Secondary,
                is_disabled: false,
                theme,
            },
            cx.listener(move |this, _, window, cx| this.open_mcp_dialog(McpForm::edit(&server), window, cx)),
        )))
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
    headers: Entity<TextareaState>,
    client_id: Entity<InputState>,
    client_secret: Entity<InputState>,
    scopes: Entity<InputState>,
    saving: bool,
    _changes: Vec<Subscription>,
}

struct FormOwner {
    model: Entity<Model>,
    screen: WeakEntity<ExtensionsScreen>,
    form: McpForm,
}

impl McpDialog {
    fn new(FormOwner { model, screen, form }: FormOwner, locale: String, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let name = form_input(&form.name, "context7", window, cx);
        let command = form_input(&form.command, "npx", window, cx);
        let arguments = form_input(&form.arguments, "-y @upstash/context7-mcp", window, cx);
        let url = form_input(&form.url, "https://mcp.example.com/mcp", window, cx);
        let description = form_input(&form.description, "", window, cx);
        let environment = area(&form.environment, "API_KEY=...", 3, WindowScope { window, cx });
        let headers = area(&form.headers, "Authorization=${TOKEN}", 2, WindowScope { window, cx });
        let client_id = form_input(&form.client_id, "", window, cx);
        let placeholder = if form.has_stored_client_secret() {
            form.saved_client_secret_label(&locale)
        } else { "" };
        let client_secret = cx.new(|cx| InputState::new(window, cx).masked(true).placeholder(placeholder));
        let scopes = form_input(&form.scopes, "read write", window, cx);
        let mut changes: Vec<_> = [&name, &command, &url, &arguments]
            .map(|input_state| {
                cx.subscribe(input_state, |_, _, event: &InputEvent, cx| {
                    if matches!(event, InputEvent::Change) {
                        cx.notify();
                    }
                })
            })
            .into();
        changes.extend([&environment, &headers].map(|field| {
            cx.subscribe(field, |_, _, _: &InputEvent, cx| cx.notify())
        }));
        Self { model, screen, locale, form, name, command, arguments, url, description, environment, headers, client_id, client_secret, scopes, saving: false, _changes: changes }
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
            headers: self.headers.read(cx).value().to_string(),
            client_id: value(&self.client_id),
            client_secret: value(&self.client_secret),
            scopes: value(&self.scopes),
            ..self.form.clone()
        }
    }

    fn save(&mut self, should_sign_in: bool, window: &mut Window, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let workspace = store.workspace_scope();
        let path = workspace.active_folder().and_then(|folder| folder["path"].as_str());
        let form = self.filled(cx);
        if self.saving || !form.can_save() {
            return;
        }
        let replaced_secret = form.replaces_stored_secret().then(|| form.name.clone());
        let Ok(input) = form.input(path) else { return };
        let answer = self.model.read(cx).call("mcpRegistrySave", input, cx);
        self.saving = true;
        cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.saving = false;
                match answer {
                    Err(error) => window.push_notification(Notification::error(error), cx),
                    Ok(server) => {
                        window.close_dialog(cx);
                        let _ = this.screen.update(cx, |screen, cx| {
                            if let Some(name) = replaced_secret {
                                screen.tests.forget_server(&name);
                            }
                            if should_sign_in {
                                screen.change_registry("mcpOAuthStart", json!({"name":server["name"]}), window, cx);
                            }
                            screen.reload_mcp_registry(cx);
                        });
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
            ui::segmented(
                SegmentSelection { id: "mcp-transport", labels: &["stdio", "HTTP"], selected: usize::from(self.form.uses_http) },
                theme,
                move |selected_index, _, cx| {
                    let _ = weak.update(cx, |this, cx| {
                        this.form.uses_http = selected_index == 1;
                        cx.notify();
                    });
                },
            )
        };
        let project_name = current_project_name(&self.model.read(cx).store.snapshot).to_owned();
        let scope = ScopeSelect::new("mcp-scope", applies_to_label(&locale), vec![ScopeChoice::global(false, &locale), ScopeChoice::project(true, project_name, &locale)], Some(self.form.is_project_scoped))
            .render_filling_width(theme, move |is_project_scoped, _, cx| {
                let _ = weak.update(cx, |this, cx| {
                    this.form.is_project_scoped = is_project_scoped;
                    cx.notify();
                });
            });
        (transport, scope)
    }

    fn connection_fields(&self, body: Div, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.locale.clone();
        if self.form.uses_http {
            body.child(ui::field(pick(&locale, "URL do servidor", "Server URL"), Input::new(&self.url), theme))
                .child(ui::field(pick(&locale, "Cabeçalhos HTTP (CHAVE=VALOR por linha)", "HTTP headers (KEY=VALUE per line)"), Textarea::new(&self.headers), theme))
                .child(ui::field(pick(&locale, "Client ID OAuth (opcional)", "OAuth client ID (optional)"), Input::new(&self.client_id), theme))
                .child(ui::field(pick(&locale, "Client secret OAuth (opcional)", "OAuth client secret (optional)"), Input::new(&self.client_secret).disabled(self.form.should_remove_client_secret), theme))
                .when(self.form.has_stored_client_secret(), |body| body.child(
                    Switch::new("remove-client-secret")
                        .label(pick(&locale, "Remover client secret", "Remove client secret"))
                        .checked(self.form.should_remove_client_secret)
                        .on_change(cx.listener(|this, checked: &bool, _, cx| {
                            this.form.should_remove_client_secret = *checked;
                            cx.notify();
                        })),
                ))
                .child(ui::field(pick(&locale, "Escopos OAuth (opcional)", "OAuth scopes (optional)"), Input::new(&self.scopes), theme))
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
        let form = self.filled(cx);
        let error = form.validate_connection().err();
        let can_save = form.can_save();
        let (transport, scope) = self.transport_and_scope(theme, cx);
        let mut body = div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .child(ui::field(pick(&locale, "Nome do servidor", "Server name"), Input::new(&self.name).disabled(self.form.is_editing), theme))
            .when(form.server_name() != form.name.trim(), |body| {
                body.child(ui::line(format!("MCP · {}", form.server_name()), theme.muted, theme))
            })
            .child(
                div()
                    .flex()
                    .gap(px(12.))
                    .child(ui::field(pick(&locale, "Transporte", "Transport"), div().flex().child(transport), theme).flex_1())
                    .child(ui::field(pick(&locale, "Escopo", "Scope"), scope, theme).flex_1().min_w_0()),
            );
        body = self.connection_fields(body, theme, cx);
        let fields = body.children(error.map(|error| ui::line(connection_error(error, &locale), theme.error, theme)))
            .child(ui::line(pick(&locale, "Prefira referências como ${NOME}.", "Prefer references such as ${NAME}."), theme.muted, theme))
            .children(self.form.stored_key_lines(&locale).into_iter().map(|line| ui::line(line, theme.muted, theme)))
            .when(!self.form.blanked_keys.is_empty(), |body| body.child(ui::line(format!("{} · {}", pick(&locale, "Preencha estas chaves", "Fill in these keys"), self.form.blanked_keys.join(", ")), theme.warning, theme)))
            .child(ui::field(
            pick(&locale, "Descrição (opcional)", "Description (optional)"),
            Input::new(&self.description),
            theme,
        ));
        div().flex().flex_col().child(div().id("mcp-form-fields").max_h(px(420.)).overflow_y_scroll().child(fields))
        .child(
            footer()
                .child(ui::button(
                    "mcp-cancel",
                    pick(&locale, "Cancelar", "Cancel"),
                    ButtonStyle { variant: Variant::Ghost, is_small: false, is_disabled: false, theme },
                    |_, window, cx| window.close_dialog(cx),
                ))
                .when(form.uses_http, |footer| footer.child(ui::button(
                    "mcp-save-login",
                    pick(&locale, "Salvar e entrar", "Save and sign in"),
                    ButtonStyle { variant: Variant::Secondary,
                    is_small: false,
                    is_disabled: self.saving || !can_save,
                    theme },
                    cx.listener(|this, _, window, cx| this.save(true, window, cx)),
                )))
                .child(ui::button(
                    "mcp-save",
                    pick(&locale, "Salvar", "Save"),
                    ButtonStyle { variant: Variant::Primary, is_small: false, is_disabled: self.saving || !can_save, theme },
                    cx.listener(|this, _, window, cx| this.save(false, window, cx)),
                )),
        )
    }
}

fn connection_error(error: McpFormError, locale: &str) -> String {
    match error {
        McpFormError::InvalidConnectionLine(line) => pick(locale,
            "Use CHAVE=VALOR na linha {line}.",
            "Use KEY=VALUE on line {line}.",
        ).replace("{line}", &line.to_string()),
        McpFormError::UnclosedArgumentQuote => pick(locale,
            "Feche as aspas nos argumentos.",
            "Close the quote in the arguments.",
        ).into(),
    }
}
