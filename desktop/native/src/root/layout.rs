use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::Root;
use crate::design::theme::Theme;

use crate::host::local_state::{load_native_preferences, native_preferences_path, write_native_preferences};

const LAYOUT_PREFERENCES: &str = "native-layout.json";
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

impl PanelSizes {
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
    fn resize(&mut self, side: ResizablePanel, size: f32, cx: &mut Context<Self>) {
        let previous = self.sizes;
        self.sizes.set(side, size);
        if previous != self.sizes {
            self.apply_sidebar(cx);
            self.apply_preview(cx);
            cx.notify();
        }
    }

    pub(super) fn resizer(&self, side: ResizablePanel, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx);
        let size = self.sizes.get(side);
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
            .bg(theme.line)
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
                    this.active_resize = Some(PanelResize { side, pointer_origin: event.position, starting_size: this.sizes.get(side) });
                }),
            )
            .on_drag(ResizeDrag, |_, _, _, cx| cx.new(|_| EmptyDragPreview))
            .on_key_down(cx.listener(move |this, event: &KeyDownEvent, _, cx| {
                let Some(next_size) = keyboard_resize_target(side, size, &event.keystroke) else { return };
                cx.stop_propagation();
                this.resize(side, next_size, cx);
                this.sizes.store();
            }));
        div()
            .relative()
            .flex_shrink_0()
            .map(|el| match is_vertical {
                true => el.w(px(1.)).h_full(),
                false => el.h(px(1.)).w_full(),
            })
            .child(line)
            .child(deferred(grab))
    }

    pub(super) fn drag(&mut self, position: Point<Pixels>, cx: &mut Context<Self>) {
        let Some(PanelResize { side, pointer_origin, starting_size }) = self.active_resize else { return };
        let delta = match side {
            ResizablePanel::Sidebar => position.x - pointer_origin.x,
            ResizablePanel::Inspector | ResizablePanel::Preview => pointer_origin.x - position.x,
            ResizablePanel::Panel => pointer_origin.y - position.y,
        };
        self.resize(side, starting_size + f32::from(delta), cx);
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
        "home" => side.bounds().0,
        "end" => side.bounds().1,
        key if key == grow_key => size + resize_step,
        key if key == shrink_key => size - resize_step,
        _ => return None,
    })
}
