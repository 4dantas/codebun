use super::prompt_model::PromptModel;
use super::{Composer, Theme};
use crate::design::key_badge::keys;
use gpui_kit::component::input::PrepaintCaretGeometry;
use gpui_kit::*;
use serde_json::Value;
use std::cell::RefCell;
use std::collections::HashMap;

const INITIAL_MIN_SHARE: f32 = 0.4;
const MIN_SHARE_RANGE: (f32, f32) = (0.25, 0.8);
const ACCEPTED_SHARE_STEP: f32 = 0.03;
const IGNORED_SHARE_STEP: f32 = 0.01;
const IGNORES_BEFORE_SUPPRESSION: u8 = 3;

#[derive(Default)]
pub(super) struct LearnedPrompts {
    model: PromptModel,
    feedback: RefCell<SuggestionFeedback>,
}

struct SuggestionFeedback {
    min_share: f32,
    ignored: HashMap<String, u8>,
    last_shown: Option<(String, String)>,
}

impl Default for SuggestionFeedback {
    fn default() -> Self {
        Self { min_share: INITIAL_MIN_SHARE, ignored: HashMap::new(), last_shown: None }
    }
}

impl SuggestionFeedback {
    fn observe_typing(&mut self, typed: &str) {
        let Some((shown_for, suggestion)) = &self.last_shown else { return };
        let Some(added) = typed.strip_prefix(shown_for.as_str()).filter(|added| !added.is_empty()) else { return };
        if added == suggestion {
            self.accept();
        } else if !suggestion.starts_with(added) {
            *self.ignored.entry(suggestion.clone()).or_default() += 1;
            self.min_share = (self.min_share + IGNORED_SHARE_STEP).min(MIN_SHARE_RANGE.1);
            self.last_shown = None;
        }
    }

    fn accept(&mut self) {
        self.min_share = (self.min_share - ACCEPTED_SHARE_STEP).max(MIN_SHARE_RANGE.0);
        self.last_shown = None;
    }

    fn is_suppressed(&self, suggestion: &str) -> bool {
        self.ignored.get(suggestion).is_some_and(|count| *count >= IGNORES_BEFORE_SUPPRESSION)
    }
}

impl LearnedPrompts {
    pub(super) fn learn(&mut self, prompt: &str) {
        if is_learnable(prompt) {
            self.model.learn_sent(prompt);
        }
    }

    fn complete(&self, typed: &str) -> Option<String> {
        let mut feedback = self.feedback.borrow_mut();
        if let Some((shown_for, suggestion)) = &feedback.last_shown
            && shown_for == typed
        {
            return Some(suggestion.clone());
        }
        feedback.observe_typing(typed);
        let suggestion = complete_prompt(typed, &self.model, feedback.min_share).filter(|suggestion| !feedback.is_suppressed(suggestion));
        feedback.last_shown = suggestion.clone().map(|suggestion| (typed.to_owned(), suggestion));
        suggestion
    }

    fn accept(&self) {
        self.feedback.borrow_mut().accept();
    }
}

fn is_learnable(prompt: &str) -> bool {
    let prompt = prompt.trim();
    !prompt.is_empty() && !prompt.starts_with('/')
}

fn complete_prompt(typed: &str, model: &PromptModel, min_share: f32) -> Option<String> {
    if typed.trim().is_empty() || typed.starts_with('/') {
        return None;
    }
    model.continuation(typed.rsplit('\n').next().unwrap_or(typed), min_share)
}

impl Composer {
    pub(super) fn prompt_suffix(&self, window: &Window, cx: &App) -> Option<String> {
        let input = self.input.read(cx);
        if self.prompt_dismissed
            || !Theme::global(cx).shows_prompt_suggestions
            || !self.view.connected
            || self.view.dictation.is_some()
            || self.view.switching
            || self.extras.mention.is_some()
            || !input.focus_handle(cx).is_focused(window)
            || input.is_composing()
            || !input.selected_range().is_empty()
            || input.cursor() != input.text().len()
        {
            return None;
        }
        self.learned_prompts.complete(&input.value())
    }

    pub(super) fn load_learned_prompts(&self, cx: &mut Context<Self>) {
        let history = self.model.read(cx).call("promptHistory", Value::Null, cx);
        cx.spawn(async move |this, cx| {
            let sent: Vec<String> = match history.await {
                Ok(Value::Array(prompts)) => prompts.into_iter().filter_map(|prompt| prompt.as_str().map(str::to_owned)).filter(|prompt| is_learnable(prompt)).collect(),
                _ => Vec::new(),
            };
            let model = cx.background_spawn(async move { PromptModel::trained(&sent) }).await;
            let _ = this.update(cx, |this, _| this.learned_prompts = LearnedPrompts { model, ..LearnedPrompts::default() });
        })
        .detach();
    }

    pub(super) fn accept_prompt_suggestion(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(suffix) = self.prompt_suffix(window, cx) else { return };
        self.learned_prompts.accept();
        self.input.update(cx, |input, cx| input.replace(&suffix, window, cx));
        cx.stop_propagation();
    }

    pub(super) fn prompt_preview(cx: &Context<Self>) -> impl IntoElement + use<> {
        let composer = cx.entity().downgrade();
        canvas(
            move |bounds, window, cx| {
                let composer = composer.upgrade()?;
                let state = composer.read(cx);
                let hint = state.prompt_suffix(window, cx).zip(state.input.read(cx).prepaint_caret_geometry());
                let preview = hint.map(|(suffix, caret)| Self::layout_prompt_preview(suffix, caret, window, cx));
                let overflow = preview.as_ref().map_or(px(0.), |(_, overflow)| *overflow);
                if overflow != composer.read(cx).prompt_overflow {
                    cx.defer(move |cx| {
                        composer.update(cx, |composer, cx| {
                            composer.prompt_overflow = overflow;
                            cx.notify();
                        })
                    });
                }
                preview.map(|(preview, _)| (preview, bounds))
            },
            |_, layout, window, cx| {
                if let Some((mut preview, bounds)) = layout {
                    window.with_content_mask(Some(ContentMask { bounds }), |window| preview.paint(window, cx));
                }
            },
        )
        .absolute()
        .inset_0()
    }

    fn layout_prompt_preview(
        suffix: String,
        caret: PrepaintCaretGeometry,
        window: &mut Window,
        cx: &mut App,
    ) -> (AnyElement, Pixels) {
        let field = caret.input_bounds();
        let line_height = caret.line_height();
        let cursor = caret.cursor_bounds();
        let top = cursor.center().y + caret.scroll_offset().y - line_height / 2.;
        let indent = (cursor.right() - field.left()).clamp(px(0.), field.size.width);
        let theme = Theme::global(cx);
        let mut preview = div()
            .w(field.size.width)
            .flex()
            .flex_wrap()
            .items_center()
            .font_family(theme.sans.clone())
            .text_size(theme.text_md.size)
            .line_height(line_height)
            .text_color(theme.muted)
            .child(div().w(indent).h(line_height).flex_shrink_0())
            .children(suffix.split_inclusive(' ').map(|word| div().flex_shrink_0().child(word.to_owned())))
            .child(div().ml(px(4.)).child(keys("Tab", theme)))
            .into_any_element();
        let extent = preview.layout_as_root(size(field.size.width.into(), AvailableSpace::MinContent), window, cx);
        preview.prepaint_at(point(field.left(), top), window, cx);
        let overflow = (top + extent.height - field.bottom()).ceil().max(px(0.));
        (preview, overflow)
    }
}

#[cfg(test)]
mod tests {
    use super::{Composer, LearnedPrompts, PromptModel, Theme, complete_prompt};
    use crate::host::{bridge::Bridge, model::Model};
    use gpui_kit::{AppContext as _, Keystroke, WindowOptions, platform};
    use serde_json::{Value, json};
    use std::time::Duration;

    fn learned_from(prompts: &[&str]) -> LearnedPrompts {
        let sent: Vec<String> = prompts.iter().map(|prompt| (*prompt).to_owned()).collect();
        LearnedPrompts { model: PromptModel::trained(&sent), ..LearnedPrompts::default() }
    }

    #[test]
    fn commands_and_blank_drafts_get_no_suggestion() {
        let model = PromptModel::trained(&["/model opus".to_owned()]);
        for typed in ["", " ", "\n", "/mo", "/model "] {
            assert_eq!(complete_prompt(typed, &model, 0.), None);
        }
        assert!(complete_prompt("primeira linha\nEscreva testes ", &model, 0.).is_some());
    }

    #[test]
    fn ignored_suggestions_raise_the_bar_and_are_dropped_after_three_misses() {
        let learned = learned_from(&["zarpe o navio rumo ao porto norte"]);
        let starting_share = learned.feedback.borrow().min_share;
        for _ in 0..3 {
            assert_eq!(learned.complete("zarpe o navio ").as_deref(), Some("rumo ao porto norte"));
            assert_eq!(learned.complete("zarpe o navio x"), None);
        }
        assert_eq!(learned.complete("zarpe o navio "), None);
        assert!(learned.feedback.borrow().min_share > starting_share);
        let fresh = learned_from(&["zarpe o navio rumo ao porto norte"]);
        assert!(fresh.complete("zarpe o navio ").is_some());
        assert!(fresh.complete("zarpe o navio r").is_some());
        fresh.accept();
        assert!(fresh.feedback.borrow().min_share < starting_share);
    }

    #[test]
    fn tab_accepts_only_the_visible_prompt_and_escape_dismisses_it() {
        platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let (handle, composer) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                cx.new(|cx| Composer::new(model, window, cx))
            })
            .unwrap();
            handle
                .update(cx, |_, window, cx| {
                    let prefix = "Gere um site de ";
                    let input = composer.read(cx).input.clone();
                    composer.update(cx, |composer, cx| {
                        composer.learned_prompts = learned_from(&["Gere um site de vendas de roupas", "Review this diff and flag potential regressions"]);
                        composer.view.connected = true;
                        composer.focus(window, cx);
                    });
                    input.update(cx, |input, cx| input.replace(prefix, window, cx));
                    window.draw(cx).clear(cx);
                    assert_eq!(input.read(cx).value().as_ref(), prefix);
                    assert!(composer.read(cx).prompt_suffix(window, cx).is_some());
                    cx.global_mut::<Theme>().shows_prompt_suggestions = false;
                    assert!(composer.read(cx).prompt_suffix(window, cx).is_none());
                    cx.global_mut::<Theme>().shows_prompt_suggestions = true;
                    input.update(cx, |input, cx| input.set_selected_range(0..prefix.len(), cx));
                    assert!(composer.read(cx).prompt_suffix(window, cx).is_none());
                    input.update(cx, |input, cx| input.set_selected_range(prefix.len()..prefix.len(), cx));
                    window.dispatch_keystroke(Keystroke::parse("escape").unwrap(), cx);
                    assert!(composer.read(cx).prompt_suffix(window, cx).is_none());
                    assert_eq!(input.read(cx).value().as_ref(), prefix);
                    composer.update(cx, |composer, cx| composer.fill("".into(), window, cx));
                    input.update(cx, |input, cx| input.replace("Review this diff ", window, cx));
                    window.draw(cx).clear(cx);
                    window.dispatch_keystroke(Keystroke::parse("tab").unwrap(), cx);
                    assert_eq!(input.read(cx).value().as_ref(), "Review this diff and flag potential regressions");
                    assert!(composer.read(cx).prompt_suffix(window, cx).is_none());
                    composer.update(cx, |composer, cx| {
                        composer.model.update(cx, |model, _| {
                            model.slash_commands.commands = serde_json::from_value(json!([{
                                "name": "/model", "description": {"en":"","pt":""}, "argumentHint": {"en":"","pt":""},
                                "opensMenu": true, "showInPalette": true
                            }]))
                            .unwrap();
                        });
                        composer.fill(String::new(), window, cx);
                    });
                    input.update(cx, |input, cx| input.replace("/mo", window, cx));
                    window.draw(cx).clear(cx);
                    window.dispatch_keystroke(Keystroke::parse("tab").unwrap(), cx);
                    assert_eq!(input.read(cx).value().as_ref(), "/model ");
                })
                .unwrap();
            cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
        });
    }
}
