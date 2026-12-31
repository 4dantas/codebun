use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::Root;
use crate::design::theme::Theme;
use crate::host::store::Ui;

use crate::host::local_state::{load_native_preferences, native_preferences_path, write_native_preferences};

const LAYOUT_PREFERENCES: &str = "native-layout.json";
const DIVIDER_SIZE: Pixels = px(1.);
const RESIZE_HIT_TARGET: f32 = 7.;
const RESIZE_HIT_TARGET_OFFSET: f32 = -3.;
const KEYBOARD_RESIZE_STEP: f32 = 16.;
const LARGE_KEYBOARD_RESIZE_STEP: f32 = 48.;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum ResizablePanel {
    Sidebar,
    Inspector,
    Panel,
    Preview,
}

impl ResizablePanel {
    fn bounds(self) -> (f32, f32) {
        match self {
            ResizablePanel::Sidebar => (210., 380.),
            ResizablePanel::Inspector => (300., 760.),
            ResizablePanel::Panel => (120., 640.),
            ResizablePanel::Preview => (320., 1600.),
        }
    }

    fn clamp(self, size: f32) -> f32 {
        let (minimum, maximum) = self.bounds();
        size.round().clamp(minimum, maximum)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub(super) struct PanelSizes {
    pub(super) sidebar: f32,
    pub(super) inspector: f32,
    pub(super) panel: f32,
    pub(super) preview: f32,
}

impl Default for PanelSizes {
    fn default() -> Self {
        Self { sidebar: 260., inspector: 360., panel: 240., preview: 520. }
    }
}

pub(super) struct WorkbenchSizes {
    pub(super) sidebar: Pixels,
    pub(super) inspector: Pixels,
    pub(super) panel: Pixels,
}

#[derive(Clone, Copy, PartialEq)]
pub(super) struct FittedHorizontalResize {
    side: ResizablePanel,
    available: Pixels,
    target: Pixels,
    companion_width: Pixels,
}

struct ResizeTarget {
    side: ResizablePanel,
    available: Pixels,
    target: Pixels,
}

impl FittedHorizontalResize {
    fn retarget(
        previous: Option<Self>,
        ResizeTarget { side, available, target }: ResizeTarget,
        displayed: &WorkbenchSizes,
    ) -> Self {
        let companion_width = previous.filter(|resize| resize.side == side && resize.is_at_width(available)).map_or_else(
            || match side {
                ResizablePanel::Sidebar => displayed.inspector,
                _ => displayed.sidebar,
            }, |resize| resize.companion_width);
        Self { side, available, target, companion_width }
    }

    pub(super) fn is_at_width(self, width: Pixels) -> bool {
        self.available == width
    }

    pub(super) fn keep_for_visibility(self, previous: &Ui, current: &Ui) -> Option<Self> {
        (previous.sidebar == current.sidebar && previous.inspector == current.inspector)
            .then_some(self)
    }
}

fn fit_horizontal_panels(
    available: Pixels,
    minimum: Pixels,
    preferred: [Pixels; 2],
    resize: Option<FittedHorizontalResize>,
) -> [Pixels; 2] {
    let Some(resize) = resize.filter(|resize| resize.is_at_width(available) && preferred.iter().all(|width| *width > px(0.))) else {
        return fit_panels(available, minimum, preferred);
    };
    let room = (available - minimum - DIVIDER_SIZE * 2.).max(px(0.));
    let (resized, companion) = match resize.side {
        ResizablePanel::Sidebar => (0, 1),
        ResizablePanel::Inspector => (1, 0),
        _ => return fit_panels(available, minimum, preferred),
    };
    let bounds = [ResizablePanel::Sidebar.bounds(), ResizablePanel::Inspector.bounds()];
    let floor = |panel: usize, other: usize| {
        let minimum = bounds[panel].0;
        let scale = (f32::from(room) / (minimum + bounds[other].1)).min(1.);
        px(minimum * scale).floor()
    };
    let mut fitted = preferred;
    let largest = px(bounds[resized].1).min(room - floor(companion, resized));
    fitted[resized] = resize.target.clamp(floor(resized, companion), largest);
    fitted[companion] = resize.companion_width.min(room - fitted[resized]);
    fitted
}

pub(super) fn minimum_stacked_height(available: Pixels, conversation: Pixels) -> Pixels {
    let panel = px(ResizablePanel::Panel.bounds().0);
    let spare = available - conversation - panel - DIVIDER_SIZE;
    let preview_share = (spare / 2.).floor().clamp(px(0.), panel);
    conversation + preview_share
}

fn fit_panels<const COUNT: usize>(available: Pixels, minimum: Pixels, preferred: [Pixels; COUNT]) -> [Pixels; COUNT] {
    let dividers = preferred.iter().filter(|size| **size > px(0.)).count();
    let room = (available - minimum - DIVIDER_SIZE * dividers as f32).max(px(0.));
    let total = preferred.iter().copied().fold(px(0.), |sum, size| sum + size);
    if total <= room {
        return preferred;
    }
    let fraction = f32::from(room) / f32::from(total);
    preferred.map(|size| (size * fraction).floor())
}

impl PanelSizes {
    pub(super) fn fit_workbench(
        &self,
        available: Size<Pixels>,
        minimum: Size<Pixels>,
        ui: &Ui,
        horizontal_resize: Option<FittedHorizontalResize>,
    ) -> WorkbenchSizes {
        let is_agent = ui.view == "agent";
        let requested = |is_open, preferred| if is_open { px(preferred) } else { px(0.) };
        let [sidebar, inspector] = fit_horizontal_panels(available.width, minimum.width, [
            requested(is_agent && ui.sidebar, self.sidebar),
            requested(is_agent && ui.inspector, self.inspector),
        ], horizontal_resize);
        let [panel] = fit_panels(available.height, minimum.height, [requested(ui.panel, self.panel)]);
        WorkbenchSizes { sidebar, inspector, panel }
    }

    pub(super) fn get(&self, side: ResizablePanel) -> f32 {
        match side {
            ResizablePanel::Sidebar => self.sidebar,
            ResizablePanel::Inspector => self.inspector,
            ResizablePanel::Panel => self.panel,
            ResizablePanel::Preview => self.preview,
        }
    }

    pub(super) fn set(&mut self, side: ResizablePanel, size: f32) {
        let size = side.clamp(size);
        match side {
            ResizablePanel::Sidebar => self.sidebar = size,
            ResizablePanel::Inspector => self.inspector = size,
            ResizablePanel::Panel => self.panel = size,
            ResizablePanel::Preview => self.preview = size,
        }
    }

    pub(super) fn load() -> Self {
        native_preferences_path(LAYOUT_PREFERENCES)
            .and_then(|path| load_native_preferences::<Self>(&path))
            .map(|stored| {
                let mut sizes = Self::default();
                for side in [ResizablePanel::Sidebar, ResizablePanel::Inspector, ResizablePanel::Panel, ResizablePanel::Preview] {
                    sizes.set(side, stored.get(side));
                }
                sizes
            })
            .unwrap_or_default()
    }

    pub(super) fn store(&self) {
        let Some(path) = native_preferences_path(LAYOUT_PREFERENCES) else { return };
        if let Err(error) = write_native_preferences(&path, self) {
            eprintln!("codebun-ui: layout not kept: {error}");
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct PanelResize {
    side: ResizablePanel,
    pointer_origin: Point<Pixels>,
    starting_size: f32,
}

pub(super) struct ResizeDrag;

struct EmptyDragPreview;
impl Render for EmptyDragPreview {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
    }
}

impl Root {
    fn resize(&mut self, side: ResizablePanel, size: f32, window: &Window, cx: &mut Context<Self>) {
        let previous = self.sizes;
        let previous_resize = self.horizontal_resize;
        let before = self.fit_workbench(window, cx);
        self.sizes.set(side, size);
        if matches!(side, ResizablePanel::Sidebar | ResizablePanel::Inspector) && before.sidebar > px(0.) && before.inspector > px(0.) {
            let (available, _) = self.workbench_space(window, cx);
            self.horizontal_resize = Some(FittedHorizontalResize::retarget(
                previous_resize,
                ResizeTarget { side, available: available.width, target: px(size.round()) },
                &before,
            ));
            let after = self.fit_workbench(window, cx);
            let did_move = match side {
                ResizablePanel::Sidebar => before.sidebar != after.sidebar,
                _ => before.inspector != after.inspector,
            };
            if !did_move {
                self.sizes = previous;
                self.horizontal_resize = previous_resize;
                return;
            }
        }
        if previous != self.sizes || self.horizontal_resize != previous_resize {
            self.apply_sidebar(window, cx);
            self.apply_preview(cx);
            cx.notify();
        }
    }

    pub(super) fn resizer(&self, side: ResizablePanel, displayed_size: Pixels, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx);
        let size = f32::from(displayed_size);
        let (hover, accent) = (theme.teal, theme.accent);
        let is_vertical = side != ResizablePanel::Panel;
        let resize_id = match side {
            ResizablePanel::Sidebar => "resize-sidebar",
            ResizablePanel::Inspector => "resize-inspector",
            ResizablePanel::Panel => "resize-panel",
            ResizablePanel::Preview => "resize-preview",
        };
        let line = div()
            .absolute()
            .size_full()
            .bg(theme.line_subtle)
            .group_hover(resize_id, move |style| style.bg(hover));
        let grab = div()
            .id(resize_id)
            .group(resize_id)
            .absolute()
            .tab_index(0)
            .focus_visible(move |style| style.bg(accent))
            .map(|el| match is_vertical {
                true => el.top_0().bottom_0().left(px(RESIZE_HIT_TARGET_OFFSET)).w(px(RESIZE_HIT_TARGET)).cursor_col_resize(),
                false => el.left_0().right_0().top(px(RESIZE_HIT_TARGET_OFFSET)).h(px(RESIZE_HIT_TARGET)).cursor_row_resize(),
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, event: &MouseDownEvent, _, _| {
                    this.active_resize = Some(PanelResize { side, pointer_origin: event.position, starting_size: size });
                }),
            )
            .on_drag(ResizeDrag, |_, _, _, cx| cx.new(|_| EmptyDragPreview))
            .on_key_down(cx.listener(move |this, event: &KeyDownEvent, window, cx| {
                let Some(next_size) = keyboard_resize_target(side, size, &event.keystroke) else { return };
                cx.stop_propagation();
                this.resize(side, next_size, window, cx);
                this.sizes.store();
            }));
        div()
            .relative()
            .flex_shrink_0()
            .map(|el| match is_vertical {
                true => el.w(DIVIDER_SIZE).h_full(),
                false => el.h(DIVIDER_SIZE).w_full(),
            })
            .child(line)
            .child(deferred(grab))
    }

    pub(super) fn drag(&mut self, position: Point<Pixels>, window: &Window, cx: &mut Context<Self>) {
        let Some(PanelResize { side, pointer_origin, starting_size }) = self.active_resize else { return };
        let delta = match side {
            ResizablePanel::Sidebar => position.x - pointer_origin.x,
            ResizablePanel::Inspector | ResizablePanel::Preview => pointer_origin.x - position.x,
            ResizablePanel::Panel => pointer_origin.y - position.y,
        };
        self.resize(side, starting_size + f32::from(delta), window, cx);
    }
}

fn keyboard_resize_target(side: ResizablePanel, size: f32, keystroke: &Keystroke) -> Option<f32> {
    let (grow_key, shrink_key) = match side {
        ResizablePanel::Sidebar => ("right", "left"),
        ResizablePanel::Inspector | ResizablePanel::Preview => ("left", "right"),
        ResizablePanel::Panel => ("up", "down"),
    };
    let resize_step = if keystroke.modifiers.shift { LARGE_KEYBOARD_RESIZE_STEP } else { KEYBOARD_RESIZE_STEP };
    let key = keystroke.key.as_str();
    Some(match key {
        "home" => 0.,
        "end" => side.bounds().1,
        key if key == grow_key => size + resize_step,
        key if key == shrink_key => size - resize_step,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::{DIVIDER_SIZE, FittedHorizontalResize, PanelSizes, ResizablePanel, Ui};
    use gpui_kit::{px, size};

    #[test]
    fn a_fitted_divider_starts_resizing_from_its_displayed_width() {
        let saved = PanelSizes { sidebar: 380., inspector: 404., ..PanelSizes::default() };
        let enabled = Ui { sidebar: true, inspector: true, ..Ui::default() };
        let available = size(px(900.), px(700.));
        let minimum = size(px(480.), px(350.));
        let fitted = saved.fit_workbench(available, minimum, &enabled, None);
        for (key, direction) in [("left", -1.), ("right", 1.)] {
            let arrow = gpui_kit::Keystroke::parse(key).unwrap();
            let side = ResizablePanel::Sidebar;
            let target = super::keyboard_resize_target(side, f32::from(fitted.sidebar), &arrow).unwrap();
            let mut resized = saved;
            resized.set(side, target);
            let drag = FittedHorizontalResize::retarget(
                None,
                super::ResizeTarget { side, available: available.width, target: px(target) },
                &fitted,
            );
            let adjusted = resized.fit_workbench(available, minimum, &enabled, Some(drag));
            assert_eq!(adjusted.sidebar, fitted.sidebar + px(direction * super::KEYBOARD_RESIZE_STEP));
            assert!(adjusted.sidebar + adjusted.inspector + DIVIDER_SIZE * 2. <= available.width - minimum.width);

            let roomy = resized.fit_workbench(size(px(1800.), available.height), minimum, &enabled, Some(drag));
            assert_eq!(roomy.sidebar, px(resized.sidebar));
            assert_eq!(roomy.inspector, px(saved.inspector));
        }
    }

    #[test]
    fn resizing_the_inspector_starts_with_the_sidebar_width_on_screen() {
        let preferred = PanelSizes::default();
        let enabled = Ui { sidebar: true, inspector: true, ..Ui::default() };
        let available = size(px(900.), px(700.));
        let minimum = size(px(480.), px(350.));
        let initial = preferred.fit_workbench(available, minimum, &enabled, None);
        let first_resize = FittedHorizontalResize::retarget(
            None,
            super::ResizeTarget { side: ResizablePanel::Sidebar, available: available.width, target: initial.sidebar + px(10.) },
            &initial,
        );
        let after_sidebar_drag = preferred.fit_workbench(available, minimum, &enabled, Some(first_resize));
        let inspector_target = after_sidebar_drag.inspector - px(15.);
        let second_resize = FittedHorizontalResize::retarget(
            Some(first_resize),
            super::ResizeTarget { side: ResizablePanel::Inspector, available: available.width, target: inspector_target },
            &after_sidebar_drag,
        );
        let after_inspector_drag = preferred.fit_workbench(available, minimum, &enabled, Some(second_resize));
        assert_eq!(after_inspector_drag.inspector, inspector_target);
        assert_eq!(after_inspector_drag.sidebar, after_sidebar_drag.sidebar);
    }

    #[test]
    fn changing_visible_panels_discards_the_horizontal_resize() {
        let preferred = PanelSizes::default();
        let enabled = Ui { sidebar: true, inspector: true, ..Ui::default() };
        let available = size(px(900.), px(700.));
        let minimum = size(px(480.), px(350.));
        let initial = preferred.fit_workbench(available, minimum, &enabled, None);
        let resize = FittedHorizontalResize::retarget(
            None,
            super::ResizeTarget { side: ResizablePanel::Sidebar, available: available.width, target: initial.sidebar + px(10.) },
            &initial,
        );
        assert!(resize.keep_for_visibility(&enabled, &enabled).is_some());
        let settings = Ui { view: "settings".into(), ..enabled.clone() };
        assert!(resize.keep_for_visibility(&enabled, &settings).is_some());
        for closed in [
            Ui { sidebar: false, ..enabled.clone() },
            Ui { inspector: false, ..enabled.clone() },
        ] {
            assert!(resize.keep_for_visibility(&enabled, &closed).is_none());
            assert!(resize.keep_for_visibility(&closed, &enabled).is_none());
        }
    }

    #[test]
    fn stacked_resources_and_terminal_share_height_above_the_terminal_minimum() {
        let conversation = px(350.);
        let panel = px(ResizablePanel::Panel.bounds().0);
        let minimum = conversation + panel + DIVIDER_SIZE;
        assert_eq!(super::minimum_stacked_height(px(420.), conversation), conversation);
        assert_eq!(super::minimum_stacked_height(minimum + px(50.), conversation), conversation + px(25.));
        assert_eq!(super::minimum_stacked_height(px(900.), conversation), conversation + panel);
    }

    #[test]
    fn narrow_and_short_windows_reserve_room_for_the_conversation() {
        let saved: PanelSizes = serde_json::from_str(
            r#"{"sidebar":380,"inspector":760,"panel":640,"preview":1600}"#,
        ).unwrap();
        let available = size(px(900.), px(500.));
        let minimum = size(px(480.), px(350.));
        let enabled = Ui { sidebar: true, inspector: true, panel: true, ..Ui::default() };
        for preferred in [PanelSizes::default(), saved] {
            let fitted = preferred.fit_workbench(available, minimum, &enabled, None);
            assert!(fitted.sidebar > px(0.) && fitted.inspector > px(0.));
            assert!(fitted.sidebar + fitted.inspector + DIVIDER_SIZE * 2. <= available.width - minimum.width);
            assert!(fitted.panel + DIVIDER_SIZE <= available.height - minimum.height);
            let roomy = preferred.fit_workbench(size(px(1800.), px(1050.)), minimum, &enabled, None);
            assert_eq!(roomy.sidebar, px(preferred.sidebar));
            assert_eq!(roomy.inspector, px(preferred.inspector));
            assert_eq!(roomy.panel, px(preferred.panel));
        }
    }
}
