use gpui_kit::component::TitleBar;
#[cfg(target_os = "macos")]
use gpui_kit::{App, Window};
use gpui_kit::{ClickEvent, Pixels, Point, WindowOptions, point, px};

const TRAFFIC_LIGHT_SPACE: Pixels = px(80.);
const TRAFFIC_LIGHT_DIAMETER: Pixels = px(14.);
const TRAFFIC_LIGHT_MARGIN: Pixels = px(12.);

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum WindowControls {
    AppKit,
    Win32,
    Linux,
}

pub(super) const WINDOW_CONTROLS: WindowControls = if cfg!(target_os = "macos") {
    WindowControls::AppKit
} else if cfg!(windows) {
    WindowControls::Win32
} else {
    WindowControls::Linux
};

impl WindowControls {
    pub(super) fn left_inset(self, is_fullscreen: bool) -> Pixels {
        if self == Self::AppKit && !is_fullscreen {
            TRAFFIC_LIGHT_SPACE
        } else {
            px(0.)
        }
    }

    pub(super) fn has_right_buttons(self) -> bool {
        self != Self::AppKit
    }

    pub(super) fn handles_click(self, event: &ClickEvent) -> bool {
        self != Self::Win32 || !matches!(event, ClickEvent::Mouse(_))
    }

    fn window_options(self, height: Pixels) -> WindowOptions {
        let mut options = TitleBar::window_options();
        if self == Self::AppKit
            && let Some(titlebar) = &mut options.titlebar
        {
            titlebar.traffic_light_position = Some(traffic_light_position(height));
        }
        options
    }
}

fn traffic_light_position(height: Pixels) -> Point<Pixels> {
    let top = ((height - TRAFFIC_LIGHT_DIAMETER) / 2.).max(px(0.));
    point(TRAFFIC_LIGHT_MARGIN, top)
}

pub(crate) fn title_bar_options(height: Pixels) -> WindowOptions {
    WINDOW_CONTROLS.window_options(height)
}

#[cfg(target_os = "macos")]
pub(crate) fn align_traffic_lights(window: &mut Window, cx: &mut App) {
    use crate::design::theme::Theme;
    window
        .observe_global::<Theme>(cx, |window, cx| {
            window.set_traffic_light_position(traffic_light_position(
                Theme::global(cx).title_bar_height,
            ));
        })
        .detach();
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui_kit::MouseClickEvent;

    #[test]
    fn macos_places_native_buttons_before_the_logo_and_reclaims_space_in_fullscreen() {
        let controls = WindowControls::AppKit;
        let titlebar = controls.window_options(px(36.)).titlebar.unwrap();
        assert!(titlebar.appears_transparent);
        assert_eq!(
            titlebar.traffic_light_position,
            Some(point(px(12.), px(11.)))
        );
        assert_eq!(controls.left_inset(false), px(80.));
        assert_eq!(controls.left_inset(true), px(0.));
        assert!(!controls.has_right_buttons());
    }

    #[test]
    fn traffic_lights_follow_theme_height_without_negative_coordinates() {
        assert_eq!(traffic_light_position(px(44.)).y, px(15.));
        assert_eq!(traffic_light_position(px(12.)).y, px(0.));
    }

    #[test]
    fn windows_and_linux_keep_buttons_on_the_right() {
        for controls in [WindowControls::Win32, WindowControls::Linux] {
            assert!(controls.has_right_buttons());
            assert_eq!(controls.left_inset(false), px(0.));
            assert_eq!(controls.left_inset(true), px(0.));
            assert!(controls.handles_click(&ClickEvent::default()));
        }
        let mouse = ClickEvent::Mouse(MouseClickEvent::default());
        assert!(!WindowControls::Win32.handles_click(&mouse));
        assert!(WindowControls::Linux.handles_click(&mouse));
    }
}
