mod retention;

use crate::design::kit::SegmentOptions;
use super::frame::RenderContext;
use super::render::footer_button;
use super::*;
use crate::design::kit;
use crate::design::scope_select::{ScopeChoice, ScopeSelect};
use crate::design::theme::Theme;
use crate::shell::dialogs::activate;
use gpui_kit::base::SelectableText;
use gpui_kit::component::input::Input;
use gpui_kit::prelude::FluentBuilder as _;

const MAX_SECRET_NAME_LENGTH: usize = 64;
const COLLAPSED_OPERATION_LINES: f32 = 6.;
const LONG_OPERATION_CHARACTERS: usize = 320;
const LONG_ARGUMENT_CHARACTERS: usize = 60;
const SECRET_NAME_WIDTH: Pixels = px(260.);

#[derive(Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PrivateUse {
    kind: String,
    destination: String,
    operation: String,
    has_session_secret: bool,
    #[serde(default)]
    has_reference: bool,
    suggested_name: Option<String>,
    #[serde(default)]
    scopes: Vec<SecretScope>,
    #[serde(default)]
    saved_secrets: Vec<SavedSecret>,
}

#[derive(Clone, PartialEq, Deserialize)]
struct SecretScope {
    scope: String,
    label: String,
}

#[derive(Clone, PartialEq, Deserialize)]
struct SavedSecret {
    name: String,
    scope: String,
}

impl PrivateUse {
    pub(super) fn suggested_name(&self) -> Option<&str> {
        self.suggested_name.as_deref()
    }

    fn stores_named_secrets(&self) -> bool {
        self.kind != "mcp"
    }

    fn scope_label(&self, scope: &str, locale: &str) -> String {
        let label = self.scopes.iter().find(|known| known.scope == scope).map_or("", |known| known.label.as_str());
        describe_scope(scope, label, locale)
    }
}

pub(crate) fn readable_destination(destination: &str) -> &str {
    match destination.rsplit_once(" · ") {
        Some((address, machine_id)) if machine_id.starts_with("ssh-") => address,
        _ => destination,
    }
}

pub(crate) fn describe_scope(scope: &str, label: &str, locale: &str) -> String {
    let level = match scope {
        "project" => pick(locale, "Projeto", "Project"),
        "space" => pick(locale, "Espaço", "Space"),
        _ => return pick(locale, "Global", "Global").to_owned(),
    };
    if label.is_empty() { level.to_owned() } else { format!("{level} · {label}") }
}

#[derive(Clone, Copy, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum SecretMode {
    Once,
    Conversation,
    Device,
    ReuseConversation,
    Saved,
}

pub(super) struct SecretStorage {
    pub(super) saved_index: usize,
    pub(super) scope_index: usize,
    pub(super) name: String,
    name_input: Option<Entity<InputState>>,
    is_operation_expanded: bool,
}

impl SecretStorage {
    pub(super) fn new(request: &Request, name_input: Option<Entity<InputState>>) -> (SecretMode, Self) {
        let target = request.private_use.as_ref();
        let name = target.and_then(|target| target.suggested_name.clone()).unwrap_or_default();
        let saved_index =
            target.and_then(|target| target.saved_secrets.iter().position(|saved| saved.name == name));
        let mode = if saved_index.is_some() { SecretMode::Saved } else { SecretMode::Once };
        let storage = Self {
            saved_index: saved_index.unwrap_or(0),
            scope_index: 0,
            name,
            name_input,
            is_operation_expanded: false,
        };
        (mode, storage)
    }
}

pub(crate) fn normalize_secret_name(typed: &str) -> Option<String> {
    let name: String = typed
        .trim()
        .chars()
        .map(|character| if character.is_ascii_alphanumeric() { character.to_ascii_uppercase() } else { '_' })
        .collect();
    let starts_with_letter = name.starts_with(|first: char| first.is_ascii_uppercase());
    (starts_with_letter && name.len() <= MAX_SECRET_NAME_LENGTH).then_some(name)
}

fn readable_operation(kind: &str, operation: &str) -> String {
    if kind != "command" {
        return operation.to_owned();
    }
    let mut arguments = serde_json::Deserializer::from_str(operation).into_iter::<Vec<String>>();
    let Some(Ok(argv)) = arguments.next() else { return operation.to_owned() };
    let rest = operation[arguments.byte_offset()..].trim_start_matches(" · ");
    let mut lines = vec![String::new()];
    for argument in argv {
        if argument.len() > LONG_ARGUMENT_CHARACTERS || argument.contains('\n') {
            lines.push(argument);
            lines.push(String::new());
        } else if let Some(line) = lines.last_mut() {
            if !line.is_empty() {
                line.push(' ');
            }
            line.push_str(&argument);
        }
    }
    lines.push(rest.to_owned());
    lines.retain(|line| !line.is_empty());
    lines.join("\n")
}

impl QuestionDialog {
    pub(super) fn needs_secret_input(&self) -> bool {
        !self
            .request
            .private_use
            .as_ref()
            .is_some_and(|target| target.has_reference)
            && matches!(
                self.secret_mode,
                SecretMode::Once | SecretMode::Conversation | SecretMode::Device
            )
    }

    pub(super) fn private_answer(&self) -> Option<Value> {
        let target = self.request.private_use.as_ref()?;
        let mut input = json!({"allow": true, "secretMode": self.secret_mode});
        if self.needs_secret_input() {
            let answer = self.answers.first()?;
            if !has_secret(answer) {
                return None;
            }
            input["secret"] = json!(answer.text);
        }
        if self.secret_mode == SecretMode::Device && target.stores_named_secrets() {
            input["secretName"] = json!(normalize_secret_name(&self.secret_storage.name)?);
            input["secretScope"] = json!(target.scopes.get(self.secret_storage.scope_index)?.scope);
        }
        if self.secret_mode == SecretMode::Saved {
            let saved = target.saved_secrets.get(self.secret_storage.saved_index)?;
            input["secretName"] = json!(saved.name);
            input["secretScope"] = json!(saved.scope);
        }
        Some(json!({"id": self.request.id, "answer": input}))
    }

    pub(super) fn submit_label(&self, locale: &str) -> SharedString {
        if !self.request.is_secret() {
            return self.answer_label(locale);
        }
        if self.request.private_use.is_some() {
            pick(locale, "Autorizar", "Authorize")
        } else {
            pick(locale, "Continuar", "Continue")
        }
        .into()
    }

    fn answer_label(&self, locale: &str) -> SharedString {
        match self.chosen_index(self.step).filter(|_| self.answers.len() == 1 && self.previews[self.step].is_some()) {
            Some(choice) => pick(locale, "Usar {option}", "Use {option}")
                .replace("{option}", &self.request.questions[self.step].options[choice])
                .into(),
            None => pick(locale, "Enviar", "Send").into(),
        }
    }

    pub(super) fn render_private_target(&self, context: &RenderContext) -> Option<Div> {
        let target = self.request.private_use.as_ref()?;
        let (locale, theme) = (context.locale, context.theme);
        let operation = readable_operation(&target.kind, &target.operation);
        let is_long = operation.len() > LONG_OPERATION_CHARACTERS || operation.lines().count() > COLLAPSED_OPERATION_LINES as usize;
        let is_collapsed = is_long && !self.secret_storage.is_operation_expanded;
        let operation_text = div()
            .id("private-operation")
            .font_family(theme.mono.clone())
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .text_color(theme.muted)
            .when(is_collapsed, |text| text.max_h(theme.text_xs.line * COLLAPSED_OPERATION_LINES).overflow_hidden())
            .child(SelectableText::new(SharedString::from(format!("private-operation-{}", self.request.id)), operation));
        let destination = div()
            .flex()
            .items_center()
            .gap(px(6.))
            .child(kit::icon(destination_icon(&target.kind), theme.icon.sm, theme.muted))
            .child(div().min_w_0().child(readable_destination(&target.destination).to_owned()));
        let warning = div()
            .flex()
            .items_start()
            .gap(px(6.))
            .text_color(theme.warning)
            .child(div().flex_shrink_0().child(kit::icon("TriangleAlert", theme.icon.sm, theme.warning)))
            .child(div().min_w_0().child(describe_exposure(&target.kind, &target.destination, locale)));
        let details = div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .p(px(10.))
            .rounded(theme.radius)
            .bg(theme.raised)
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .child(destination)
            .child(operation_text)
            .when(is_long, |details| details.child(self.render_operation_toggle(context)))
            .child(warning);
        Some(section(pick(locale, "Para onde vai", "Where it goes"), theme).child(details))
    }

    fn render_operation_toggle(&self, context: &RenderContext) -> Div {
        let (locale, theme) = (context.locale, context.theme);
        let is_expanded = self.secret_storage.is_operation_expanded;
        let label = if is_expanded {
            pick(locale, "Recolher", "Collapse")
        } else {
            pick(locale, "Ver tudo", "Show all")
        };
        let view = context.view.clone();
        let toggle = activate(
            footer_button("private-operation-toggle", false, false, theme)
                .child(label)
                .child(kit::icon(if is_expanded { "ChevronUp" } else { "ChevronDown" }, theme.icon.sm, theme.fg)),
            move |_, window, cx| {
                change_question(&view, window, cx, |question, _, _| {
                    question.secret_storage.is_operation_expanded = !is_expanded;
                });
            },
        );
        div().flex().child(toggle)
    }
}

fn section(title: &'static str, theme: &Theme) -> Div {
    div().flex().flex_col().gap(px(8.)).child(
        div()
            .text_color(theme.muted)
            .font_weight(FontWeight::MEDIUM)
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .child(title),
    )
}

fn destination_icon(kind: &str) -> &'static str {
    match kind {
        "command" => "SquareTerminal",
        "mcp" => "Layers",
        "autopilot" => "Monitor",
        _ => "Globe",
    }
}

fn is_local_page(destination: &str) -> bool {
    let address = destination.split_once("://").map_or(destination, |(_, address)| address);
    let host = if address.starts_with('[') {
        address.split_inclusive(']').next()
    } else {
        address.split([':', '/']).next()
    };
    let host = host.unwrap_or_default().trim_end_matches('.');
    host == "localhost" || host.ends_with(".localhost") || host == "[::1]" || host.parse::<std::net::Ipv4Addr>().is_ok_and(|address| address.is_loopback())
}

fn describe_exposure(kind: &str, destination: &str, locale: &str) -> &'static str {
    match kind {
        "mcp" => pick(
            locale,
            "O servidor recebe o valor. Uma vez vale para uma conexão.",
            "The server receives the value. Once allows one connection.",
        ),
        "command" => pick(
            locale,
            "O processo recebe o valor pela entrada padrão e pode salvá-lo.",
            "The process receives the value on standard input and can save it.",
        ),
        "browser" => pick(
            locale,
            "A página pode ler e salvar o valor. As capturas e o controle pelo agente ficam bloqueados até fechar a página.",
            "The page can read and save the value. Screenshots and agent control stay blocked until the page closes.",
        ),
        "autopilot" if is_local_page(destination) => pick(
            locale,
            "Esta página roda neste computador. O programa que a serve recebe o valor, e o agente pode controlar esse programa.",
            "This page runs on this computer. The program that serves it receives the value, and the agent may control that program.",
        ),
        "autopilot" => pick(
            locale,
            "A página pode ler e salvar o valor. O CodeBun envia o formulário e limpa o campo antes de o agente ver a tela.",
            "The page can read and save the value. CodeBun submits the form and clears the field before the agent sees the screen.",
        ),
        _ => pick(
            locale,
            "A API recebe o valor no cabeçalho indicado.",
            "The API receives the value in the specified header.",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::is_local_page;

    #[test]
    fn warns_about_every_address_of_this_computer() {
        for local in ["http://localhost:3000", "https://localhost:8443", "https://loja.localhost", "http://127.0.0.9:80", "https://[::1]:8443"] {
            assert!(is_local_page(local), "{local}");
        }
        for public in ["https://localhost.example.com", "https://127.example.com", "https://example.com"] {
            assert!(!is_local_page(public), "{public}");
        }
    }
}
