use x11rb::connection::Connection;
use x11rb::protocol::xproto::{AtomEnum, ConnectionExt as _, PropMode};
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;

const OPACITY_PROPERTY: &[u8] = b"_NET_WM_WINDOW_OPACITY";

pub(crate) struct WindowOpacity {
    window: u32,
    property: u32,
}

impl WindowOpacity {
    pub(crate) fn new(connection: &RustConnection, window: u32) -> anyhow::Result<Self> {
        let property = connection
            .intern_atom(false, OPACITY_PROPERTY)?
            .reply()?
            .atom;
        Ok(Self { window, property })
    }

    pub(crate) fn set(&self, connection: &RustConnection, opacity: f64) {
        if opacity >= 1. {
            let _ = connection.delete_property(self.window, self.property);
        } else {
            let alpha = (opacity * f64::from(u32::MAX)).round() as u32;
            let _ = connection.change_property32(
                PropMode::REPLACE,
                self.window,
                self.property,
                AtomEnum::CARDINAL,
                &[alpha],
            );
        }
        if opacity <= 0. || opacity >= 1. {
            let _ = connection.sync();
        } else {
            let _ = connection.flush();
        }
    }
}
