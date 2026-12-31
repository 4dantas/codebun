use crate::design::WindowScope;
use crate::screens::settings::ui::SettingsRequest;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::notification::Notification;
use gpui_kit::component::{Disableable as _, WindowExt as _};
use gpui_kit::*;
use serde_json::{Value, json};

use super::super::ui;
use super::{SavedSecrets, SecretIdentity, SecretScope, Secrets};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::scope_select::{ScopeChoice, ScopeSelect};
use crate::design::theme::Theme;
use crate::host::model::Model;
use crate::screens::extensions::ui::{field, line};
use crate::shell::dialogs::questions::normalize_secret_name;

const FORM_WIDTH: Pixels = px(440.);

#[derive(Default)]
struct SecretDraft {
    edited: Option<SecretIdentity>,
    name: String,
    secret: String,
    place: Option<SecretScope>,
}

impl SecretDraft {
    fn identity(&self) -> Option<SecretIdentity> {
        let place = self.place.as_ref()?;
        let name = match &self.edited {
            Some(edited) => edited.name.clone(),
            None => normalize_secret_name(&self.name)?,
        };
        Some(SecretIdentity { name, scope: place.scope.clone(), scope_id: place.scope_id.clone() })
    }

    fn find_conflict(&self, saved: &[SecretIdentity]) -> Option<SecretIdentity> {
        self.identity().filter(|identity| self.edited.as_ref() != Some(identity) && saved.contains(identity))
    }

    fn build_request(&self, saved: &[SecretIdentity]) -> Option<(&'static str, Value)> {
        let identity = self.identity()?;
        let has_secret = !self.secret.trim().is_empty();
        if self.find_conflict(saved).is_some() {
            return None;
        }
        let Some(edited) = &self.edited else {
            let mut input = json!(identity);
            input["secret"] = json!(self.secret);
            return has_secret.then_some(("savedSecretAdd", input));
        };
        if !has_secret && *edited == identity {
            return None;
        }
        let mut input = json!(edited);
        input["destination"] = json!(self.place);
        if has_secret {
            input["secret"] = json!(self.secret);
        }
        Some(("savedSecretEdit", input))
    }
}

pub(super) struct SecretForm {
    model: Entity<Model>,
    screen: WeakEntity<Secrets>,
    edited: Option<SecretIdentity>,
    saved: Vec<SecretIdentity>,
    scopes: Vec<SecretScope>,
    scope_index: Option<usize>,
    name: Entity<InputState>,
    secret: Entity<InputState>,
    is_saving: bool,
    save_error: Option<String>,
    _changes: [Subscription; 2],
}

pub(super) fn open_secret_form(
    screen: &Secrets,
    saved: &SavedSecrets,
    edited: Option<SecretIdentity>,
    WindowScope { window, cx }: WindowScope<'_, Context<'_, Secrets>>,
) {
    let model = screen.model.clone();
    let locale = model.read(cx).store.locale().to_owned();
    let title: SharedString = match &edited {
        Some(identity) => pick(&locale, "Editar {name}", "Edit {name}").replace("{name}", &identity.name).into(),
        None => pick(&locale, "Adicionar segredo", "Add secret").into(),
    };
    let screen = cx.weak_entity();
    let form = cx.new(|cx| SecretForm::new(model, SecretEdition { screen, saved, edited }, window, cx));
    let first_field = if form.read(cx).edited.is_some() { &form.read(cx).secret } else { &form.read(cx).name };
    let focus = first_field.focus_handle(cx);
    window.open_dialog(cx, move |dialog, _, cx| {
        let (submitted_form, cancelled_form) = (form.downgrade(), form.downgrade());
        dialog
            .w(Theme::global(cx).scale_with_text(FORM_WIDTH))
            .title(title.clone())
            .on_ok(move |_, window, cx| {
                let _ = submitted_form.update(cx, |form, cx| form.save(window, cx));
                false
            })
            .on_cancel(move |_, _, cx| cancelled_form.upgrade().is_none_or(|form| !form.read(cx).is_saving))
            .child(AnyView::from(form.clone()))
    });
    window.on_next_frame(move |window, cx| focus.focus(window, cx));
}

struct SecretEdition<'a> {
    screen: WeakEntity<Secrets>,
    saved: &'a SavedSecrets,
    edited: Option<SecretIdentity>,
}

impl SecretForm {
    fn new(
        model: Entity<Model>,
        SecretEdition { screen, saved, edited }: SecretEdition<'_>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let scope_index = match &edited {
            Some(identity) => saved.scopes.iter().position(|place| place.holds(identity)),
            None => {
                let project_id = model.read(cx).store.workspace_scope().id().to_owned();
                saved.scopes.iter().position(|place| place.scope == "project" && place.scope_id.as_deref() == Some(&project_id))
            }
        };
        let name = cx.new(|cx| InputState::new(window, cx).placeholder("DEPLOY_KEY"));
        let secret = cx.new(|cx| InputState::new(window, cx).masked(true));
        let _changes = [&name, &secret].map(|input| {
            cx.subscribe(input, |form, _, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    form.save_error = None;
                    cx.notify();
                }
            })
        });
        Self {
            model,
            screen,
            edited,
            saved: saved.secrets.iter().map(|secret| secret.identity.clone()).collect(),
            scopes: saved.scopes.clone(),
            scope_index,
            name,
            secret,
            is_saving: false,
            save_error: None,
            _changes,
        }
    }

    fn read_draft(&self, cx: &App) -> SecretDraft {
        SecretDraft {
            edited: self.edited.clone(),
            name: self.name.read(cx).value().to_string(),
            secret: self.secret.read(cx).value().to_string(),
            place: self.scope_index.and_then(|index| self.scopes.get(index)).cloned(),
        }
    }

    fn save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.is_saving {
            return;
        }
        let Some((command, input)) = self.read_draft(cx).build_request(&self.saved) else { return };
        self.is_saving = true;
        self.save_error = None;
        ui::request(SettingsRequest { model: &self.model, command, input }, window, cx, |form, answer, window, cx| {
            form.is_saving = false;
            match answer {
                Ok(saved) => form.finish(saved, window, cx),
                Err(error) => form.save_error = Some(error),
            }
        });
        cx.notify();
    }

    fn finish(&self, saved: Value, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.model.read(cx).store.locale();
        let notice = if self.edited.is_some() {
            pick(locale, "Segredo salvo.", "Secret saved.")
        } else {
            pick(locale, "Segredo adicionado.", "Secret added.")
        };
        window.close_dialog(cx);
        window.push_notification(Notification::info(notice), cx);
        let _ = self.screen.update(cx, |screen, cx| screen.show_saved(saved, cx));
    }
}

fn describe_reach(scope: &str, locale: &str) -> &'static str {
    match scope {
        "global" => pick(locale, "Agentes de qualquer projeto podem pedir este segredo.", "Agents of any project can ask for this secret."),
        "space" => pick(
            locale,
            "Agentes dos projetos deste espaço podem pedir este segredo.",
            "Agents of the projects in this space can ask for this secret.",
        ),
        _ => pick(locale, "Só agentes deste projeto podem pedir este segredo.", "Only agents of this project can ask for this secret."),
    }
}

impl SecretForm {
    fn render_name(&self, draft: &SecretDraft, locale: &str, theme: &Theme) -> Div {
        let label = pick(locale, "Nome", "Name");
        let typed = draft.name.trim();
        let hint = match normalize_secret_name(typed) {
            None if !typed.is_empty() => line(
                pick(locale, "Comece com uma letra e use letras, números e _.", "Start with a letter and use letters, digits and _."),
                theme.error,
                theme,
            ),
            Some(name) if name != typed => {
                ui::note(pick(locale, "Será salvo como {name}.", "Will be saved as {name}.").replace("{name}", &name), theme)
            }
            _ => ui::note(
                pick(locale, "Os agentes veem este nome ao pedir o segredo.", "Agents see this name when they ask for the secret."),
                theme,
            ),
        };
        let input = Input::new(&self.name).disabled(self.is_saving).aria_label(label);
        field(label, div().font_family(theme.mono.clone()).child(input), theme).child(hint)
    }

    fn render_secret(&self, locale: &str, theme: &Theme) -> Div {
        let is_editing = self.edited.is_some();
        let label = if is_editing {
            pick(locale, "Novo valor (opcional)", "New value (optional)")
        } else {
            pick(locale, "Valor do segredo", "Secret value")
        };
        let hint = if is_editing {
            pick(locale, "Deixe vazio para manter o valor atual.", "Leave it empty to keep the current value.")
        } else {
            pick(locale, "Uma linha só. Quebras de linha são removidas ao colar.", "A single line. Line breaks are removed when you paste.")
        };
        let input = Input::new(&self.secret).mask_toggle().disabled(self.is_saving).aria_label(label);
        field(label, input, theme).child(ui::note(hint, theme))
    }

    fn render_place(&self, draft: &SecretDraft, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let label = pick(locale, "Disponível em", "Available in");
        let form = cx.weak_entity();
        let choices = self.scopes.iter().enumerate()
            .map(|(index, place)| ScopeChoice::at_level(index, &place.scope, place.label.clone(), locale))
            .collect();
        let select = ScopeSelect::new("secret-form-place", label, choices, self.scope_index)
            .placeholder(pick(locale, "Escolher…", "Choose…"))
            .disabled(self.is_saving)
            .render_filling_width(theme, move |index, _, cx| {
                let _ = form.update(cx, |form, cx| {
                    form.scope_index = Some(index);
                    form.save_error = None;
                    cx.notify();
                });
            });
        let hint = match (draft.find_conflict(&self.saved), &draft.place) {
            (Some(conflict), _) => Some(line(
                pick(locale, "{name} já existe neste lugar.", "{name} already exists in this place.").replace("{name}", &conflict.name),
                theme.error,
                theme,
            )),
            (None, Some(place)) => Some(ui::note(describe_reach(&place.scope, locale), theme)),
            (None, None) => None,
        };
        field(label, select, theme).children(hint)
    }

    fn render_actions(&self, can_save: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let save = if self.edited.is_some() { pick(locale, "Salvar", "Save") } else { pick(locale, "Adicionar", "Add") };
        kit::dialog_controls()
            .justify_end()
            .pt(px(4.))
            .child(
                ui::button("secret-form-cancel", pick(locale, "Cancelar", "Cancel"))
                    .disabled(self.is_saving)
                    .on_click(|_, window, cx| window.close_dialog(cx)),
            )
            .child(
                ui::primary("secret-form-save", save)
                    .disabled(self.is_saving || !can_save)
                    .loading(self.is_saving)
                    .on_click(cx.listener(|form, _, window, cx| form.save(window, cx))),
            )
    }
}

impl Render for SecretForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale().to_owned();
        let draft = self.read_draft(cx);
        let can_save = draft.build_request(&self.saved).is_some();
        let name = self.edited.is_none().then(|| self.render_name(&draft, &locale, &theme));
        div()
            .flex()
            .flex_col()
            .gap(px(16.))
            .pt(px(4.))
            .children(name)
            .child(self.render_secret(&locale, &theme))
            .child(self.render_place(&draft, &locale, &theme, cx))
            .children(self.save_error.clone().map(|error| line(error, theme.error, &theme)))
            .child(self.render_actions(can_save, &locale, cx))
    }
}

#[cfg(test)]
mod tests {
    use super::{SecretDraft, SecretIdentity, SecretScope};
    use serde_json::json;

    fn identity(name: &str, scope: &str, scope_id: Option<&str>) -> SecretIdentity {
        SecretIdentity { name: name.into(), scope: scope.into(), scope_id: scope_id.map(str::to_owned) }
    }

    fn place(scope: &str, scope_id: Option<&str>) -> Option<SecretScope> {
        Some(SecretScope { scope: scope.into(), scope_id: scope_id.map(str::to_owned), label: "shop".into() })
    }

    #[test]
    fn a_new_secret_needs_a_name_a_value_and_a_free_place() {
        let saved = [identity("DEPLOY_KEY", "global", None)];
        let draft = |name: &str, secret: &str, place| SecretDraft { edited: None, name: name.into(), secret: secret.into(), place };
        assert_eq!(draft("deploy key", " ", place("project", Some("shop"))).build_request(&saved), None);
        assert_eq!(draft("2fa", "value", place("project", Some("shop"))).build_request(&saved), None);
        assert_eq!(draft("deploy key", "value", None).build_request(&saved), None);
        assert_eq!(draft("deploy key", "value", place("global", None)).build_request(&saved), None);
        assert_eq!(
            draft("deploy key", "value", place("project", Some("shop"))).build_request(&saved),
            Some(("savedSecretAdd", json!({"name": "DEPLOY_KEY", "scope": "project", "scopeId": "shop", "secret": "value"})))
        );
    }

    #[test]
    fn an_edit_sends_only_what_changed_and_never_overwrites_another_secret() {
        let edited = identity("TOKEN", "project", Some("shop"));
        let saved = [edited.clone(), identity("TOKEN", "global", None)];
        let draft = |secret: &str, place| SecretDraft { edited: Some(edited.clone()), secret: secret.into(), place, ..Default::default() };
        assert_eq!(draft("", place("project", Some("shop"))).build_request(&saved), None);
        assert_eq!(draft("value", place("global", None)).build_request(&saved), None);
        let (command, input) = draft("", place("space", Some("clients"))).build_request(&saved).unwrap();
        assert_eq!(command, "savedSecretEdit");
        assert_eq!(
            input,
            json!({"name": "TOKEN", "scope": "project", "scopeId": "shop", "destination": {"scope": "space", "scopeId": "clients"}})
        );
        let (_, input) = draft("value", place("project", Some("shop"))).build_request(&saved).unwrap();
        assert_eq!(input["secret"], "value");
    }
}
