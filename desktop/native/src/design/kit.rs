use gpui_kit::base::A11yDisabledExt as _;
use gpui_kit::component::Sizable as _;
use gpui_kit::component::button::Button;
use gpui_kit::component::input::{Input, InputState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::design::glyph::Glyph;
use crate::design::key_badge::tooltip;
use crate::design::theme::Theme;

pub(crate) fn focus_ring(theme: &Theme) -> Vec<BoxShadow> {
    vec![
        BoxShadow::new(px(0.), px(0.), theme.overlay).spread_radius(px(1.)),
        BoxShadow::new(px(0.), px(0.), theme.accent).spread_radius(px(3.)),
    ]
}

pub(crate) fn focusable_choice(button: Stateful<Div>, label: impl Into<SharedString>, is_selected: bool, theme: &Theme) -> Stateful<Div> {
    button
        .role(Role::Button)
        .aria_label(label)
        .aria_toggled(is_selected.into())
        .tab_index(0)
        .focus_visible(|style| {
            let style = if is_selected { style } else { style.bg(theme.raised) };
            style.shadow(focus_ring(theme))
        })
}

pub(crate) const READABLE_PAGE_WIDTH: Pixels = px(896.);
pub(crate) const WIDE_PAGE_WIDTH: Pixels = px(1024.);
pub(crate) const COMPUTER_CONTROL_BAND_WIDTH: f32 = 560.;
pub(crate) const COMPUTER_CONTROL_BAND_HEIGHT: f32 = 312.;
pub(crate) const COMPUTER_CONTROL_PANEL_APP_ID: &str = "codebun-ui-computer-control";
const PAGE_GUTTER: Pixels = px(24.);
const PAGE_TOP: Pixels = px(24.);
const PAGE_BOTTOM: Pixels = px(48.);
pub(crate) const DISABLED_ICON_BUTTON_OPACITY: f32 = 0.5;
const ICON_BUTTON_GROUP: &str = "icon-button";

pub(crate) fn icon_path(name: &str) -> SharedString {
    format!("icons/{name}.svg").into()
}

pub(crate) fn icon(name: &str, size: Pixels, color: Hsla) -> Glyph {
    Glyph::new(icon_path(name)).size(size).flex_shrink_0().text_color(color)
}

pub(crate) fn icon_button(id: impl Into<ElementId>, name: &str, label: impl Into<SharedString>, theme: &Theme) -> Stateful<Div> {
    IconButton::new(id, name, label, theme).build_element(false)
}

pub(crate) struct IconButton<'theme> {
    id: ElementId,
    glyph_name: &'theme str,
    label: SharedString,
    theme: &'theme Theme,
    stops_mouse_down: bool,
}

impl<'theme> IconButton<'theme> {
    pub(crate) fn new(id: impl Into<ElementId>, glyph_name: &'theme str, label: impl Into<SharedString>, theme: &'theme Theme) -> Self {
        Self { id: id.into(), glyph_name, label: label.into(), theme, stops_mouse_down: false }
    }

    pub(crate) fn stop_mouse_down_propagation(mut self) -> Self {
        self.stops_mouse_down = true;
        self
    }

    fn build_element(self, is_disabled: bool) -> Stateful<Div> {
        let Self { id, glyph_name, label, theme, stops_mouse_down } = self;
        let button = div()
            .id(id)
            .size(theme.control.xs)
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_center()
            .rounded(theme.radius_md)
            .border_1()
            .border_color(transparent_black())
            .role(Role::Button)
            .aria_label(label.clone())
            .tooltip(tooltip(label))
            .when(stops_mouse_down, |button| {
                button.on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            });
        let glyph = icon(glyph_name, theme.icon.sm, theme.muted);
        if is_disabled {
            return button.opacity(DISABLED_ICON_BUTTON_OPACITY).cursor_default().child(glyph);
        }
        let (hover_color, active_color, focus_color, hovered_icon_color) = (theme.hover, theme.active, theme.accent, theme.fg);
        button
            .group(ICON_BUTTON_GROUP)
            .tab_index(0)
            .cursor_pointer()
            .focus_visible(move |style| style.border_color(focus_color))
            .hover(move |style| style.bg(hover_color))
            .active(move |style| style.bg(active_color))
            .child(glyph.group_hover(ICON_BUTTON_GROUP, move |style| style.text_color(hovered_icon_color)))
    }
}

pub(crate) fn disabled_icon_button<OnClick>(
    button: IconButton<'_>,
    is_disabled: bool,
    on_click: OnClick,
) -> impl IntoElement + use<OnClick>
where
    OnClick: Fn(&ClickEvent, &mut Window, &mut App) + 'static,
{
    button.build_element(is_disabled).when(!is_disabled, |button| button.on_click(on_click)).a11y_disabled(is_disabled)
}

pub(crate) fn search_input(state: &Entity<InputState>, theme: &Theme) -> Input {
    Input::new(state).prefix(icon("Search", theme.icon.md, theme.subtle)).cleanable(true)
}

pub(crate) fn page(id: impl Into<ElementId>, width: Pixels, content: impl IntoElement) -> Stateful<Div> {
    div().id(id).size_full().overflow_y_scroll().child(
        div().w_full().flex().flex_col().items_center().child(
            div().w_full().max_w(width).px(PAGE_GUTTER).pt(PAGE_TOP).pb(PAGE_BOTTOM).child(content),
        ),
    )
}

pub(crate) fn page_header(title: impl Into<SharedString>, theme: &Theme) -> Div {
    page_header_row(theme).child(page_title(title, theme))
}

pub(crate) fn described_page_header(title: impl Into<SharedString>, description: impl Into<SharedString>, theme: &Theme) -> Div {
    page_header_row(theme).child(
        div().flex_1().min_w_0().flex().flex_col().gap(px(2.)).child(page_title(title, theme)).child(
            div()
                .truncate()
                .text_size(theme.text_sm.size)
                .line_height(theme.text_sm.line)
                .text_color(theme.muted)
                .child(description.into()),
        ),
    )
}

fn page_header_row(theme: &Theme) -> Div {
    div().w_full().min_h(theme.control.lg).mb(PAGE_TOP).flex().items_center().gap(px(12.))
}

fn page_title(title: impl Into<SharedString>, theme: &Theme) -> Div {
    div()
        .flex_1()
        .min_w_0()
        .truncate()
        .text_size(theme.text_lg.size)
        .line_height(theme.text_lg.line)
        .font_weight(FontWeight::SEMIBOLD)
        .child(title.into())
}

#[cfg(test)]
mod tests {
    use super::{AccessibleAction, Element, IconButton, IntoElement, Role, Theme, accesskit, disabled_icon_button};

    #[test]
    fn disabled_icon_buttons_keep_their_label_and_lose_focus_and_click_actions() {
        let theme = Theme::default();
        for is_disabled in [false, true] {
            let button = disabled_icon_button(
                IconButton::new("save", "Save", "Save", &theme),
                is_disabled,
                |_, _, _| {},
            )
            .into_element();
            assert_eq!(button.a11y_role(), Some(Role::Button));
            let mut node = accesskit::Node::new(Role::Button);
            button.write_a11y_info(&mut node);
            assert_eq!(node.label(), Some("Save"));
            assert_eq!(node.is_disabled(), is_disabled);
            assert_eq!(node.supports_action(AccessibleAction::Click), !is_disabled);
            assert_eq!(node.supports_action(AccessibleAction::Focus), !is_disabled);
        }
    }
}

pub(crate) fn panel(theme: &Theme) -> Div {
    div().w_full().flex().flex_col().rounded(theme.radius_xl).border_1().border_color(theme.line_subtle).bg(theme.surface)
}

pub(crate) fn panel_header(title: impl Into<SharedString>, count: Option<usize>, theme: &Theme) -> Div {
    div()
        .min_h(theme.control.lg)
        .px(px(12.))
        .py(px(4.))
        .flex()
        .items_center()
        .gap(px(8.))
        .border_b_1()
        .border_color(theme.line_subtle)
        .child(
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .gap(px(8.))
                .font_weight(FontWeight::MEDIUM)
                .child(div().truncate().child(title.into()))
                .children(count.map(|count| {
                    div().font_family(theme.mono.clone()).font_weight(FontWeight::NORMAL).text_color(theme.muted).child(count.to_string())
                })),
        )
}

const BADGE_HORIZONTAL_PADDING: Pixels = px(6.);
const SEGMENTED_TRACK_SPACING: Pixels = px(2.);

pub(crate) fn selection_marker(theme: &Theme) -> Div {
    div().absolute().left(px(2.)).top(px(6.)).bottom(px(6.)).w(px(2.)).rounded_full().bg(theme.accent)
}

const BADGE_ICON_SPACING: Pixels = px(4.);
const BADGE_TINT: f32 = 0.15;
const BADGE_MINIMUM_CONTRAST: f32 = 4.5;
const BADGE_COLOR_STEPS: u8 = 20;

fn relative_luminance(color: Hsla) -> f32 {
    let color = color.to_rgb();
    let linear = |channel: f32| if channel <= 0.04045 { channel / 12.92 } else { ((channel + 0.055) / 1.055).powf(2.4) };
    0.2126 * linear(color.r) + 0.7152 * linear(color.g) + 0.0722 * linear(color.b)
}

fn contrast_ratio(first: Hsla, second: Hsla) -> f32 {
    let (first, second) = (relative_luminance(first), relative_luminance(second));
    (first.max(second) + 0.05) / (first.min(second) + 0.05)
}

fn badge_ink(color: Hsla, background: Hsla, theme: &Theme) -> Hsla {
    let painted_background = theme.surface.blend(background);
    if contrast_ratio(color, painted_background) >= BADGE_MINIMUM_CONTRAST {
        return color;
    }
    (1..=BADGE_COLOR_STEPS)
        .map(|step| color.blend(theme.fg.opacity(f32::from(step) / f32::from(BADGE_COLOR_STEPS))))
        .find(|ink| contrast_ratio(*ink, painted_background) >= BADGE_MINIMUM_CONTRAST)
        .unwrap_or(theme.fg)
}

pub(crate) fn badge(text: impl Into<SharedString>, color: Hsla, theme: &Theme) -> Div {
    let background = if color == theme.muted { theme.raised } else { color.opacity(BADGE_TINT) };
    badge_pill(badge_ink(color, background, theme), background, theme)
        .line_height(theme.text_xs.line)
        .child(text.into())
}

pub(crate) fn icon_badge(icon_name: &str, text: impl Into<SharedString>, color: Hsla, theme: &Theme) -> Div {
    let background = if color == theme.muted { theme.raised } else { color.opacity(BADGE_TINT) };
    let ink = badge_ink(color, background, theme);
    badge_pill(ink, background, theme)
        .flex()
        .items_center()
        .gap(BADGE_ICON_SPACING)
        .line_height(theme.text_xs.line)
        .child(icon(icon_name, theme.icon.xs, ink))
        .child(text.into())
}

pub(crate) fn badge_pill(foreground: Hsla, background: Hsla, theme: &Theme) -> Div {
    div()
        .flex_shrink_0()
        .px(BADGE_HORIZONTAL_PADDING)
        .rounded(theme.radius_pill)
        .bg(background)
        .text_color(foreground)
        .text_size(theme.text_xs.size)
}

pub(crate) fn segmented_track(background: Hsla, theme: &Theme) -> Div {
    div().flex().flex_shrink_0().gap(SEGMENTED_TRACK_SPACING).p(SEGMENTED_TRACK_SPACING).rounded(theme.radius_pill).bg(background)
}

pub(crate) fn small_button(id: impl Into<ElementId>, label: impl Into<SharedString>) -> Button {
    Button::new(id).label(label.into()).small().h_8().px_3()
}

const DIALOG_CONTROLS_CONTEXT: &str = "DialogControls";
pub(crate) const QUESTION_CARD_CONTEXT: &str = "QuestionCard";

pub(crate) fn bind_dialog_control_keys(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new("enter", NoAction {}, Some(DIALOG_CONTROLS_CONTEXT)),
        KeyBinding::new("enter", gpui_kit::base::actions::Confirm { secondary: false }, Some(QUESTION_CARD_CONTEXT)),
    ]);
}

pub(crate) fn dialog_controls() -> Div {
    dialog_control().flex().gap(px(8.))
}

pub(crate) fn dialog_control() -> Div {
    div().key_context(DIALOG_CONTROLS_CONTEXT)
}

const SEGMENT_HORIZONTAL_PADDING: Pixels = px(10.);

pub(crate) struct SegmentOptions<'a, T, Label> {
    pub(crate) id: &'static str,
    pub(crate) options: &'a [(T, Label)],
    pub(crate) selected: Option<T>,
}

pub(crate) fn segmented<T: Copy + PartialEq + 'static, Label: Clone + Into<SharedString>>(
    SegmentOptions { id, options, selected }: SegmentOptions<'_, T, Label>,
    theme: &Theme,
    on_pick: impl Fn(T, &mut Window, &mut App) + Clone + 'static,
) -> Div {
    let items = options.iter().enumerate().map(|(index, (option, label))| {
        let option = *option;
        let label: SharedString = label.clone().into();
        let is_selected = selected == Some(option);
        let on_pick = on_pick.clone();
        let hover = theme.fg;
        focusable_choice(div().id((id, index)), label.clone(), is_selected, theme)
            .text_size(theme.text_sm.size).line_height(theme.text_sm.line)
            .h(theme.control.xs - SEGMENTED_TRACK_SPACING)
            .px(SEGMENT_HORIZONTAL_PADDING)
            .flex()
            .items_center()
            .rounded(theme.radius_pill)
            .cursor_pointer()
            .map(|this| match is_selected {
                true => this.bg(theme.active).text_color(theme.fg),
                false => this.text_color(theme.muted).hover(move |style| style.text_color(hover)),
            })
            .on_click(move |_, window, cx| on_pick(option, window, cx))
            .child(label)
    });
    segmented_track(theme.hover, theme).children(items)
}

pub(crate) fn file_icon(file_name: &str, icon_size: impl Into<Pixels>, theme: &Theme) -> Glyph {
    let extension = file_name.rsplit_once('.').map(|(_, extension)| extension.to_lowercase()).unwrap_or_default();
    let (icon_name, color) = match extension.as_str() {
        "ts" | "tsx" | "mts" | "cts" => ("FileCode", theme.info),
        "js" | "jsx" | "mjs" | "cjs" => ("FileCode", theme.warning),
        "py" | "rs" | "go" | "java" | "kt" | "swift" | "c" | "h" | "cpp" | "hpp" | "cs" | "rb" | "php" | "lua" | "sql" => {
            ("FileCode", theme.reasoning)
        }
        "html" | "htm" | "vue" | "svelte" | "xml" => ("FileCode", theme.error),
        "css" | "scss" | "sass" | "less" => ("FileCode", theme.accent),
        "excalidraw" => ("PenTool", theme.accent),
        "json" | "jsonc" | "yaml" | "yml" | "toml" | "ini" => ("FileBraces", theme.success),
        "md" | "mdx" | "txt" | "rst" | "log" => ("FileText", theme.muted),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "ico" | "avif" => ("FileImage", theme.reasoning),
        "sh" | "bash" | "zsh" | "fish" => ("FileTerminal", theme.success),
        "zip" | "gz" | "tar" | "tgz" | "bz2" | "xz" | "7z" => ("FileArchive", theme.subtle),
        "lock" | "lockb" => ("Lock", theme.subtle),
        _ if file_name.starts_with('.') => ("FileCog", theme.subtle),
        _ => ("File", theme.subtle),
    };
    icon(icon_name, icon_size.into(), color)
}

#[cfg(test)]
mod shared_widget_tests {
    use super::{Styled, Theme, badge_pill, div, panel, panel_header, px, segmented_track};

    #[test]
    fn choices_expose_their_label_and_pressed_state() {
        use super::{AccessibleAction, Element, InteractiveElement, Role, accesskit, focusable_choice};
        for is_selected in [true, false] {
            let choice = focusable_choice(div().id("scope"), "Global", is_selected, &Theme::default());
            assert_eq!(choice.a11y_role(), Some(Role::Button));
            let mut node = accesskit::Node::new(Role::Button);
            choice.write_a11y_info(&mut node);
            assert_eq!(node.label(), Some("Global"));
            assert_eq!(node.toggled(), Some(is_selected.into()));
            assert!(node.supports_action(AccessibleAction::Focus));
        }
    }

    #[test]
    fn badge_keeps_padding_corners_and_ink() {
        let theme = Theme::default();
        let mut expected = div().flex_shrink_0().rounded(theme.radius_pill).px(px(6.))
            .bg(theme.accent.opacity(0.14)).text_color(theme.accent).text_size(theme.text_xs.size);
        assert_eq!(badge_pill(theme.accent, theme.accent.opacity(0.14), &theme).style(), expected.style());
    }

    #[test]
    fn segmented_track_keeps_spacing_and_each_background() {
        let theme = Theme::default();
        for background in [theme.raised, theme.hover] {
            let mut expected = div().flex().flex_shrink_0().gap(px(2.)).p(px(2.)).rounded(theme.radius_pill).bg(background);
            assert_eq!(segmented_track(background, &theme).style(), expected.style());
        }
    }

    #[test]
    fn panels_keep_containers_and_header_geometry() {
        let theme = Theme::default();
        let mut expected_panel = div().w_full().flex().flex_col().rounded(theme.radius_xl)
            .border_1().border_color(theme.line_subtle).bg(theme.surface);
        assert_eq!(panel(&theme).style(), expected_panel.style());

        let mut expected_header = div().min_h(theme.control.lg).px(px(12.)).py(px(4.)).flex()
            .items_center().gap(px(8.)).border_b_1().border_color(theme.line_subtle);
        for count in [None, Some(2)] {
            assert_eq!(panel_header("Project", count, &theme).style(), expected_header.style());
        }
    }
}

#[cfg(test)]
mod badge_tests {
    use super::{BADGE_MINIMUM_CONTRAST, BADGE_TINT, Theme, badge_ink, contrast_ratio};
    use gpui_kit::{Hsla, black, rgb, white};

    #[test]
    fn pale_badge_ink_reaches_the_minimum_contrast_on_its_tinted_surface() {
        let theme = Theme { surface: white(), fg: black(), ..Theme::default() };
        for color in [Hsla::from(rgb(0xd2630c)), Hsla::from(rgb(0x2d8a22))] {
            let background = color.opacity(BADGE_TINT);
            let surface = theme.surface.blend(background);
            assert!(contrast_ratio(color, surface) < BADGE_MINIMUM_CONTRAST);
            assert!(contrast_ratio(badge_ink(color, background, &theme), surface) >= BADGE_MINIMUM_CONTRAST);
        }
    }
}
