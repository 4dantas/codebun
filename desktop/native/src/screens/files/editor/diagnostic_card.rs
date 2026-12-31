use crate::design::ViewStyle;
use std::ops::Range;
use std::rc::Rc;
use std::time::Duration;

use gpui_kit::component::highlighter::{DiagnosticEntry, DiagnosticSeverity};
use gpui_kit::component::input::{EditorState, ToggleCodeActions};
use gpui_kit::*;

use super::FileTab;
use crate::design::i18n::pick;
use crate::design::key_badge::{keys, tooltip};
use crate::design::theme::Theme;

const SLOW_SEARCH_DELAY: Duration = Duration::from_millis(200);
const CLOSE_DELAY: Duration = Duration::from_millis(250);
const CARD_MAX_WIDTH: f32 = 480.;
const CARD_GAP: f32 = 4.;
const PROBLEMS_PANEL_TAB: &str = "lsp";
const QUICK_FIX_SHORTCUT: &str = "Alt+Enter";

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum QuickFixSearch {
    Waiting,
    Slow,
    Found,
    NoneAvailable,
}

impl QuickFixSearch {
    pub fn after_slow_delay(self) -> Self {
        if self == Self::Waiting { Self::Slow } else { self }
    }

    pub fn from_count(server_actions: usize) -> Self {
        if server_actions == 0 { Self::NoneAvailable } else { Self::Found }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum QuickFixSlot {
    Empty,
    Searching,
    NoneAvailable,
    Link,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FooterLinks {
    pub view_problem: bool,
    pub quick_fix: QuickFixSlot,
    pub fix_with_agent: bool,
}

pub fn footer_links(severity: DiagnosticSeverity, is_editable: bool, search: QuickFixSearch) -> Option<FooterLinks> {
    if !is_editable {
        return None;
    }
    let quick_fix = match search {
        QuickFixSearch::Waiting => QuickFixSlot::Empty,
        QuickFixSearch::Slow => QuickFixSlot::Searching,
        QuickFixSearch::Found => QuickFixSlot::Link,
        QuickFixSearch::NoneAvailable => QuickFixSlot::NoneAvailable,
    };
    Some(FooterLinks { view_problem: severity != DiagnosticSeverity::Hint, quick_fix, fix_with_agent: true })
}

pub fn should_keep_card_open(is_pointer_on_squiggle: bool, is_pointer_on_card: bool) -> bool {
    is_pointer_on_squiggle || is_pointer_on_card
}

pub(super) struct DiagnosticCard {
    entry: Rc<DiagnosticEntry>,
    search: QuickFixSearch,
    is_pointer_on_squiggle: bool,
    is_pointer_on_card: bool,
    close_timer: Option<Task<()>>,
    _search_task: Task<()>,
    _slow_search_timer: Task<()>,
}

impl DiagnosticCard {
    fn is_kept_open(&self) -> bool {
        should_keep_card_open(self.is_pointer_on_squiggle, self.is_pointer_on_card)
    }
}

impl FileTab {
    pub(super) fn take_library_diagnostic_popover(&mut self, editor: &Entity<EditorState>, cx: &mut Context<Self>) {
        let Some(entry) = editor.read(cx).diagnostic_popover() else { return };
        editor.update(cx, |editor, cx| editor.clear_diagnostic_popover(cx));
        match &mut self.diagnostic_card {
            Some(card) if card.entry == entry => {
                card.is_pointer_on_squiggle = true;
                card.close_timer = None;
            }
            _ => self.open_diagnostic_card(entry, cx),
        }
    }

    fn open_diagnostic_card(&mut self, entry: Rc<DiagnosticEntry>, cx: &mut Context<Self>) {
        let Some(editor) = self.editor.clone() else { return };
        let text = editor.read(cx).text().clone();
        let request = self.request_server_code_actions(&text, entry.range.clone(), cx);
        let search_task = cx.spawn(async move |this, cx| {
            let server_actions = match request {
                Some(request) => request.await.len(),
                None => 0,
            };
            this.update(cx, |this, cx| this.finish_quick_fix_search(QuickFixSearch::from_count(server_actions), cx)).ok();
        });
        let slow_search_timer = cx.spawn(async move |this, cx| {
            cx.background_executor().timer(SLOW_SEARCH_DELAY).await;
            this.update(cx, |this, cx| this.finish_quick_fix_search_if_waiting(cx)).ok();
        });
        self.diagnostic_card = Some(DiagnosticCard {
            entry,
            search: QuickFixSearch::Waiting,
            is_pointer_on_squiggle: true,
            is_pointer_on_card: false,
            close_timer: None,
            _search_task: search_task,
            _slow_search_timer: slow_search_timer,
        });
        cx.notify();
    }

    fn finish_quick_fix_search(&mut self, search: QuickFixSearch, cx: &mut Context<Self>) {
        if let Some(card) = &mut self.diagnostic_card {
            card.search = search;
            cx.notify();
        }
    }

    fn finish_quick_fix_search_if_waiting(&mut self, cx: &mut Context<Self>) {
        if let Some(card) = &mut self.diagnostic_card {
            card.search = card.search.after_slow_delay();
            cx.notify();
        }
    }

    pub(super) fn close_diagnostic_card(&mut self, cx: &mut Context<Self>) {
        if self.diagnostic_card.take().is_some() {
            cx.notify();
        }
    }

    pub(super) fn track_pointer_over_squiggle(&mut self, position: Point<Pixels>, cx: &mut Context<Self>) {
        let Some(editor) = self.editor.clone() else { return };
        let Some(card) = &mut self.diagnostic_card else { return };
        let editor = editor.read(cx);
        card.is_pointer_on_squiggle = editor.range_to_bounds(&card.entry.range).is_some_and(|bounds| bounds.contains(&position));
        self.close_diagnostic_card_after_delay_unless_kept_open(cx);
    }

    pub(super) fn leave_pointer_from_editor(&mut self, cx: &mut Context<Self>) {
        if let Some(card) = &mut self.diagnostic_card {
            card.is_pointer_on_squiggle = false;
        }
        self.close_diagnostic_card_after_delay_unless_kept_open(cx);
    }

    fn track_pointer_over_card(&mut self, is_over: bool, cx: &mut Context<Self>) {
        if let Some(card) = &mut self.diagnostic_card {
            card.is_pointer_on_card = is_over;
        }
        self.close_diagnostic_card_after_delay_unless_kept_open(cx);
    }

    fn close_diagnostic_card_after_delay_unless_kept_open(&mut self, cx: &mut Context<Self>) {
        let Some(card) = &mut self.diagnostic_card else { return };
        if card.is_kept_open() {
            card.close_timer = None;
            return;
        }
        if card.close_timer.is_some() {
            return;
        }
        card.close_timer = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(CLOSE_DELAY).await;
            this.update(cx, |this, cx| {
                if this.diagnostic_card.as_ref().is_some_and(|card| !card.is_kept_open()) {
                    this.close_diagnostic_card(cx);
                }
            })
            .ok();
        }));
    }

    fn open_problems_panel(&mut self, cx: &mut Context<Self>) {
        self.close_diagnostic_card(cx);
        self.model.update(cx, |model, cx| {
            model.set_ui(cx, |ui| {
                ui.panel = true;
                ui.panel_tab = Some(PROBLEMS_PANEL_TAB.into());
            })
        });
    }

    fn select_diagnostic_range(&mut self, range: Range<usize>, window: &mut Window, cx: &mut Context<Self>) -> Option<Entity<EditorState>> {
        let editor = self.editor.clone()?;
        editor.update(cx, |editor, cx| {
            editor.set_selected_range(range, cx);
            editor.focus(window, cx);
        });
        self.close_diagnostic_card(cx);
        Some(editor)
    }

    fn open_quick_fix_menu(&mut self, range: Range<usize>, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(editor) = self.select_diagnostic_range(range, window, cx) {
            editor.focus_handle(cx).dispatch_action(&ToggleCodeActions, window, cx);
        }
    }

    fn fix_diagnostic_with_agent(&mut self, range: Range<usize>, window: &mut Window, cx: &mut Context<Self>) {
        if self.select_diagnostic_range(range, window, cx).is_some() {
            self.fix_with_agent(window, cx);
        }
    }

    pub(super) fn diagnostic_card_overlay(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let card = self.diagnostic_card.as_ref()?;
        let bounds = self.editor.as_ref()?.read(cx).range_to_bounds(&card.entry.range)?;
        let theme = Theme::global(cx).clone();
        let locale = self.ui_locale(cx);
        let footer = footer_links(card.entry.severity, self.editable(), card.search)
            .map(|links| self.footer(links, card.entry.range.clone(), ViewStyle { locale, theme: &theme }, cx));
        let body = self.message_block(&card.entry, &theme).children(footer);
        let hover_surface = div()
            .id("diagnostic-card")
            .occlude()
            .pt(px(CARD_GAP))
            .on_hover(cx.listener(|this, is_hovered: &bool, _, cx| this.track_pointer_over_card(*is_hovered, cx)))
            .child(body);
        Some(deferred(anchored().position(bounds.bottom_left()).snap_to_window_with_margin(px(8.)).child(hover_surface)).with_priority(2).into_any_element())
    }

    fn message_block(&self, entry: &DiagnosticEntry, theme: &Theme) -> Div {
        let severity_color = match entry.severity {
            DiagnosticSeverity::Error => theme.error,
            DiagnosticSeverity::Warning => theme.warning,
            DiagnosticSeverity::Info => theme.info,
            DiagnosticSeverity::Hint => theme.subtle,
        };
        div()
            .max_w(px(CARD_MAX_WIDTH))
            .flex()
            .flex_col()
            .gap(px(6.))
            .px(px(12.))
            .py(px(8.))
            .rounded(theme.radius_xl)
            .border_1()
            .border_color(theme.line)
            .bg(theme.overlay)
            .shadow_lg()
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .text_color(theme.fg)
            .child(div().flex().gap(px(8.)).child(div().w(px(3.)).flex_shrink_0().rounded_full().bg(severity_color)).child(entry.message.to_string()))
    }

    fn footer(
        &self,
        links: FooterLinks,
        range: Range<usize>,
        ViewStyle { locale, theme }: ViewStyle<'static, '_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let mut footer = div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap_x(px(12.))
            .pt(px(6.))
            .border_t_1()
            .border_color(theme.line_subtle)
            .text_size(theme.text_xs.size).line_height(theme.text_xs.line);
        if links.view_problem {
            let label = pick(locale, "Ver problema", "View problem");
            footer = footer.child(link("diagnostic-view-problem", label, label, theme).on_click(cx.listener(|this, _, _, cx| this.open_problems_panel(cx))));
        }
        let quick_fix_range = range.clone();
        footer = match links.quick_fix {
            QuickFixSlot::Empty => footer,
            QuickFixSlot::Searching => footer.child(div().text_color(theme.subtle).child(pick(locale, "Procurando correções…", "Looking for fixes…"))),
            QuickFixSlot::NoneAvailable => footer.child(div().text_color(theme.subtle).child(pick(locale, "Nenhuma correção disponível", "No quick fixes available"))),
            QuickFixSlot::Link => {
                let label = pick(locale, "Correção rápida…", "Quick fix…");
                let hint = format!("{label} ({QUICK_FIX_SHORTCUT})");
                let quick_fix = link("diagnostic-quick-fix", label, hint, theme)
                    .on_click(cx.listener(move |this, _, window, cx| this.open_quick_fix_menu(quick_fix_range.clone(), window, cx)));
                footer.child(div().flex().items_center().gap(px(6.)).child(quick_fix).child(keys(QUICK_FIX_SHORTCUT, theme)))
            }
        };
        if links.fix_with_agent {
            let label = pick(locale, "✨ Corrigir com o agente", "✨ Fix with the agent");
            let hint = pick(locale, "Pede ao agente para corrigir este problema", "Ask the agent to fix this problem");
            footer = footer.child(link("diagnostic-fix-with-agent", label, hint, theme).on_click(cx.listener(move |this, _, window, cx| this.fix_diagnostic_with_agent(range.clone(), window, cx))));
        }
        footer
    }
}

fn link(id: &'static str, label: &'static str, hint: impl Into<SharedString> + 'static, theme: &Theme) -> Stateful<Div> {
    let (accent, hover) = (theme.accent, theme.fg);
    div().id(id).cursor_pointer().text_color(accent).hover(move |style| style.text_color(hover)).tooltip(tooltip(hint)).child(label)
}

#[cfg(test)]
mod tests {
    use gpui_kit::component::highlighter::DiagnosticSeverity;

    use super::{FooterLinks, QuickFixSearch, QuickFixSlot, footer_links, should_keep_card_open};

    fn links(severity: DiagnosticSeverity, is_editable: bool, search: QuickFixSearch) -> Option<FooterLinks> {
        footer_links(severity, is_editable, search)
    }

    #[test]
    fn a_read_only_editor_has_no_footer() {
        for severity in [DiagnosticSeverity::Error, DiagnosticSeverity::Warning, DiagnosticSeverity::Info, DiagnosticSeverity::Hint] {
            assert_eq!(links(severity, false, QuickFixSearch::Found), None);
        }
    }

    #[test]
    fn hints_do_not_offer_to_view_the_problem() {
        for severity in [DiagnosticSeverity::Error, DiagnosticSeverity::Warning, DiagnosticSeverity::Info] {
            assert!(links(severity, true, QuickFixSearch::Waiting).unwrap().view_problem);
        }
        let hint = links(DiagnosticSeverity::Hint, true, QuickFixSearch::Waiting).unwrap();
        assert!(!hint.view_problem && hint.fix_with_agent);
    }

    #[test]
    fn the_quick_fix_slot_follows_the_search() {
        let slot = |search| links(DiagnosticSeverity::Error, true, search).unwrap().quick_fix;
        assert_eq!(slot(QuickFixSearch::Waiting), QuickFixSlot::Empty);
        assert_eq!(slot(QuickFixSearch::Slow), QuickFixSlot::Searching);
        assert_eq!(slot(QuickFixSearch::Found), QuickFixSlot::Link);
        assert_eq!(slot(QuickFixSearch::NoneAvailable), QuickFixSlot::NoneAvailable);
    }

    #[test]
    fn the_search_turns_slow_only_while_nothing_came_back() {
        assert_eq!(QuickFixSearch::Waiting.after_slow_delay(), QuickFixSearch::Slow);
        assert_eq!(QuickFixSearch::Found.after_slow_delay(), QuickFixSearch::Found);
        assert_eq!(QuickFixSearch::NoneAvailable.after_slow_delay(), QuickFixSearch::NoneAvailable);
        assert_eq!(QuickFixSearch::Slow.after_slow_delay(), QuickFixSearch::Slow);
    }

    #[test]
    fn the_search_result_depends_on_the_server_actions_only() {
        assert_eq!(QuickFixSearch::from_count(0), QuickFixSearch::NoneAvailable);
        assert_eq!(QuickFixSearch::from_count(3), QuickFixSearch::Found);
    }

    #[test]
    fn the_card_stays_open_while_the_pointer_is_on_the_squiggle_or_on_the_card() {
        assert!(should_keep_card_open(true, false));
        assert!(should_keep_card_open(false, true));
        assert!(should_keep_card_open(true, true));
        assert!(!should_keep_card_open(false, false));
    }
}
