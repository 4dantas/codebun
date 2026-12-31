use super::{HEIGHT, WIDTH, XResult};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::os::fd::AsRawFd;
use std::ptr::NonNull;
use x11rb::connection::Connection;
use x11rb::protocol::shm::ConnectionExt as _;
use x11rb::protocol::xproto::{ImageFormat, ImageOrder, Window};
use x11rb::rust_connection::RustConnection;

const PIXEL_BYTES: usize = 4;
const BUFFER_BYTES: usize = WIDTH as usize * HEIGHT as usize * PIXEL_BYTES;
const JPEG_QUALITY: u8 = 75;
const TARGET_RADIUS: usize = 48;
const TILE_SIDE: usize = TARGET_RADIUS * 2;
const CHANNEL_DIFFERENCE: u8 = 24;
const LOCAL_CHANGED_PIXELS: usize = 240;
const SCREEN_CHANGED_PIXELS: usize = 900;

pub(super) struct Pixels {
    mapping: NonNull<u8>,
    segment: u32,
}

impl Pixels {
    pub(super) fn new(connection: &RustConnection) -> XResult<Self> {
        let setup = connection.setup();
        let screen = &setup.roots[0];
        let has_expected_size = screen.width_in_pixels == WIDTH && screen.height_in_pixels == HEIGHT;
        if !has_expected_size
            || screen.root_depth != 24
            || setup.image_byte_order != ImageOrder::LSB_FIRST
            || !setup
                .pixmap_formats
                .iter()
                .any(|format| format.depth == 24 && format.bits_per_pixel == 32)
        {
            return Err("Unexpected Xvfb pixel format".into());
        }
        connection.shm_query_version()?.reply()?;
        let segment = connection.generate_id()?;
        let reply = connection
            .shm_create_segment(segment, BUFFER_BYTES as u32, false)?
            .reply()?;
        let mapping = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                BUFFER_BYTES,
                libc::PROT_READ,
                libc::MAP_SHARED,
                reply.shm_fd.as_raw_fd(),
                0,
            )
        };
        if mapping == libc::MAP_FAILED {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok(Self {
            mapping: NonNull::new(mapping.cast()).ok_or("Invalid XShm mapping")?,
            segment,
        })
    }

    pub(super) fn capture(&self, connection: &RustConnection, root: Window) -> XResult<Vec<u8>> {
        let reply = connection
            .shm_get_image(
                root,
                0,
                0,
                WIDTH,
                HEIGHT,
                u32::MAX,
                ImageFormat::Z_PIXMAP.into(),
                self.segment,
                0,
            )?
            .reply()?;
        if reply.size as usize != BUFFER_BYTES {
            return Err("Unexpected XShm image length".into());
        }
        Ok(unsafe { std::slice::from_raw_parts(self.mapping.as_ptr(), BUFFER_BYTES) }.to_vec())
    }
}

impl Drop for Pixels {
    fn drop(&mut self) {
        unsafe {
            libc::munmap(self.mapping.as_ptr().cast(), BUFFER_BYTES);
        }
    }
}

pub(super) fn encode_screenshot(pixels: &[u8]) -> XResult<Value> {
    let mut jpeg = Vec::new();
    jpeg_encoder::Encoder::new(&mut jpeg, JPEG_QUALITY).encode(
        pixels,
        WIDTH,
        HEIGHT,
        jpeg_encoder::ColorType::Bgra,
    )?;
    Ok(json!({"width": WIDTH, "height": HEIGHT, "jpeg": STANDARD.encode(jpeg)}))
}

#[derive(Clone, Copy)]
pub(super) struct Position {
    pub(super) x: i16,
    pub(super) y: i16,
}

pub(super) enum Comparison {
    Screen,
    Target(Position),
    Drag(Position, Position),
}

impl Comparison {
    pub(super) fn has_changed(&self, before: &[u8], after: &[u8]) -> bool {
        let target_changed =
            |point| Region::around(point).count_changes(before, after) >= LOCAL_CHANGED_PIXELS;
        match *self {
            Self::Screen => has_screen_changed(before, after),
            Self::Target(point) => target_changed(point),
            Self::Drag(from, to) => target_changed(from) || target_changed(to),
        }
    }
}

struct Region {
    left: usize,
    top: usize,
    right: usize,
    bottom: usize,
}

impl Region {
    fn around(point: Position) -> Self {
        let horizontal = point.x as usize;
        let vertical = point.y as usize;
        Self {
            left: horizontal.saturating_sub(TARGET_RADIUS),
            top: vertical.saturating_sub(TARGET_RADIUS),
            right: (horizontal + TARGET_RADIUS + 1).min(WIDTH as usize),
            bottom: (vertical + TARGET_RADIUS + 1).min(HEIGHT as usize),
        }
    }

    fn count_changes(&self, before: &[u8], after: &[u8]) -> usize {
        (self.top..self.bottom)
            .map(|row| {
                let start = (row * WIDTH as usize + self.left) * PIXEL_BYTES;
                let end = (row * WIDTH as usize + self.right) * PIXEL_BYTES;
                before[start..end]
                    .chunks_exact(PIXEL_BYTES)
                    .zip(after[start..end].chunks_exact(PIXEL_BYTES))
                    .filter(|(before, after)| {
                        before[..3]
                            .iter()
                            .zip(&after[..3])
                            .any(|(before, after)| before.abs_diff(*after) > CHANNEL_DIFFERENCE)
                    })
                    .count()
            })
            .sum()
    }
}

fn has_screen_changed(before: &[u8], after: &[u8]) -> bool {
    let mut total_changes = 0;
    for top in (0..HEIGHT as usize).step_by(TILE_SIDE) {
        for left in (0..WIDTH as usize).step_by(TILE_SIDE) {
            let tile = Region {
                left,
                top,
                right: (left + TILE_SIDE).min(WIDTH as usize),
                bottom: (top + TILE_SIDE).min(HEIGHT as usize),
            };
            let changes = tile.count_changes(before, after);
            total_changes += changes;
            if changes >= LOCAL_CHANGED_PIXELS || total_changes >= SCREEN_CHANGED_PIXELS {
                return true;
            }
        }
    }
    false
}
