use crate::design::kit::COMPUTER_CONTROL_PANEL_APP_ID;
use crate::design::window_opacity::WindowOpacity;
use x11rb::connection::Connection;
use x11rb::protocol::shape::{ConnectionExt as _, SK, SO};
use x11rb::protocol::xproto::{AtomEnum, ClipOrdering, ConnectionExt as _};
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;

const WINDOW_CLASS_BYTES: u32 = 256;

pub(super) struct PanelWindow {
    connection: RustConnection,
    window: u32,
    opacity: WindowOpacity,
}

impl PanelWindow {
    pub(super) fn find() -> Option<Self> {
        let (connection, index) = x11rb::connect(None).ok()?;
        let root = connection.setup().roots.get(index)?.root;
        let windows = connection.query_tree(root).ok()?.reply().ok()?.children;
        let classes: Vec<_> = windows
            .iter()
            .map(|window| {
                connection.get_property(
                    false,
                    *window,
                    AtomEnum::WM_CLASS,
                    AtomEnum::STRING,
                    0,
                    WINDOW_CLASS_BYTES,
                )
            })
            .collect();
        let window = windows.into_iter().zip(classes).find_map(|(window, class)| {
            is_panel_class(&class.ok()?.reply().ok()?.value).then_some(window)
        })?;
        let opacity = WindowOpacity::new(&connection, window).ok()?;
        Some(Self {
            connection,
            window,
            opacity,
        })
    }

    pub(super) fn holds(&self, (x, y): (i32, i32)) -> bool {
        let Some(bounds) = self
            .connection
            .get_geometry(self.window)
            .ok()
            .and_then(|geometry| geometry.reply().ok())
        else {
            return false;
        };
        let (left, top) = (i32::from(bounds.x), i32::from(bounds.y));
        (left..left + i32::from(bounds.width)).contains(&x)
            && (top..top + i32::from(bounds.height)).contains(&y)
    }

    pub(super) fn set_opacity(&self, opacity: f64) {
        self.opacity.set(&self.connection, opacity);
    }

    pub(super) fn let_pointer_through(&self) {
        let _ = self.connection.shape_rectangles(
            SO::SET,
            SK::INPUT,
            ClipOrdering::UNSORTED,
            self.window,
            0,
            0,
            &[],
        );
        let _ = self.connection.sync();
    }

    pub(super) fn receive_pointer(&self) {
        let _ = self
            .connection
            .shape_mask(SO::SET, SK::INPUT, self.window, 0, 0, x11rb::NONE);
        let _ = self.connection.sync();
    }

    pub(super) fn restore(&self) {
        self.set_opacity(1.);
        self.receive_pointer();
    }
}

fn is_panel_class(class: &[u8]) -> bool {
    class
        .split(|byte| *byte == 0)
        .any(|name| name == COMPUTER_CONTROL_PANEL_APP_ID.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_only_the_panel_window_class() {
        let panel = [COMPUTER_CONTROL_PANEL_APP_ID.as_bytes(), b"\0", COMPUTER_CONTROL_PANEL_APP_ID.as_bytes(), b"\0"].concat();
        assert!(is_panel_class(&panel));
        assert!(!is_panel_class(b"codebun-ui\0codebun-ui\0"));
        assert!(!is_panel_class(b""));
    }
}
