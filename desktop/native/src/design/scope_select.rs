use gpui_kit::component::button::Button;
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::component::{Disableable as _, Side};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;

const SELECT_WIDTH: Pixels = px(208.);
const LIST_MIN_WIDTH: Pixels = px(240.);
const LIST_MAX_WIDTH: Pixels = px(360.);
const LIST_ITEM_MAX_WIDTH: Pixels = px(304.);
const LIST_MAX_HEIGHT: Pixels = px(360.);
const TRIGGER_PADDING: Pixels = px(10.);
const CHOICE_PADDING: Pixels = px(4.);
const ICON_GAP: Pixels = px(8.);

#[derive(Clone)]
pub(crate) struct ScopeChoice<Key> {
    key: Key,
    icon: &'static str,
    title: SharedString,
    name: Option<SharedString>,
    description: Option<SharedString>,
    is_available: bool,
}

impl<Key> ScopeChoice<Key> {
    fn new(key: Key, icon: &'static str, title: impl Into<SharedString>) -> Self {
        Self { key, icon, title: title.into(), name: None, description: None, is_available: true }
    }

    fn named(mut self, name: impl Into<SharedString>) -> Self {
        self.name = Some(name.into()).filter(|name: &SharedString| !name.is_empty());
        self
    }

    fn described(mut self, description: impl Into<SharedString>) -> Self {
        self.description = Some(description.into()).filter(|text: &SharedString| !text.is_empty());
        self
    }

    pub(crate) fn global(key: Key, locale: &str) -> Self {
        Self::new(key, "Globe", pick(locale, "Global", "Global")).described(pick(locale, "Todos os projetos", "All projects"))
    }

    pub(crate) fn space(key: Key, name: impl Into<SharedString>, locale: &str) -> Self {
        Self::new(key, "Layers", pick(locale, "Espaço", "Space")).named(name)
    }

    pub(crate) fn project(key: Key, name: impl Into<SharedString>, locale: &str) -> Self {
        Self::new(key, "Folder", pick(locale, "Projeto", "Project")).named(name)
    }

    pub(crate) fn repository(key: Key, name: impl Into<SharedString>, locale: &str) -> Self {
        Self::new(key, "GitBranch", pick(locale, "Repositório", "Repository")).named(name)
    }

    pub(crate) fn session(key: Key, locale: &str) -> Self {
        Self::new(key, "MessagesSquare", pick(locale, "Sessão", "Session")).described(pick(locale, "Só esta sessão", "Only this session"))
    }

    pub(crate) fn at_level(key: Key, level: &str, name: impl Into<SharedString>, locale: &str) -> Self {
        match level {
            "project" => Self::project(key, name, locale),
            "space" => Self::space(key, name, locale),
            _ => Self::global(key, locale),
        }
    }

    pub(crate) fn all_folders(key: Key, locale: &str) -> Self {
        Self::new(key, "FolderTree", pick(locale, "Todas as pastas", "All folders"))
    }

    pub(crate) fn folder(key: Key, name: impl Into<SharedString>, path: impl Into<SharedString>) -> Self {
        Self::new(key, "Folder", name).described(path)
    }

    pub(crate) fn available(mut self, is_available: bool) -> Self {
        self.is_available = is_available;
        self
    }

    fn full_title(&self) -> SharedString {
        match &self.name {
            Some(name) => format!("{} · {name}", self.title).into(),
            None => self.title.clone(),
        }
    }

    fn accessible_label(&self) -> SharedString {
        match &self.description {
            Some(description) => format!("{} · {description}", self.full_title()).into(),
            None => self.full_title(),
        }
    }

    fn render_current(&self, theme: &Theme) -> Div {
        let title = div().text_color(theme.fg).child(self.title.clone());
        trigger_row(theme)
            .child(kit::icon(self.icon, theme.icon.md, theme.muted))
            .child(if self.name.is_some() { title.flex_shrink_0() } else { title.min_w_0().truncate() })
            .children(self.name.clone().map(|name| div().min_w_0().truncate().text_color(theme.muted).child(format!("· {name}"))))
    }

    fn render_in_list(&self, theme: &Theme) -> Div {
        let detail = self.name.as_ref().or(self.description.as_ref());
        div().flex_1().min_w_0().max_w(LIST_ITEM_MAX_WIDTH).min_h(theme.control.sm).py(CHOICE_PADDING).flex().items_center().gap(ICON_GAP)
            .child(kit::icon(self.icon, theme.icon.md, theme.muted))
            .child(div().flex_1().min_w_0().flex().flex_col()
                .child(div().truncate().text_size(theme.text_base.size).line_height(theme.text_base.line).text_color(theme.fg).child(self.title.clone()))
                .children(detail.cloned().map(|detail| {
                    div().truncate().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(detail)
                })))
            .when(!self.is_available, |row| row.opacity(kit::DISABLED_ICON_BUTTON_OPACITY))
    }
}

pub(crate) fn select_trigger(id: impl Into<ElementId>, label: impl Into<SharedString>, content: impl IntoElement, theme: &Theme) -> Button {
    let label: SharedString = label.into();
    Button::new(id)
        .outline()
        .w_full()
        .min_w_0()
        .h(theme.control.md)
        .px(TRIGGER_PADDING)
        .rounded(theme.radius)
        .accessibility_label(label.clone())
        .tooltip(label)
        .child(
            div().w_full().min_w_0().flex().items_center().gap(ICON_GAP)
                .child(content)
                .child(kit::icon("ChevronDown", theme.icon.sm, theme.muted)),
        )
}

pub(crate) struct ScopeSelect<Key> {
    id: &'static str,
    label: &'static str,
    placeholder: &'static str,
    choices: Vec<ScopeChoice<Key>>,
    selected: Option<Key>,
    is_disabled: bool,
}

impl<Key: Clone + PartialEq + 'static> ScopeSelect<Key> {
    pub(crate) fn new(id: &'static str, label: &'static str, choices: Vec<ScopeChoice<Key>>, selected: impl Into<Option<Key>>) -> Self {
        Self { id, label, placeholder: "", choices, selected: selected.into(), is_disabled: false }
    }

    pub(crate) fn placeholder(mut self, placeholder: &'static str) -> Self {
        self.placeholder = placeholder;
        self
    }

    pub(crate) fn disabled(mut self, is_disabled: bool) -> Self {
        self.is_disabled = is_disabled;
        self
    }

    pub(crate) fn render(self, theme: &Theme, on_pick: impl Fn(Key, &mut Window, &mut App) + Clone + 'static) -> Div {
        div().w(theme.scale_with_text(SELECT_WIDTH)).max_w_full().child(self.render_filling_width(theme, on_pick))
    }

    pub(crate) fn render_filling_width(self, theme: &Theme, on_pick: impl Fn(Key, &mut Window, &mut App) + Clone + 'static) -> Div {
        let current = self.current_choice();
        let shown = current.map_or_else(|| self.placeholder.into(), ScopeChoice::full_title);
        let content = current.map_or_else(|| render_placeholder(self.placeholder, theme), |choice| choice.render_current(theme));
        let trigger = select_trigger(self.id, format!("{}: {shown}", self.label), content, theme).disabled(self.is_disabled);
        let list = trigger.dropdown_menu(move |menu, _, _| {
            let menu = menu.scrollable(true).min_w(LIST_MIN_WIDTH).max_w(LIST_MAX_WIDTH).max_h(LIST_MAX_HEIGHT).check_side(Side::Right);
            self.choices.iter().fold(menu, |menu, choice| {
                menu.item(choice_item(choice.clone(), self.selected.as_ref() == Some(&choice.key), on_pick.clone()))
            })
        });
        kit::dialog_control().w_full().min_w_0().child(list)
    }

    fn current_choice(&self) -> Option<&ScopeChoice<Key>> {
        self.choices.iter().find(|choice| self.selected.as_ref() == Some(&choice.key))
    }
}

fn trigger_row(theme: &Theme) -> Div {
    div().flex_1().min_w_0().flex().items_center().gap(ICON_GAP).text_size(theme.text_base.size).line_height(theme.text_base.line)
}

fn render_placeholder(placeholder: &'static str, theme: &Theme) -> Div {
    trigger_row(theme).text_color(theme.muted).child(div().min_w_0().truncate().child(placeholder))
}

fn choice_item<Key: Clone + 'static>(
    choice: ScopeChoice<Key>,
    is_selected: bool,
    on_pick: impl Fn(Key, &mut Window, &mut App) + 'static,
) -> PopupMenuItem {
    let (label, is_available, key) = (choice.accessible_label(), choice.is_available, choice.key.clone());
    PopupMenuItem::element(move |_, cx| choice.render_in_list(Theme::global(cx)))
        .accessibility_label(label)
        .checked(is_selected)
        .disabled(!is_available)
        .on_click(move |_, window, cx| {
            if !is_selected {
                on_pick(key.clone(), window, cx);
            }
        })
}

#[cfg(test)]
mod tests {
    use core::prelude::rust_2024::test;

    use super::ScopeChoice;

    #[test]
    fn every_level_uses_the_glossary_term_and_names_its_target() {
        let titles = |level: &str, name: &str| {
            let choice = ScopeChoice::at_level((), level, name.to_owned(), "pt");
            (choice.full_title().to_string(), choice.accessible_label().to_string())
        };
        assert_eq!(titles("global", ""), ("Global".into(), "Global · Todos os projetos".into()));
        assert_eq!(titles("space", "Trabalho"), ("Espaço · Trabalho".into(), "Espaço · Trabalho".into()));
        assert_eq!(titles("project", "loja"), ("Projeto · loja".into(), "Projeto · loja".into()));
        assert_eq!(titles("project", ""), ("Projeto".into(), "Projeto".into()));
    }

    #[test]
    fn folders_show_their_name_and_keep_the_path_for_the_list() {
        let folder = ScopeChoice::folder("api", "api", "/work/api").available(false);
        assert_eq!(folder.full_title(), "api");
        assert_eq!(folder.accessible_label(), "api · /work/api");
        assert!(!folder.is_available);
    }
}
