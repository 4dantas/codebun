use super::*;

impl SessionsView {
    pub(super) fn render_skeleton_row(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        div()
            .h(VirtualRow::SkeletonRow.height(theme.control))
            .w_full()
            .px(px(8.0))
            .py(SKELETON_VERTICAL_PADDING)
            .child(div().h(theme.control.xs).w_full().rounded(theme.radius).bg(theme.raised))
    }

    pub(in super::super) fn render_error_row(&self, error: SharedString, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        let locale = &self.sidebar_snapshot.locale;
        let retry_text = pick(locale, "Tentar de novo", "Try again");
        div()
            .h(error_row_height(theme.control))
            .w_full()
            .p(px(8.0))
            .flex()
            .flex_col()
            .gap(px(6.0))
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .text_color(theme.error)
            .child(div().truncate().child(error))
            .child(kit::small_button("sessions-retry-button", retry_text).w(px(110.0)).on_click(cx.listener(|this, _, _, cx| {
                this.sessions_error = None;
                this.sessions_requested_for_workspace = None;
                let workspace_id = this.sidebar_snapshot.workspace_id.clone();
                this.request_sessions_reload(workspace_id, cx);
                this.rebuild_rows(cx);
                cx.notify();
            })))
    }

    pub(in super::super) fn render_empty_filtered(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        let locale = &self.sidebar_snapshot.locale;
        let text = pick(locale, "Nenhum resultado", "No results");
        div()
            .h(theme.control.lg)
            .w_full()
            .pl(NESTED_ROW_INDENT + px(8.0))
            .pr(px(8.0))
            .py(px(8.0))
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .text_color(theme.subtle)
            .truncate()
            .child(text)
    }

    pub(super) fn is_listed_in_group(&self, row_key: &SharedString, session: &ResolvedSession, cx: &App) -> bool {
        !row_key.starts_with(STARRED_ROW_PREFIX)
            && self.current_groups(cx).iter().any(|group| session.folder.as_deref() == Some(group.id.as_str()))
    }

    pub(super) fn render_group_header(
        &self,
        SessionHeader { group_id, name, count, is_expanded }: SessionHeader,
        cx: &Context<Self>,
    ) -> impl IntoElement + use<> {
        let theme = Theme::global(cx);
        div()
            .id(SharedString::from(format!("group:{group_id}")))
            .group("sessions-disclosure")
            .role(Role::Button)
            .tab_index(0)
            .focus_visible(|style| style.bg(theme.active))
            .aria_label(format!("{name} ({count})"))
            .aria_expanded(is_expanded)
            .h(theme.control.sm)
            .w_full()
            .pl(NESTED_ROW_INDENT + px(8.0))
            .pr(px(8.0))
            .rounded(theme.radius)
            .flex()
            .items_center()
            .gap(px(6.0))
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .font_weight(FontWeight::MEDIUM)
            .text_color(theme.muted)
            .hover(|style| style.text_color(theme.fg).bg(theme.hover))
            .on_click(cx.listener(move |this, _, _, cx| this.toggle_group(group_id.clone(), cx)))
            .child(disclosure_indicator(is_expanded, theme.subtle, theme))
            .child(div().min_w_0().truncate().child(name))
            .child(div().flex_shrink_0().text_color(theme.subtle).child(count.to_string()))
    }

    pub(in super::super) fn shown_session_limit(&self, workspace_id: &str) -> usize {
        self.shown_session_limits.get(workspace_id).copied().unwrap_or(RECENTS_SHOWN_BEFORE_SHOW_MORE)
    }

    pub(in super::super) fn show_more_row(&self, workspace_id: &str, shown: usize, hidden: usize) -> Option<VirtualRow> {
        let expanded = hidden == 0
            && shown > RECENTS_SHOWN_BEFORE_SHOW_MORE
            && self.shown_session_limit(workspace_id) > RECENTS_SHOWN_BEFORE_SHOW_MORE;
        (hidden > 0 || expanded).then(|| VirtualRow::ShowMore { workspace_id: workspace_id.to_owned(), hidden, expanded })
    }

    pub(super) fn show_more_sessions(&mut self, workspace_id: String, expanded: bool, cx: &mut Context<Self>) {
        if expanded {
            self.shown_session_limits.remove(&workspace_id);
        } else {
            let limit = self.shown_session_limit(&workspace_id) + RECENTS_SHOWN_BEFORE_SHOW_MORE;
            self.shown_session_limits.insert(workspace_id, limit);
        }
        self.rebuild_rows(cx);
        cx.notify();
    }

    pub(in super::super) fn render_show_more(
        &self,
        workspace_id: String,
        hidden: usize,
        expanded: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let theme = Theme::global(cx);
        let locale = &self.sidebar_snapshot.locale;
        let text = if expanded {
            pick(locale, "Mostrar menos", "Show less").to_owned()
        } else {
            format!("{} ({hidden})", pick(locale, "Mostrar mais", "Show more"))
        };
        div()
            .id(SharedString::from(format!("recents-more:{workspace_id}")))
            .group("sessions-disclosure")
            .role(Role::Button)
            .aria_label(text.clone())
            .aria_expanded(expanded)
            .h(theme.control.sm)
            .w_full()
            .pl(NESTED_ROW_INDENT + px(8.0))
            .pr(px(8.0))
            .rounded(theme.radius)
            .flex()
            .items_center()
            .gap(px(6.0))
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .text_color(theme.subtle)
            .hover(|style| style.text_color(theme.fg).bg(theme.hover))
            .on_click(cx.listener(move |this, _, _, cx| this.show_more_sessions(workspace_id.clone(), expanded, cx)))
            .child(disclosure_indicator(expanded, theme.subtle, theme))
            .child(text)
    }
}
