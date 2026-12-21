use super::*;
use crate::host::local_state::{load_native_preferences, native_preferences_path, write_native_preferences};

const SECTION_PREFERENCES: &str = "sidebar-sections.json";
const DRAG_PREVIEW_GAP: Pixels = px(12.);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SectionState {
    Empty,
    Collapsed,
    Expanded,
}

#[derive(Default, Deserialize, serde::Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct SidebarSections {
    show_projects_first: bool,
    #[serde(skip)]
    collapsed: HashSet<SidebarSection>,
}

impl SidebarSections {
    pub(super) fn load() -> Self {
        native_preferences_path(SECTION_PREFERENCES)
            .filter(|_| !cfg!(test))
            .and_then(|path| load_native_preferences(&path))
            .unwrap_or_default()
    }

    fn save_order(&self) {
        let Some(path) = native_preferences_path(SECTION_PREFERENCES) else { return };
        if let Err(error) = write_native_preferences(&path, self) {
            eprintln!("codebun-ui: sidebar section order not saved: {error}");
        }
    }

    fn swap_sections(&mut self, dragged: SidebarSection, target: SidebarSection) -> bool {
        if dragged == target {
            return false;
        }
        self.show_projects_first = !self.show_projects_first;
        true
    }

    fn second_section(&self) -> SidebarSection {
        if self.show_projects_first { SidebarSection::Sessions } else { SidebarSection::Projects }
    }

    pub(super) fn append_in_order(
        &self,
        rows: &mut Vec<VirtualRow>,
        append_sessions: impl FnOnce(&mut Vec<VirtualRow>),
        append_projects: impl FnOnce(&mut Vec<VirtualRow>),
    ) {
        if self.show_projects_first {
            self.append(rows, SidebarSection::Projects, append_projects);
            self.append(rows, SidebarSection::Sessions, append_sessions);
        } else {
            self.append(rows, SidebarSection::Sessions, append_sessions);
            self.append(rows, SidebarSection::Projects, append_projects);
        }
    }

    fn append(
        &self,
        rows: &mut Vec<VirtualRow>,
        section: SidebarSection,
        append_children: impl FnOnce(&mut Vec<VirtualRow>),
    ) {
        if self.collapsed.contains(&section) {
            rows.push(VirtualRow::SectionHeader(section, SectionState::Collapsed));
            return;
        }
        let header = rows.len();
        rows.push(VirtualRow::SectionHeader(section, SectionState::Empty));
        append_children(rows);
        if rows.len() > header + 1 {
            rows[header] = VirtualRow::SectionHeader(section, SectionState::Expanded);
        }
    }

    pub(super) fn expand(&mut self, section: SidebarSection) {
        self.collapsed.remove(&section);
    }

    fn toggle(&mut self, section: SidebarSection) {
        if !self.collapsed.insert(section) {
            self.expand(section);
        }
    }

    fn collapse_visible(&mut self, rows: &[VirtualRow]) {
        for row in rows {
            if let VirtualRow::SectionHeader(section, SectionState::Expanded) = row {
                self.collapsed.insert(*section);
            }
        }
    }
}

pub(super) struct SidebarDragPreview {
    pub title: SharedString,
    pub cursor_offset: Point<Pixels>,
}

impl Render for SidebarDragPreview {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        let preview = div()
            .relative()
            .left(self.cursor_offset.x + DRAG_PREVIEW_GAP)
            .top(self.cursor_offset.y + DRAG_PREVIEW_GAP)
            .flex().items_center().h(theme.control.sm).px(px(8.))
            .rounded(theme.radius).bg(theme.overlay).border_1().border_color(theme.line)
            .font_family(theme.sans.clone()).font_weight(FontWeight::MEDIUM)
            .text_size(theme.text_xs.size).line_height(theme.text_xs.line)
            .text_color(theme.fg).child(self.title.clone());
        div().child(preview)
    }
}

impl SidebarSection {
    pub(super) fn for_add_command(command: &str, input: &Value) -> Option<Self> {
        match command {
            "sessionNew" if input["path"] == Model::INDEPENDENT_SESSIONS_PATH => Some(Self::Sessions),
            "workspacePick" => Some(Self::Projects),
            _ => None,
        }
    }

    fn title(self, locale: &str) -> &'static str {
        match self {
            Self::Sessions => pick(locale, "Sessões", "Sessions"),
            Self::Projects => pick(locale, "Projetos", "Projects"),
        }
    }
}

impl SessionsView {
    pub(super) fn has_expanded_folder(&self) -> bool {
        self.rows.iter().any(|row| matches!(row, VirtualRow::SectionHeader(_, SectionState::Expanded)))
    }

    pub(super) fn collapse_all_folders(&mut self, cx: &mut Context<Self>) {
        self.sections.collapse_visible(&self.rows);
        self.is_current_project_collapsed = true;
        self.expanded_projects.clear();
        self.archived_projects_open = false;
        self.shown_session_limits.clear();
        self.rebuild_rows(cx);
        cx.notify();
    }

    fn reorder_sections(&mut self, dragged: SidebarSection, target: SidebarSection, cx: &mut Context<Self>) {
        if self.sections.swap_sections(dragged, target) {
            self.sections.save_order();
            self.rebuild_rows(cx);
            cx.notify();
        }
    }

    pub(super) fn render_section_header(&self, section: SidebarSection, state: SectionState, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx);
        let title = section.title(&self.sidebar_snapshot.locale);
        let is_expanded = state == SectionState::Expanded;
        let highlight = theme.active;
        let accent = theme.accent;
        let label = div()
            .id(match section {
                SidebarSection::Sessions => "sessions-section",
                SidebarSection::Projects => "projects-section",
            })
            .flex().flex_1().min_w_0().h(theme.control.sm).items_center()
            .px(px(8.)).gap(px(6.)).rounded(theme.radius)
            .cursor(CursorStyle::OpenHand)
            .on_drag(section, move |_, cursor_offset, _, cx| cx.new(|_| SidebarDragPreview { title: title.into(), cursor_offset }))
            .drag_over::<SidebarSection>(move |style, dragged, _, _| {
                if *dragged == section { style } else { style.bg(highlight).text_color(accent) }
            })
            .on_drop(cx.listener(move |this, dragged: &SidebarSection, _, cx| this.reorder_sections(*dragged, section, cx)))
            .when(state != SectionState::Empty, |label| label
                .role(Role::Button).tab_index(0)
                .aria_label(title).aria_expanded(is_expanded)
                .focus_visible(|style| style.bg(theme.active).text_color(theme.fg))
                .hover(|style| style.bg(theme.hover).text_color(theme.fg))
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.sections.toggle(section);
                    this.rebuild_rows(cx);
                    cx.notify();
                })))
            .child(kit::icon(if is_expanded { "ChevronDown" } else { "ChevronRight" }, theme.icon.xs, theme.subtle))
            .child(div().min_w_0().truncate().child(title));
        div()
            .h(theme.control.sm + PROJECT_TOP_GAP).w_full().pt(PROJECT_TOP_GAP)
            .relative().flex().items_center()
            .text_size(theme.text_xs.size).line_height(theme.text_xs.line)
            .font_weight(FontWeight::MEDIUM).text_color(theme.muted)
            .when(section == self.sections.second_section(), |header| {
                header.child(div().absolute().left_0().top(PROJECT_TOP_GAP / 2.)
                    .w_full().border_t_1().border_color(theme.line_subtle))
            })
            .child(label)
            .child(self.section_add_button(section, cx))
    }

    fn section_add_button(&self, section: SidebarSection, cx: &Context<Self>) -> AnyElement {
        let locale = &self.sidebar_snapshot.locale;
        let (button_id, label) = match section {
            SidebarSection::Sessions => ("sessions-new-independent", pick(locale, "Nova sessão", "New session")),
            SidebarSection::Projects => ("sessions-open-folder", pick(locale, "Adicionar projeto…", "Add project…")),
        };
        kit::disabled_icon_button(
            kit::IconButton::new(button_id, "Plus", label, Theme::global(cx)),
            self.is_busy(),
            cx.listener(move |this, _, window, cx| match section {
                SidebarSection::Sessions => {
                    this.run_act("sessionNew", json!({ "path": Model::INDEPENDENT_SESSIONS_PATH }), window, cx);
                }
                SidebarSection::Projects => this.run_act("workspacePick", Value::Null, window, cx),
            }),
        ).into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::{Model, SidebarSection, SidebarSections, VirtualRow};
    use super::SectionState::{Collapsed, Empty, Expanded};
    use super::SidebarSection::{Projects, Sessions};
    use super::VirtualRow::{ArchivedProjectsToggle, SectionHeader};
    use serde_json::{Value, json};

    #[test]
    fn empty_sections_collapse_without_hiding_later_content() {
        let sections = SidebarSections::default();
        let mut rows = Vec::new();
        sections.append_in_order(&mut rows, |_| {}, |_| {});
        assert!(matches!(rows.as_slice(), [SectionHeader(Sessions, Empty), SectionHeader(Projects, Empty)]));

        rows.clear();
        sections.append(&mut rows, Projects, |rows| rows.push(ArchivedProjectsToggle(1)));
        assert!(matches!(rows.as_slice(), [SectionHeader(Projects, Expanded), ArchivedProjectsToggle(1)]));
    }

    #[test]
    fn dropping_on_the_other_header_swaps_whole_sections_and_preserves_collapsed_state() {
        let mut sections = SidebarSections::default();
        let build_rows = |sections: &SidebarSections| {
            let mut rows = Vec::new();
            sections.append_in_order(
                &mut rows,
                |rows| rows.push(VirtualRow::SkeletonRow),
                |rows| rows.push(ArchivedProjectsToggle(1)),
            );
            rows
        };
        assert!(sections.swap_sections(Projects, Sessions));
        assert_eq!(sections.second_section(), Sessions);
        assert!(matches!(build_rows(&sections).as_slice(), [
            SectionHeader(Projects, Expanded), ArchivedProjectsToggle(1),
            SectionHeader(Sessions, Expanded), VirtualRow::SkeletonRow
        ]));
        sections.toggle(Projects);
        assert!(!sections.swap_sections(Sessions, Sessions));
        assert!(matches!(build_rows(&sections).as_slice(), [
            SectionHeader(Projects, Collapsed), SectionHeader(Sessions, Expanded), VirtualRow::SkeletonRow
        ]));
        assert!(sections.swap_sections(Sessions, Projects));
        assert_eq!(sections.second_section(), Projects);
        assert!(matches!(build_rows(&sections).as_slice(), [
            SectionHeader(Sessions, Expanded), VirtualRow::SkeletonRow, SectionHeader(Projects, Collapsed)
        ]));
    }

    #[test]
    fn only_the_order_is_remembered_when_reopening_the_sidebar() {
        let mut sections = SidebarSections::default();
        sections.toggle(Sessions);
        sections.swap_sections(Sessions, Projects);
        let saved = serde_json::to_value(sections).unwrap();
        assert_eq!(saved, json!({ "showProjectsFirst": true }));
        let restored: SidebarSections = serde_json::from_value(saved).unwrap();
        let mut rows = Vec::new();
        restored.append_in_order(&mut rows, |_| {}, |_| {});
        assert!(matches!(rows.as_slice(), [SectionHeader(Projects, Empty), SectionHeader(Sessions, Empty)]));
    }

    #[test]
    fn toggling_a_section_keeps_the_other_section_and_its_rows() {
        let mut sections = SidebarSections::default();
        sections.toggle(Sessions);
        let mut rows = Vec::new();
        sections.append(&mut rows, Sessions, |_| panic!("hidden sessions should not be built"));
        sections.append(&mut rows, Projects, |rows| rows.push(ArchivedProjectsToggle(1)));
        assert!(matches!(rows.as_slice(), [
            SectionHeader(Sessions, Collapsed), SectionHeader(Projects, Expanded), ArchivedProjectsToggle(1)
        ]));

        sections.collapse_visible(&rows);
        sections.toggle(Sessions);
        rows.clear();
        sections.append(&mut rows, Sessions, |rows| rows.push(VirtualRow::SkeletonRow));
        sections.append(&mut rows, Projects, |_| panic!("hidden projects should not be built"));
        assert!(matches!(rows.as_slice(), [
            SectionHeader(Sessions, Expanded), VirtualRow::SkeletonRow, SectionHeader(Projects, Collapsed)
        ]));
    }

    #[test]
    fn a_new_project_session_does_not_expand_independent_sessions() {
        let independent = json!({ "path": Model::INDEPENDENT_SESSIONS_PATH });
        assert_eq!(SidebarSection::for_add_command("sessionNew", &independent), Some(Sessions));
        assert_eq!(SidebarSection::for_add_command("sessionNew", &json!({ "path": "/project" })), None);
        assert_eq!(SidebarSection::for_add_command("workspacePick", &Value::Null), Some(Projects));
    }
}
