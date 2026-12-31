use super::window::PANEL_MAX_HEIGHT;
use crate::design::agent_cursor::{AgentCursor, MARKER_REACH, Marker, Monitor};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use serde::Deserialize;
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{ConfigureWindowAux, ConnectionExt as _};

const BOTTOM_GAP: u16 = 24;

#[derive(Deserialize)]
struct Point {
    x: f64,
    y: f64,
}

#[derive(Deserialize)]
struct Preview {
    monitor: Monitor,
    x: f64,
    y: f64,
    destination: Option<Point>,
}

#[derive(Default)]
pub(crate) struct PointerPreview {
    request: Option<String>,
    destination: Option<AgentCursor>,
    notice: Option<AgentCursor>,
    preview: Option<Preview>,
    original_y: Option<i32>,
    needs_placement: bool,
}

impl PointerPreview {
    pub(crate) fn follow(&mut self, control: &serde_json::Value) {
        let request = read_request(control);
        if request == self.request {
            return;
        }
        self.destination = None;
        self.notice = None;
        self.needs_placement = true;
        self.preview = None;
        self.request = request;
        if self.request.is_none() {
            return;
        }
        let Ok(preview) = serde_json::from_value::<Preview>(control["preview"].clone()) else {
            return;
        };
        if control["phase"] == "asking" {
            let seed = control["avatarSeed"].as_str().or_else(|| control["agent"].as_str()).unwrap_or_default();
            self.show_markers(&preview, seed);
        }
        self.preview = Some(preview);
    }

    fn show_markers(&mut self, preview: &Preview, seed: &str) {
        if let Some(end) = &preview.destination {
            if let Ok(marker) = AgentCursor::create(preview.monitor, Marker::Destination(seed.to_owned())) {
                marker.show(end.x, end.y);
                self.destination = Some(marker);
            }
        }
        if let Ok(cursor) = AgentCursor::create(preview.monitor, Marker::Permission) {
            cursor.show(preview.x, preview.y);
            self.notice = Some(cursor);
        }
    }

    pub(super) fn place_panel(&mut self, window: &gpui_kit::Window) {
        if self.needs_placement {
            self.needs_placement = false;
            if let Err(error) = self.position_window(window) {
                eprintln!("codebun-ui: cannot position the permission panel: {error}");
            }
        }
    }

    fn position_window(&mut self, window: &gpui_kit::Window) -> anyhow::Result<()> {
        let handle = HasWindowHandle::window_handle(window)?;
        let RawWindowHandle::Xcb(handle) = handle.as_raw() else {
            return Ok(());
        };
        let panel = handle.window.get();
        let (connection, _) = x11rb::connect(None)?;
        let bounds = connection.get_geometry(panel)?.reply()?;
        let top = self.original_y.unwrap_or(i32::from(bounds.y));
        let height = (f32::from(PANEL_MAX_HEIGHT) * window.scale_factor()).ceil() as i32;
        let y = self
            .preview
            .as_ref()
            .and_then(|preview| preview.panel_offset(i32::from(bounds.x), top, height))
            .unwrap_or(top);
        if y != i32::from(bounds.y) {
            connection
                .configure_window(panel, &ConfigureWindowAux::new().y(y))?
                .check()?;
            connection.flush()?;
        }
        self.original_y = (y != top).then_some(top);
        Ok(())
    }
}

fn read_request(control: &serde_json::Value) -> Option<String> {
    let preview = control.get("preview").filter(|preview| preview.is_object())?;
    if control["phase"] == "asking" {
        return control["permission"]["id"].as_str().map(str::to_owned);
    }
    (control["activity"] == "point").then(|| format!("guide {preview}"))
}

impl Preview {
    fn panel_offset(&self, panel_x: i32, top: i32, height: i32) -> Option<i32> {
        let (origin, bottom) = self.monitor.vertical_bounds(panel_x, top)?;
        let [marker_padding, bottom_gap] =
            [MARKER_REACH, BOTTOM_GAP].map(|length| i32::from(self.monitor.scaled(length)));
        let rows = [Some(self.y), self.destination.as_ref().map(|point| point.y)];
        let is_clear = |start: &i32| {
            let protected = (start - marker_padding)..(start + height + marker_padding);
            rows.iter().flatten().all(|row| {
                let y = origin + (row * f64::from(bottom - origin)) as i32;
                !protected.contains(&y)
            })
        };
        let lower = bottom - height - bottom_gap;
        [top, lower, (top + lower) / 2]
            .into_iter()
            .filter(|y| *y >= top)
            .find(is_clear)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_guide_step_moves_the_panel_like_a_request_and_any_other_step_leaves_it() {
        let preview = json!({"x": 0.5, "y": 0.15, "monitor": {"x":0, "y":0, "width":1280, "height":800, "scale":1.0}});
        let asking = json!({"phase": "asking", "permission": {"id": "p1"}, "preview": preview});
        assert_eq!(read_request(&asking).as_deref(), Some("p1"));
        let guiding = json!({"phase": "paused", "activity": "point", "preview": preview});
        assert!(read_request(&guiding).is_some_and(|request| request.starts_with("guide ")));
        assert_eq!(read_request(&json!({"phase": "active", "activity": "click", "preview": preview})), None);
        assert_eq!(read_request(&json!({"phase": "active", "activity": "point"})), None);
    }

    #[test]
    fn moves_the_request_away_from_both_drag_endpoints() {
        let mut preview: Preview = serde_json::from_value(json!({
            "x": 0.5, "y": 0.15, "monitor": {"x":0, "y":0, "width":1280, "height":800, "scale":1.0}
        }))
        .unwrap();
        assert_eq!(preview.panel_offset(400, 48, 232), Some(544));
        preview.destination = Some(Point { x: 0.7, y: 0.94 });
        assert_eq!(preview.panel_offset(400, 48, 232), Some(296));
        preview.y = 0.65;
        assert_eq!(preview.panel_offset(400, 48, 232), Some(48));
        assert_eq!(preview.panel_offset(1800, 48, 232), None);
    }
}
