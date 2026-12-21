use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{Disableable as _, Sizable as _, WindowExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde::Deserialize;
use serde_json::{Value, json};

use super::{abbreviate_home, project_path, tooltip};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;
use crate::host::model::Model;

const FOLDER_ROWS_VISIBLE: f32 = 4.;
const DIALOG_WIDTH_IN_CONTROLS: f32 = 16.;
const SECTION_GAP: Pixels = px(12.);
const ROW_GAP: Pixels = px(8.);

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ProjectTarget {
    pub path: String,
    pub name: String,
}

impl ProjectTarget {
    pub(crate) fn current(snapshot: &Value) -> Option<Self> {
        if snapshot["welcome"] == true || crate::host::store::is_machine_session(snapshot) {
            return None;
        }
        let path = project_path(snapshot)?;
        let name = snapshot["conversation"]["workspace"]["name"]
            .as_str()
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| crate::design::format::basename(path));
        Some(Self {
            path: path.to_owned(),
            name: name.to_owned(),
        })
    }
}

pub(crate) fn edit_project_label(locale: &str) -> &'static str {
    pick(locale, "Editar projeto…", "Edit project…")
}

pub(crate) fn locate_folder_label(locale: &str) -> &'static str {
    pick(locale, "Localizar pasta…", "Locate folder…")
}

pub(crate) fn missing_project_badge(locale: &str, theme: &Theme) -> Div {
    folder_badge(pick(locale, "não encontrado", "not found"), theme.warning, theme).flex_shrink_0()
}

pub(crate) fn missing_project_tooltip(locale: &str) -> &'static str {
    pick(locale, "A pasta do projeto foi movida ou renomeada.", "The project folder was moved or renamed.")
}

pub(crate) fn open_project_editor(
    model: Entity<Model>,
    project: ProjectTarget,
    window: &mut Window,
    cx: &mut App,
) {
    window.defer(cx, move |window, cx| {
        let locale = model.read(cx).store.locale().to_owned();
        let heading = pick(&locale, "Editar projeto", "Edit project");
        let close_focus = cx.focus_handle();
        let editor = cx.new(|cx| {
            let mut editor = ProjectEditor {
                model,
                project,
                locale,
                folders: Vec::new(),
                error: None,
                is_busy: false,
                close_focus: close_focus.clone(),
            };
            editor.fetch_folders(cx);
            editor
        });
        window.open_dialog(cx, move |dialog, _, cx| {
            let theme = Theme::global(cx);
            dialog
                .centered()
                .w(theme.control.md * DIALOG_WIDTH_IN_CONTROLS)
                .bg(theme.overlay)
                .close_button(false)
                .overlay_closable(false)
                .title(heading)
                .child(editor.clone())
        });
        close_focus.focus(window, cx);
    });
}

#[derive(Deserialize, Debug, PartialEq)]
struct ProjectFolder {
    id: String,
    name: String,
    path: String,
    available: bool,
    primary: bool,
    removable: bool,
}

impl ProjectFolder {
    fn removal_id(&self) -> Option<&str> {
        self.removable.then_some(self.id.as_str())
    }
}

enum FolderChange {
    Add,
    Relocate,
    Remove(String),
}

impl FolderChange {
    fn request(&self, path: &str) -> (&'static str, Value) {
        match self {
            Self::Add => ("projectFolderAdd", json!({ "path": path })),
            Self::Relocate => ("projectRelocate", json!({ "path": path })),
            Self::Remove(folder_id) => (
                "projectFolderRemove",
                json!({ "path": path, "id": folder_id }),
            ),
        }
    }

    fn should_reload(&self, answer: &Value) -> bool {
        match self {
            Self::Add => answer == true,
            Self::Relocate => answer["path"].is_string(),
            Self::Remove(_) => true,
        }
    }
}

struct ProjectEditor {
    model: Entity<Model>,
    project: ProjectTarget,
    locale: String,
    folders: Vec<ProjectFolder>,
    error: Option<String>,
    is_busy: bool,
    close_focus: FocusHandle,
}

impl ProjectEditor {
    fn fetch_folders(&mut self, cx: &mut Context<Self>) {
        self.is_busy = true;
        let reply =
            self.model
                .read(cx)
                .call("projectFolders", json!({ "path": self.project.path }), cx);
        cx.spawn(async move |editor, cx| {
            let folders = reply
                .await
                .map(|answer| serde_json::from_value::<Vec<ProjectFolder>>(answer));
            let _ = editor.update(cx, |editor, cx| {
                editor.is_busy = false;
                match folders {
                    Ok(Ok(folders)) => editor.folders = folders,
                    Ok(Err(_)) => editor.set_list_error(
                        pick(
                            &editor.locale,
                            "Não foi possível carregar as pastas.",
                            "Could not load folders.",
                        )
                        .to_owned(),
                    ),
                    Err(error) => editor.set_list_error(error),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn set_list_error(&mut self, error: String) {
        self.folders.clear();
        self.error = Some(error);
    }

    fn change_folders(&mut self, change: FolderChange, cx: &mut Context<Self>) {
        if self.is_busy {
            return;
        }
        self.is_busy = true;
        self.error = None;
        cx.notify();
        let (command, input) = change.request(&self.project.path);
        let reply = self.model.read(cx).call(command, input, cx);
        cx.spawn(async move |editor, cx| {
            let answer = reply.await;
            let _ = editor.update(cx, |editor, cx| {
                match answer {
                    Ok(answer) if change.should_reload(&answer) => {
                        if matches!(change, FolderChange::Relocate)
                            && let Some(path) = answer["path"].as_str()
                        {
                            editor.project.path = path.to_owned();
                            editor.folders.clear();
                        }
                        editor.fetch_folders(cx);
                    }
                    Ok(_) => editor.is_busy = false,
                    Err(error) => {
                        editor.is_busy = false;
                        editor.error = Some(error);
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn render_folders(&self, theme: &Theme, cx: &Context<Self>) -> Stateful<Div> {
        let row_height = theme.control.md + theme.icon.md;
        let status = if self.folders.is_empty() {
            if self.is_busy {
                Some(pick(&self.locale, "Carregando pastas…", "Loading folders…"))
            } else if self.error.is_none() {
                Some(pick(
                    &self.locale,
                    "Nenhuma pasta no projeto",
                    "No folders in the project",
                ))
            } else {
                None
            }
        } else {
            None
        };
        div()
            .id("project-editor-folders")
            .h(row_height * FOLDER_ROWS_VISIBLE)
            .overflow_y_scroll()
            .rounded(theme.radius)
            .border_1()
            .border_color(theme.line)
            .children(status.map(|status| {
                div()
                    .p(SECTION_GAP)
                    .text_color(theme.muted)
                    .child(status)
            }))
            .children(
                self.folders
                    .iter()
                    .map(|folder| self.render_folder(folder, theme, cx).h(row_height)),
            )
    }

    fn render_folder(&self, folder: &ProjectFolder, theme: &Theme, cx: &Context<Self>) -> Div {
        let locale = &self.locale;
        div()
            .flex()
            .items_center()
            .gap(ROW_GAP)
            .px(SECTION_GAP)
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(kit::icon("Folder", theme.icon.md, theme.muted))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(div().truncate().child(folder.name.clone()))
                    .child(path_label(&folder.path, theme)),
            )
            .when(folder.primary, |row| {
                row.child(folder_badge(
                    pick(locale, "principal", "main"),
                    theme.accent,
                    theme,
                ))
            })
            .when(!folder.available, |row| {
                row.child(folder_badge(
                    pick(locale, "indisponível", "unavailable"),
                    theme.warning,
                    theme,
                ))
            })
            .when(folder.primary && !folder.available, |row| row.child(self.render_locate_button(cx)))
            .children(
                folder
                    .removal_id()
                    .map(|folder_id| self.render_remove_button(folder_id, theme, cx)),
            )
    }

    fn render_locate_button(&self, cx: &Context<Self>) -> Button {
        Button::new("project-editor-locate")
            .secondary()
            .small()
            .disabled(self.is_busy)
            .label(locate_folder_label(&self.locale))
            .on_click(cx.listener(|editor, _, _, cx| editor.change_folders(FolderChange::Relocate, cx)))
    }

    fn render_remove_button(
        &self,
        folder_id: &str,
        theme: &Theme,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let label = pick(&self.locale, "Remover do projeto", "Remove from project");
        let folder_id = SharedString::from(folder_id.to_owned());
        let button = Button::new("remove")
            .ghost()
            .size(theme.control.sm)
            .p_0()
            .disabled(self.is_busy)
            .accessibility_label(label)
            .child(kit::icon(
                "X",
                theme.icon.sm,
                if self.is_busy {
                    theme.disabled
                } else {
                    theme.muted
                },
            ))
            .on_click(cx.listener({
                let folder_id = folder_id.clone();
                move |editor, _, _, cx| {
                    editor.change_folders(FolderChange::Remove(folder_id.to_string()), cx)
                }
            }));
        div()
            .id(folder_id)
            .flex_shrink_0()
            .tooltip(tooltip(label))
            .child(button)
    }

    fn render_footer(&self, cx: &Context<Self>) -> Div {
        let locale = &self.locale;
        div()
            .flex()
            .justify_between()
            .gap(ROW_GAP)
            .child(
                Button::new("project-editor-add")
                    .secondary()
                    .small()
                    .disabled(self.is_busy)
                    .label(pick(locale, "Adicionar pasta…", "Add folder…"))
                    .on_click(
                        cx.listener(|editor, _, _, cx| {
                            editor.change_folders(FolderChange::Add, cx)
                        }),
                    ),
            )
            .child(
                Button::new("project-editor-close")
                    .ghost()
                    .small()
                    .track_focus(&self.close_focus)
                    .label(pick(locale, "Fechar", "Close"))
                    .on_click(|_, window, cx| window.close_dialog(cx)),
            )
    }
}

impl Render for ProjectEditor {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        div()
            .flex()
            .flex_col()
            .gap(SECTION_GAP)
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .child(
                div()
                    .child(
                        div()
                            .truncate()
                            .font_weight(FontWeight::MEDIUM)
                            .child(self.project.name.clone()),
                    )
                    .child(path_label(&self.project.path, theme)),
            )
            .child(div().font_weight(FontWeight::MEDIUM).child(pick(
                &self.locale,
                "Pastas",
                "Folders",
            )))
            .child(self.render_folders(theme, cx))
            .children(
                self.error
                    .as_ref()
                    .map(|error| div().text_color(theme.error).child(error.clone())),
            )
            .child(self.render_footer(cx))
    }
}

fn path_label(path: &str, theme: &Theme) -> Div {
    div()
        .truncate()
        .font_family(theme.mono.clone())
        .text_size(theme.text_xs.size)
        .line_height(theme.text_xs.line)
        .text_color(theme.muted)
        .child(abbreviate_home(path))
}

fn folder_badge(label: &'static str, color: Hsla, theme: &Theme) -> Div {
    kit::badge_pill(color, theme.hover, theme)
        .line_height(theme.text_xs.line)
        .child(label)
}

#[cfg(test)]
mod tests;
