mod form;

use crate::design::WindowScope;
use crate::design::art::EmptyState;
use crate::screens::extensions::ui::IconButtonLabel;
use crate::screens::settings::ui::SettingsRequest;
use gpui_kit::component::button::ButtonVariants as _;
use gpui_kit::component::notification::Notification;
use gpui_kit::component::{Disableable as _, WindowExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::ui;
use crate::design::art::{self, Art};
use crate::design::format::date_time;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;
use crate::host::model::{Model, ModelEvent};
use crate::shell::dialogs::questions::{describe_secret_scope, readable_destination};

const SCOPE_LEVELS: [&str; 3] = ["global", "space", "project"];

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SecretIdentity {
    name: String,
    scope: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    scope_id: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedSecret {
    #[serde(flatten)]
    identity: SecretIdentity,
    last_used_at: Option<String>,
    #[serde(default)]
    destinations: Vec<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SecretScope {
    scope: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    scope_id: Option<String>,
    #[serde(skip_serializing)]
    label: String,
}

impl SecretScope {
    fn holds(&self, identity: &SecretIdentity) -> bool {
        self.scope == identity.scope && self.scope_id == identity.scope_id
    }
}

#[derive(Clone, Deserialize)]
struct ServerCredentials {
    server: String,
    keys: Vec<String>,
}

#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedSecrets {
    secrets: Vec<SavedSecret>,
    scopes: Vec<SecretScope>,
    server_credentials: Vec<ServerCredentials>,
}

pub struct Secrets {
    model: Entity<Model>,
    saved: Option<SavedSecrets>,
    has_failed: bool,
    is_busy: bool,
    was_on_screen: bool,
    _changes: Subscription,
}

fn is_on_screen(model: &Entity<Model>, cx: &App) -> bool {
    let state = &model.read(cx).store.ui;
    state.view == "settings" && state.settings_section.as_deref() == Some("secrets")
}

impl Secrets {
    pub fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let _changes = cx.subscribe_in(&model, window, |this, model, event: &ModelEvent, window, cx| {
            let ModelEvent::Changed(changed) = event else { return };
            if changed.ui {
                let was_on_screen = std::mem::replace(&mut this.was_on_screen, is_on_screen(model, cx));
                if this.was_on_screen && !was_on_screen {
                    this.reload(window, cx);
                }
            }
            if changed.snapshot || changed.ui {
                cx.notify();
            }
        });
        let was_on_screen = is_on_screen(&model, cx);
        let mut this = Self { model, saved: None, has_failed: false, is_busy: false, was_on_screen, _changes };
        this.reload(window, cx);
        this
    }

    fn reload(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.request_saved_secrets("savedSecrets", Value::Null, None, WindowScope { window, cx });
    }

    fn request_saved_secrets(
        &mut self,
        command: &str,
        input: Value,
        notice: Option<&'static str>,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) {
        if self.is_busy {
            return;
        }
        self.is_busy = true;
        ui::request(SettingsRequest { model: &self.model, command, input }, window, cx, move |this, answer, window, cx| {
            this.is_busy = false;
            match answer {
                Ok(saved) => {
                    this.show_saved(saved, cx);
                    if let Some(notice) = notice {
                        window.push_notification(Notification::info(notice), cx);
                    }
                }
                Err(error) => {
                    this.has_failed = this.saved.is_none();
                    ui::toast_error(error, window, cx);
                }
            }
        });
        cx.notify();
    }

    fn show_saved(&mut self, saved: Value, cx: &mut Context<Self>) {
        if let Ok(saved) = serde_json::from_value(saved) {
            self.saved = Some(saved);
        }
        self.has_failed = self.saved.is_none();
        cx.notify();
    }

    fn open_form(&self, edited: Option<SecretIdentity>, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(saved) = &self.saved {
            form::open_secret_form(self, saved, edited, WindowScope { window, cx });
        }
    }

    fn confirm_removal(&mut self, identity: SecretIdentity, place: String, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.model.read(cx).store.locale().to_owned();
        let locale_code = locale.as_str();
        let title = pick(locale_code, "Remover {name}?", "Remove {name}?").replace("{name}", &identity.name);
        let consequence = pick(
            locale_code,
            "O valor é apagado do cofre do sistema. Os agentes terão de pedir o segredo de novo.",
            "The value is deleted from the system keychain. Agents will have to ask for the secret again.",
        );
        let text = format!("{place}. {consequence}");
        let (remove, cancel) = (pick(locale_code, "Remover", "Remove"), pick(locale_code, "Cancelar", "Cancel"));
        let notice = pick(locale_code, "Segredo removido.", "Secret removed.");
        let view = cx.entity().downgrade();
        window.open_alert_dialog(cx, move |dialog, _, cx| {
            let (view, input) = (view.clone(), json!(identity));
            let cancel = ui::button("secret-remove-cancel", cancel).on_click(|_, window, cx| window.close_dialog(cx));
            let remove = ui::button("secret-remove-confirm", remove).danger().on_click(move |_, window, cx| {
                window.close_dialog(cx);
                let _ = view.update(cx, |this, cx| {
                    this.request_saved_secrets("savedSecretRemove", input.clone(), Some(notice), WindowScope { window, cx });
                });
            });
            let width = Theme::global(cx).scale_with_text(px(420.));
            dialog
                .width(width)
                .title(title.clone())
                .description(text.clone())
                .footer(kit::dialog_controls().w_full().justify_end().child(cancel).child(remove))
                .on_ok(|_, _, _| false)
        });
    }
}

fn describe_use(secret: &SavedSecret, locale: &str) -> SharedString {
    let last_use = match &secret.last_used_at {
        Some(at) => pick(locale, "Último uso em {date}", "Last used on {date}").replace("{date}", &date_time(at, locale)),
        None => pick(locale, "Ainda não usado", "Not used yet").to_owned(),
    };
    let Some(destination) = secret.destinations.first().map(|destination| readable_destination(destination)) else {
        return last_use.into();
    };
    let destinations = match secret.destinations.len() - 1 {
        0 => destination.to_owned(),
        others => pick(locale, "{destination} e mais {count}", "{destination} and {count} more")
            .replace("{destination}", destination)
            .replace("{count}", &others.to_string()),
    };
    format!("{last_use} · {destinations}").into()
}

fn describe_level(level: &str, locale: &str) -> (&'static str, &'static str) {
    match level {
        "global" => (pick(locale, "Global", "Global"), pick(locale, "Disponíveis em todos os projetos", "Available in every project")),
        "space" => (
            pick(locale, "Espaços", "Spaces"),
            pick(locale, "Disponíveis nos projetos do espaço", "Available in the projects of the space"),
        ),
        _ => (pick(locale, "Projetos", "Projects"), pick(locale, "Disponíveis só no projeto", "Available only in the project")),
    }
}

fn describe_removed_place(level: &str, locale: &str) -> &'static str {
    match level {
        "space" => pick(locale, "Espaço removido", "Space removed"),
        _ => pick(locale, "Projeto removido", "Project removed"),
    }
}

struct SecretRow<'a> {
    index: usize,
    secret: &'a SavedSecret,
    scopes: &'a [SecretScope],
}

impl Secrets {
    fn render_secret(&self, SecretRow { index, secret, scopes }: SecretRow<'_>, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.model.read(cx).store.locale().to_owned();
        let locale_code = locale.as_str();
        let identity = secret.identity.clone();
        let place = scopes.iter().find(|place| place.holds(&identity));
        let place_badge = match place {
            Some(place) if place.label.is_empty() => None,
            Some(place) => Some(ui::badge(place.label.clone(), theme.muted, theme)),
            None => Some(ui::badge(describe_removed_place(&identity.scope, locale_code), theme.warning, theme)),
        };
        let place_name = match place {
            Some(place) => describe_secret_scope(&place.scope, &place.label, locale_code),
            None => describe_removed_place(&identity.scope, locale_code).to_owned(),
        };
        let destinations = secret.destinations.iter().map(|destination| readable_destination(destination)).collect::<Vec<_>>().join("\n");
        let last_use = ui::note(describe_use(secret, locale_code), theme)
            .id(("secret-use", index))
            .truncate()
            .when(!destinations.is_empty(), |last_use| last_use.tooltip(ui::wrapped_tooltip(destinations, theme)));
        let name = div().min_w_0().truncate().font_family(theme.mono.clone()).font_weight(FontWeight::MEDIUM).child(identity.name.clone());
        let (edited, removed) = (identity.clone(), identity);
        let edit = ui::icon_action(
            ("secret-edit", index),
            IconButtonLabel {
                name: "Pencil",
                label: pick(locale_code, "Editar segredo", "Edit secret"),
                is_disabled: self.is_busy,
                theme,
            },
            cx.listener(move |this, _, window, cx| this.open_form(Some(edited.clone()), window, cx)),
        );
        let remove = ui::icon_action(
            ("secret-remove", index),
            IconButtonLabel {
                name: "Trash2",
                label: pick(locale_code, "Remover segredo", "Remove secret"),
                is_disabled: self.is_busy,
                theme,
            },
            cx.listener(move |this, _, window, cx| this.confirm_removal(removed.clone(), place_name.clone(), window, cx)),
        );
        div()
            .flex()
            .items_center()
            .gap(px(16.))
            .px(px(16.))
            .py(px(12.))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(2.))
                    .child(div().flex().items_center().gap(px(8.)).child(name).children(place_badge))
                    .child(last_use),
            )
            .child(div().flex().flex_shrink_0().gap(px(4.)).child(edit).child(remove))
    }

    fn render_level(&self, level: &str, saved: &SavedSecrets, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        let secrets: Vec<(usize, &SavedSecret)> =
            saved.secrets.iter().enumerate().filter(|(_, secret)| secret.identity.scope == level).collect();
        if secrets.is_empty() {
            return None;
        }
        let (title, reach) = describe_level(level, self.model.read(cx).store.locale());
        let header = ui::panel_header(title, Some(secrets.len()), theme).px(px(16.)).child(ui::note(reach, theme));
        let last_position = secrets.len() - 1;
        let rows: Vec<Div> = secrets
            .into_iter()
            .enumerate()
            .map(|(position, (index, secret))| {
                self.render_secret(SecretRow { index, secret, scopes: &saved.scopes }, theme, cx)
                    .when(position < last_position, |row| row.border_b_1().border_color(theme.line_subtle))
            })
            .collect();
        Some(ui::panel(theme).child(header).children(rows))
    }

    fn render_toolbar(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let purpose = pick(
            locale,
            "Os agentes podem pedir para usar estes segredos. Você autoriza cada uso, e os valores ficam no cofre do sistema.",
            "Agents can ask to use these secrets. You authorize each use, and the values stay in the system keychain.",
        );
        let add = ui::button_with_icon("secret-add", "Plus", pick(locale, "Adicionar segredo", "Add secret"))
            .primary()
            .disabled(self.is_busy || self.saved.is_none())
            .on_click(cx.listener(|this, _, window, cx| this.open_form(None, window, cx)));
        div()
            .flex()
            .items_center()
            .gap(px(24.))
            .child(ui::note(purpose, theme).flex_1().min_w_0())
            .child(div().flex_shrink_0().child(add))
    }

    fn render_server_credentials(&self, servers: &[ServerCredentials], locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        let last_position = servers.len().checked_sub(1)?;
        let title = pick(locale, "Credenciais de servidores MCP", "MCP server credentials");
        let manage = ui::button("secrets-manage-servers", pick(locale, "Gerenciar em Extensões", "Manage in Extensions"))
            .on_click(cx.listener(|this, _, _, cx| this.model.update(cx, |model, cx| model.navigate("plugins", cx))));
        let rows = servers.iter().enumerate().map(|(position, server)| {
            ui::row(server.server.clone(), None, theme)
                .child(ui::mono(server.keys.join(" · "), theme))
                .when(position == last_position, |row| row.border_b_0())
        });
        Some(ui::panel(theme).child(ui::panel_header(title, Some(servers.len()), theme).px(px(16.)).child(manage)).children(rows))
    }

    fn render_failure(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let retry = ui::button("secrets-retry", pick(locale, "Tentar novamente", "Try again"))
            .disabled(self.is_busy)
            .on_click(cx.listener(|this, _, window, cx| this.reload(window, cx)));
        let explanation = pick(locale, "Não foi possível ler os segredos salvos.", "Could not read the saved secrets.");
        div()
            .flex()
            .flex_col()
            .items_center()
            .gap(px(12.))
            .child(art::spot(Art::Error, true, theme))
            .child(div().text_color(theme.error).child(explanation))
            .child(retry)
    }
}

fn render_empty(locale: &str, theme: &Theme) -> Div {
    let title = pick(locale, "Nenhum segredo salvo", "No saved secrets");
    let explanation = pick(
        locale,
        "Adicione um aqui ou escolha Salvar quando um agente pedir um segredo.",
        "Add one here, or choose Save when an agent asks for a secret.",
    );
    ui::panel(theme).child(
        art::empty_state(EmptyState { art: Art::Conversation, title, text: Some(explanation.into()), is_compact: true }, theme)
            .h_auto(),
    )
}

impl Render for Secrets {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale().to_owned();
        let page = div().flex().flex_col().gap(px(16.)).child(self.render_toolbar(&locale, &theme, cx));
        let Some(saved) = self.saved.clone() else {
            return if self.has_failed {
                page.child(self.render_failure(&locale, &theme, cx))
            } else {
                page.child(ui::skeleton(64., &theme))
            };
        };
        let levels: Vec<Div> = SCOPE_LEVELS.iter().filter_map(|level| self.render_level(level, &saved, &theme, cx)).collect();
        page.when(saved.secrets.is_empty(), |page| page.child(render_empty(&locale, &theme)))
            .children(levels)
            .children(self.render_server_credentials(&saved.server_credentials, &locale, &theme, cx))
    }
}

#[cfg(test)]
mod tests {
    use super::{SavedSecret, SavedSecrets, describe_use};
    use serde_json::json;

    #[test]
    fn reads_saved_secrets_of_every_scope_and_sends_the_identity_without_an_empty_scope_id() {
        let saved: SavedSecrets = serde_json::from_value(json!({
            "secrets": [
                {"name": "DEPLOY_KEY", "scope": "project", "scopeId": "shop", "scopeLabel": "shop", "createdAt": "2026-01-01T00:00:00Z", "destinations": ["Local"]},
                {"name": "GITHUB_TOKEN", "scope": "global", "scopeLabel": "", "createdAt": "2026-01-01T00:00:00Z", "lastUsedAt": "2026-01-02T00:00:00Z", "destinations": []}
            ],
            "scopes": [{"scope": "global", "label": ""}, {"scope": "project", "scopeId": "shop", "label": "shop"}],
            "serverCredentials": [{"server": "linear", "keys": ["Authorization"]}]
        }))
        .unwrap();
        assert_eq!(json!(saved.secrets[1].identity), json!({"name": "GITHUB_TOKEN", "scope": "global"}));
        assert_eq!(json!(saved.scopes[1]), json!({"scope": "project", "scopeId": "shop"}));
        assert!(saved.scopes[1].holds(&saved.secrets[0].identity) && !saved.scopes[0].holds(&saved.secrets[0].identity));
    }

    #[test]
    fn the_last_use_hides_the_machine_id_and_counts_the_other_destinations() {
        let used = |destinations: &[&str]| -> SavedSecret {
            serde_json::from_value(json!({"name": "TOKEN", "scope": "global", "destinations": destinations})).unwrap()
        };
        let machine = "SSH · root@example.com · ssh-6d7df3b4";
        assert_eq!(describe_use(&used(&[]), "en").as_ref(), "Not used yet");
        assert_eq!(describe_use(&used(&[machine]), "en").as_ref(), "Not used yet · SSH · root@example.com");
        assert_eq!(describe_use(&used(&[machine, "Local", "https://example.com/"]), "en").as_ref(), "Not used yet · SSH · root@example.com and 2 more");
    }
}
