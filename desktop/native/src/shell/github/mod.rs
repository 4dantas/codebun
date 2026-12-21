mod accounts;
mod form;
mod settings;
#[cfg(test)]
mod tests;

use gpui_kit::component::WindowExt as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{Disableable as _, Icon};
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;
use crate::host::model::Model;
use crate::host::store::is_machine_session;

use settings::{GitHubSettings, ScopeKind, SettingsScope};

const DIALOG_WIDTH_IN_CONTROLS: f32 = 15.;
const DIALOG_PADDING: Pixels = px(20.);

pub(crate) fn open_space_account(model: Entity<Model>, space_id: &str, window: &mut Window, cx: &mut App) {
    let store = &model.read(cx).store;
    let scope = space_scope(&store.snapshot, space_id, store.locale());
    open_dialog(model, vec![scope], window, cx);
}

pub(crate) fn open_repository_account(model: Entity<Model>, root_id: &str, window: &mut Window, cx: &mut App) {
    let store = &model.read(cx).store;
    let scopes = repository_scopes(&store.snapshot, root_id, store.locale());
    open_dialog(model, scopes, window, cx);
}

fn space_scope(snapshot: &Value, space_id: &str, locale: &str) -> SettingsScope {
    let spaces = snapshot["projectSpaces"]["spaces"].as_array();
    let name = spaces.into_iter().flatten()
        .find(|space| space["id"] == space_id)
        .and_then(|space| space["name"].as_str())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| pick(locale, "Geral", "General"));
    SettingsScope { kind: ScopeKind::Space, name: name.to_owned(), request: json!({ "spaceId": space_id }) }
}

fn repository_scopes(snapshot: &Value, root_id: &str, locale: &str) -> Vec<SettingsScope> {
    let workspace = &snapshot["conversation"]["workspace"];
    let name = workspace["folders"].as_array().into_iter().flatten()
        .find(|folder| folder["id"] == root_id)
        .and_then(|folder| folder["name"].as_str())
        .unwrap_or_default();
    let repository = SettingsScope {
        kind: ScopeKind::Repository,
        name: name.to_owned(),
        request: json!({ "workspaceId": workspace["id"], "rootId": root_id }),
    };
    let space = snapshot["projectSpaces"]["currentId"].as_str()
        .filter(|_| !is_machine_session(snapshot))
        .map(|space_id| space_scope(snapshot, space_id, locale));
    space.into_iter().chain([repository]).collect()
}

fn open_dialog(model: Entity<Model>, scopes: Vec<SettingsScope>, window: &mut Window, cx: &mut App) {
    window.defer(cx, move |window, cx| {
        let settings = cx.new(|cx| GitHubSettings::new(model, scopes, window, cx));
        show_dialog(settings, window, cx);
    });
}

fn show_dialog(settings: Entity<GitHubSettings>, window: &mut Window, cx: &mut App) {
    window.open_dialog(cx, move |dialog, _, cx| {
        let theme = Theme::global(cx);
        let save = settings.clone();
        dialog.centered().p(DIALOG_PADDING).bg(theme.overlay).border_color(theme.line)
            .width(theme.control.md * DIALOG_WIDTH_IN_CONTROLS)
            .overlay_closable(false)
            .title(dialog_title(settings.read(cx).locale(), theme))
            .child(settings.clone())
            .footer(dialog_footer(&settings, cx))
            .on_ok(move |_, window, cx| {
                save.update(cx, |settings, cx| settings.save(window, cx));
                false
            })
    });
}

fn dialog_title(locale: &str, theme: &Theme) -> Div {
    div().flex().items_center().gap(px(10.))
        .child(svg().path("providers/github.svg").size(theme.icon.lg).flex_shrink_0().text_color(theme.fg))
        .child(pick(locale, "Conta do GitHub", "GitHub account"))
}

fn dialog_footer(settings: &Entity<GitHubSettings>, cx: &App) -> Div {
    let theme = Theme::global(cx);
    let view = settings.read(cx);
    let locale = view.locale();
    let (connect, save) = (settings.clone(), settings.clone());
    div().flex().flex_wrap().items_center().gap(px(8.)).pt(px(12.)).border_t_1().border_color(theme.line)
        .child(Button::new("github-connect").ghost()
            .icon(Icon::default().path(kit::icon_path("Plus")))
            .label(pick(locale, "Conectar outra conta", "Connect another account"))
            .disabled(view.is_busy())
            .on_click(move |_, window, cx| connect.update(cx, |settings, cx| settings.connect_account(window, cx))))
        .child(div().flex_1())
        .child(Button::new("github-cancel").label(pick(locale, "Cancelar", "Cancel"))
            .on_click(|_, window, cx| window.close_dialog(cx)))
        .child(Button::new("github-save").primary()
            .icon(Icon::default().path(kit::icon_path("Check")))
            .label(pick(locale, "Salvar", "Save"))
            .disabled(!view.can_save())
            .on_click(move |_, window, cx| save.update(cx, |settings, cx| settings.save(window, cx))))
}
