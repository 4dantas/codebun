use gpui_kit::component::tab::{Tab, TabBar};
use gpui_kit::component::Sizable as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::design::kit;
use crate::design::theme::{TextStep, Theme};

pub(crate) trait TextStepStyle: Styled + Sized {
    fn text_step(self, step: TextStep) -> Self {
        self.text_size(step.size).line_height(step.line)
    }
}
impl<T: Styled> TextStepStyle for T {}

pub(crate) struct SectionHeading {
    pub(crate) title: &'static str,
    pub(crate) description: &'static str,
}

pub(crate) fn panel(heading: Option<SectionHeading>, actions: Option<AnyElement>, body: impl IntoElement, theme: &Theme) -> Div {
    kit::panel(theme)
        .flex_shrink_0()
        .when_some(heading, |panel, heading| panel.child(section_header(heading, actions, theme)))
        .child(div().p(px(16.)).child(body))
}

fn section_header(heading: SectionHeading, actions: Option<AnyElement>, theme: &Theme) -> Div {
    div()
        .px(px(16.))
        .pt(px(14.))
        .flex()
        .items_start()
        .gap(px(8.))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .gap(px(2.))
                .child(div().truncate().font_weight(FontWeight::SEMIBOLD).text_step(theme.text_md).text_color(theme.fg).child(heading.title))
                .child(div().text_step(theme.text_sm).text_color(theme.muted).child(heading.description)),
        )
        .children(actions)
}

pub(crate) fn segmented(
    id: impl Into<ElementId>,
    labels: impl IntoIterator<Item = SharedString>,
    selected_index: usize,
    on_select: impl Fn(usize, &mut Window, &mut App) + 'static,
) -> impl IntoElement {
    div().flex().child(
        TabBar::new(id)
            .segmented()
            .small()
            .selected_index(selected_index)
            .children(labels.into_iter().map(|label| Tab::new().label(label)))
            .on_click(move |index, window, cx| on_select(*index, window, cx)),
    )
}
