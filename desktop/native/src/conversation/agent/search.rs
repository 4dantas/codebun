use gpui_kit::component::input::{InputEvent, InputState, MoveDown, MoveUp};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::Value;
use std::sync::Arc;

use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::store::Message;
use crate::design::theme::Theme;

fn strip_case_and_accent(c: char) -> char {
    match c.to_lowercase().next().unwrap_or(c) {
        'á' | 'à' | 'â' | 'ã' | 'ä' | 'å' => 'a',
        'é' | 'è' | 'ê' | 'ë' => 'e',
        'í' | 'ì' | 'î' | 'ï' => 'i',
        'ó' | 'ò' | 'ô' | 'õ' | 'ö' => 'o',
        'ú' | 'ù' | 'û' | 'ü' => 'u',
        'ç' => 'c',
        'ñ' => 'n',
        other => other,
    }
}

pub fn find(text: &str, query: &str) -> Option<(usize, usize)> {
    let needle: Vec<char> = query.trim().chars().map(strip_case_and_accent).collect();
    if needle.is_empty() {
        return None;
    }
    let haystack: Vec<(usize, char)> = text.char_indices().map(|(at, c)| (at, strip_case_and_accent(c))).collect();
    let from = haystack.windows(needle.len()).position(|part| part.iter().map(|(_, c)| *c).eq(needle.iter().copied()))?;
    let end = haystack.get(from + needle.len()).map_or(text.len(), |(at, _)| *at);
    Some((haystack[from].0, end))
}

fn searchable_text(row: &Message) -> String {
    if row.role == "activity"
        && let Ok(step) = serde_json::from_str::<Value>(&row.text)
    {
        return ["title", "target", "detail"]
            .iter()
            .filter_map(|key| step.get(key).and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n");
    }
    row.text.clone()
}

#[derive(Clone, Debug, PartialEq)]
pub struct Match {
    pub id: i64,
    pub excerpt: String,
    pub hit: std::ops::Range<usize>,
}

pub fn search(rows: &[Arc<Message>], query: &str, conversation: &str) -> Vec<Match> {
    rows.iter()
        .filter(|row| row.conversation_id == conversation)
        .filter_map(|row| {
            let text = searchable_text(row).replace(['\n', '\r', '\t'], " ");
            let (start, end) = find(&text, query)?;
            let from = text[..start].char_indices().rev().nth(51).map_or(0, |(at, _)| at);
            let to = text[end..].char_indices().nth(100).map_or(text.len(), |(at, _)| end + at);
            let lead = if from > 0 { "…" } else { "" };
            let tail = if to < text.len() { "…" } else { "" };
            let hit = lead.len() + start - from..lead.len() + end - from;
            Some(Match { id: row.id, excerpt: format!("{lead}{}{tail}", &text[from..to]), hit })
        })
        .collect()
}

pub fn neighbour(matches: &[Match], selected: Option<i64>, step: isize) -> Option<i64> {
    let count = matches.len() as isize;
    if count == 0 {
        return None;
    }
    let next = match matches.iter().position(|found| Some(found.id) == selected) {
        Some(at) => (at as isize + step).rem_euclid(count),
        None if step > 0 => 0,
        None => count - 1,
    };
    Some(matches[next as usize].id)
}

pub struct Open(pub bool);
impl Global for Open {}

pub struct SearchBar {
    pub input: Entity<InputState>,
    pub matches: Vec<Match>,
    pub selected: Option<i64>,
    pub locale: &'static str,
    scroll: ScrollHandle,
    _input: Subscription,
}

pub enum SearchEvent {
    Query,
    Go(i64),
    Close,
}

impl EventEmitter<SearchEvent> for SearchBar {}

impl SearchBar {
    pub fn new(locale: &'static str, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let input = cx.new(|cx| {
            InputState::new(window, cx).placeholder(pick(locale, "Buscar nas mensagens carregadas", "Search loaded messages"))
        });
        let _input = cx.subscribe(&input, |this, _, event: &InputEvent, cx| match event {
            InputEvent::Change => {
                this.selected = None;
                cx.emit(SearchEvent::Query);
            }
            InputEvent::PressEnter { shift, .. } => this.go(if *shift { -1 } else { 1 }, cx),
            _ => {}
        });
        input.update(cx, |input, cx| input.focus(window, cx));
        Self { input, matches: Vec::new(), selected: None, locale, scroll: ScrollHandle::new(), _input }
    }

    pub fn go(&mut self, step: isize, cx: &mut Context<Self>) {
        if let Some(id) = neighbour(&self.matches, self.selected, step) {
            self.select(id, cx);
        }
    }

    fn select(&mut self, id: i64, cx: &mut Context<Self>) {
        self.selected = Some(id);
        if let Some(at) = self.matches.iter().position(|found| found.id == id) {
            self.scroll.scroll_to_item(at);
        }
        cx.emit(SearchEvent::Go(id));
        cx.notify();
    }
}

impl Render for SearchBar {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.locale;
        let count = self.matches.len();
        let position = self.matches.iter().position(|found| Some(found.id) == self.selected);
        let status = (!self.input.read(cx).value().trim().is_empty()).then(|| match position {
            Some(position) => format!("{}/{count}", position + 1),
            None => count.to_string(),
        });
        let results = (count > 0).then(|| {
            div()
                .id("find-results")
                .mt(px(4.))
                .max_h(px(128.))
                .overflow_y_scroll()
                .track_scroll(&self.scroll)
                .children(self.matches.iter().map(|found| {
                    let id = found.id;
                    let current = Some(id) == self.selected;
                    let mark = HighlightStyle {
                        background_color: Some(theme.accent.opacity(0.2)),
                        color: Some(theme.fg),
                        ..Default::default()
                    };
                    div()
                        .id(("find-result", id as u64))
                        .px(px(8.))
                        .py(px(4.))
                        .rounded(theme.radius_md)
                        .text_color(if current { theme.fg } else { theme.muted })
                        .when(current, |this| this.bg(theme.chrome).border_l_2().border_color(theme.accent).pl(px(6.)))
                        .hover(|style| style.bg(theme.hover))
                        .line_clamp(2)
                        .child(StyledText::new(found.excerpt.clone()).with_highlights([(found.hit.clone(), mark)]))
                        .on_click(cx.listener(move |this, _, _, cx| this.select(id, cx)))
                }))
        });
        div()
            .id("chat-find")
            .capture_action(cx.listener(|this, _: &MoveUp, _, cx| {
                cx.stop_propagation();
                this.go(-1, cx)
            }))
            .capture_action(cx.listener(|this, _: &MoveDown, _, cx| {
                cx.stop_propagation();
                this.go(1, cx)
            }))
            .w_full()
            .flex_shrink_0()
            .border_b_1()
            .border_color(theme.line_subtle)
            .bg(theme.surface)
            .px(px(12.))
            .py(px(8.))
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .child(div().flex_1().min_w_0().child(kit::search_input(&self.input, &theme)))
                    .children(status.map(|status| {
                        div().flex_shrink_0().px(px(4.)).font_family(theme.mono.clone())
                            .text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.muted).child(status)
                    }))
                    .child(
                        kit::disabled_icon_button(
                            kit::IconButton::new("find-previous", "ArrowUp", pick(locale, "Mensagem anterior (Shift+Enter)", "Previous message (Shift+Enter)"), &theme),
                            count == 0,
                            cx.listener(|this, _, _, cx| this.go(-1, cx)),
                        ),
                    )
                    .child(
                        kit::disabled_icon_button(
                            kit::IconButton::new("find-next", "ArrowDown", pick(locale, "Próxima mensagem (Enter)", "Next message (Enter)"), &theme),
                            count == 0,
                            cx.listener(|this, _, _, cx| this.go(1, cx)),
                        ),
                    )
                    .child(
                        kit::icon_button("find-close", "X", pick(locale, "Fechar busca (Esc)", "Close search (Esc)"), &theme)
                            .on_click(cx.listener(|_, _, _, cx| cx.emit(SearchEvent::Close))),
                    ),
            )
            .children(results)
    }
}

#[cfg(test)]
mod tests {
    use super::{find, neighbour, search};
    use crate::host::store::Message;
    use std::sync::Arc;

    fn row(id: i64, role: &str, text: &str, conversation: &str) -> Arc<Message> {
        Arc::new(Message {
            id,
            conversation_id: conversation.into(),
            actor_id: "principal:1".into(),
            role: role.into(),
            text: text.into(),
            engine: None,
            mentions: Vec::new(),
            sender: None,
            recorded_at: String::new(),
        })
    }

    #[test]
    fn finds_ignoring_case_and_accents() {
        assert_eq!(find("A Função", "funcao"), Some((2, 10)));
        assert_eq!(find("abc", "  "), None);
        assert_eq!(find("abc", "abcd"), None);
        let rows = [
            row(1, "user", "corrija a função", "c"),
            row(2, "activity", r#"{"id":"funcao-interna","title":"Leu","target":"a.rs"}"#, "c"),
            row(3, "assistant", "FUNÇÃO pronta", "outra"),
        ];
        let found = search(&rows, "funcao", "c");
        assert_eq!(found.iter().map(|found| found.id).collect::<Vec<_>>(), [1]);
        assert_eq!(&found[0].excerpt[found[0].hit.clone()], "função");
        let long = format!("{}alvo{}", "é".repeat(200), "ü".repeat(200));
        let found = search(&[row(4, "user", &long, "c")], "alvo", "c");
        assert_eq!(&found[0].excerpt[found[0].hit.clone()], "alvo");
        assert!(found[0].excerpt.starts_with('…') && found[0].excerpt.ends_with('…'));
    }

    #[test]
    fn navigation_wraps_at_both_ends_of_the_search_results() {
        let matches = search(&[row(1, "user", "x", "c"), row(2, "user", "x", "c")], "x", "c");
        assert_eq!(neighbour(&matches, None, 1), Some(1));
        assert_eq!(neighbour(&matches, None, -1), Some(2));
        assert_eq!(neighbour(&matches, Some(2), 1), Some(1));
        assert_eq!(neighbour(&[], None, 1), None);
    }
}
