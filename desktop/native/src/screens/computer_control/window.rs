use crate::design::kit::{COMPUTER_CONTROL_BAND_HEIGHT, COMPUTER_CONTROL_BAND_WIDTH, COMPUTER_CONTROL_PANEL_APP_ID};
use gpui_kit::*;

pub(super) const PANEL_BAND_WIDTH: Pixels = px(COMPUTER_CONTROL_BAND_WIDTH);
const PANEL_TOP: f32 = 48.;
pub(super) const PANEL_MAX_HEIGHT: Pixels = px(COMPUTER_CONTROL_BAND_HEIGHT - PANEL_TOP);
pub(super) const DESIGN_PANEL_WIDTH: Pixels = px(448.);

#[cfg(target_os = "linux")]
fn read_primary_monitor(whole_screen: Bounds<Pixels>) -> Option<Bounds<Pixels>> {
    use x11rb::connection::Connection as _;
    use x11rb::protocol::randr::ConnectionExt as _;

    let (connection, screen_index) = x11rb::connect(None).ok()?;
    let screen = connection.setup().roots.get(screen_index)?;
    let monitors = connection.randr_get_monitors(screen.root, true).ok()?.reply().ok()?.monitors;
    let monitor = monitors.iter().find(|monitor| monitor.primary).or_else(|| monitors.first())?;
    let device_pixels_per_logical = f32::from(screen.width_in_pixels) / f32::from(whole_screen.size.width);
    let logical = |device: f32| px(device / device_pixels_per_logical);
    Some(Bounds {
        origin: point(logical(monitor.x.into()), logical(monitor.y.into())),
        size: size(logical(monitor.width.into()), logical(monitor.height.into())),
    })
}

#[cfg(not(target_os = "linux"))]
fn read_primary_monitor(_: Bounds<Pixels>) -> Option<Bounds<Pixels>> {
    None
}

pub(super) fn panel_width(scaled_width: Pixels) -> Pixels {
    scaled_width.min(PANEL_BAND_WIDTH)
}

fn top_center(monitor: Bounds<Pixels>, width: Pixels) -> Point<Pixels> {
    point(monitor.origin.x + (monitor.size.width - width) / 2., monitor.origin.y + px(PANEL_TOP))
}

pub(super) fn panel_options(width: Pixels, cx: &App) -> WindowOptions {
    let whole_screen = cx.primary_display().map(|display| display.bounds()).unwrap_or_default();
    let monitor = read_primary_monitor(whole_screen).unwrap_or(whole_screen);
    let bounds = Bounds { origin: top_center(monitor, width), size: size(width, PANEL_MAX_HEIGHT) };
    WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(bounds)),
        titlebar: None,
        focus: false,
        kind: WindowKind::PopUp,
        is_movable: false,
        is_resizable: false,
        is_minimizable: false,
        window_background: WindowBackgroundAppearance::Transparent,
        app_id: Some(COMPUTER_CONTROL_PANEL_APP_ID.into()),
        ..WindowOptions::default()
    }
}

#[cfg(test)]
mod tests {
    use super::{COMPUTER_CONTROL_BAND_HEIGHT, PANEL_TOP, PANEL_BAND_WIDTH, PANEL_MAX_HEIGHT, panel_width, top_center};
    use gpui_kit::{Bounds, point, px, size};

    #[test]
    fn the_panel_stays_inside_the_band_cleared_before_a_comparison() {
        assert_eq!(px(PANEL_TOP) + PANEL_MAX_HEIGHT, px(COMPUTER_CONTROL_BAND_HEIGHT));
        assert_eq!(panel_width(px(600.)), PANEL_BAND_WIDTH);
        let second_monitor = Bounds { origin: point(px(1920.), px(0.)), size: size(px(1280.), px(800.)) };
        assert_eq!(top_center(second_monitor, px(400.)), point(px(2360.), px(PANEL_TOP)));
    }
}
