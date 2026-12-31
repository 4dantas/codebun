use super::prompt_adapter::{context_hints, encode_updates, load_context};
use super::prompt_model::PromptModel;
use super::prompt_model::{ContextHints, learning::Learning};
use super::{Composer, Theme};
use crate::design::key_badge::keys;
use gpui_kit::component::input::PrepaintCaretGeometry;
use gpui_kit::*;
use serde_json::Value;
use std::cell::RefCell;

#[derive(Default)]
pub(super) struct LearnedPrompts {
    model: PromptModel,
    feedback: RefCell<Learning>,
    during_load: Vec<String>,
    last_miss: RefCell<Option<String>>,
}

impl LearnedPrompts {
    pub(super) fn clear_draft(&mut self) {
        self.last_miss.get_mut().take();
        self.feedback.get_mut().clear_draft();
    }

    pub(super) fn invalidate_offer(&mut self) {
        self.last_miss.get_mut().take();
        self.feedback.get_mut().invalidate_offer();
    }

    fn complete(&self, typed: &str, hints: impl FnOnce() -> ContextHints) -> Option<String> {
        if self.last_miss.borrow().as_deref() == Some(typed) {
            return None;
        }
        let mut learning = self.feedback.borrow_mut();
        if let Some(cached) = learning.cached(typed) {
            return Some(cached);
        }
        let prediction = self.model.predict(typed, &hints(), &learning.ranker);
        *self.last_miss.borrow_mut() = prediction.is_none().then(|| typed.to_owned());
        learning.offer(typed, prediction)
    }
}

impl Composer {
    pub(super) fn observe_prompt_edit(&mut self, cx: &App) {
        self.learned_prompts.last_miss.get_mut().take();
        let learning = self.learned_prompts.feedback.get_mut();
        if Theme::global(cx).shows_prompt_suggestions {
            learning.edited(&self.input.read(cx).value());
        } else {
            learning.clear_draft();
        }
    }

    pub(super) fn dismiss_prompt(&mut self, cx: &App) {
        self.learned_prompts.feedback.get_mut().dismiss();
        self.flush_prompt_learning(cx);
    }

    pub(super) fn correct_dictation(&mut self, transcript: &str, cx: &App) -> String {
        if !Theme::global(cx).shows_prompt_suggestions || self.prompt_read.is_some() {
            return transcript.to_owned();
        }
        let input = self.input.read(cx);
        let draft = input.value();
        let selection = input.selected_range();
        let Some(before) = draft.get(..selection.start) else { return transcript.to_owned() };
        let Some(after) = draft.get(selection.end..) else { return transcript.to_owned() };
        let prefix = if !before.is_empty() && !before.ends_with(char::is_whitespace) { format!("{before} ") } else { before.to_owned() };
        self.learned_prompts.feedback.get_mut().dictate(transcript, &prefix, after)
    }

    pub(super) fn learn_prompt(&mut self, draft: &str, cx: &mut Context<Self>) {
        if draft.trim_start().starts_with('/') || !Theme::global(cx).shows_prompt_suggestions {
            return;
        }
        self.learned_prompts.feedback.get_mut().submitted(draft);
        self.flush_prompt_learning(cx);
        self.learned_prompts.during_load.push(draft.to_owned());
        self.index_pending_prompts(cx);
    }

    fn index_pending_prompts(&mut self, cx: &mut Context<Self>) {
        if self.prompt_read.is_some() || self.learned_prompts.during_load.is_empty() {
            return;
        }
        let pending = std::mem::take(&mut self.learned_prompts.during_load);
        let mut model = std::mem::take(&mut self.learned_prompts.model);
        self.prompt_read = Some(cx.spawn(async move |this, cx| {
            let model = cx
                .background_spawn(async move {
                    for prompt in pending {
                        model.learn_sent(&prompt);
                    }
                    model
                })
                .await;
            let _ = this.update(cx, |this, cx| this.install_prompt_index(model, cx));
        }));
    }

    fn install_prompt_index(&mut self, model: PromptModel, cx: &mut Context<Self>) {
        self.learned_prompts.invalidate_offer();
        self.learned_prompts.model = model;
        self.prompt_read = None;
        self.index_pending_prompts(cx);
        cx.notify();
    }

    pub(super) fn flush_prompt_learning(&mut self, cx: &App) {
        let updates = self.learned_prompts.feedback.get_mut().take_updates();
        if updates.is_empty() || self.view.root_id.is_empty() {
            return;
        }
        let mut payload = encode_updates(&self.view.root_id, updates);
        if !self.view.space_id.is_empty() {
            payload["spaceId"] = Value::String(self.view.space_id.clone());
        }
        self.model.read(cx).call("recordPromptLearning", payload, cx).detach();
    }

    pub(super) fn prompt_suffix(&self, window: &Window, cx: &App) -> Option<String> {
        let input = self.input.read(cx);
        let is_session_unavailable =
            !self.view.connected || self.view.dictation.is_some() || self.view.switching || self.extras.mention.is_some();
        let is_suggestion_disabled =
            self.prompt_dismissed || self.prompt_read.is_some() || !Theme::global(cx).shows_prompt_suggestions;
        if is_suggestion_disabled || is_session_unavailable {
            return None;
        }
        if !input.focus_handle(cx).is_focused(window)
            || input.is_composing()
            || !input.selected_range().is_empty()
            || input.cursor() != input.text().len()
        {
            return None;
        }
        self.learned_prompts.complete(&input.value(), || context_hints(&self.model.read(cx).store, &self.attachments))
    }

    pub(super) fn load_learned_prompts(&mut self, cx: &mut Context<Self>) {
        self.prompt_read = None;
        self.learned_prompts = LearnedPrompts::default();
        if self.view.conversation.is_empty() || self.view.welcome {
            return;
        }
        let history = self.model.read(cx).call("promptContext", Value::Null, cx);
        let conversation = self.view.conversation.clone();
        let root = self.view.root_id.clone();
        self.prompt_read = Some(cx.spawn(async move |this, cx| {
            let reply = history.await.unwrap_or_default();
            let (model, learning) = cx.background_spawn(async move { load_context(reply, &conversation, &root) }).await;
            let _ = this.update(cx, |this, cx| {
                this.learned_prompts.feedback = RefCell::new(learning);
                this.install_prompt_index(model, cx);
            });
        }));
    }

    pub(super) fn accept_prompt_suggestion(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(suffix) = self.prompt_suffix(window, cx) else { return };
        self.learned_prompts.feedback.get_mut().accept();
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

    fn layout_prompt_preview(suffix: String, caret: PrepaintCaretGeometry, window: &mut Window, cx: &mut App) -> (AnyElement, Pixels) {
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
    use super::{Composer, ContextHints, LearnedPrompts, PromptModel, Theme};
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
            assert_eq!(model.continuation(typed, 0.), None);
        }
        assert!(model.continuation("primeira linha\nEscreva testes ", 0.).is_some());
    }

    #[test]
    fn ignored_suggestions_raise_the_bar_and_are_dropped_after_three_misses() {
        let learned = learned_from(&["zarpe o navio rumo ao porto norte"]);
        let starting_share = learned.feedback.borrow().ranker.min_share;
        for _ in 0..3 {
            assert_eq!(learned.complete("zarpe o navio ", ContextHints::default).as_deref(), Some("rumo ao porto norte"));
            learned.feedback.borrow_mut().edited("zarpe o navio x");
        }
        assert_eq!(learned.complete("zarpe o navio ", ContextHints::default), None);
        assert!(learned.feedback.borrow().ranker.min_share > starting_share);
        let fresh = learned_from(&["zarpe o navio rumo ao porto norte"]);
        assert!(fresh.complete("zarpe o navio ", ContextHints::default).is_some());
        assert!(fresh.complete("zarpe o navio r", ContextHints::default).is_some());
        fresh.feedback.borrow_mut().accept();
        fresh.feedback.borrow_mut().submitted("zarpe o navio rumo ao porto norte");
        assert!(fresh.feedback.borrow().ranker.min_share < starting_share);
    }

    #[test]
    fn steering_keeps_accepted_characters_and_records_only_the_project_signal() {
        platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, requests) = Bridge::record_requests();
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let (handle, composer) =
                gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| cx.new(|cx| Composer::new(model, window, cx))).unwrap();
            handle
                .update(cx, |_, window, cx| {
                    composer.update(cx, |composer, cx| {
                        composer.learned_prompts = learned_from(&["zarpe o navio amanhã"]);
                        composer.view.connected = true;
                        composer.view.is_principal_connected = true;
                        composer.view.busy = true;
                        composer.view.can_steer = true;
                        composer.view.root_id = "project".into();
                        composer.focus(window, cx);
                    });
                    composer.read(cx).input.clone().update(cx, |input, cx| input.replace("zarpe o navio ", window, cx));
                    window.draw(cx).clear(cx);
                    window.dispatch_keystroke(Keystroke::parse("tab").unwrap(), cx);
                    composer.update(cx, |composer, cx| composer.send_now(window, cx));
                })
                .unwrap();
            let calls: Vec<Value> = requests.try_iter().map(|line| serde_json::from_str(&line).unwrap()).collect();
            assert!(calls.iter().any(|call| call["command"] == "steer"));
            let record = calls.iter().find(|call| call["command"] == "recordPromptLearning").unwrap();
            assert_eq!(record["input"]["rootId"], "project");
            assert_eq!(record["input"]["feedback"][0]["saved"], 6);
            assert!(!record.to_string().contains("navio"));
            cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
        });
    }

    #[test]
    fn tab_accepts_only_the_visible_prompt_and_escape_dismisses_it() {
        platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let (handle, composer) =
                gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| cx.new(|cx| Composer::new(model, window, cx))).unwrap();
            handle
                .update(cx, |_, window, cx| {
                    let prefix = "Gere um site de ";
                    let input = composer.read(cx).input.clone();
                    composer.update(cx, |composer, cx| {
                        composer.learned_prompts =
                            learned_from(&["Gere um site de vendas de roupas", "Review this diff and flag potential regressions"]);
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
