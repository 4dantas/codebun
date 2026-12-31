use crate::screens::extensions::ui::ButtonStyle;
use std::sync::LazyLock;

use gpui_kit::component::WindowExt as _;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::*;
use icu_normalizer::ComposingNormalizerBorrowed;
use regex::Regex;
use serde_json::{Value, json};

use crate::design::{i18n::pick, theme::Theme};
use crate::host::model::{Model, ModelEvent};

use super::super::hub_components::{form_input, text};
use super::super::settings::show_terminal;
use super::super::{footer, style_dialog};
use super::{
    ExtensionsScreen, Variant, belongs_to_provider, read_account_name, render_account_hint,
    render_account_title, ui,
};

const ACCOUNT_DIALOG_WIDTH: f32 = 438.;

impl ExtensionsScreen {
    pub(super) fn tag_editor(
        &self,
        engine: &str,
        creates_account: bool,
    ) -> impl Fn(&ClickEvent, &mut Window, &mut App) + 'static + use<> {
        let model = self.model.clone();
        let target = AccountTarget {
            engine: engine.to_owned(),
            creates_account,
        };
        move |_, window, cx| {
            let locale = model.read(cx).store.locale();
            let title = if creates_account {
                pick(locale, "Adicionar conta", "Add account")
            } else {
                pick(locale, "Editar tag", "Edit tag")
            };
            let form = cx.new(|cx| AccountForm::new(model.clone(), target.clone(), window, cx));
            let focus = form.read(cx).tag.read(cx).focus_handle(cx);
            window.open_dialog(cx, move |dialog, _, cx| {
                let theme = Theme::global(cx);
                let save_form = form.downgrade();
                let cancel_form = form.downgrade();
                style_dialog(dialog, ACCOUNT_DIALOG_WIDTH, theme)
                    .bg(theme.surface)
                    .border_color(theme.line_strong)
                    .title(div().text_size(theme.text_lg.size).child(title))
                    .on_ok(move |_, window, cx| {
                        let _ = save_form.update(cx, |form, cx| form.save(window, cx));
                        false
                    })
                    .on_cancel(move |_, _, cx| {
                        cancel_form
                            .upgrade()
                            .is_none_or(|form| !form.read(cx).is_saving)
                    })
                    .child(AnyView::from(form.clone()))
            });
            window.on_next_frame(move |window, cx| focus.focus(window, cx));
        }
    }
}

#[derive(Clone)]
struct AccountTarget {
    engine: String,
    creates_account: bool,
}

impl AccountTarget {
    fn read_provider(&self) -> &str {
        self.engine
            .split_once('@')
            .map_or(&self.engine, |(provider, _)| provider)
    }

    fn requires_tag(&self) -> bool {
        self.creates_account || self.read_provider() != self.engine
    }
}

struct AccountForm {
    model: Entity<Model>,
    target: AccountTarget,
    name: String,
    tag: Entity<InputState>,
    is_saving: bool,
    is_tag_edited: bool,
    save_error: Option<String>,
    _tag_changes: Subscription,
    _snapshot_changes: Subscription,
}

impl AccountForm {
    fn new(
        model: Entity<Model>,
        target: AccountTarget,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let store = &model.read(cx).store;
        let locale = store.locale();
        let plugin = store.snapshot["plugins"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|plugin| plugin["id"] == target.engine);
        let name = plugin.map_or_else(|| target.read_provider().to_owned(), read_account_name);
        let initial_tag = plugin
            .filter(|_| !target.creates_account)
            .map(|plugin| text(plugin, "accountTag"))
            .unwrap_or_default();
        let tag = form_input(
            &initial_tag,
            pick(locale, "Ex. Consultoria", "E.g. Consulting"),
            window,
            cx,
        );
        let _tag_changes = cx.subscribe(&tag, |form, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                form.save_error = None;
                form.is_tag_edited = true;
                cx.notify();
            }
        });
        let _snapshot_changes = cx.subscribe(&model, |_, _, event: &ModelEvent, cx| {
            if matches!(event, ModelEvent::Changed(changed) if changed.snapshot) {
                cx.notify();
            }
        });
        Self {
            model,
            target,
            name,
            tag,
            is_saving: false,
            is_tag_edited: false,
            save_error: None,
            _tag_changes,
            _snapshot_changes,
        }
    }

    fn save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let tag = self.tag.read(cx).value();
        let plugins = &self.model.read(cx).store.snapshot["plugins"];
        if self.is_saving || validate_tag(&tag, &self.target, plugins).is_err() {
            return;
        }
        let request = json!({"engine": self.target.engine, "tag": tag.to_string(), "create": self.target.creates_account});
        let answer = self.model.read(cx).call("saveAgentAccount", request, cx);
        self.is_saving = true;
        self.save_error = None;
        cx.spawn_in(window, async move |form, cx| {
            let answer = answer.await;
            let _ = form.update_in(cx, |form, window, cx| {
                form.is_saving = false;
                match answer {
                    Ok(terminal) => {
                        window.close_dialog(cx);
                        if terminal.is_object() {
                            show_terminal(&form.model, terminal["id"].as_str(), cx);
                        }
                    }
                    Err(error) => form.save_error = Some(error),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn render_actions(
        &self,
        locale: &str,
        can_save: bool,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let title = if self.target.creates_account {
            pick(locale, "Salvar e entrar", "Save and sign in")
        } else {
            pick(locale, "Salvar", "Save")
        };
        footer()
            .child(ui::button(
                "cancel-account",
                pick(locale, "Cancelar", "Cancel"),
                ButtonStyle { variant: Variant::Ghost, is_small: false, is_disabled: self.is_saving, theme },
                |_, window, cx| window.close_dialog(cx),
            ))
            .child(ui::button(
                "save-account",
                title,
                ButtonStyle { variant: Variant::Primary, is_small: false, is_disabled: !can_save || self.is_saving, theme },
                cx.listener(|form, _, window, cx| form.save(window, cx)),
            ))
    }

    fn format_hint(&self, spaces: &Value, locale: &str) -> String {
        if !self.target.creates_account {
            return pick(
                locale,
                "A alteração do nome vale para todos os espaços. O login continua o mesmo.",
                "The name change applies to all spaces. The sign-in stays the same.",
            )
            .into();
        }
        if let Some(name) = read_current_space_name(spaces) {
            return pick(locale,
                "O login é feito em um terminal separado. A nova conta começa ativa só no espaço {name}.",
                "Sign-in takes place in a separate terminal. The new account is initially active only in the {name} space.",
            ).replace("{name}", name);
        }
        pick(locale,
            "O login é feito em um terminal separado. A nova conta começa ativa só neste espaço.",
            "Sign-in takes place in a separate terminal. The new account is initially active only in this space.",
        ).into()
    }
}

impl Render for AccountForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let store = &self.model.read(cx).store;
        let locale = store.locale();
        let tag = self.tag.read(cx).value();
        let validation = validate_tag(&tag, &self.target, &store.snapshot["plugins"]);
        let error = self.save_error.clone().or_else(|| {
            validation
                .as_ref()
                .err()
                .filter(|_| self.is_tag_edited)
                .map(|error| error.message(locale, &self.name))
        });
        let preview = render_account_title(
            self.target.read_provider(),
            self.name.clone(),
            tag.trim(),
            &theme,
        )
        .p(px(12.))
        .rounded(theme.radius_md)
        .bg(theme.raised)
        .overflow_hidden();
        let label = if self.target.requires_tag() {
            pick(locale, "Tag obrigatória", "Required tag")
        } else {
            pick(locale, "Tag opcional", "Optional tag")
        };
        let hint = self.format_hint(&store.snapshot["projectSpaces"], locale);
        div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .child(preview)
            .child(
                ui::field(
                    label,
                    Input::new(&self.tag).disabled(self.is_saving),
                    &theme,
                )
                .children(error.map(|message| ui::line(message, theme.error, &theme))),
            )
            .child(
                render_account_hint(hint, &theme)
                    .p(px(10.))
                    .rounded(theme.radius_md)
                    .bg(theme.raised),
            )
            .child(self.render_actions(locale, validation.is_ok(), &theme, cx))
    }
}

fn read_current_space_name(spaces: &Value) -> Option<&str> {
    let current = spaces["currentId"].as_str()?;
    spaces["spaces"]
        .as_array()?
        .iter()
        .find(|space| space["id"] == current)?["name"]
        .as_str()
        .filter(|name| !name.is_empty())
}

#[derive(Debug, PartialEq, Eq)]
enum TagError {
    Missing,
    Invalid,
    Duplicate,
}

impl TagError {
    fn message(&self, locale: &str, provider_name: &str) -> String {
        match self {
            Self::Missing => pick(
                locale,
                "Informe uma tag para esta conta.",
                "Enter a tag for this account.",
            )
            .into(),
            Self::Invalid => pick(
                locale,
                "Use de 1 a 24 caracteres, começando por letra ou número.",
                "Use 1 to 24 characters. Start the tag with a letter or number.",
            )
            .into(),
            Self::Duplicate => pick(
                locale,
                "Essa tag já existe para {provider}.",
                "This tag already exists for {provider}.",
            )
            .replace("{provider}", provider_name),
        }
    }
}

static TAG_PATTERN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._-]{0,23}$").expect("account tag pattern"));

const NEXT_LINE: char = '\u{85}';
const BYTE_ORDER_MARK: char = '\u{feff}';

fn is_trimmed_by_the_host(character: char) -> bool {
    character == BYTE_ORDER_MARK || (character.is_whitespace() && character != NEXT_LINE)
}

fn normalize_tag(tag: &str) -> String {
    ComposingNormalizerBorrowed::new_nfc().normalize(tag.trim_matches(is_trimmed_by_the_host)).into_owned()
}

fn validate_tag(tag: &str, target: &AccountTarget, plugins: &Value) -> Result<(), TagError> {
    let tag = normalize_tag(tag);
    if tag.is_empty() {
        return if target.requires_tag() {
            Err(TagError::Missing)
        } else {
            Ok(())
        };
    }
    if !TAG_PATTERN.is_match(&tag) {
        return Err(TagError::Invalid);
    }
    let lowercase = tag.to_lowercase();
    let is_duplicate = plugins.as_array().into_iter().flatten().any(|plugin| {
        belongs_to_provider(plugin, target.read_provider())
            && (target.creates_account || plugin["id"] != target.engine)
            && plugin["accountTag"]
                .as_str()
                .is_some_and(|existing| normalize_tag(existing).to_lowercase() == lowercase)
    });
    if is_duplicate {
        Err(TagError::Duplicate)
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{AccountTarget, TagError, validate_tag};

    #[test]
    fn tag_format_agrees_with_the_host_on_the_shared_cases() {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("../../../../../../tests/fixtures/account-tags.json")).unwrap();
        let target = AccountTarget { engine: "claude".into(), creates_account: true };
        for (accepted, expected) in [("accepted", Ok(())), ("refused", Err(TagError::Invalid))] {
            for tag in cases[accepted].as_array().unwrap() {
                assert_eq!(validate_tag(tag.as_str().unwrap(), &target, &json!([])), expected, "{tag}");
            }
        }
    }

    #[test]
    fn tag_validation_matches_provider_and_allows_editing_the_same_tag() {
        let plugins = json!([
            {"id": "claude", "accountTag": "Empresa"},
            {"id": "claude@extra", "provider": "claude", "accountTag": "São Paulo"},
            {"id": "codex", "accountTag": "Trabalho"}
        ]);
        let mut target = AccountTarget {
            engine: "claude".into(),
            creates_account: true,
        };
        assert_eq!(
            validate_tag("  ", &target, &plugins),
            Err(TagError::Missing)
        );
        assert_eq!(
            validate_tag(" SÃO PAULO ", &target, &plugins),
            Err(TagError::Duplicate)
        );
        assert_eq!(
            validate_tag("EMPRESA", &target, &plugins),
            Err(TagError::Duplicate)
        );
        assert_eq!(validate_tag("trabalho", &target, &plugins), Ok(()));
        for invalid in ["a/b", "-x", "_x", &"x".repeat(25)] {
            assert_eq!(validate_tag(invalid, &target, &plugins), Err(TagError::Invalid));
        }
        assert_eq!(validate_tag(&"é".repeat(24), &target, &plugins), Ok(()));
        target.creates_account = false;
        assert_eq!(validate_tag("", &target, &plugins), Ok(()));
        assert_eq!(validate_tag("EMPRESA", &target, &plugins), Ok(()));
        target.engine = "claude@extra".into();
        assert_eq!(validate_tag("", &target, &plugins), Err(TagError::Missing));
        assert_eq!(
            validate_tag("EMPRESA", &target, &plugins),
            Err(TagError::Duplicate)
        );
        assert_eq!(validate_tag("são paulo", &target, &plugins), Ok(()));
    }
}
