
use std::path::Path;
use std::rc::Rc;
use std::time::Duration;

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::dialog::DialogButtonProps;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenu, PopupMenuItem};
use gpui_kit::component::{Disableable as _, Icon, Sizable as _, WindowExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::settings::ui;
use super::usage::format::date_time;
use crate::shell::abbreviate_home_under;
use crate::design::art::{self, Art};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::conversation::sessions::BackgroundSession;
use crate::conversation::sessions::{
    ResolvedSession, SessionFilter, SessionFolder, SessionGroup, SessionGrouping, SessionState, SidebarSnapshot,
    confirm_delete, elapsed_label, format_relative, group_sessions, matches_session, merge_background_sessions,
};
use crate::host::store::{Changed, SessionSummary, SessionsDelta};
use crate::design::theme::Theme;

const VIRTUAL_OVER: usize = 100;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Line {
    Header(usize),
    Empty(usize),
    Row(usize, usize),
}

fn lines(sizes: &[usize]) -> Vec<Line> {
    sizes
        .iter()
        .enumerate()
        .flat_map(|(group, &size)| {
            let body = match size {
                0 => vec![Line::Empty(group)],
                _ => (0..size).map(|row| Line::Row(group, row)).collect(),
            };
            std::iter::once(Line::Header(group)).chain(body)
        })
        .collect()
}

fn grouping_of(chosen: Option<SessionGrouping>, folders: usize) -> SessionGrouping {
    chosen.unwrap_or(if folders > 0 { SessionGrouping::Folder } else { SessionGrouping::Date })
}

fn group_label(key: &str, label: Option<&str>, locale: &str) -> String {
    if let Some(label) = label {
        return label.to_owned();
    }
    match key {
        "none" => pick(locale, "Sem pasta", "No folder"),
        "today" => pick(locale, "Hoje", "Today"),
        "yesterday" => pick(locale, "Ontem", "Yesterday"),
        "week" => pick(locale, "Últimos 7 dias", "Last 7 days"),
        "older" => pick(locale, "Mais antigas", "Older"),
        _ => pick(locale, "Sem projeto", "No project"),
    }
    .to_owned()
}

fn valid_name(text: &str) -> Option<String> {
    let name: String = text.trim().chars().take(60).collect();
    (!name.is_empty()).then_some(name)
}

#[derive(Clone)]
enum Naming {
    NewFolder,
    Folder(String),
    Session(String),
}

pub struct SessionsPage {
    model: Entity<Model>,
    search: Entity<InputState>,
    filter: SessionFilter,
    grouping: Option<SessionGrouping>,
    folders: Vec<SessionFolder>,
    recent: Option<Result<Vec<String>, String>>,
    error: Option<String>,
    loaded: Option<String>,
    workspaces_open: bool,
    pending: bool,
    tick: Option<Task<()>>,
    scroll: ListState,
    _subscriptions: [Subscription; 2],
}

impl SessionsPage {
    fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let locale = model.read(cx).store.locale().to_owned();
        let placeholder = pick(&locale, "Buscar por título, agente ou workspace", "Search by title, agent or workspace");
        let search = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
        let _subscriptions = [
            cx.subscribe_in(&model, window, |this, _, event: &ModelEvent, window, cx| {
                if let ModelEvent::Changed(changed) = event
                    && (changed.snapshot || changed.ui || changed.sessions)
                {
                    this.load(window, cx);
                    cx.notify();
                }
            }),
            cx.subscribe(&search, |_, _, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    cx.notify();
                }
            }),
        ];
        let mut this = Self {
            model,
            search,
            filter: SessionFilter::All,
            grouping: None,
            folders: Vec::new(),
            recent: None,
            error: None,
            loaded: None,
            workspaces_open: false,
            pending: false,
            tick: None,
            scroll: ListState::new(0, ListAlignment::Top, px(200.)),
            _subscriptions,
        };
        this.load(window, cx);
        this
    }

    fn load(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let model = self.model.read(cx);
        if model.store.ui.view != "sessions" || !model.ready {
            self.loaded = None;
            self.tick = None;
            return;
        }
        let workspace = SidebarSnapshot::from_store(&model.store).workspace_id;
        if self.loaded.as_ref() == Some(&workspace) {
            return;
        }
        let missing = model.store.sessions_here().is_none();
        self.loaded = Some(workspace.clone());
        self.error = None;
        self.recent = None;
        self.folders.clear();
        self.load_folders(window, cx);
        ui::request(&self.model, "workspaces", Value::Null, window, cx, |this, answer, _, _| {
            this.recent = Some(answer.map(|list| {
                list.as_array().into_iter().flatten().filter_map(|path| path.as_str().map(str::to_owned)).collect()
            }));
        });
        if missing {
            self.load_sessions(workspace, window, cx);
        }
    }

    fn load_sessions(&mut self, workspace: String, window: &mut Window, cx: &mut Context<Self>) {
        self.error = None;
        ui::request(&self.model, "sessions", Value::Null, window, cx, move |this, answer, _, cx| match answer {
            Ok(list) => {
                let Ok(rows) = serde_json::from_value::<Vec<SessionSummary>>(list) else { return };
                this.model.update(cx, |model, cx| {
                    let here = model.store.snapshot.pointer("/conversation/workspace/id").and_then(Value::as_str) == Some(workspace.as_str());
                    if here && model.store.sessions_here().is_none() {
                        let ids = rows.iter().map(|session| session.id.clone()).collect();
                        model.store.apply_sessions(SessionsDelta { workspace_id: workspace, reset: true, ids, rows });
                        cx.emit(ModelEvent::Changed(Changed { sessions: true, ..Changed::default() }));
                    }
                });
            }
            Err(error) => this.error = Some(error),
        });
    }

    fn load_folders(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        ui::request(&self.model, "sessionFolders", Value::Null, window, cx, |this, answer, _, _| {
            if let Ok(Value::Array(list)) = answer {
                this.folders = list
                    .iter()
                    .filter_map(|folder| Some(SessionFolder { id: folder["id"].as_str()?.into(), name: folder["name"].as_str()?.into() }))
                    .collect();
            }
        });
    }

    fn change(&mut self, command: &str, input: Value, window: &mut Window, cx: &mut Context<Self>) {
        ui::request(&self.model, command, input, window, cx, |this, answer, window, cx| match answer {
            Ok(_) => this.load_folders(window, cx),
            Err(error) => ui::toast_error(error, window, cx),
        });
    }

    fn act(&mut self, command: &str, input: Value, leave: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.pending = true;
        ui::request(&self.model, command, input, window, cx, move |this, answer, window, cx| {
            this.pending = false;
            match answer {
                Ok(done) if leave && done != Value::Bool(false) => this.model.update(cx, |model, cx| model.navigate("agent", cx)),
                Ok(_) => {}
                Err(error) => ui::toast_error(error, window, cx),
            }
        });
        cx.notify();
    }

    fn ask_name(&mut self, naming: Naming, current: String, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.model.read(cx).store.locale().to_owned();
        let locale = locale.as_str();
        let (title, label) = match naming {
            Naming::NewFolder => (pick(locale, "Nova pasta", "New folder"), pick(locale, "Nome da pasta", "Folder name")),
            Naming::Folder(_) => (pick(locale, "Renomear pasta", "Rename folder"), pick(locale, "Nome da pasta", "Folder name")),
            Naming::Session(_) => (pick(locale, "Renomear", "Rename"), pick(locale, "Título da sessão", "Session title")),
        };
        let (save, cancel) = (pick(locale, "Salvar", "Save"), pick(locale, "Cancelar", "Cancel"));
        let input = cx.new(|cx| {
            let mut field = InputState::new(window, cx).placeholder(label);
            field.set_value(current, window, cx);
            field
        });
        input.focus_handle(cx).focus(window, cx);
        let view = cx.entity().downgrade();
        window.open_dialog(cx, move |dialog, _, _| {
            let (view, naming, typed) = (view.clone(), naming.clone(), input.clone());
            let buttons = DialogButtonProps::default().show_cancel(true).cancel_text(cancel).ok_text(save).on_ok(move |_, window, cx| {
                if let Some(name) = valid_name(&typed.read(cx).value()) {
                    let (command, input) = match &naming {
                        Naming::NewFolder => ("sessionFolderCreate", json!({"name": name})),
                        Naming::Folder(id) => ("sessionFolderRename", json!({"id": id, "name": name})),
                        Naming::Session(id) => ("sessionRename", json!({"id": id, "title": name})),
                    };
                    let _ = view.update(cx, |this, cx| this.change(command, input, window, cx));
                }
                true
            });
            dialog.w(px(360.)).title(title).button_props(buttons).child(Input::new(&input))
        });
    }

    fn analyze(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        let view = cx.entity().downgrade();
        let session = id.clone();
        let show: crate::conversation::session_analysis::ShowAnalysisMessage = std::rc::Rc::new(move |_, window, cx| {
            let _ = view.update(cx, |this, cx| {
                if this.model.read(cx).store.conversation_id() == Some(session.as_str()) {
                    this.model.update(cx, |model, cx| model.navigate("agent", cx));
                } else {
                    this.act("sessionOpen", json!({"id": session}), true, window, cx);
                }
            });
        });
        super::insights::open(self.model.clone(), id, Some(show), window, cx);
    }

    fn open_area(&self, index: usize, session: &ResolvedSession, subproject: Option<String>, busy: bool, locale: &str, cx: &mut Context<Self>) -> Stateful<Div> {
        let theme = Theme::global(cx).clone();
        let now = chrono::Utc::now().timestamp_millis();
        let held = session.is_held_locked();
        let name: SharedString = match session.title.as_str() {
            "" => pick(locale, "Sem título", "Untitled").into(),
            title => title.to_owned().into(),
        };
        let time = session.display_time_iso();
        let relative = format_relative(time, locale, now);
        let (id, current) = (session.id.clone(), session.current);
        let status = status_badges(index, session.state, session.unseen, session.started_at.as_deref(), now, locale, &theme);
        div()
            .id(("session", index))
            .flex_1()
            .min_w_0()
            .min_h(theme.control.md)
            .px(px(10.))
            .py(px(8.))
            .flex()
            .items_center()
            .gap(px(10.))
            .when(!held && !busy, |el| {
                el.tab_index(0).on_click(cx.listener(move |this, _, window, cx| {
                    if current {
                        this.model.update(cx, |model, cx| model.navigate("agent", cx));
                    } else {
                        this.act("sessionOpen", json!({"id": id}), true, window, cx);
                    }
                }))
            })
            .child(agent_badge(&session.engine, held, &theme))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(div().truncate().font_weight(FontWeight::MEDIUM).when(held, |name| name.text_color(theme.muted)).child(name))
                    .children(subproject.map(|project| ui::mono(project, &theme).truncate())),
            )
            .child(status)
            .when(held, |el| el.child(kit::icon("Lock", theme.icon.xs, theme.subtle)))
            .when(!relative.is_empty(), |el| {
                let full = date_time(time, locale);
                el.child(div().id(("session-time", index)).child(ui::mono(relative, &theme)).tooltip(crate::design::key_badge::tooltip(full)))
            })
    }

    fn session_menu(&self, index: usize, session: &ResolvedSession, busy: bool, locale: &str, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let view = cx.entity().downgrade();
        let (id, title, folder, folders) = (session.id.clone(), session.title.clone(), session.folder.clone(), self.folders.clone());
        let labels = [
            pick(locale, "Renomear", "Rename"),
            pick(locale, "Duplicar", "Duplicate"),
            pick(locale, "Analisar sessão", "Analyze session"),
            pick(locale, "Mover para", "Move to"),
            pick(locale, "Sem pasta", "No folder"),
            if session.archived { pick(locale, "Desarquivar", "Unarchive") } else { pick(locale, "Arquivar", "Archive") },
            pick(locale, "Excluir", "Delete"),
        ];
        let (archived, menu_locale) = (session.archived, locale.to_owned());
        actions_dropdown(("session-menu", index), pick(locale, "Ações da sessão", "Session actions"), Theme::global(cx))
            .disabled(busy)
            .dropdown_menu(move |menu: PopupMenu, _, _| {
                let item = |label: SharedString, apply: Box<dyn Fn(&mut Self, &mut Window, &mut Context<Self>)>| {
                    let view = view.clone();
                    PopupMenuItem::new(label).on_click(move |_, window, cx| {
                        let _ = view.update(cx, |this, cx| apply(this, window, cx));
                    })
                };
                let move_to = |label: SharedString, target: Option<String>| {
                    let (id, checked) = (id.clone(), folder == target);
                    item(label, Box::new(move |this, window, cx| {
                        this.change("sessionMove", json!({"id": id, "folder": target}), window, cx)
                    }))
                    .checked(checked)
                };
                let (rename_id, rename_title, duplicate_id, analyze_id) = (id.clone(), title.clone(), id.clone(), id.clone());
                let (archive_id, delete_id, delete_title, menu_locale) = (id.clone(), id.clone(), title.clone(), menu_locale.clone());
                let menu = menu
                    .item(item(labels[0].into(), Box::new(move |this, window, cx| {
                        this.ask_name(Naming::Session(rename_id.clone()), rename_title.clone(), window, cx)
                    })))
                    .item(item(labels[1].into(), Box::new(move |this, window, cx| {
                        this.act("sessionDuplicate", json!({"id": duplicate_id}), true, window, cx)
                    })))
                    .item(item(labels[2].into(), Box::new(move |this, window, cx| this.analyze(analyze_id.clone(), window, cx))))
                    .item(item(labels[5].into(), Box::new(move |this, window, cx| {
                        this.change("sessionArchive", json!({"id": archive_id, "archived": !archived}), window, cx)
                    })))
                    .item(item(labels[6].into(), Box::new(move |_, window, cx| {
                        let (view, id) = (cx.entity().downgrade(), delete_id.clone());
                        confirm_delete(&delete_title, &menu_locale, window, cx, move |window, cx| {
                            let _ = view.update(cx, |this, cx| this.act("sessionDelete", json!({"id": id}), false, window, cx));
                        });
                    })))
                    .item(PopupMenuItem::separator())
                    .item(PopupMenuItem::label(labels[3]))
                    .item(move_to(labels[4].into(), None));
                folders.iter().fold(menu, |menu, folder| menu.item(move_to(folder.name.clone().into(), Some(folder.id.clone()))))
            })
    }

    fn row(&self, index: usize, session: &ResolvedSession, subproject: Option<String>, busy: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx);
        let (current, hover) = (session.current, theme.hover);
        div()
            .flex()
            .items_center()
            .gap(px(4.))
            .pr(px(4.))
            .rounded(theme.radius)
            .when(current, |el| el.bg(theme.chrome).border_l_2().border_color(theme.accent))
            .hover(move |style| style.bg(hover))
            .child(self.open_area(index, session, subproject, busy, locale, cx))
            .child(self.session_menu(index, session, busy, locale, cx))
    }

    fn group_header(&self, index: usize, group: &SessionGroup<ResolvedSession>, locale: &str, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let label = group_label(&group.key, group.label.as_deref(), locale);
        let mut header = div()
            .flex()
            .items_center()
            .gap(px(6.))
            .px(px(10.))
            .pt(px(6.))
            .pb(px(2.))
            .when(group.folder, |header| header.child(kit::icon("Folder", theme.icon.sm, theme.subtle)))
            .child(
                div().flex_1().min_w_0().truncate().text_size(theme.text_xs.size).font_weight(FontWeight::MEDIUM).text_color(theme.muted)
                    .child(label.clone()),
            )
            .child(ui::mono(group.sessions.len().to_string(), &theme));
        if group.folder {
            let view = cx.entity().downgrade();
            let (id, name) = (group.key.clone(), label.clone());
            let (rename, delete) = (pick(locale, "Renomear pasta", "Rename folder"), pick(locale, "Apagar pasta", "Delete folder"));
            let title = pick(locale, "Ações da pasta {name}", "Actions for folder {name}").replace("{name}", &label);
            header = header.child(actions_dropdown(("folder-menu", index), title, &theme).dropdown_menu(move |menu: PopupMenu, _, _| {
                let (rename_view, delete_view) = (view.clone(), view.clone());
                let (rename_id, name, delete_id) = (id.clone(), name.clone(), id.clone());
                menu.item(PopupMenuItem::new(rename).on_click(move |_, window, cx| {
                    let _ = rename_view.update(cx, |this, cx| this.ask_name(Naming::Folder(rename_id.clone()), name.clone(), window, cx));
                }))
                .item(PopupMenuItem::new(delete).on_click(move |_, window, cx| {
                    let _ = delete_view.update(cx, |this, cx| this.change("sessionFolderDelete", json!({"id": delete_id}), window, cx));
                }))
            }));
        }
        header
    }

    fn empty_group(locale: &str, cx: &App) -> Div {
        div().px(px(12.)).py(px(8.)).child(ui::note(pick(locale, "Nenhuma sessão aqui.", "No sessions here."), Theme::global(cx)))
    }

    fn group(&self, index: usize, group: &SessionGroup<ResolvedSession>, by: SessionGrouping, workspace: &str, busy: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let mut column = div().flex().flex_col().gap(px(2.)).child(self.group_header(index, group, locale, cx));
        if group.sessions.is_empty() {
            return column.child(Self::empty_group(locale, cx));
        }
        for position in 0..group.sessions.len() {
            column = column.child(self.group_row(index, group, position, by, workspace, busy, locale, cx));
        }
        column
    }

    fn group_row(&self, index: usize, group: &SessionGroup<ResolvedSession>, position: usize, by: SessionGrouping, workspace: &str, busy: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let session = &group.sessions[position];
        let subproject = session.project.clone().filter(|project| by != SessionGrouping::Project && project != workspace);
        self.row(index * 10_000 + position, session, subproject, busy, locale, cx)
    }

    fn virtual_groups(&mut self, groups: Vec<SessionGroup<ResolvedSession>>, by: SessionGrouping, workspace: String, busy: bool, locale: String, cx: &mut Context<Self>) -> Div {
        let lines = lines(&groups.iter().map(|group| group.sessions.len()).collect::<Vec<_>>());
        if self.scroll.item_count() != lines.len() {
            self.scroll.reset(lines.len());
        }
        let groups = Rc::new(groups);
        let draw = cx.processor(move |this: &mut Self, line_index: usize, _: &mut Window, cx: &mut Context<Self>| {
            let line = match lines[line_index] {
                Line::Header(group) => this.group_header(group, &groups[group], &locale, cx),
                Line::Empty(_) => Self::empty_group(&locale, cx),
                Line::Row(group, position) => this.group_row(group, &groups[group], position, by, &workspace, busy, &locale, cx),
            };
            div().w_full().pb(px(2.)).child(line).into_any_element()
        });
        div().h(px(560.)).p(px(6.)).child(list(self.scroll.clone(), draw).size_full())
    }

    fn current_workspace(&self, slice: &SidebarSnapshot, busy: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let hover = theme.hover;
        let home = std::env::var("HOME").unwrap_or_default();
        let source = slice.workspace_source.clone().or_else(|| slice.workspace_folders.first().map(|folder| folder.path.clone()));
        let mut current = ui::panel(&theme)
            .flex_1()
            .min_w_0()
            .child(ui::panel_header("Workspace", None, &theme))
            .child(
                div().px(px(16.)).py(px(8.)).border_b_1().border_color(theme.line_subtle)
                    .child(div().truncate().font_weight(FontWeight::MEDIUM).child(slice.workspace_name.clone()))
                    .children(source.as_deref().map(|path| ui::mono(abbreviate_home_under(path, &home), &theme).truncate())),
            );
        for (index, folder) in slice.workspace_folders.iter().enumerate() {
            let active = Some(&folder.id) == slice.workspace_active_root_id.as_ref();
            let (glyph, color) = if active { ("Check", theme.accent) } else { ("Folder", theme.subtle) };
            let id = folder.id.clone();
            let mut row = workspace_line(&theme, glyph, color, folder.name.clone(), abbreviate_home_under(&folder.path, &home))
                .when(folder.repository.is_some(), |row| row.child(kit::icon("GitBranch", theme.icon.xs, theme.subtle)))
                .when(active, |row| row.child(ui::badge(pick(locale, "ativa", "active"), theme.accent, &theme)))
                .when(!folder.available, |row| row.child(ui::badge(pick(locale, "indisponível", "unavailable"), theme.warning, &theme)))
                .id(("root", index));
            if !busy && !active && folder.available {
                row = row.tab_index(0).hover(move |style| style.bg(hover)).on_click(cx.listener(move |this, _, window, cx| {
                    this.act("rootSelect", json!({"id": id}), false, window, cx)
                }));
            }
            current = current.child(row);
        }

        current
    }

    fn recent_workspaces(&self, slice: &SidebarSnapshot, busy: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let hover = theme.hover;
        let home = std::env::var("HOME").unwrap_or_default();
        let pick_folder = ui::button("workspace-pick", pick(locale, "Abrir workspace…", "Open workspace…"))
            .disabled(busy)
            .on_click(cx.listener(|this, _, window, cx| this.act("workspacePick", Value::Null, false, window, cx)));
        let mut recent = ui::panel(&theme)
            .flex_1()
            .min_w_0()
            .child(ui::panel_header(pick(locale, "Workspaces recentes", "Recent workspaces"), None, &theme).child(pick_folder));
        let empty = |text: String| div().p(px(12.)).text_color(theme.muted).child(text);
        recent = match &self.recent {
            None => recent.child(div().p(px(12.)).child(ui::skeleton(32., &theme))),
            Some(Err(error)) => recent.child(empty(format!(
                "{} {error}",
                pick(locale, "Não foi possível carregar os workspaces recentes.", "Could not load the recent workspaces.")
            ))),
            Some(Ok(paths)) if paths.is_empty() => recent.child(empty(pick(locale, "Nada aberto ainda.", "Nothing opened yet.").into())),
            Some(Ok(paths)) => recent.children(paths.iter().enumerate().map(|(index, path)| {
                let here = slice.workspace_source.as_deref().or_else(|| slice.workspace_folders.first().map(|folder| folder.path.as_str())) == Some(path);
                let file = Path::new(path);
                let name = file.file_name().map_or(path.clone(), |name| name.to_string_lossy().into_owned());
                let parent = file.parent().map(|parent| abbreviate_home_under(&parent.to_string_lossy(), &home)).unwrap_or_default();
                let glyph = if path.ends_with(".code-workspace") { "Layers" } else { "Folder" };
                let mut row = workspace_line(&theme, glyph, theme.subtle, name, parent)
                    .when(here, |row| row.child(ui::badge(pick(locale, "aberto", "open"), theme.muted, &theme)))
                    .id(("recent", index));
                if !busy && !here {
                    let path = path.clone();
                    row = row.tab_index(0).hover(move |style| style.bg(hover)).on_click(cx.listener(move |this, _, window, cx| {
                        this.act("workspaceOpen", json!({"path": path}), false, window, cx)
                    }));
                }
                row
            })),
        };
        recent
    }

    fn workspaces(&self, slice: &SidebarSnapshot, busy: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let line_color = Theme::global(cx).line_subtle;
        div()
            .flex()
            .items_start()
            .gap(px(16.))
            .p(px(12.))
            .border_t_1()
            .border_color(line_color)
            .child(self.current_workspace(slice, busy, locale, cx))
            .child(self.recent_workspaces(slice, busy, locale, cx))
    }
}

fn workspace_line(theme: &Theme, glyph: &str, color: Hsla, name: String, path: String) -> Div {
    div()
        .w_full()
        .px(px(10.))
        .py(px(6.))
        .flex()
        .items_center()
        .gap(px(10.))
        .rounded(theme.radius)
        .child(kit::icon(glyph, theme.icon.md, color))
        .child(
            div().flex_1().min_w_0()
                .child(div().truncate().font_weight(FontWeight::MEDIUM).child(name))
                .child(ui::mono(path, theme).truncate()),
        )
}

fn actions_dropdown(id: impl Into<ElementId>, label: impl Into<SharedString>, theme: &Theme) -> Button {
    let label: SharedString = label.into();
    Button::new(id)
        .ghost()
        .small()
        .p_0()
        .size(theme.control.xs)
        .accessibility_label(label.clone())
        .tooltip(label)
        .child(Icon::default().path(kit::icon_path("Ellipsis")).with_size(theme.icon.sm))
}

fn agent_badge(engine: &str, dimmed: bool, theme: &Theme) -> Div {
    div()
        .size(theme.control.sm)
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .rounded(theme.radius)
        .border_1()
        .border_color(theme.line_subtle)
        .bg(theme.raised)
        .when(dimmed, |badge| badge.opacity(0.45))
        .child(ui::engine(engine, f32::from(theme.icon.md), theme))
}

fn status_badges(index: usize, state: SessionState, unseen: bool, started_at: Option<&str>, now: i64, locale: &str, theme: &Theme) -> Stateful<Div> {
    let row = div().id(("session-status", index)).flex().flex_shrink_0().items_center().gap(px(4.));
    match state {
        SessionState::Idle => row,
        SessionState::Waiting => row
            .child(kit::icon("CircleHelp", theme.icon.sm, theme.warning))
            .tooltip(crate::design::key_badge::tooltip(pick(locale, "Aguardando você", "Waiting for you"))),
        SessionState::Running => {
            let time = elapsed_label(started_at, now).to_string();
            row.child(div().size(px(6.)).rounded_full().bg(theme.info))
                .when(!time.is_empty(), |row| row.child(ui::mono(time, theme).text_color(theme.info)))
                .tooltip(crate::design::key_badge::tooltip(pick(locale, "Trabalhando", "Working")))
        }
        SessionState::Finished => {
            let label = match unseen {
                true => pick(locale, "Concluída · nova", "Done · new"),
                false => pick(locale, "Concluída", "Done"),
            };
            row.child(kit::icon("CheckCircle2", theme.icon.sm, theme.success))
                .when(unseen, |row| row.child(div().size(px(6.)).rounded_full().bg(theme.accent)))
                .tooltip(crate::design::key_badge::tooltip(label))
        }
    }
}

impl SessionsPage {
    fn matching_here(&self, here: Vec<ResolvedSession>, query: &str, workspace_name: &str, agents: &crate::design::agents::Agents) -> Vec<ResolvedSession> {
        here
            .into_iter()
            .filter(|session| matches_session(session, query, self.filter, session.project.as_deref().unwrap_or(workspace_name), agents))
            .collect()
    }

    fn matching_elsewhere(&self, elsewhere: Vec<BackgroundSession>, query: &str, agents: &crate::design::agents::Agents) -> Vec<BackgroundSession> {
        elsewhere
            .into_iter()
            .filter(|background| {
                let state = if background.waiting { SessionState::Waiting } else { SessionState::Running };
                let session = ResolvedSession {
                    id: background.id.clone(), title: background.title.clone(), engine: background.engine.clone(), created_at: String::new(),
                    current: false, held_elsewhere: false, folder: None, project: None, running: true, waiting: background.waiting,
                    state, started_at: None, updated_at: None, finished_at: None, unseen: false, starred: false, archived: false,
                };
                matches_session(&session, query, self.filter, &background.workspace, agents)
            })
            .collect()
    }

    fn keep_elapsed_times_fresh(&mut self, running: bool, cx: &mut Context<Self>) {
        if !running {
            self.tick = None;
        } else if self.tick.is_none() {
            self.tick = Some(cx.spawn(async move |this, cx| {
                loop {
                    cx.background_executor().timer(Duration::from_secs(15)).await;
                    if this.update(cx, |_, cx| cx.notify()).is_err() {
                        return;
                    }
                }
            }));
        }
    }

    fn page_header(&self, workspace_name: &str, busy: bool, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let new = ui::primary("session-new", pick(locale, "Nova sessão", "New session"))
            .tooltip(pick(locale, "Iniciar uma nova conversa neste workspace.", "Start a new conversation in this workspace."))
            .disabled(busy)
            .on_click(cx.listener(|this, _, window, cx| this.act("sessionNew", Value::Null, true, window, cx)));
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .child(kit::page_header(pick(locale, "Sessões", "Sessions"), theme).w_auto().mb_0())
            .child(ui::badge(workspace_name.to_owned(), theme.muted, theme))
            .child(div().flex_1())
            .child(new)
    }

    fn toolbar(&self, by: SessionGrouping, busy: bool, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let key = |value: &str, label: &str| (SharedString::from(value.to_owned()), SharedString::from(label.to_owned()));
        let filter = match self.filter {
            SessionFilter::All => "all",
            SessionFilter::Working => "working",
            SessionFilter::Waiting => "waiting",
            SessionFilter::Finished => "finished",
            SessionFilter::Archived => "archived",
        };
        let statuses = vec![
            key("all", pick(locale, "Todas", "All")),
            key("working", pick(locale, "Trabalhando", "Working")),
            key("waiting", pick(locale, "aguardando você", "waiting for you")),
            key("finished", pick(locale, "Concluídas", "Done")),
            key("archived", pick(locale, "Arquivadas", "Archived")),
        ];
        let status = ui::select("sessions-status", statuses, filter, false, ui::pick_handler(|this: &mut Self, value: SharedString, _, cx| {
            this.filter = match value.as_ref() {
                "working" => SessionFilter::Working,
                "waiting" => SessionFilter::Waiting,
                "finished" => SessionFilter::Finished,
                "archived" => SessionFilter::Archived,
                _ => SessionFilter::All,
            };
            cx.notify();
        }), cx);
        let groupings = vec![
            key("folder", pick(locale, "Por pasta", "By folder")),
            key("project", pick(locale, "Por projeto", "By project")),
            key("agent", pick(locale, "Por agente", "By agent")),
            key("date", pick(locale, "Por data", "By date")),
        ];
        let by_key = match by {
            SessionGrouping::Folder => "folder",
            SessionGrouping::Project => "project",
            SessionGrouping::Agent => "agent",
            SessionGrouping::Date => "date",
        };
        let grouping = ui::select("sessions-group", groupings, by_key, false, ui::pick_handler(|this: &mut Self, value: SharedString, _, cx| {
            this.grouping = Some(match value.as_ref() {
                "folder" => SessionGrouping::Folder,
                "project" => SessionGrouping::Project,
                "agent" => SessionGrouping::Agent,
                _ => SessionGrouping::Date,
            });
            cx.notify();
        }), cx);
        let add_label = pick(locale, "Nova pasta", "New folder");
        ui::panel(theme)
            .flex_row()
            .items_center()
            .gap(px(8.))
            .p(px(8.))
            .child(div().flex_1().min_w_0().child(kit::search_input(&self.search, theme)))
            .child(status)
            .child(grouping)
            .child(
                kit::disabled_icon_button(
                    kit::IconButton::new("folder-new", "FolderPlus", add_label, theme),
                    busy,
                    cx.listener(|this, _, window, cx| {
                        this.ask_name(Naming::NewFolder, String::new(), window, cx)
                    }),
                ),
            )
    }

    fn clear_filters(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let label = pick(locale, "Limpar filtros", "Clear filters");
        kit::icon_button("sessions-clear", "RotateCcw", label, theme)
            .on_click(cx.listener(|this, _, window, cx| {
                this.filter = SessionFilter::All;
                this.search.update(cx, |search, cx| search.set_value("", window, cx));
                cx.notify();
            }))
    }

    fn sessions_here(
        &mut self,
        sessions: Option<&[std::sync::Arc<SessionSummary>]>,
        matches: &[ResolvedSession],
        by: SessionGrouping,
        filtered: bool,
        busy: bool,
        slice: &SidebarSnapshot,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let locale = slice.locale.as_str();
        let count = sessions.is_some().then_some(matches.len());
        let mut here = ui::panel(theme).child(ui::panel_header(pick(locale, "Neste workspace", "In this workspace"), count, theme));
        let message = |text: &str| div().p(px(16.)).text_color(theme.muted).child(text.to_owned());
        here = match sessions {
            None => match &self.error {
                Some(error) => {
                    let workspace = slice.workspace_id.clone();
                    let retry = ui::button("sessions-retry", pick(locale, "Tentar de novo", "Try again"))
                        .on_click(cx.listener(move |this, _, window, cx| this.load_sessions(workspace.clone(), window, cx)));
                    let text = format!("{} {error}", pick(locale, "Não foi possível carregar as sessões.", "Could not load the sessions."));
                    here.child(div().p(px(12.)).flex().items_center().gap(px(12.)).child(div().flex_1().text_color(theme.error).child(text)).child(retry))
                }
                None => here.child(div().p(px(12.)).flex().flex_col().gap(px(8.)).children([0; 3].map(|_| ui::skeleton(28., theme)))),
            },
            Some(all) if all.is_empty() && !filtered => {
                here.child(art::empty_state(Art::Sessions, pick(locale, "Nenhuma sessão", "No sessions"), None, false, theme).h_auto())
            }
            Some(_) if matches.is_empty() && !(by == SessionGrouping::Folder && !self.folders.is_empty() && !filtered) => here.child(message(
                pick(locale, "Nenhum resultado", "No results"),
            )),
            Some(_) => {
                let groups = group_sessions(&matches, by, &self.folders, |engine| theme.agents.name(engine).to_owned(), filtered, chrono::Utc::now().timestamp_millis());
                if matches.len() > VIRTUAL_OVER {
                    here.child(self.virtual_groups(groups, by, slice.workspace_name.clone(), busy, locale.to_owned(), cx))
                } else {
                    let mut body = div().p(px(6.)).flex().flex_col().gap(px(8.));
                    for (index, group) in groups.iter().enumerate() {
                        body = body.child(self.group(index, group, by, &slice.workspace_name, busy, locale, cx));
                    }
                    here.child(body)
                }
            }
        };
        here
    }

    fn sessions_elsewhere(&self, elsewhere: &[BackgroundSession], busy: bool, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let now = chrono::Utc::now().timestamp_millis();
        let mut panel = ui::panel(theme).child(ui::panel_header(pick(locale, "Em outros workspaces", "In other workspaces"), Some(elsewhere.len()), theme));
        for (index, background) in elsewhere.iter().enumerate() {
            let id = background.id.clone();
            let hover = theme.hover;
            let state = if background.waiting { SessionState::Waiting } else { SessionState::Running };
            let title = if background.title.is_empty() { pick(locale, "Sem título", "Untitled").to_owned() } else { background.title.clone() };
            let mut row = div().id(("elsewhere", index)).mx(px(6.)).my(px(2.)).px(px(10.)).py(px(8.)).flex().items_center().gap(px(10.)).rounded(theme.radius)
                .child(agent_badge(&background.engine, false, theme))
                .child(div().flex_1().min_w_0()
                    .child(div().truncate().font_weight(FontWeight::MEDIUM).child(title))
                    .child(ui::mono(background.workspace.clone(), theme).truncate()))
                .child(status_badges(index, state, false, background.started_at.as_deref(), now, locale, theme));
            if !busy {
                row = row.tab_index(0).hover(move |style| style.bg(hover)).on_click(cx.listener(move |this, _, window, cx| {
                    this.act("sessionOpen", json!({"id": id}), true, window, cx)
                }));
            }
            panel = panel.child(row);
        }
        panel
    }

    fn manage_workspaces(&self, slice: &SidebarSnapshot, busy: bool, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let open = self.workspaces_open;
        let hover = theme.hover;
        let disclosure = div().id("workspaces-toggle").tab_index(0).w_full().px(px(12.)).py(px(10.)).flex().items_center().gap(px(8.)).rounded(theme.radius_xl)
            .text_color(theme.muted).font_weight(FontWeight::MEDIUM)
            .hover(move |style| style.bg(hover))
            .child(kit::icon("Layers", theme.icon.md, theme.subtle))
            .child(div().flex_1().child(pick(locale, "Gerenciar workspaces", "Manage workspaces")))
            .child(kit::icon(if open { "ChevronDown" } else { "ChevronRight" }, theme.icon.xs, theme.subtle))
            .on_click(cx.listener(|this, _, _, cx| {
                this.workspaces_open = !this.workspaces_open;
                cx.notify();
            }));
        let mut manage = ui::panel(theme).child(disclosure);
        if open {
            manage = manage.child(self.workspaces(slice, busy, locale, cx));
        }
        manage
    }
}

impl Render for SessionsPage {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let theme = &theme;
        let model = self.model.read(cx);
        let slice = SidebarSnapshot::from_store(&model.store);
        let sessions = model.store.sessions_here().map(|s| s.list.clone());
        let locale = slice.locale.clone();
        let locale = locale.as_str();
        let busy = slice.switching || self.pending;
        let query = self.search.read(cx).value().to_string();
        let filtered = !query.trim().is_empty() || self.filter != SessionFilter::All;
        let by = grouping_of(self.grouping, self.folders.len());
        let lists = merge_background_sessions(
            sessions.as_deref().unwrap_or_default(),
            &slice.background,
            Some(&slice.current_live),
            slice.conversation_id.as_deref(),
        );
        let matches = self.matching_here(lists.here, &query, &slice.workspace_name, &slice.agents);
        let elsewhere = self.matching_elsewhere(lists.elsewhere, &query, &slice.agents);
        let running = self.loaded.is_some() && (matches.iter().any(|session| session.running) || !elsewhere.is_empty());
        self.keep_elapsed_times_fresh(running, cx);

        let header = self.page_header(&slice.workspace_name, busy, locale, theme, cx);
        let toolbar = self.toolbar(by, busy, locale, theme, cx)
            .when(filtered, |toolbar| toolbar.child(self.clear_filters(locale, theme, cx)));
        let here = self.sessions_here(sessions.as_deref(), &matches, by, filtered, busy, &slice, theme, cx);
        let mut column = div().flex().flex_col().gap(px(16.)).child(header).child(toolbar).child(here);
        if sessions.is_some() && !elsewhere.is_empty() {
            column = column.child(self.sessions_elsewhere(&elsewhere, busy, locale, theme, cx));
        }
        let manage = self.manage_workspaces(&slice, busy, locale, theme, cx);
        kit::page("sessions-page", kit::WIDE_PAGE_WIDTH, column.child(manage))
    }
}

pub fn view(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| SessionsPage::new(model, window, cx)).into()
}

#[cfg(test)]
mod tests {
    use super::{Line, group_label, grouping_of, lines, valid_name};
    use crate::shell::abbreviate_home_under;
    use crate::conversation::sessions::SessionGrouping;

    #[test]
    fn groups_by_folder_only_when_folders_exist_and_names_the_rest() {
        assert_eq!(grouping_of(None, 0), SessionGrouping::Date);
        assert_eq!(grouping_of(None, 2), SessionGrouping::Folder);
        assert_eq!(grouping_of(Some(SessionGrouping::Agent), 2), SessionGrouping::Agent);
        assert_eq!(group_label("yesterday", None, "pt"), "Ontem");
        assert_eq!(group_label("project:", None, "en"), "No project");
        assert_eq!(group_label("f1", Some("Bugs"), "en"), "Bugs");
    }

    #[test]
    fn names_are_trimmed_and_cut_and_paths_shortened() {
        assert_eq!(valid_name("   "), None);
        assert_eq!(valid_name(&"á".repeat(80)).unwrap().chars().count(), 60);
        assert_eq!(abbreviate_home_under("/home/a/code", "/home/a"), "~/code");
        assert_eq!(abbreviate_home_under("/home/ab", "/home/a"), "/home/ab");
    }

    #[test]
    fn groups_flatten_into_headers_rows_and_empty_notes() {
        assert_eq!(lines(&[2, 0]), [Line::Header(0), Line::Row(0, 0), Line::Row(0, 1), Line::Header(1), Line::Empty(1)]);
    }
}
