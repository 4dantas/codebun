use crate::design::glyph::Glyph;
use super::*;

const MULTICOLOR_MARK_SCALE: f32 = 1.25;

pub(super) fn activity_dot(waiting: bool, theme: &Theme) -> Div {
    div()
        .flex_shrink_0()
        .size(px(6.0))
        .rounded_full()
        .bg(if waiting { theme.warning } else { theme.info })
}

pub(super) fn disclosure_indicator(is_expanded: bool, color: Hsla, theme: &Theme) -> Glyph {
    let hover = theme.fg;
    kit::icon("ChevronDown", theme.icon.xs, color)
        .group_hover("sessions-disclosure", move |style| style.text_color(hover))
        .when(is_expanded, |icon| icon.with_transformation(Transformation::rotate(radians(std::f32::consts::PI))))
}

pub(super) fn render_engine_mark(engine: &str, mark_size: Pixels, dimmed: bool, theme: &Theme) -> AnyElement {
    let color = theme.engine(engine).unwrap_or(theme.muted);
    let inner: AnyElement = match theme.agents.icon(engine) {
        Some(icon) if icon.preserves_colors => img(ImageSource::Resource(Resource::Embedded(icon.path.clone())))
            .size((mark_size * MULTICOLOR_MARK_SCALE).round())
            .with_fallback(move || {
                kit::icon("Sparkles", mark_size, color)
                    .into_any_element()
            })
            .into_any_element(),
        Some(icon) => svg().path(icon.path.clone()).size(mark_size).text_color(color).into_any_element(),
        None => kit::icon("Bot", mark_size, theme.muted).into_any_element(),
    };

    div()
        .size(mark_size)
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .when(dimmed, |element| element.opacity(0.45))
        .child(inner)
        .into_any_element()
}

pub(super) fn render_session_status_compact(
    session: &ResolvedSession,
    locale: &str,
    now_ms: i64,
    theme: &Theme,
) -> Option<AnyElement> {
    match session.state {
        SessionState::Idle => None,
        SessionState::Waiting => Some(
            div()
                .flex_shrink_0()
                .flex()
                .items_center()
                .child(
                    kit::icon("CircleAlert", theme.icon.sm, theme.warning),
                )
                .into_any_element(),
        ),
        SessionState::Running => {
            let time = elapsed_label(session.started_at.as_deref(), now_ms);
            Some(
                div()
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .font_family(theme.mono.clone())
                    .text_size(theme.text_xs.size)
                    .line_height(theme.text_xs.line)
                    .text_color(theme.info)
                    .child(div().size(px(6.0)).rounded_full().bg(theme.info))
                    .when(!time.is_empty(), |element| element.child(time))
                    .into_any_element(),
            )
        }
        SessionState::Finished | SessionState::Failed => {
            let (icon, color) = if session.state == SessionState::Failed {
                ("CircleAlert", theme.error)
            } else {
                ("Check", theme.success)
            };
            let unseen_text = pick(locale, "Nova", "New");
            let badge_bg = theme.accent.opacity(0.12);
            Some(
                div()
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .font_family(theme.mono.clone())
                    .text_size(theme.text_xs.size)
                    .line_height(theme.text_xs.line)
                    .child(
                        kit::icon(icon, theme.icon.sm, color),
                    )
                    .when(session.unseen, |element| {
                        element.child(
                            div()
                                .h(theme.text_xs.line)
                                .px(px(4.0))
                                .rounded(theme.radius_pill)
                                .bg(badge_bg)
                                .text_color(theme.accent)
                                .text_size(theme.text_xs.size)
                                .line_height(theme.text_xs.line)
                                .flex()
                                .items_center()
                                .child(unseen_text),
                        )
                    })
                    .into_any_element(),
            )
        }
    }
}
