use crate::design::WindowScope;
use super::*;
use crate::design::scope_select::select_trigger;
use crate::shell::screen_requests::ScreenRequest;

const SPACE_ICONS: [&str; 6] = ["Layers", "FolderTree", "AppWindow", "Code2", "Star", "Folder"];
const SPACE_COLORS: [&str; 6] = ["accent", "blue", "green", "orange", "teal", "red"];
pub(super) const ALL_PROJECTS: &str = "all";
const DEFAULT_SPACE: &str = "default";

fn space_color(color: &str, theme: &Theme) -> Hsla {
    match color {
        "green" => theme.success,
        "orange" => theme.warning,
        "red" => theme.error,
        "blue" => theme.info,
        "teal" => theme.teal,
        _ => theme.accent,
    }
}

impl ProjectSpace {
    pub(super) fn label(&self, locale: &str) -> String {
        if self.name.is_empty() { pick(locale, "Geral", "General").into() } else { self.name.clone() }
    }

    pub(super) fn menu_icon(&self, theme: &Theme) -> Icon {
        Icon::default().path(kit::icon_path(&self.icon)).with_size(theme.icon.md).text_color(space_color(&self.color, theme))
    }
}

fn all_projects_icon(theme: &Theme) -> Icon {
    Icon::default().path(kit::icon_path("Globe")).with_size(theme.icon.md).text_color(theme.muted)
}

impl ProjectSpaces {
    fn shortcut_id(&self, number: usize) -> Option<&str> {
        if number == 0 { return Some(ALL_PROJECTS); }
        self.spaces.get(number - 1).map(|space| space.id.as_str())
    }

    fn selected(&self) -> Option<&ProjectSpace> {
        self.spaces.iter().find(|space| space.id == self.selected_id)
    }
}

impl SessionsView {
    pub fn select_space(&mut self, number: usize, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(id) = self.sidebar_snapshot.project_spaces.shortcut_id(number) {
            self.run_act("spaceSelect", json!({ "id": id }), window, cx);
        }
    }

    pub(super) fn render_space_switcher(&self, cx: &Context<Self>) -> impl IntoElement + use<> {
        let theme = Theme::global(cx);
        let locale = self.sidebar_snapshot.locale.clone();
        let catalogue = self.sidebar_snapshot.project_spaces.clone();
        let selected = catalogue.selected();
        let title = selected.map(|space| space.label(&locale))
            .unwrap_or_else(|| pick(&locale, "Todos os projetos", "All projects").into());
        let icon = selected.map_or("Globe", |space| &space.icon);
        let color = selected.map_or(theme.muted, |space| space_color(&space.color, theme));
        let waiting = selected.is_some() && catalogue.spaces.iter().any(|space| space.waiting && space.id != catalogue.selected_id);
        let view = cx.entity().downgrade();
        let label = pick(&locale, "Alternar espaço", "Switch space");
        let content = div().flex_1().min_w_0().flex().items_center().gap(px(8.))
            .child(kit::icon(icon, theme.icon.md, color))
            .child(div().flex_1().min_w_0().truncate().text_color(theme.fg).font_weight(FontWeight::MEDIUM).child(title))
            .when(waiting, |row| row.child(kit::icon("CircleAlert", theme.icon.sm, theme.warning)));
        select_trigger("space-switcher", label, content, theme).disabled(self.is_busy())
            .dropdown_menu_with_anchor(Anchor::TopLeft, move |menu, window, cx| {
                SpaceMenu { catalogue: catalogue.clone(), locale: locale.clone(), view: view.clone() }.build(menu, window, cx)
            })
    }
}

#[derive(Clone)]
struct SpaceMenu {
    catalogue: ProjectSpaces,
    locale: String,
    view: WeakEntity<SessionsView>,
}

impl SpaceMenu {
    fn build(&self, menu: PopupMenu, window: &mut Window, cx: &mut Context<PopupMenu>) -> PopupMenu {
        let locale = &self.locale;
        let heading = pick(locale, "Espaços", "Spaces");
        let mut menu = menu.min_w(px(264.)).max_w(px(360.)).check_side(Side::Right).item(PopupMenuItem::label(heading));
        for (index, space) in self.catalogue.spaces.iter().enumerate() {
            let count = space.workspace_ids.len();
            let detail = if space.waiting { pick(locale, "Aguardando você", "Waiting for you").into() }
                else if count == 0 { pick(locale, "Adicionar projeto…", "Add project…").into() }
                else { count.to_string() };
            let label = format!("{}  ·  {detail}", space.label(locale));
            menu = menu.item(self.select_item(index + 1, label).icon(space.menu_icon(Theme::global(cx))));
        }
        let create = self.clone();
        let manage = self.clone();
        let orchestrator_view = self.view.clone();
        let view = self.view.clone();
        let menu = menu.item(self.select_item(0, pick(locale, "Todos os projetos", "All projects").into()).icon(all_projects_icon(Theme::global(cx))))
            .separator()
            .item(PopupMenuItem::new(pick(locale, "Criar espaço…", "Create space…"))
                .on_click(move |_, window, cx| create.edit(None, window, cx)));
        menu.submenu(pick(locale, "Gerenciar espaços", "Manage spaces"), window, cx, move |menu, window, cx| {
            manage.management_menu(menu, window, cx)
        })
        .item(PopupMenuItem::new(pick(locale, "Configurar o orquestrador", "Configure the orchestrator"))
            .on_click(move |_, _, cx| {
                let _ = orchestrator_view.update(cx, |sessions, cx| {
                    ScreenRequest::ConfigureSpaceOrchestrator.emit(&sessions.model, cx);
                });
            }))
        .separator()
        .item(PopupMenuItem::new(pick(locale, "Projeto e pastas (F2)", "Project and folders (F2)"))
            .on_click(move |_, window, cx| {
                let _ = view.update(cx, |sessions, cx| sessions.toggle_workspace_menu(window, cx));
            }))
    }

    fn select_item(&self, number: usize, label: String) -> PopupMenuItem {
        let view = self.view.clone();
        let space_id = self.catalogue.shortcut_id(number).unwrap_or(ALL_PROJECTS).to_owned();
        let selected = space_id == self.catalogue.selected_id;
        let shortcut = if number <= 9 { format!("Ctrl+Alt+{number}") } else { String::new() };
        crate::shell::entry(label, shortcut, None, move |window, cx| {
            let _ = view.update(cx, |sessions, cx| sessions.run_act("spaceSelect", json!({ "id": space_id }), window, cx));
        }).checked(selected)
    }

    fn management_menu(&self, mut menu: PopupMenu, window: &mut Window, cx: &mut Context<PopupMenu>) -> PopupMenu {
        for (index, space) in self.catalogue.spaces.iter().enumerate() {
            let actions = self.clone();
            let icon = space.menu_icon(Theme::global(cx));
            menu = menu.submenu_with_icon(Some(icon), space.label(&self.locale), window, cx, move |menu, _, _| {
                actions.space_actions(menu, index)
            });
        }
        menu
    }

    fn space_actions(&self, menu: PopupMenu, index: usize) -> PopupMenu {
        let space = &self.catalogue.spaces[index];
        let locale = &self.locale;
        let github = self.view.clone();
        let space_id = space.id.clone();
        let edit = self.clone();
        let delete = self.clone();
        let menu = menu.item(PopupMenuItem::new(pick(locale, "Editar espaço…", "Edit space…"))
            .on_click(move |_, window, cx| edit.edit(Some(index), window, cx)))
            .item(PopupMenuItem::new(pick(locale, "Conta do GitHub…", "GitHub account…"))
                .on_click(move |_, window, cx| {
                    if let Some(view) = github.upgrade() {
                        crate::shell::github::open_space_account(view.read(cx).model.clone(), &space_id, window, cx);
                    }
                }))
            .item(self.command(new_window_label(space.can_open, locale), "spaceSelect",
                json!({ "id": space.id, "newWindow": true })).disabled(!space.can_open))
            .separator()
            .item(self.command(pick(locale, "Mover para cima", "Move up"), "spaceReorder",
                json!({ "id": space.id, "direction": "up" })).disabled(index == 0))
            .item(self.command(pick(locale, "Mover para baixo", "Move down"), "spaceReorder",
                json!({ "id": space.id, "direction": "down" })).disabled(index + 1 == self.catalogue.spaces.len()));
        if space.id == DEFAULT_SPACE { return menu; }
        menu.separator().item(PopupMenuItem::new(pick(locale, "Excluir espaço…", "Delete space…"))
            .on_click(move |_, window, cx| delete.confirm_delete(index, window, cx)))
    }

    fn command(&self, label: &'static str, command: &'static str, input: Value) -> PopupMenuItem {
        let view = self.view.clone();
        PopupMenuItem::new(label).on_click(move |_, window, cx| {
            let _ = view.update(cx, |sessions, cx| sessions.run_act(command, input.clone(), window, cx));
        })
    }

    fn confirm_delete(&self, index: usize, window: &mut Window, cx: &mut App) {
        let locale = &self.locale;
        let space = &self.catalogue.spaces[index];
        let default = self.catalogue.spaces.iter().find(|space| space.id == DEFAULT_SPACE).map(|space| space.label(locale)).unwrap_or_default();
        let description = pick(locale, "Os projetos de “{space}” passam para “{default}” com todas as sessões.", "Projects in “{space}” move to “{default}” with all their sessions.")
            .replace("{space}", &space.label(locale)).replace("{default}", &default);
        let view = self.view.clone();
        let input = json!({ "id": space.id });
        dialogs::confirm_space_removal(description, locale, WindowScope { window, cx }, move |window, cx| {
            let _ = view.update(cx, |sessions, cx| sessions.run_act("spaceDelete", input.clone(), window, cx));
        });
    }

    fn edit(&self, index: Option<usize>, window: &mut Window, cx: &mut App) {
        let existing = index.map(|index| &self.catalogue.spaces[index]);
        let title = if existing.is_some() { pick(&self.locale, "Editar espaço", "Edit space") }
            else { pick(&self.locale, "Criar espaço", "Create space") };
        let name = existing.map(|space| space.label(&self.locale)).unwrap_or_default();
        let form = SpaceForm {
            view: self.view.clone(),
            space_id: existing.map(|space| space.id.clone()),
            locale: self.locale.clone(),
            title,
        };
        let icon = existing.map_or_else(|| SPACE_ICONS[0].into(), |space| space.icon.clone());
        let color = existing.map_or_else(|| SPACE_COLORS[0].into(), |space| space.color.clone());
        window.defer(cx, move |window, cx| form.open(name, icon, color, WindowScope { window, cx }));
    }
}

#[derive(Clone)]
struct SpaceForm {
    view: WeakEntity<SessionsView>,
    space_id: Option<String>,
    locale: String,
    title: &'static str,
}

impl SpaceForm {
    fn open(self, name: String, icon: String, color: String, WindowScope { window, cx }: WindowScope<'_, App>) {
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(pick(&self.locale, "Nome", "Name")).default_value(name));
        let style = cx.new(|_| SpaceStyle { icon, color, locale: self.locale.clone(), is_saving: false, error: None });
        window.open_alert_dialog(cx, move |dialog, _, cx| {
            let (form, typed, selection) = (self.clone(), input.clone(), style.clone());
            let buttons = DialogButtonProps::default().show_cancel(true)
                .cancel_text(pick(&self.locale, "Cancelar", "Cancel")).ok_text(pick(&self.locale, "Salvar", "Save"))
                .on_ok(move |_, window, cx| {
                    form.save(typed.read(cx).value().trim().to_owned(), &selection, window, cx);
                    false
                });
            dialog.width(Theme::global(cx).control.md * 12.).title(self.title)
                .child(Input::new(&input)).child(style.clone()).button_props(buttons)
        });
    }

    fn save(&self, name: String, style: &Entity<SpaceStyle>, window: &mut Window, cx: &mut App) {
        let Some(view) = self.view.upgrade() else { return };
        let chosen = style.read(cx);
        if name.is_empty() || chosen.is_saving { return; }
        let mut request = json!({ "name": name, "icon": chosen.icon, "color": chosen.color });
        if let Some(id) = &self.space_id { request["id"] = json!(id); }
        style.update(cx, |style, cx| {
            style.is_saving = true;
            style.error = None;
            cx.notify();
        });
        let reply = view.read(cx).model.read(cx).call("spaceSave", request, cx);
        let style = style.downgrade();
        window.spawn(cx, async move |cx| {
            let response = reply.await;
            let _ = cx.update(|window, cx| {
                let Some(style) = style.upgrade() else { return };
                match response {
                    Ok(_) => window.close_dialog(cx),
                    Err(error) => style.update(cx, |style, cx| {
                        style.is_saving = false;
                        style.error = Some(error);
                        cx.notify();
                    }),
                }
            });
        }).detach();
    }
}

struct SpaceStyle {
    icon: String,
    color: String,
    locale: String,
    is_saving: bool,
    error: Option<String>,
}

impl Render for SpaceStyle {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let icons = SPACE_ICONS.map(|icon| {
            let label = space_icon_label(icon, &self.locale);
            Button::new(icon).ghost().small().size(theme.control.md).p_0().accessibility_label(label).tooltip(label)
                .when(icon == self.icon, |button| button.bg(theme.active))
                .child(kit::icon(icon, theme.icon.md, if icon == self.icon { space_color(&self.color, &theme) } else { theme.muted }))
                .on_click(cx.listener(move |style, _, _, cx| { style.icon = icon.into(); cx.notify(); }))
        });
        let colors = SPACE_COLORS.map(|color| {
            let label = space_color_label(color, &self.locale);
            Button::new(color).ghost().small().size(theme.control.md).p_0().accessibility_label(label).tooltip(label)
                .child(div().size(theme.icon.md).rounded_full().bg(space_color(color, &theme))
                    .when(color == self.color, |dot| dot.border_2().border_color(theme.fg)))
                .on_click(cx.listener(move |style, _, _, cx| { style.color = color.into(); cx.notify(); }))
        });
        div().flex().flex_col().gap(px(6.)).pt(px(8.))
            .child(div().flex().justify_between().children(icons))
            .child(div().flex().justify_between().children(colors))
            .children(self.error.clone().map(|error| {
                div().text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.error).child(error)
            }))
    }
}

fn new_window_label(can_open: bool, locale: &str) -> &'static str {
    if can_open {
        pick(locale, "Abrir em nova janela", "Open in new window")
    } else {
        pick(locale, "Abrir em nova janela (sem projeto disponível)", "Open in new window (no project available)")
    }
}

fn space_icon_label(icon: &str, locale: &str) -> &'static str {
    match icon {
        "FolderTree" => pick(locale, "Árvore de pastas", "Folder tree"),
        "AppWindow" => pick(locale, "Janela", "Window"),
        "Code2" => pick(locale, "Código", "Code"),
        "Star" => pick(locale, "Estrela", "Star shape"),
        "Folder" => pick(locale, "Pasta", "Folder"),
        _ => pick(locale, "Camadas", "Layers"),
    }
}

fn space_color_label(color: &str, locale: &str) -> &'static str {
    match color {
        "blue" => pick(locale, "Azul", "Blue"),
        "green" => pick(locale, "Verde", "Green"),
        "orange" => pick(locale, "Laranja", "Orange"),
        "teal" => pick(locale, "Verde-azulado", "Teal"),
        "red" => pick(locale, "Vermelho", "Red"),
        _ => pick(locale, "Cor de destaque", "Accent color"),
    }
}

#[cfg(test)]
mod tests {
    use core::prelude::rust_2024::test;
    use super::*;

    #[test]
    fn shortcuts_follow_display_order_and_zero_selects_all_projects() {
        let spaces: ProjectSpaces = serde_json::from_value(json!({
            "selectedId": "personal",
            "spaces": [
                {"id":"personal","name":"Pessoal","icon":"Star","color":"green","waiting":false,"workspaceIds":["repo"]},
                {"id":"default","name":"","icon":"Layers","color":"accent","waiting":true,"workspaceIds":[]}
            ]
        })).unwrap();
        assert_eq!(spaces.selected().unwrap().label("pt"), "Pessoal");
        assert_eq!(spaces.shortcut_id(0), Some("all"));
        assert_eq!(spaces.shortcut_id(1), Some("personal"));
        assert_eq!(spaces.shortcut_id(2), Some("default"));
        assert_eq!(spaces.shortcut_id(3), None);
        assert_eq!(spaces.spaces[1].label("pt"), "Geral");
    }

    #[test]
    fn every_space_icon_and_color_has_its_own_translated_name() {
        let icons: HashSet<&str> = SPACE_ICONS.iter().map(|icon| space_icon_label(icon, "pt")).collect();
        let colors: HashSet<&str> = SPACE_COLORS.iter().map(|color| space_color_label(color, "pt")).collect();
        assert_eq!((icons.len(), colors.len()), (SPACE_ICONS.len(), SPACE_COLORS.len()));
        assert!(!icons.contains("Layers") && !colors.contains("accent"));
        assert_eq!(new_window_label(false, "pt"), "Abrir em nova janela (sem projeto disponível)");
    }
}
