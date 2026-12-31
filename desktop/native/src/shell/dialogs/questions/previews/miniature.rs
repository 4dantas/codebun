use gpui_kit::*;

use super::sample::PreviewKind;
use crate::design::kit;
use crate::design::theme::Theme;

const WIDTH: f32 = 42.;
const HEIGHT: f32 = 30.;
const STRONG: f32 = 1.;
const MEDIUM: f32 = 0.6;
const FAINT: f32 = 0.32;

type Shape = (f32, f32, f32, f32, f32);

const BOARD: &[Shape] = &[
    (0., 0., 12., 2., STRONG),
    (15., 0., 12., 2., STRONG),
    (30., 0., 12., 2., STRONG),
    (0., 5., 12., 9., MEDIUM),
    (15., 5., 12., 14., MEDIUM),
    (30., 5., 12., 7., MEDIUM),
    (0., 16., 12., 14., FAINT),
    (15., 21., 12., 8., FAINT),
    (30., 14., 12., 10., FAINT),
];
const LIST: &[Shape] = &[
    (0., 0., 5., 5., STRONG),
    (0., 8., 5., 5., STRONG),
    (0., 16., 5., 5., STRONG),
    (0., 24., 5., 5., STRONG),
    (9., 1., 23., 4., MEDIUM),
    (9., 9., 18., 4., MEDIUM),
    (9., 17., 21., 4., MEDIUM),
    (9., 25., 14., 4., MEDIUM),
    (37., 0., 5., 5., FAINT),
    (37., 8., 5., 5., FAINT),
    (37., 16., 5., 5., FAINT),
    (37., 24., 5., 5., FAINT),
];
const TIMELINE: &[Shape] = &[
    (3., 0., 1., 30., FAINT),
    (15., 0., 1., 30., FAINT),
    (27., 0., 1., 30., FAINT),
    (39., 0., 1., 30., FAINT),
    (0., 2., 17., 5., STRONG),
    (12., 12., 24., 5., MEDIUM),
    (23., 22., 19., 5., MEDIUM),
];

pub(in super::super) fn miniature(kind: PreviewKind, color: Hsla, theme: &Theme) -> AnyElement {
    let shapes = match kind {
        PreviewKind::Board => BOARD,
        PreviewKind::List => LIST,
        PreviewKind::Timeline => TIMELINE,
        PreviewKind::Markdown => return kit::icon("FileText", theme.icon.lg, color).into_any_element(),
        PreviewKind::Html => return kit::icon("AppWindow", theme.icon.lg, color).into_any_element(),
    };
    let scaled = |length: f32| theme.icon.lg * (length / WIDTH);
    div()
        .relative()
        .flex_shrink_0()
        .w(scaled(WIDTH))
        .h(scaled(HEIGHT))
        .children(shapes.iter().map(|&(left, top, width, height, opacity)| {
            div()
                .absolute()
                .left(scaled(left))
                .top(scaled(top))
                .w(scaled(width))
                .h(scaled(height))
                .rounded(scaled(width.min(height).min(4.) / 2.))
                .bg(color.opacity(opacity))
        }))
        .into_any_element()
}
