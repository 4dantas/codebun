use std::ops::Range;

use gpui_kit::component::input::{Escape, MoveDown, MoveUp};

use super::*;
use crate::design::format::format_relative;
use crate::design::fuzzy::marks;
use crate::host::local_state::{encode_state_key, read_unbounded_state_key, ui_state_directory, write_native_preferences};

const CONTENT_SEARCH_DEBOUNCE: Duration = Duration::from_millis(200);
const MIN_CONTENT_QUERY_CHARS: usize = 2;
const MAX_RECENT_SEARCHES: usize = 5;
const RECENT_SEARCHES_KEY: &str = "codebun.sessions.recent-searches";
const SEARCH_RESULT_EXTRA_HEIGHT: Pixels = px(4.);

#[derive(Clone, Debug, PartialEq)]
pub(super) struct ContentResult {
    pub id: String,
    pub title: String,
    pub snippet: Option<String>,
    pub when: String,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum SearchRow {
    Heading(SharedString),
    Loading,
    Failed(SharedString),
    Result(ContentResult),
    Recent(String),
    LoadMore,
    ClearHistory,
}

impl SearchRow {
    pub(super) fn height(&self, controls: ControlHeights) -> Pixels {
        match self {
            Self::Result(_) => controls.lg + SEARCH_RESULT_EXTRA_HEIGHT,
            Self::Heading(_) | Self::Loading | Self::Failed(_) => controls.sm,
            Self::Recent(_) | Self::LoadMore | Self::ClearHistory => controls.sm + ROW_GAP,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum SearchTarget {
    OpenSession(String),
    UseQuery(String),
    LoadMore,
    ClearHistory,
}

pub(super) fn target_of_row(row: &VirtualRow) -> Option<SearchTarget> {
    match row {
        VirtualRow::SessionRow { session, .. } => Some(SearchTarget::OpenSession(session.id.clone())),
        VirtualRow::ListedSession { session, .. } => Some(SearchTarget::OpenSession(session.id.clone())),
        VirtualRow::Search(SearchRow::Result(result)) => Some(SearchTarget::OpenSession(result.id.clone())),
        VirtualRow::Search(SearchRow::Recent(query)) => Some(SearchTarget::UseQuery(query.clone())),
        VirtualRow::Search(SearchRow::LoadMore) => Some(SearchTarget::LoadMore),
        VirtualRow::Search(SearchRow::ClearHistory) => Some(SearchTarget::ClearHistory),
        _ => None,
    }
}

pub(super) fn selectable_row_indexes(rows: &[VirtualRow]) -> Vec<usize> {
    let is_clear_history = |row: &VirtualRow| matches!(row, VirtualRow::Search(SearchRow::ClearHistory));
    rows.iter()
        .enumerate()
        .filter(|(_, row)| target_of_row(row).is_some() && !is_clear_history(row))
        .map(|(index, _)| index)
        .collect()
}

pub(super) fn step_highlight(selectable: &[usize], current: Option<usize>, step: isize) -> Option<usize> {
    if selectable.is_empty() {
        return None;
    }
    let count = selectable.len() as isize;
    let position = current.and_then(|row| selectable.iter().position(|&index| index == row));
    let next = match position {
        Some(position) => (position as isize + step).rem_euclid(count),
        None if step > 0 => 0,
        None => count - 1,
    };
    Some(selectable[next as usize])
}

pub(super) fn parse_content_results(found: &Value, now_ms: i64, locale: &str) -> Vec<ContentResult> {
    let text = |item: &Value, key: &str| item[key].as_str().map(str::to_owned);
    found
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            Some(ContentResult {
                id: text(item, "id")?,
                title: text(item, "title").unwrap_or_default(),
                snippet: text(item, "snippet").filter(|snippet| !snippet.is_empty()),
                when: text(item, "at").map(|at| format_relative(&at, locale, now_ms)).unwrap_or_default(),
            })
        })
        .collect()
}

pub(super) fn without_sessions_already_listed(results: &[ContentResult], listed_ids: &HashSet<String>) -> Vec<ContentResult> {
    let mut seen = listed_ids.clone();
    results.iter().filter(|result| seen.insert(result.id.clone())).cloned().collect()
}


pub(super) fn highlight_ranges(text: &str, query: &str) -> Vec<Range<usize>> {
    let byte_offset = |char_index: usize| text.char_indices().nth(char_index).map_or(text.len(), |(offset, _)| offset);
    marks(query, text, false).into_iter().map(|(from, to)| byte_offset(from)..byte_offset(to)).collect()
}

pub(super) fn remember_search(recent: &mut Vec<String>, query: &str) {
    let query = query.trim();
    if query.chars().count() < MIN_CONTENT_QUERY_CHARS {
        return;
    }
    recent.retain(|earlier| !earlier.eq_ignore_ascii_case(query));
    recent.insert(0, query.to_owned());
    recent.truncate(MAX_RECENT_SEARCHES);
}

fn recent_search_directory() -> std::path::PathBuf {
    if cfg!(test) {
        return std::env::temp_dir().join(format!("codebun-ui-test-{}", std::process::id()));
    }
    ui_state_directory()
}

fn recent_search_key(space_id: &str) -> String {
    match space_id {
        "" | "default" => RECENT_SEARCHES_KEY.to_owned(),
        _ => format!("{RECENT_SEARCHES_KEY}.{space_id}"),
    }
}

fn read_recent_searches(space_id: &str) -> Vec<String> {
    let mut recent: Vec<String> = read_unbounded_state_key(&recent_search_directory(), &recent_search_key(space_id)).unwrap_or_default();
    recent.truncate(MAX_RECENT_SEARCHES);
    recent
}

fn write_recent_searches(space_id: &str, recent: &[String]) {
    let file_name = format!("{}.json", encode_state_key(&recent_search_key(space_id)));
    let path = recent_search_directory().join(file_name);
    let temporary = path.with_extension(format!("json.{}.tmp", std::process::id()));
    let write = write_native_preferences(&temporary, &recent).and_then(|()| std::fs::rename(temporary, path));
    if let Err(error) = write {
        eprintln!("codebun-ui: could not store {RECENT_SEARCHES_KEY}: {error}");
    }
}

#[derive(Debug)]
pub(super) enum ContentStatus {
    Idle,
    Loading,
    Failed(String),
    Found,
}

pub(super) struct ContentSearch {
    pub status: ContentStatus,
    results: Vec<ContentResult>,
    total: usize,
    pub highlighted_row: Option<usize>,
    pub recent: Vec<String>,
    pub is_input_focused: bool,
    task: Option<Task<()>>,
}

impl ContentSearch {
    pub(super) fn new(space_id: &str) -> Self {
        Self {
            status: ContentStatus::Idle,
            results: Vec::new(),
            total: 0,
            highlighted_row: None,
            recent: read_recent_searches(space_id),
            is_input_focused: false,
            task: None,
        }
    }
}

fn is_content_query(query: &str) -> bool {
    query.trim().chars().count() >= MIN_CONTENT_QUERY_CHARS
}

struct SearchPosition {
    row_index: usize,
    selected: bool,
}

impl SessionsView {
    pub(super) fn handle_search_input_event(&mut self, input: &Entity<InputState>, event: &InputEvent, window: &mut Window, cx: &mut Context<Self>) {
        match event {
            InputEvent::Change => {
                let next = input.read(cx).value().to_string();
                if next != self.query {
                    self.query = next;
                    self.content_search.highlighted_row = None;
                    self.schedule_content_search(cx);
                    self.rebuild_rows(cx);
                    cx.notify();
                }
            }
            InputEvent::PressEnter { .. } => self.open_highlighted_search_row(window, cx),
            InputEvent::Focus | InputEvent::Blur => {
                self.content_search.is_input_focused = matches!(event, InputEvent::Focus);
                self.rebuild_rows(cx);
                cx.notify();
            }
        }
    }

    pub(super) fn schedule_content_search(&mut self, cx: &mut Context<Self>) {
        self.reset_content_search();
        if is_content_query(&self.query) {
            self.request_search_page(cx);
        }
    }

    fn request_search_page(&mut self, cx: &mut Context<Self>) {
        if matches!(self.content_search.status, ContentStatus::Loading) {
            return;
        }
        let query = self.query.trim().to_owned();
        let offset = self.content_search.results.len();
        self.content_search.status = ContentStatus::Loading;
        self.content_search.task = Some(cx.spawn(async move |this, cx| {
            if offset == 0 {
                cx.background_executor().timer(CONTENT_SEARCH_DEBOUNCE).await;
            }
            let Ok(answer) = this.update(cx, |this, cx| {
                this.model.read(cx).call("searchSessions", json!({ "query": query, "offset": offset }), cx)
            }) else { return };
            let outcome = answer.await;
            let _ = this.update(cx, |this, cx| {
                if this.query.trim() != query {
                    return;
                }
                let search = &mut this.content_search;
                search.status = match outcome {
                    Ok(page) => {
                        search.results.extend(parse_content_results(&page["results"], current_epoch_ms(), &this.sidebar_snapshot.locale));
                        search.total = page["total"].as_u64().unwrap_or_default() as usize;
                        ContentStatus::Found
                    }
                    Err(error) => ContentStatus::Failed(error),
                };
                this.rebuild_rows(cx);
                cx.notify();
            });
        }));
    }

    pub(super) fn with_search_rows(&self, mut rows: Vec<VirtualRow>) -> Vec<VirtualRow> {
        let locale = &self.sidebar_snapshot.locale;
        if self.query.trim().is_empty() {
            if self.search_open && self.content_search.is_input_focused && !self.content_search.recent.is_empty() {
                rows.splice(0..0, self.recent_search_rows(locale));
            }
            return rows;
        }
        if !self.filter.permits_content_search() {
            return rows;
        }
        let listed: HashSet<String> = rows.iter().filter_map(|row| match target_of_row(row) {
            Some(SearchTarget::OpenSession(id)) => Some(id),
            _ => None,
        }).collect();
        let search = &self.content_search;
        let mut extra: Vec<_> = without_sessions_already_listed(&search.results, &listed).into_iter().map(SearchRow::Result).collect();
        match &search.status {
            ContentStatus::Idle => return rows,
            ContentStatus::Loading => extra.push(SearchRow::Loading),
            ContentStatus::Failed(error) => extra.push(SearchRow::Failed(error.clone().into())),
            ContentStatus::Found => {}
        }
        if search.results.len() < search.total && !matches!(search.status, ContentStatus::Loading) {
            extra.push(SearchRow::LoadMore);
        }
        if extra.is_empty() && search.total == 0 {
            return rows;
        }
        rows.retain(|row| !matches!(row, VirtualRow::EmptyFiltered));
        let mut heading = pick(locale, "Nas conversas", "In conversations").to_owned();
        if search.total > 0 {
            heading.push_str(&format!(" · {}/{}", search.results.len(), search.total));
        }
        rows.push(VirtualRow::Search(SearchRow::Heading(heading.into())));
        rows.extend(extra.into_iter().map(VirtualRow::Search));
        rows
    }

    fn recent_search_rows(&self, locale: &str) -> Vec<VirtualRow> {
        let heading = SearchRow::Heading(pick(locale, "Buscas recentes", "Recent searches").into());
        let queries = self.content_search.recent.iter().cloned().map(SearchRow::Recent);
        let clear = SearchRow::ClearHistory;
        std::iter::once(heading).chain(queries).chain(std::iter::once(clear)).map(VirtualRow::Search).collect()
    }

    pub(super) fn move_search_highlight(&mut self, step: isize, cx: &mut Context<Self>) {
        let selectable = selectable_row_indexes(&self.rows);
        self.content_search.highlighted_row = step_highlight(&selectable, self.content_search.highlighted_row, step);
        if let Some(row) = self.content_search.highlighted_row {
            self.scroll_handle.scroll_to_item(row, ScrollStrategy::Nearest);
        }
        cx.notify();
    }

    pub(super) fn escape_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.query.is_empty() {
            self.toggle_search(window, cx);
            return;
        }
        self.search_input.update(cx, |state, cx| state.set_value("", window, cx));
    }

    fn open_highlighted_search_row(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let highlighted = self.content_search.highlighted_row.or_else(|| selectable_row_indexes(&self.rows).first().copied());
        let target = highlighted.and_then(|row| self.rows.get(row)).and_then(target_of_row);
        if let Some(target) = target {
            self.activate_search_target(target, window, cx);
        }
    }

    pub(super) fn activate_search_target(&mut self, target: SearchTarget, window: &mut Window, cx: &mut Context<Self>) {
        match target {
            SearchTarget::OpenSession(id) => {
                remember_search(&mut self.content_search.recent, &self.query);
                write_recent_searches(&self.sidebar_snapshot.project_spaces.selected_id, &self.content_search.recent);
                self.run_act("sessionOpen", json!({ "id": id }), window, cx);
            }
            SearchTarget::UseQuery(query) => self.search_input.update(cx, |state, cx| state.set_value(query, window, cx)),
            SearchTarget::LoadMore => {
                self.request_search_page(cx);
                self.rebuild_rows(cx);
                cx.notify();
            }
            SearchTarget::ClearHistory => {
                self.content_search.recent.clear();
                write_recent_searches(&self.sidebar_snapshot.project_spaces.selected_id, &self.content_search.recent);
                self.rebuild_rows(cx);
                cx.notify();
            }
        }
    }

    pub(super) fn reset_content_search(&mut self) {
        self.content_search.results.clear();
        self.content_search.total = 0;
        self.content_search.task = None;
        self.content_search.status = ContentStatus::Idle;
        self.content_search.highlighted_row = None;
    }

    pub(super) fn search_keyboard_scope(&self, content: impl IntoElement, cx: &mut Context<Self>) -> Stateful<Div> {
        div()
            .id("sessions-search-keys")
            .capture_action(cx.listener(|this, _: &MoveUp, _, cx| {
                cx.stop_propagation();
                this.move_search_highlight(-1, cx);
            }))
            .capture_action(cx.listener(|this, _: &MoveDown, _, cx| {
                cx.stop_propagation();
                this.move_search_highlight(1, cx);
            }))
            .capture_action(cx.listener(|this, _: &Escape, window, cx| {
                cx.stop_propagation();
                this.escape_search(window, cx);
            }))
            .flex_1()
            .min_w_0()
            .child(content)
    }

    pub(super) fn decorate_search_option(&self, row_index: usize, element: AnyElement) -> AnyElement {
        if self.query.trim().is_empty() && !matches!(self.rows.get(row_index), Some(VirtualRow::Search(_))) {
            return element;
        }
        let Some(row) = self.rows.get(row_index) else { return element };
        if target_of_row(row).is_none() {
            return element;
        }
        let selected = self.content_search.highlighted_row == Some(row_index);
        div()
            .id(("sessions-search-option", row_index))
            .role(Role::ListBoxOption)
            .aria_selected(selected)
            .w_full()
            .child(element)
            .into_any_element()
    }

    pub(super) fn render_search_row(&self, row: SearchRow, row_index: usize, cx: &mut Context<Self>) -> AnyElement {
        let theme = Theme::global(cx).clone();
        let selected = self.content_search.highlighted_row == Some(row_index);
        match row {
            SearchRow::Heading(title) => search_note(title, &theme).font_weight(FontWeight::MEDIUM).into_any_element(),
            SearchRow::Loading => search_note(pick(&self.sidebar_snapshot.locale, "Buscando…", "Searching…").into(), &theme).into_any_element(),
            SearchRow::Failed(error) => search_note(error, &theme).text_color(theme.error).into_any_element(),
            SearchRow::Result(result) => self.render_content_result(result, SearchPosition { row_index, selected }, &theme, cx).into_any_element(),
            SearchRow::Recent(query) => self.render_recent_search(query, SearchPosition { row_index, selected }, &theme, cx).into_any_element(),
            SearchRow::LoadMore => {
                let label = pick(&self.sidebar_snapshot.locale, "Carregar mais", "Load more");
                search_option(("sessions-search-more", row_index), selected, &theme)
                    .cursor_pointer()
                    .text_color(theme.accent)
                    .on_click(cx.listener(|this, _, window, cx| this.activate_search_target(SearchTarget::LoadMore, window, cx)))
                    .child(label)
                    .into_any_element()
            }
            SearchRow::ClearHistory => {
                let label = pick(&self.sidebar_snapshot.locale, "Limpar histórico", "Clear search history");
                search_option(("sessions-search-clear", row_index), selected, &theme)
                    .text_color(theme.muted)
                    .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| this.activate_search_target(SearchTarget::ClearHistory, window, cx)))
                    .child(label)
                    .into_any_element()
            }
        }
    }

    fn render_recent_search(
        &self,
        query: String,
        SearchPosition { row_index, selected }: SearchPosition,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let target = SearchTarget::UseQuery(query.clone());
        search_option(("sessions-search-recent", row_index), selected, theme)
            .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, window, cx| this.activate_search_target(target.clone(), window, cx)))
            .child(kit::icon("Search", theme.icon.sm, theme.subtle))
            .child(div().flex_1().min_w_0().truncate().text_color(theme.fg).child(query))
    }

    fn render_content_result(
        &self,
        result: ContentResult,
        SearchPosition { row_index, selected }: SearchPosition,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let target = SearchTarget::OpenSession(result.id.clone());
        let mark = HighlightStyle { color: Some(theme.accent), font_weight: Some(FontWeight::SEMIBOLD), ..Default::default() };
        let snippet = result.snippet.map(|snippet| {
            let ranges = highlight_ranges(&snippet, &self.query).into_iter().map(|range| (range, mark)).collect::<Vec<_>>();
            div()
                .truncate()
                .text_size(theme.text_xs.size)
                .line_height(theme.text_xs.line)
                .text_color(theme.muted)
                .child(StyledText::new(snippet).with_highlights(ranges))
        });
        let header = div()
            .flex()
            .items_center()
            .gap(px(8.))
            .child(div().flex_1().min_w_0().truncate().text_color(theme.fg).child(result.title))
            .child(div().flex_shrink_0().text_size(theme.text_xs.size).text_color(theme.subtle).child(result.when));
        search_option(("sessions-search-result", row_index), selected, theme)
            .flex_col()
            .items_stretch()
            .justify_center()
            .on_click(cx.listener(move |this, _, window, cx| this.activate_search_target(target.clone(), window, cx)))
            .child(header)
            .children(snippet)
    }
}

fn search_note(text: SharedString, theme: &Theme) -> Div {
    div()
        .h(theme.control.sm)
        .w_full()
        .px(px(8.))
        .flex()
        .items_center()
        .text_size(theme.text_xs.size)
        .line_height(theme.text_xs.line)
        .text_color(theme.subtle)
        .truncate()
        .child(text)
}

fn search_option(id: (&'static str, usize), selected: bool, theme: &Theme) -> Stateful<Div> {
    let hover = theme.hover;
    div()
        .id(id)
        .w_full()
        .px(px(8.))
        .py(px(2.))
        .flex()
        .items_center()
        .gap(px(8.))
        .rounded(theme.radius)
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
        .when(selected, |element| element.bg(theme.chrome))
        .hover(move |style| style.bg(hover))
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::rust_2024::test;

    fn result(id: &str) -> ContentResult {
        ContentResult { id: id.into(), title: id.into(), snippet: None, when: String::new() }
    }

    #[test]
    fn content_results_skip_sessions_already_listed_and_repeats() {
        let listed: HashSet<String> = ["a".to_owned()].into();
        let kept = without_sessions_already_listed(&[result("a"), result("b"), result("b"), result("c")], &listed);
        assert_eq!(kept.iter().map(|found| found.id.as_str()).collect::<Vec<_>>(), ["b", "c"]);
    }

    #[test]
    fn content_results_are_read_from_the_host_answer() {
        let found = json!([{"id": "s1", "title": "T", "snippet": "hello world", "at": "2026-12-10T10:00:00Z"}, {"id": "s2", "title": "U", "at": "bad"}, {"title": "no id"}]);
        let parsed = parse_content_results(&found, 0, "en");
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].snippet.as_deref(), Some("hello world"));
        assert_eq!(parsed[1].snippet, None);
    }

    #[test]
    fn highlight_wraps_and_starts_from_the_edges() {
        let selectable = [2, 5, 7];
        assert_eq!(step_highlight(&selectable, None, 1), Some(2));
        assert_eq!(step_highlight(&selectable, None, -1), Some(7));
        assert_eq!(step_highlight(&selectable, Some(7), 1), Some(2));
        assert_eq!(step_highlight(&selectable, Some(2), -1), Some(7));
        assert_eq!(step_highlight(&selectable, Some(5), 1), Some(7));
        assert_eq!(step_highlight(&selectable, Some(4), 1), Some(2));
        assert_eq!(step_highlight(&[], Some(1), 1), None);
    }

    #[test]
    fn enter_target_comes_from_the_row_kind() {
        let rows = vec![
            VirtualRow::Search(SearchRow::Heading("h".into())),
            VirtualRow::Search(SearchRow::Result(result("x"))),
            VirtualRow::Search(SearchRow::Recent("old".into())),
            VirtualRow::Search(SearchRow::LoadMore),
            VirtualRow::Search(SearchRow::ClearHistory),
        ];
        assert_eq!(selectable_row_indexes(&rows), [1, 2, 3]);
        assert_eq!(target_of_row(&rows[3]), Some(SearchTarget::LoadMore));
        assert_eq!(target_of_row(&rows[1]), Some(SearchTarget::OpenSession("x".into())));
        assert_eq!(target_of_row(&rows[2]), Some(SearchTarget::UseQuery("old".into())));
        assert_eq!(target_of_row(&rows[0]), None);
    }

    #[test]
    fn highlight_includes_combining_marks_at_the_right_byte_offsets() {
        let snippet = "Ação e café";
        for (query, expected) in [("acao", "Ação"), ("cafe", "café")] {
            let ranges = highlight_ranges(snippet, query);
            assert_eq!(ranges.len(), 1);
            assert_eq!(&snippet[ranges[0].clone()], expected);
        }
        assert!(highlight_ranges(snippet, "aao").is_empty());
    }

    #[test]
    fn highlight_ranges_are_byte_offsets_ignoring_case_and_accents() {
        let text = "ação de Ação";
        let ranges = highlight_ranges(text, "acao");
        assert_eq!(ranges.iter().map(|range| &text[range.clone()]).collect::<Vec<_>>(), ["ação"]);
        assert!(highlight_ranges(text, "zzz").is_empty());
    }

    #[test]
    fn recent_searches_keep_five_newest_without_repeats() {
        let mut recent = Vec::new();
        for query in ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "Alpha", "x"] {
            remember_search(&mut recent, query);
        }
        assert_eq!(recent, ["Alpha", "zeta", "epsilon", "delta", "gamma"]);
    }
}
