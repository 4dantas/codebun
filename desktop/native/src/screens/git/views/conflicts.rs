use super::*;
use crate::screens::git::repository::ConflictTarget;

impl GitView {
    pub(super) fn conflict_banner(&self, status: &Status, cx: &mut Context<Self>) -> Option<Div> {
        let count = status.changes.iter().filter(|change| change.conflict).count();
        if count == 0 {
            return None;
        }
        let label = self.translate(if count == 1 { "conflictCountOne" } else { "conflictCount" }).replace("{count}", &count.to_string());
        let action = self.resolve_all_button(cx);
        let theme = Theme::global(cx);
        let count_label = div()
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(6.))
            .text_color(theme.warning)
            .child(kit::icon("TriangleAlert", theme.icon.sm, theme.warning))
            .child(div().truncate().text_size(theme.text_sm.size).line_height(theme.text_sm.line).font_weight(FontWeight::SEMIBOLD).child(label));
        let banner = div()
            .flex()
            .flex_col()
            .gap(px(4.))
            .p(px(6.))
            .rounded(theme.radius_md)
            .border_1()
            .border_color(theme.warning.opacity(0.24))
            .bg(theme.warning.opacity(0.09))
            .child(div().flex().items_center().justify_between().gap(px(6.)).child(count_label).child(action))
            .when(!self.repository.conflict_error.is_empty(), |banner| {
                banner.child(div().text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.error).child(self.repository.conflict_error.clone()))
            });
        Some(div().flex_shrink_0().pt(px(8.)).px(px(12.)).child(banner))
    }

    fn resolve_all_button(&self, cx: &mut Context<Self>) -> Button {
        let is_starting = self.repository.conflict_resolution.as_ref().is_some_and(|pending| pending.target == ConflictTarget::All);
        let label = self.translate(if self.is_ai_plan_mode(cx) { "aiResolvePlan" } else { "aiResolveWithAi" });
        let theme = Theme::global(cx);
        Button::new("git-resolve-conflicts")
            .small()
            .h(theme.control.xs)
            .icon(svg_icon("Sparkles").size(theme.icon.sm))
            .label(label)
            .accessibility_label(if is_starting { self.translate("aiStarting") } else { label })
            .loading(is_starting)
            .disabled(!self.can_start_ai_session())
            .on_click(cx.listener(|view, _, window, cx| view.resolve_conflicts_with_ai(ConflictTarget::All, window, cx)))
    }

    pub(super) fn resolve_file_button(&self, index: usize, path: &str, cx: &mut Context<Self>) -> AnyElement {
        let target = ConflictTarget::File(path.to_owned());
        let is_starting = self.repository.conflict_resolution.as_ref().is_some_and(|pending| pending.target == target);
        let label = if is_starting {
            self.translate("aiStarting").to_owned()
        } else {
            self.translate(if self.is_ai_plan_mode(cx) { "aiResolveFilePlan" } else { "aiResolveFile" }).replace("{path}", path)
        };
        compact_icon_button(("git-resolve-file", index), "Sparkles", label, Theme::global(cx))
            .loading(is_starting)
            .disabled(!self.can_start_ai_session())
            .on_click(cx.listener(move |view, _, window, cx| view.resolve_conflicts_with_ai(target.clone(), window, cx)))
            .into_any_element()
    }
}
