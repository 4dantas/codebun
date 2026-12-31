mod board;
mod list;
mod miniature;
mod sample;
mod timeline;

pub(super) use miniature::miniature;
pub(super) use sample::{OptionPreview, PreviewItem, PreviewKind, Sample};

use gpui_kit::component::Sizable as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::InputState;
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::documents::DocumentViews;
use super::frame::RenderContext;
use super::{Dialogs, Question};
use crate::design::i18n::pick;
use crate::design::theme::Theme;
use crate::design::{format, kit};
use sample::StageProgress;

const PREVIEW_PADDING: Pixels = px(12.);
const MAX_DESCRIPTION_LINES: f32 = 4.;
const PAGE_BOTTOM_CLEARANCE: Pixels = px(8.);
const STAGE_FILL_OPACITY: f32 = 0.35;

pub(super) struct StepPreview {
    pub(super) sample: Sample,
    pub(super) note: Entity<InputState>,
    pub(super) is_note_open: bool,
    documents: Vec<Option<AnyView>>,
}

pub(crate) struct PreviewContent<'a> {
    pub(crate) previews: &'a [Option<OptionPreview>],
    pub(crate) items: &'a [PreviewItem],
}

impl StepPreview {
    pub(super) fn new(
        PreviewContent { previews, items }: PreviewContent<'_>,
        note: Entity<InputState>,
        views: &DocumentViews,
        cx: &mut App,
    ) -> Self {
        let documents = previews.iter().map(|preview| document_view(preview.as_ref()?, views, cx)).collect();
        Self {
            sample: Sample::new(items),
            note,
            is_note_open: false,
            documents,
        }
    }

    pub(super) fn render(&self, option: usize, question: &Question, context: &RenderContext) -> Option<Stateful<Div>> {
        let theme = context.theme;
        let kind = question.previews.get(option)?.as_ref()?.kind;
        let label = question.options.get(option)?;
        let content = match (kind, self.documents.get(option).cloned().flatten()) {
            (PreviewKind::Board, _) => board::render(&self.sample, context).into_any_element(),
            (PreviewKind::List, _) => list::render(&self.sample, context).into_any_element(),
            (PreviewKind::Timeline, _) => timeline::render(&self.sample, context).into_any_element(),
            (_, Some(document)) => document.into_any_element(),
            (_, None) => div().into_any_element(),
        };
        let scrolling = div().id(("codebun-question-preview", option)).overflow_y_scroll().flex_1().min_h_0().p(PREVIEW_PADDING);
        let panel = div()
            .id("codebun-question-preview-panel")
            .flex()
            .flex_col()
            .overflow_hidden()
            .bg(theme.surface)
            .child(self.toolbar(kind, label, context))
            .when_some(question.descriptions.get(option).cloned().flatten().filter(|text| !text.is_empty()), |panel, description| {
                panel.child(div().id(("question-preview-description", option)).flex_shrink_0()
                    .max_h(theme.text_sm.line * MAX_DESCRIPTION_LINES + PREVIEW_PADDING).overflow_y_scroll()
                    .px(PREVIEW_PADDING).py(px(6.)).text_color(theme.muted)
                    .text_size(theme.text_sm.size).line_height(theme.text_sm.line).child(description))
            })
            .child(match kind {
                PreviewKind::Html => div().id("codebun-question-page").flex_1().min_h_0().pb(PAGE_BOTTOM_CLEARANCE).child(content),
                _ => scrolling.child(content),
            });
        Some(panel)
    }

    fn toolbar(&self, kind: PreviewKind, option: &str, context: &RenderContext) -> Div {
        let theme = context.theme;
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(8.))
            .min_h(theme.control.lg)
            .px(PREVIEW_PADDING)
            .py(px(4.))
            .border_b_1()
            .border_color(theme.line)
            .bg(theme.raised)
            .child(self.preview_heading(kind, option, context))
            .when(kind.shows_items() && self.sample.is_changed(), |toolbar| toolbar.child(restore_button(context)))
            .when(kind.shows_items() && self.sample.assignees.len() > 1, |toolbar| {
                toolbar.child(self.assignee_filter(context))
            })
    }

    fn preview_heading(&self, kind: PreviewKind, option: &str, context: &RenderContext) -> Div {
        let theme = context.theme;
        let can_move_items = kind.shows_items() && self.sample.stages.len() > 1;
        let title = div()
            .id("codebun-question-preview-title")
            .role(Role::Heading)
            .truncate()
            .font_weight(FontWeight::MEDIUM)
            .child(option.to_owned());
        div().flex_1().min_w_0().flex().flex_col().child(title).when(can_move_items && !context.is_stacked, |heading| {
            heading.child(
                div()
                    .truncate()
                    .text_size(theme.text_sm.size)
                    .line_height(theme.text_sm.line)
                    .text_color(theme.muted)
                    .child(pick(context.locale, "Clique em um item para mudar a etapa", "Click an item to change its stage")),
            )
        })
    }

    fn assignee_filter(&self, context: &RenderContext) -> impl IntoElement + use<> {
        let everyone = pick(context.locale, "Todos os responsáveis", "All assignees");
        let shown = self.sample.shown_assignee.clone();
        let assignees = self.sample.assignees.clone();
        let view = context.view.clone();
        Button::new("codebun-question-assignee")
            .small()
            .ghost()
            .dropdown_caret(true)
            .label(shown.clone().unwrap_or_else(|| everyone.to_owned()))
            .dropdown_menu(move |menu, _, _| {
                std::iter::once(None).chain(assignees.iter().cloned().map(Some)).fold(menu, |menu, assignee| {
                    let view = view.clone();
                    let label = assignee.clone().unwrap_or_else(|| everyone.to_owned());
                    menu.item(PopupMenuItem::new(label).checked(assignee == shown).on_click(move |_, window, cx| {
                        change_sample(&view, window, cx, |sample| sample.shown_assignee.clone_from(&assignee));
                    }))
                })
            })
    }
}

fn document_view(preview: &OptionPreview, views: &DocumentViews, cx: &mut App) -> Option<AnyView> {
    match preview.kind {
        PreviewKind::Markdown => Some(views.markdown(&preview.content, cx)),
        PreviewKind::Html => Some(views.html(&preview.content, cx)),
        PreviewKind::Board | PreviewKind::List | PreviewKind::Timeline => None,
    }
}

fn change_sample(view: &WeakEntity<Dialogs>, window: &mut Window, cx: &mut App, change: impl FnOnce(&mut Sample)) {
    let _ = view.update(cx, |this, _| {
        if let Some(preview) = this.question.as_mut().and_then(|question| question.current_preview_mut()) {
            change(&mut preview.sample);
        }
    });
    window.refresh();
}

fn restore_button(context: &RenderContext) -> Stateful<Div> {
    let view = context.view.clone();
    let label = pick(context.locale, "Restaurar o exemplo", "Restore the sample");
    kit::icon_button("codebun-question-restore", "RotateCcw", label, context.theme)
        .on_click(move |_, window, cx| change_sample(&view, window, cx, Sample::restore))
}

pub(crate) struct ItemContent<'a> {
    pub(crate) sample: &'a Sample,
    pub(crate) content: Div,
}

fn item_control(
    id: impl Into<ElementId>,
    (index, item): (usize, &PreviewItem),
    ItemContent { sample, content }: ItemContent<'_>,
    context: &RenderContext,
) -> AnyElement {
    if sample.stages.len() < 2 {
        return content.into_any_element();
    }
    let view = context.view.clone();
    let stages = sample.stages.clone();
    let current = item.stage.clone();
    let label = match &item.stage {
        Some(stage) => format!("{}, {stage}", item.title),
        None => item.title.clone(),
    };
    Button::new(id)
        .ghost()
        .w_full()
        .h_auto()
        .p_0()
        .rounded(context.theme.radius)
        .accessibility_label(label)
        .child(content.w_full().text_size(context.theme.text_base.size).line_height(context.theme.text_base.line))
        .dropdown_menu(move |menu, _, _| {
            stages.iter().fold(menu, |menu, stage| {
                let (view, target) = (view.clone(), stage.clone());
                menu.item(PopupMenuItem::new(stage.clone()).checked(current.as_ref() == Some(stage)).on_click(
                    move |_, window, cx| change_sample(&view, window, cx, |sample| sample.move_to_stage(index, &target)),
                ))
            })
        })
        .into_any_element()
}

fn stage_color(progress: StageProgress, theme: &Theme) -> Hsla {
    match progress {
        StageProgress::Waiting => theme.muted,
        StageProgress::Active => theme.warning,
        StageProgress::Finished => theme.success,
    }
}

fn stage_mark(progress: StageProgress, theme: &Theme) -> AnyElement {
    let color = stage_color(progress, theme);
    match progress {
        StageProgress::Waiting => kit::icon("CircleDashed", theme.icon.sm, color).into_any_element(),
        StageProgress::Finished => kit::icon("CheckCircle2", theme.icon.sm, color).into_any_element(),
        StageProgress::Active => div()
            .size(theme.icon.sm)
            .flex_shrink_0()
            .p(px(2.))
            .rounded_full()
            .border_1()
            .border_color(color)
            .child(div().h_full().w(relative(0.5)).rounded_l_full().bg(color))
            .into_any_element(),
    }
}

fn person(name: &str, shows_name: bool, theme: &Theme) -> Div {
    let initial: String = name.chars().next().map(|letter| letter.to_uppercase().collect()).unwrap_or_default();
    div()
        .flex()
        .items_center()
        .min_w_0()
        .gap(px(6.))
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
        .text_color(theme.muted)
        .child(
            div()
                .size(theme.icon.lg)
                .flex_shrink_0()
                .flex()
                .items_center()
                .justify_center()
                .rounded_full()
                .bg(theme.active)
                .text_color(theme.fg)
                .text_size(theme.text_xs.size)
                .font_weight(FontWeight::MEDIUM)
                .child(initial),
        )
        .when(shows_name, |person| person.child(div().min_w_0().truncate().child(name.to_owned())))
}

fn due_label(item: &PreviewItem, context: &RenderContext) -> Option<Div> {
    let theme = context.theme;
    item.due_date().map(|due| {
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(4.))
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .text_color(theme.muted)
            .child(kit::icon("Clock", theme.icon.xs, theme.muted))
            .child(format::day_and_month(due, context.locale))
    })
}

fn item_id(item: &PreviewItem, theme: &Theme) -> Option<Div> {
    item.id.clone().map(|id| {
        div()
            .flex_shrink_0()
            .font_family(theme.mono.clone())
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .text_color(theme.muted)
            .child(id)
    })
}

fn without_stage(locale: &str) -> &'static str {
    pick(locale, "Sem etapa", "No stage")
}
