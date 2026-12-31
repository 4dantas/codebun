use crate::screens::files::IconToggle;
use super::*;
use crate::design::{i18n::pick, kit};
use crate::screens::files::{model::language_label, set_editor_preferences, ui::toggle_icon_button};
use serde::Serialize;

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Overrides {
    tabs: Option<bool>,
    width: Option<usize>,
    format: Option<bool>,
    organize_imports: Option<bool>,
    fix_all: Option<bool>,
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Scope {
    Project,
    Language,
}

#[derive(Clone, Copy)]
pub(super) struct Options {
    pub indent: Indent,
    pub format: bool,
    pub organize_imports: bool,
    pub fix_all: bool,
}

impl Options {
    fn with_overrides(mut self, changes: &Overrides) -> Self {
        self.indent.tabs = changes.tabs.unwrap_or(self.indent.tabs);
        self.indent.width = changes.width.filter(|width| matches!(width, 2 | 4 | 8)).unwrap_or(self.indent.width);
        self.format = changes.format.unwrap_or(self.format);
        self.organize_imports = changes.organize_imports.unwrap_or(self.organize_imports);
        self.fix_all = changes.fix_all.unwrap_or(self.fix_all);
        self
    }
}

impl FileTab {
    fn scope_key(&self, scope: Scope) -> String {
        let language = (scope == Scope::Language).then(|| language(&self.name)).flatten();
        json!([self.project_key, language]).to_string()
    }

    fn scoped_options(&self, scope: Scope, cx: &App) -> Options {
        let preferences = cx.try_global::<EditorPreferences>();
        let mut options = Options {
            indent: self.detected_indent,
            format: preferences.is_some_and(|prefs| prefs.format_on_save),
            organize_imports: false,
            fix_all: false,
        };
        for level in [Scope::Project, Scope::Language] {
            if let Some(changes) = preferences.and_then(|prefs| prefs.scopes.get(&self.scope_key(level))) {
                options = options.with_overrides(changes);
            }
            if level == scope { break }
        }
        options
    }

    pub(super) fn options(&self, cx: &App) -> Options {
        self.scoped_options(Scope::Language, cx)
    }

    pub(super) fn options_button(&self, locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let label = pick(locale, "Indentação e ações ao salvar", "Indentation and save actions");
        toggle_icon_button(
            IconToggle { id: "editor-options", icon_name: "SlidersHorizontal", label, is_selected: self.options_scope.is_some() },
            theme,
        )
        .on_click(cx.listener(|tab, _, _, cx| {
            tab.options_scope = tab.options_scope.is_none().then_some(Scope::Project);
            cx.notify();
        }))
    }

    pub(super) fn options_bar(&self, locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        let scope = self.options_scope.filter(|_| self.mode != Mode::Preview && self.editable())?;
        let options = self.scoped_options(scope, cx);
        let project = pick(locale, "Projeto", "Project");
        let mut bar = div()
            .flex()
            .flex_wrap()
            .flex_shrink_0()
            .items_center()
            .justify_end()
            .px(px(8.))
            .gap(px(4.))
            .bg(theme.surface)
            .border_t_1()
            .border_color(theme.line_subtle)
            .text_size(theme.text_xs.size)
            .text_color(theme.muted)
            .child(
                toggle_icon_button(
                    IconToggle {
                        id: "options-project",
                        icon_name: "Folder",
                        label: project,
                        is_selected: scope == Scope::Project,
                    },
                    theme,
                )
                .on_click(cx.listener(|tab, _, _, cx| {
                    tab.options_scope = Some(Scope::Project);
                    cx.notify();
                })),
            );
        if let Some(label) = language_label(&self.name) {
            bar = bar.child(
                toggle_icon_button(
                    IconToggle { id: "options-language", icon_name: "Code2", label, is_selected: scope == Scope::Language },
                    theme,
                )
                .on_click(cx.listener(|tab, _, _, cx| {
                    tab.options_scope = Some(Scope::Language);
                    cx.notify();
                })),
            );
        }
        let caption = if scope == Scope::Project { project } else { language_label(&self.name).unwrap_or(project) };
        let key = self.scope_key(scope);
        Some(bar.child(div().mr(px(8.)).child(caption))
            .children(option_controls(options, locale, theme, cx))
            .child(kit::icon_button("reset-options", "RotateCcw", pick(locale, "Restaurar padrões deste escopo", "Reset this scope"), theme)
                .on_click(move |_, _, cx| set_editor_preferences(cx, |prefs| { Rc::make_mut(&mut prefs.scopes).remove(&key); })))
            .child(kit::icon_button("close-options", "X", pick(locale, "Fechar", "Close"), theme)
                .on_click(cx.listener(|tab, _, window, cx| { tab.options_scope = None; tab.focus(window, cx); cx.notify(); }))))
    }
}

fn option_controls(options: Options, locale: &'static str, theme: &Theme, cx: &mut Context<FileTab>) -> Vec<AnyElement> {
    let toggle = |id, icon: &str, label, enabled, change: fn(&mut Overrides, bool)| {
        toggle_icon_button(IconToggle { id, icon_name: icon, label, is_selected: enabled }, theme)
            .on_click(cx.listener(move |tab, _, _, cx| {
                tab.change_option(cx, |settings| change(settings, !enabled));
            }))
            .into_any_element()
    };
    let width = options.indent.width;
    let tabs = pick(locale, "Usar tabulações", "Indent with tabs");
    let format = pick(locale, "Formatar ao salvar", "Format on save");
    let imports = pick(locale, "Organizar imports ao salvar", "Organize imports on save");
    let fixes = pick(locale, "Aplicar correções ao salvar", "Fix all on save");
    let accent = theme.accent;
    let label = pick(locale, "Alterar largura da indentação", "Change indentation width");
    vec![
        toggle("use-tabs", "ArrowRight", tabs, options.indent.tabs, |settings, enabled| settings.tabs = Some(enabled)),
        div().id("indent-width").role(Role::Button).tab_index(0).aria_label(format!("{label} ({width})")).tooltip(crate::design::key_badge::tooltip(label))
            .cursor_pointer().rounded(theme.radius_md).border_1().border_color(transparent_black()).focus_visible(move |style| style.border_color(accent)).px(px(6.)).hover(|style| style.bg(theme.hover)).child(width.to_string())
            .on_click(cx.listener(move |tab, _, _, cx| tab.change_option(cx, |settings| {
                settings.width = Some(match width { 2 => 4, 4 => 8, _ => 2 });
            }))).into_any_element(),
        toggle("format-on-save", "FileCode", format, options.format, |settings, enabled| settings.format = Some(enabled)),
        toggle("organize-on-save", "ArrowDownUp", imports, options.organize_imports, |settings, enabled| settings.organize_imports = Some(enabled)),
        toggle("fix-on-save", "ListChecks", fixes, options.fix_all, |settings, enabled| settings.fix_all = Some(enabled)),
    ]
}

impl FileTab {
    fn change_option(&self, cx: &mut App, change: impl FnOnce(&mut Overrides)) {
        let Some(scope) = self.options_scope else { return };
        let key = self.scope_key(scope);
        set_editor_preferences(cx, |prefs| change(Rc::make_mut(&mut prefs.scopes).entry(key).or_default()));
    }
}

#[cfg(test)]
mod tests {
    use super::{Indent, Options, Overrides};

    #[test]
    fn language_overrides_only_explicit_settings_and_preserves_project_defaults() {
        let defaults = Options {
            indent: Indent { width: 2, tabs: false },
            format: false,
            fix_all: false,
            organize_imports: false,
        };
        let project = defaults.with_overrides(&Overrides { tabs: Some(true), format: Some(true), ..Default::default() });
        let language: Overrides = serde_json::from_str(r#"{"width":4,"format":false,"organizeImports":true}"#).unwrap();
        let effective = project.with_overrides(&language);
        assert_eq!(effective.indent, Indent { width: 4, tabs: true });
        assert!(!effective.format && effective.organize_imports && !effective.fix_all);
        assert!(project.format && !project.organize_imports);
        assert_eq!(project.with_overrides(&Overrides { width: Some(0), ..Default::default() }).indent.width, 2);
    }
}
