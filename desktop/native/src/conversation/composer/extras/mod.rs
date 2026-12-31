mod annotate;
pub(crate) use annotate::AttachmentAnnotationEvent;
mod attachments;
mod feature_mentions;
mod dictation;
mod drafts;
mod suggestions;

use super::*;
use feature_mentions::FeatureMention;
use std::cell::Cell;
use super::slash;
use crate::conversation::agent::context::{
    ContextRow, basename, context_rows, dirname, field, file_label, file_size, is_image, is_long, mention_at,
    mention_ranges, mentions, merge_attachments, text_attachment, unique_label,
};
use crate::conversation::agent::voice::{Finish, Recording};
use gpui_kit::component::WindowExt as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{InlineTokenContext, TextareaState};
use gpui_kit::component::menu::{PopupMenu, PopupMenuItem};

pub(super) struct Pending {
    id: u64,
    name: String,
    inline: bool,
}

enum Preview {
    Image,
    Loading,
    Text(SharedString, bool),
    Binary,
    Failed(SharedString),
}

pub(super) struct Mention {
    start: usize,
    query: String,
    files: Option<Vec<String>>,
    index: usize,
}

enum Choice {
    Feature(&'static FeatureMention),
    Context(ContextRow),
    File(String),
}

pub(super) fn mention_token(context: &InlineTokenContext, theme: &Theme) -> InputToken {
    let tint = theme.accent.opacity(0.15);
    InputToken::new(context).bg(tint).border_color(tint)
}

pub(super) struct Extras {
    pub(super) recording: Entity<Recording>,
    dictation: dictation::DictationPreview,
    pub(super) pending: Vec<Pending>,
    next: u64,
    items_for_closed_conversations: HashMap<String, Vec<Value>>,
    saved_annotations: HashMap<String, Vec<(String, Value)>>,
    inline: HashSet<String>,
    pub(super) mention: Option<Mention>,
    dismissed_list_text: Option<String>,
    active_slash_row: (usize, String),
    scroll: ScrollHandle,
    last_scrolled_to: Cell<Option<(usize, usize)>>,
    sources: Value,
    search: Option<Task<()>>,
    open_preview: Option<(String, Preview)>,
    pub(super) deriving: bool,
}

impl Extras {
    pub(super) fn new(recording: Entity<Recording>) -> Self {
        Self {
            recording,
            dictation: dictation::DictationPreview::default(),
            pending: Vec::new(),
            next: 0,
            items_for_closed_conversations: HashMap::new(),
            saved_annotations: HashMap::new(),
            inline: HashSet::new(),
            mention: None,
            dismissed_list_text: None,
            active_slash_row: (0, String::new()),
            scroll: ScrollHandle::new(),
            last_scrolled_to: Cell::new(None),
            sources: Value::Null,
            search: None,
            open_preview: None,
            deriving: false,
        }
    }
}

fn insertion_text(input: &TextareaState, piece: &str, spaced: bool) -> String {
    let draft = input.value();
    let before = draft.get(..input.selected_range().start).unwrap_or_default();
    if spaced && !before.is_empty() && !before.ends_with(char::is_whitespace) {
        format!(" {piece}")
    } else {
        piece.to_owned()
    }
}

impl Composer {
    pub(super) fn adopt_draft(&mut self, conversation: &str, written: &str) {
        if let Some(late) = self.extras.items_for_closed_conversations.remove(conversation) {
            merge_attachments(&mut self.attachments, late);
        }
        for (attachment_id, replacement) in self.extras.saved_annotations.remove(conversation).unwrap_or_default() {
            annotate::replace_image(&mut self.attachments, &attachment_id, replacement);
        }
        self.reindex(written);
        self.extras.pending.clear();
        self.extras.mention = None;
        self.extras.search = None;
        self.extras.open_preview = None;
        self.extras.deriving = false;
    }

    pub(super) fn reindex(&mut self, written: &str) {
        self.extras.inline = self
            .attachments
            .iter()
            .map(|item| field(item, "name"))
            .filter(|name| mentions(written, name))
            .map(str::to_owned)
            .collect();
    }

    fn changed_context(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.save_later(window, cx);
        cx.notify();
    }

    pub(super) fn insert_at_caret(&mut self, piece: &str, spaced: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.input.update(cx, |input, cx| {
            input.replace(insertion_text(input, piece, spaced), window, cx);
            input.focus(window, cx);
        });
        self.typed(window, cx);
        self.changed_context(window, cx);
    }

}

#[cfg(test)]
mod tests {
    use super::{Composer, Context, Mention, Window, feature_mentions};
    use crate::{design::theme::Theme, host::{bridge::Bridge, model::Model}};
    use gpui_kit::{AppContext as _, WindowOptions, platform};
    use serde_json::{Value, json};
    use std::time::Duration;

    fn with_copiloto(verify: impl FnOnce(&mut Composer, &mut Window, &mut Context<Composer>) + 'static) {
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let (handle, composer) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx|
                cx.new(|cx| Composer::new(model.clone(), window, cx))).unwrap();
            handle.update(cx, |_, window, cx| {
                model.update(cx, |model, _| model.store.ready(json!({"snapshot": {
                    "version":"1", "conversation":{"id":"chat"}, "canControlComputer": true
                }})).unwrap());
                composer.update(cx, |composer, cx| {
                    composer.refresh(window, cx);
                    verify(composer, window, cx);
                });
            }).unwrap();
            cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
        });
    }

    #[test]
    fn copiloto_completes_a_mention_without_attaching_or_sending_anything() {
        with_copiloto(|composer, window, cx| {
            composer.view.locale = "pt".into();
            for prefix in ["Olá @ coP", "Olá @func"] {
                composer.fill(format!("{prefix} veja a tela"), window, cx);
                let caret = prefix.len();
                composer.input.update(cx, |input, cx| input.set_selected_range(caret..caret, cx));
                composer.typed(window, cx);
                composer.popup_choose(None, true, window, cx);
                assert_eq!(composer.input.read(cx).value().as_ref(), "Olá @Copiloto veja a tela");
                let tokens = composer.input.read(cx).tokens();
                assert_eq!(tokens.len(), 1);
                assert_eq!(tokens[0].token().id().as_ref(), feature_mentions::COPILOTO.token_id);
                assert!(composer.attachments.is_empty() && composer.extras.pending.is_empty());
            }
            assert!(!composer.offers_feature(&feature_mentions::COPILOTO, "/btw @cop"));
            composer.view.can_control_computer = false;
            assert!(!composer.offers_feature(&feature_mentions::COPILOTO, "@cop"));
            composer.highlight(cx);
            assert!(composer.input.read(cx).tokens().is_empty());
        });
    }

    #[test]
    fn copiloto_has_its_own_label_and_keeps_the_draft_and_file_references_intact() {
        with_copiloto(|composer, window, cx| {
            let draft = "Olá @ copiloto confira @nota.rs";
            composer.attachments = vec![json!({"name":"nota.rs","kind":"file","path":"/nota.rs"})];
            composer.reindex(draft);
            composer.fill(draft.into(), window, cx);
            let tokens = composer.input.read(cx).tokens();
            assert_eq!(tokens.len(), 2);
            assert_eq!(tokens[0].token().label().as_ref(), "@Copiloto");
            assert_eq!(tokens[0].token().text().as_ref(), "@ copiloto");
            assert_eq!(tokens[0].token().id().as_ref(), feature_mentions::COPILOTO.token_id);
            assert_ne!(tokens[1].token().id().as_ref(), feature_mentions::COPILOTO.token_id);
            composer.view.can_control_computer = false;
            composer.highlight(cx);
            let input = composer.input.read(cx);
            assert_eq!(input.value().as_ref(), draft);
            assert_eq!(input.tokens().len(), 1);
            assert_eq!(input.tokens()[0].token().text().as_ref(), "@nota.rs");
        });
    }

    #[test]
    fn copiloto_can_be_extended_into_a_filename() {
        with_copiloto(|composer, window, cx| {
            composer.fill("@Copiloto".into(), window, cx);
            assert_eq!(composer.input.read(cx).tokens().len(), 1);
            composer.input.update(cx, |input, cx| {
                let end = input.value().len();
                input.set_selected_range(end..end, cx);
                input.replace(".rs", window, cx);
            });
            composer.highlight(cx);
            assert_eq!(composer.input.read(cx).value().as_ref(), "@Copiloto.rs");
            assert!(composer.input.read(cx).tokens().is_empty());
        });
    }

    #[test]
    fn restored_session_draft_places_the_caret_after_unicode_text() {
        platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let (handle, composer) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx|
                cx.new(|cx| Composer::new(model.clone(), window, cx))).unwrap();
            handle.update(cx, |_, window, cx| {
                model.update(cx, |model, _| {
                    model.store.ready(json!({"snapshot": {
                        "version": "1",
                        "conversation": {"id": "restored"},
                        "draft": {"text": "Ação 😀", "attachments": []}
                    }})).unwrap();
                });
                composer.update(cx, |composer, cx| {
                    composer.refresh(window, cx);
                    let input = composer.input.read(cx);
                    assert_eq!(input.value().as_ref(), "Ação 😀");
                    assert_eq!(input.selected_range(), "Ação 😀".len().."Ação 😀".len());
                });
            }).unwrap();
            cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
        });
    }

    #[test]
    fn resource_requests_append_and_late_whiteboards_belong_to_the_original_draft() {
        platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let (handle, composer) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx|
                cx.new(|cx| Composer::new(model, window, cx))).unwrap();
            handle.update(cx, |_, window, cx| composer.update(cx, |composer, cx| {
                let existing = json!({"id":"reference","kind":"file","path":"/notes.pdf"});
                let drawing = json!({"id":"drawing","kind":"file","source":"whiteboard","path":"/board.png"});
                let updated = json!({"id":"updated","kind":"file","source":"whiteboard","path":"/new.png"});
                composer.view.conversation = "active".into();
                composer.attachments = vec![existing.clone()];
                composer.fill("Report".into(), window, cx);
                composer.prepare(&json!({"conversationId":"active","kind":"append","draft":{"text":"Create a chart"}}), window, cx);
                composer.receive("active", vec![drawing.clone()], window, cx);
                composer.receive("active", vec![updated.clone()], window, cx);
                composer.receive("previous", vec![drawing.clone()], window, cx);
                assert_eq!(composer.input.read(cx).value().as_ref(), "Report\n\nCreate a chart");
                let end = composer.input.read(cx).value().len();
                assert_eq!(composer.input.read(cx).selected_range(), end..end);
                assert_eq!(composer.attachments, [existing.clone(), updated.clone()]);
                composer.attachments = vec![updated, existing.clone()];
                composer.adopt_draft("previous", "");
                assert_eq!(composer.attachments, [drawing, existing]);
            })).unwrap();
            cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
        });
    }

    #[test]
    fn stale_mentions_cannot_insert_and_attachment_highlights_follow_the_draft() {
        platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let (handle, composer) =
                gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| cx.new(|cx| Composer::new(model, window, cx)))
                    .unwrap();
            handle
                .update(cx, |_, window, cx| {
                    composer.update(cx, |this, cx| {
                        this.fill("oi @ab".into(), window, cx);
                        this.input.update(cx, |input, cx| input.set_selected_range(0..0, cx));
                        this.extras.mention =
                            Some(Mention { start: 3, query: "ab".into(), files: Some(vec!["ab.rs".into()]), index: 0 });
                        this.popup_choose(None, false, window, cx);
                        assert_eq!(this.input.read(cx).value().as_ref(), "oi @ab");
                        assert!(this.extras.mention.is_none() && this.extras.pending.is_empty());

                        this.attachments = vec![json!({"id": "a", "name": "a.rs"})];
                        this.reindex("veja @a.rs");
                        assert!(this.extras.inline.contains("a.rs"));
                        this.reindex("");
                        assert!(this.extras.inline.is_empty());
                    });
                })
                .unwrap();
            cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
        });
    }
}
