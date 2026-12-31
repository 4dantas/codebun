use super::*;

impl Composer {
    pub(in crate::conversation::composer) fn highlight(&mut self, cx: &mut Context<Self>) {
        let value = self.input.read(cx).value();
        let references = mention_ranges(&value, self.extras.inline.iter().map(String::as_str));
        let features = feature_mentions::FEATURES
            .into_iter()
            .filter(|feature| self.offers_feature(feature, &value))
            .flat_map(|feature| feature.ranges(&value, &references).into_iter().map(move |range| (range, Some(feature))));
        let mut spans: Vec<_> = references.iter().cloned().map(|range| (range, None)).chain(features).collect();
        spans.sort_by_key(|(range, _)| range.start);
        let current = self.input.read(cx).tokens().iter().map(|span| {
            let feature = feature_mentions::FEATURES.into_iter().find(|feature| span.token().id().as_ref() == feature.token_id);
            (span.range(), feature)
        });
        if current.eq(spans.iter().cloned()) {
            return;
        }
        let mut content = InputContent::new(value.clone());
        for (range, feature) in spans {
            let source = value[range.clone()].to_owned();
            let token = match feature {
                Some(feature) => InlineToken::new(feature.token_id, source).with_label(feature.label()),
                None => InlineToken::new(format!("mention-{}", range.start), source),
            };
            match content.clone().with_token(range, token) {
                Ok(next) => content = next,
                Err(_) => continue,
            }
        }
        let _ = self.input.update(cx, |input, cx| input.set_tokens(content, cx));
    }

    pub(super) fn choices(&self, cx: &App) -> Vec<Choice> {
        let Some(mention) = &self.extras.mention else { return Vec::new() };
        let draft = self.input.read(cx).value();
        let is_mentionable = draft.get(..mention.start).is_some_and(feature_mentions::is_prose) && !draft[mention.start..].starts_with("@\"");
        let features = feature_mentions::FEATURES.into_iter()
            .filter(|feature| is_mentionable && self.offers_feature(feature, &draft) && feature.matches_query(&mention.query, &self.view.locale));
        let contexts = context_rows(&mention.query, &self.extras.sources, &self.view.locale, self.repository(cx).is_some());
        features
            .map(Choice::Feature)
            .chain(contexts.into_iter().map(Choice::Context))
            .chain(mention.files.iter().flatten().cloned().map(Choice::File))
            .collect()
    }

    pub(in crate::conversation::composer) fn popup_move(&mut self, step: isize, cx: &mut Context<Self>) {
        self.drop_stale_mention(cx);
        if self.extras.mention.is_none() {
            let (commands, extras) = self.suggestions(cx);
            let count = commands.len() + extras.len();
            if count > 0 {
                let next = (self.slash_index(count, cx) as isize + step).rem_euclid(count as isize) as usize;
                self.extras.active_slash_row = (next, self.input.read(cx).value().to_string());
                cx.stop_propagation();
                cx.notify();
            }
            return;
        }
        let count = self.choices(cx).len() as isize;
        if count == 0 {
            return;
        }
        if let Some(mention) = &mut self.extras.mention {
            mention.index = (mention.index as isize + step).rem_euclid(count) as usize;
            cx.stop_propagation();
            cx.notify();
        }
    }

    pub(in crate::conversation::composer) fn popup_close(&mut self, window: &Window, cx: &mut Context<Self>) {
        self.drop_stale_mention(cx);
        let (commands, extras) = self.suggestions(cx);
        if self.extras.mention.take().is_some() || commands.len() + extras.len() > 0 {
            self.extras.search = None;
            self.extras.dismissed_list_text = Some(self.input.read(cx).value().to_string());
            cx.stop_propagation();
            cx.notify();
        } else if self.prompt_suffix(window, cx).is_some() {
            self.dismiss_prompt(cx);
            self.prompt_dismissed = true;
            cx.stop_propagation();
            cx.notify();
        }
    }

    pub(in crate::conversation::composer) fn popup_choose(
        &mut self,
        selected_index: Option<usize>,
        pressed_tab: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.drop_stale_mention(cx);
        if self.extras.mention.is_none() {
            let (commands, extras) = self.suggestions(cx);
            let count = commands.len() + extras.len();
            if count > 0 {
                let selected_index = selected_index.unwrap_or_else(|| self.slash_index(count, cx));
                if self.choose_slash(selected_index, pressed_tab, window, cx) {
                    cx.stop_propagation();
                }
            } else if pressed_tab {
                self.accept_prompt_suggestion(window, cx);
            }
            return;
        }
        let mut choices = self.choices(cx);
        let Some(mention) = &self.extras.mention else { return };
        let index = selected_index.unwrap_or(mention.index);
        if index >= choices.len() {
            if mention.files.is_none() {
                cx.stop_propagation();
            }
            return;
        }
        cx.stop_propagation();
        let start = mention.start;
        let choice = choices.swap_remove(index);
        let label = match &choice {
            Choice::Feature(feature) => feature.name.to_owned(),
            Choice::Context(row) => unique_label(&row.label, &self.attachments),
            Choice::File(path) => file_label(path, &self.attachments),
        };
        self.extras.mention = None;
        self.extras.search = None;
        self.request_mention(choice, &label, window, cx);
        self.insert_mention(start, &label, window, cx);
    }
}
