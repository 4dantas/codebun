use crate::design::WindowScope;
use crate::screens::settings::ui::{SegmentSelection, SelectOptions, SettingsRequest};
use gpui_kit::component::WindowExt as _;
use gpui_kit::component::button::ButtonVariants as _;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::switch::Switch;
use gpui_kit::component::{Disableable as _, Icon};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;
use crate::host::model::Model;

use super::machines::messages;
use super::{Execution, style_execution_dialog, ui};

const ADD_DIALOG_WIDTH: f32 = 496.;
const DIALOG_CHROME_HEIGHT: Pixels = px(320.);
const FIELD_GAP: Pixels = px(12.);
const ADD_DIALOG_BODY_MAX_HEIGHT: Pixels = px(440.);
const ERROR_BG_OPACITY: f32 = 0.06;
const ERROR_BORDER_OPACITY: f32 = 0.22;
const PORT_INPUT_WIDTH: Pixels = px(96.);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Submission {
    SshConnection,
    CertificateImport,
}

pub(super) struct AddEnvironmentDialog {
    model: Entity<Model>,
    execution: WeakEntity<Execution>,
    name: Entity<InputState>,
    address: Entity<InputState>,
    user: Entity<InputState>,
    port: Entity<InputState>,
    password: Entity<InputState>,
    uses_password: bool,
    prepares_runtime: bool,
    aliases: Vec<SharedString>,
    pending: Option<Submission>,
    error_status: Option<String>,
    _changes: Vec<Subscription>,
}

impl AddEnvironmentDialog {
    pub(super) fn open(
        model: Entity<Model>,
        execution: WeakEntity<Execution>,
        window: &mut Window,
        cx: &mut App,
    ) {
        let locale = model.read(cx).store.locale().to_owned();
        let view = cx.new(|cx| Self::new(model, execution, &locale, WindowScope { window, cx }));
        let focus = view.read(cx).address.read(cx).focus_handle(cx);
        window.open_dialog(cx, move |dialog, _, cx| {
            let theme = Theme::global(cx);
            let submit_view = view.downgrade();
            let cancel_view = view.downgrade();
            style_execution_dialog(dialog, ADD_DIALOG_WIDTH, theme)
                .title(
                    div().flex().items_center().gap(px(8.))
                        .child(kit::icon("Server", theme.icon.md, theme.muted))
                        .child(div().font_weight(FontWeight::SEMIBOLD).child(pick(&locale, "Adicionar máquina", "Add machine")))
                )
                .on_ok(move |_, window, cx| {
                    let _ = submit_view.update(cx, |dialog, cx| dialog.connect(window, cx));
                    false
                })
                .on_cancel(move |_, _, cx| {
                    cancel_view.upgrade().is_none_or(|dialog| dialog.read(cx).pending.is_none())
                })
                .child(AnyView::from(view.clone()))
        });
        window.defer(cx, move |window, cx| focus.focus(window, cx));
    }

    fn new(
        model: Entity<Model>,
        execution: WeakEntity<Execution>,
        locale: &str,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) -> Self {
        let mut make_input = |placeholder: &'static str, cx: &mut Context<Self>| {
            cx.new(|cx| InputState::new(window, cx).placeholder(placeholder))
        };
        let name = make_input(pick(locale, "ex.: Servidor de testes", "e.g. Test server"), cx);
        let address = make_input(pick(locale, "IP, domínio ou usuário@host:porta", "IP, domain or user@host:port"), cx);
        let user = make_input(pick(locale, "ex.: root", "e.g. root"), cx);
        let port = make_input("22", cx);
        let password = cx.new(|cx| InputState::new(window, cx).masked(true).placeholder(pick(locale, "Senha SSH", "SSH password")));
        let changes = [&name, &address, &user, &port, &password]
            .into_iter()
            .map(|input| {
                cx.subscribe(input, |dialog: &mut Self, _, event: &InputEvent, cx| {
                    if matches!(event, InputEvent::Change) {
                        dialog.error_status = None;
                        cx.notify();
                    }
                })
            })
            .collect();
        let dialog = Self {
            model,
            execution,
            name,
            address,
            user,
            port,
            password,
            uses_password: false,
            prepares_runtime: true,
            aliases: Vec::new(),
            pending: None,
            error_status: None,
            _changes: changes,
        };
        ui::request(
            SettingsRequest { model: &dialog.model, command: "machineOptions", input: Value::Null },
            window,
            cx,
            |dialog, answer, _, cx| {
                if let Ok(options) = answer {
                    dialog.aliases = options["aliases"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(|alias| alias.to_owned().into())
                        .collect();
                    cx.notify();
                }
            },
        );
        dialog
    }

    fn can_connect(&self, cx: &App) -> bool {
        self.pending.is_none()
            && !self.address.read(cx).value().trim().is_empty()
            && (!self.uses_password || !self.password.read(cx).value().is_empty())
    }

    fn build_request(&self, submission: Submission, cx: &App) -> (&'static str, Value) {
        let name = self.name.read(cx).value().trim().to_owned();
        match submission {
            Submission::CertificateImport => ("importMachine", json!({ "name": name })),
            Submission::SshConnection => {
                let mut connection = json!({
                    "name": name,
                    "address": self.address.read(cx).value().trim(),
                    "user": self.user.read(cx).value().trim(),
                    "port": self.port.read(cx).value().trim(),
                    "prepareRuntime": self.prepares_runtime,
                });
                if self.uses_password {
                    connection["password"] = json!(self.password.read(cx).value().as_ref());
                }
                ("connectMachine", connection)
            }
        }
    }

    fn connect(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.can_connect(cx) {
            self.submit(Submission::SshConnection, window, cx);
        }
    }

    fn submit(&mut self, submission: Submission, window: &mut Window, cx: &mut Context<Self>) {
        if self.pending.is_some() {
            return;
        }
        let (command, input) = self.build_request(submission, cx);
        self.pending = Some(submission);
        self.error_status = None;
        ui::request(SettingsRequest { model: &self.model, command, input }, window, cx, move |dialog, answer, window, cx| {
            dialog.pending = None;
            match answer {
                Err(error) => ui::toast_error(error, window, cx),
                Ok(report) => dialog.handle_submit_report(report, window, cx),
            }
        });
        cx.notify();
    }

    fn handle_submit_report(
        &mut self,
        report: Value,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let status = report["status"].as_str().unwrap_or_default().to_owned();
        if status == "cancelled" {
            return;
        }
        if status != "connected" {
            self.error_status = Some(status);
            return;
        }
        let report_key = report["id"].as_str().unwrap_or_default().to_owned();
        let _ = self.execution.update(cx, |view, cx| {
            view.record_machine_report(&report_key, report, cx);
            view.enable_added_machine(&report_key, window, cx);
        });
        window.close_dialog(cx);
    }

    fn build_labeled_input(&self, label: &'static str, input: &Entity<InputState>, theme: &Theme) -> Div {
        div()
            .flex()
            .flex_col()
            .gap(px(4.))
            .min_w(px(0.))
            .child(div().text_size(theme.text_xs.size).font_weight(FontWeight::MEDIUM).text_color(theme.muted).child(label))
            .child(Input::new(input).disabled(self.pending.is_some()))
    }

    fn build_ssh_fields(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let address = self.build_labeled_input(pick(locale, "Endereço", "Address"), &self.address, theme);
        let port = self.build_labeled_input(pick(locale, "Porta", "Port"), &self.port, theme);
        let user = self.build_labeled_input(pick(locale, "Usuário", "User"), &self.user, theme);
        let name = self.build_labeled_input(pick(locale, "Nome (opcional)", "Name (optional)"), &self.name, theme);
        div().flex().flex_col().gap(FIELD_GAP)
            .when(!self.aliases.is_empty(), |fields| fields.child(self.build_alias_select(locale, cx)))
            .child(
                div().flex().gap(FIELD_GAP)
                    .child(address.flex_1())
                    .child(port.w(theme.scale_with_text(PORT_INPUT_WIDTH)).flex_shrink_0()),
            )
            .child(div().flex().gap(FIELD_GAP).child(user.flex_1()).child(name.flex_1()))
    }

    fn clear_password(&self, window: &mut Window, cx: &mut Context<Self>) {
        self.password.update(cx, |input, cx| {
            input.set_masked(true, window, cx);
            input.set_value("", window, cx);
        });
    }

    fn build_authentication(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let options = vec![
            ("key".into(), pick(locale, "Chave ou certificado", "Key or certificate").into()),
            ("password".into(), pick(locale, "Senha", "Password").into()),
        ];
        let on_pick = ui::pick_handler(|dialog: &mut Self, method: SharedString, window, cx| {
            if dialog.pending.is_some() || dialog.uses_password == (method == "password") {
                return;
            }
            dialog.uses_password = method == "password";
            dialog.error_status = None;
            if dialog.uses_password {
                dialog.password.read(cx).focus_handle(cx).focus(window, cx);
            } else {
                dialog.clear_password(window, cx);
            }
            cx.notify();
        });
        let selected = if self.uses_password { "password" } else { "key" };
        let methods = ui::segmented(SegmentSelection { id: "machine-auth", options, selected_key: selected }, on_pick, cx);
        div().flex().flex_col().gap(px(10.))
            .border_t_1().border_color(theme.line_subtle).pt(FIELD_GAP)
            .child(
                div().flex().flex_wrap().items_center().justify_between().gap(px(6.))
                    .child(div().text_size(theme.text_sm.size).font_weight(FontWeight::MEDIUM)
                        .child(pick(locale, "Autenticação SSH", "SSH authentication")))
                    .child(methods.when(self.pending.is_some(), |row| row.opacity(0.5))),
            )
            .when(self.uses_password, |fields| {
                fields.child(Input::new(&self.password).mask_toggle().disabled(self.pending.is_some()))
            })
            .child(self.build_requirement_note(locale, theme))
    }

    fn build_alias_select(&self, locale: &str, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let mut options = vec![("".into(), pick(locale, "Escolher do ~/.ssh/config", "Pick from ~/.ssh/config").into())];
        options.extend(self.aliases.iter().map(|alias| (alias.clone(), alias.clone())));
        let on_pick = ui::pick_handler(|dialog: &mut Self, alias: SharedString, window, cx| {
            dialog.error_status = None;
            dialog.clear_password(window, cx);
            dialog.address.update(cx, |field, cx| field.set_value(alias, window, cx));
            for field in [&dialog.user, &dialog.port] {
                field.update(cx, |input, cx| input.set_value("", window, cx));
            }
            cx.notify();
        });
        ui::select(
            SelectOptions { id: "add-machine-alias", options, selected_key: "", is_disabled: self.pending.is_some() },
            on_pick,
            cx,
        )
    }

    fn build_error_banner(&self, locale: &str, theme: &Theme) -> Option<Div> {
        let status = self.error_status.as_deref()?;
        Some(
            div()
                .flex()
                .items_start()
                .gap(px(8.))
                .px(px(12.))
                .py(px(10.))
                .rounded(theme.radius)
                .border_1()
                .border_color(theme.warning.opacity(ERROR_BORDER_OPACITY))
                .bg(theme.warning.opacity(ERROR_BG_OPACITY))
                .child(kit::icon("CircleAlert", theme.icon.sm, theme.warning).mt(px(2.)))
                .child(ui::note(messages::guidance(status, locale), theme).flex_1().min_w_0().text_color(theme.fg))
                .when(status == "bunMissing", |row| {
                    row.child(
                        ui::button_with_icon("add-env-install-bun", "ExternalLink", pick(locale, "Instalar Bun", "Install Bun"))
                            .on_click(|_, _, cx| cx.open_url("https://bun.com/docs/installation")),
                    )
                }),
        )
    }

    fn build_runtime_preparation(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let label = pick(locale, "Preparar a máquina automaticamente", "Prepare the machine automatically");
        let warning = pick(
            locale,
            "O CodeBun instala na conta do usuário SSH, sem sudo nem serviço: o Bun, se faltar, em ~/.local/share/codebun/runtime; os agentes conectados neste computador; e o RTK, se você o usa aqui.",
            "CodeBun installs in the SSH user’s account, with no sudo and no service: Bun, if missing, in ~/.local/share/codebun/runtime; the agents connected on this computer; and RTK, if you use it here.",
        );
        div().flex().flex_col().gap(px(6.))
            .child(
                div().flex().items_center().justify_between().gap(px(8.))
                    .child(div().flex_1().min_w_0().text_size(theme.text_sm.size).font_weight(FontWeight::MEDIUM).child(label))
                    .child(
                        Switch::new("add-env-prepare-runtime")
                            .checked(self.prepares_runtime)
                            .disabled(self.pending.is_some())
                            .accessibility_label(label)
                            .on_click(cx.listener(|dialog, checked: &bool, _, cx| {
                                dialog.prepares_runtime = *checked;
                                dialog.error_status = None;
                                cx.notify();
                            })),
                    ),
            )
            .when(self.prepares_runtime, |section| {
                section.child(ui::note_with_icon("Download", warning, theme.warning, theme))
            })
    }

    fn build_requirement_note(&self, locale: &str, theme: &Theme) -> Div {
        let (icon, note) = match (self.uses_password, self.prepares_runtime) {
            (true, true) => ("Lock", pick(locale, "A senha só é salva no cofre após a conexão.", "Your password is saved in the keychain only after connecting.")),
            (true, false) => ("Lock", pick(locale, "Requer Bun no servidor. A senha só é salva no cofre após a conexão.", "Requires Bun on the server. Your password is saved in the keychain only after connecting.")),
            (false, true) => ("SquareTerminal", pick(locale, "O CodeBun usa sua chave do OpenSSH.", "CodeBun uses your OpenSSH key.")),
            (false, false) => ("SquareTerminal", pick(locale, "O CodeBun usa sua chave do OpenSSH. O servidor precisa do Bun.", "CodeBun uses your OpenSSH key. The server needs Bun.")),
        };
        div().flex().items_start().gap(px(6.))
            .child(kit::icon(icon, theme.icon.sm, theme.muted))
            .child(div().flex_1().min_w_0().text_color(theme.muted)
                .text_size(theme.text_xs.size).line_height(theme.text_xs.line).child(note))
    }

    fn build_footer(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let is_busy = self.pending.is_some();
        let connect_label = match (self.pending == Some(Submission::SshConnection), self.prepares_runtime) {
            (true, true) => pick(locale, "Preparando e adicionando…", "Preparing and adding…"),
            (true, false) => pick(locale, "Testando conexão…", "Testing connection…"),
            (false, true) => pick(locale, "Preparar e adicionar", "Prepare and add"),
            (false, false) => pick(locale, "Testar e adicionar", "Test and add"),
        };
        div()
            .pt(px(12.))
            .border_t_1()
            .border_color(theme.line_subtle)
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(8.))
            .child(ui::button_with_icon("add-env-import", "FolderOpen", pick(locale, "Importar certificados", "Import certificates"))
                .ghost()
                .disabled(is_busy)
                .on_click(cx.listener(|dialog, _, window, cx| dialog.submit(Submission::CertificateImport, window, cx))))
            .child(div().flex_1())
            .child(
                ui::button("add-env-cancel", pick(locale, "Cancelar", "Cancel"))
                    .ghost()
                    .disabled(is_busy)
                    .on_click(|_, window, cx| window.close_dialog(cx)),
            )
            .child(
                ui::primary("add-env-submit", connect_label)
                    .icon(Icon::default().path(kit::icon_path("ArrowRight")))
                    .disabled(!self.can_connect(cx))
                    .on_click(cx.listener(|dialog, _, window, cx| dialog.connect(window, cx))),
            )
    }
}

impl Render for AddEnvironmentDialog {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale().to_owned();
        let available_height = window.viewport_size().height - theme.scale_with_text(DIALOG_CHROME_HEIGHT);
        let body = div()
            .id("add-env-dialog-body")
            .max_h(theme.scale_with_text(ADD_DIALOG_BODY_MAX_HEIGHT).min(available_height.max(px(100.))))
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap(px(14.))
            .child(self.build_ssh_fields(&locale, &theme, cx))
            .child(self.build_authentication(&locale, &theme, cx));
        div().flex().flex_col().gap(px(12.))
            .child(body)
            .child(self.build_runtime_preparation(&locale, &theme, cx))
            .children(self.build_error_banner(&locale, &theme))
            .child(self.build_footer(&locale, &theme, cx))
    }
}
