mod art;
mod expression;
mod motion;

use super::window_opacity::WindowOpacity;
pub(crate) use expression::Eyes;
use motion::{FRAME_INTERVAL, Glide, Heading, Pose, Trail};
pub(crate) use motion::{animate_over, ease};

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ops::Range;
use std::time::{Duration, Instant};

use expression::expression_after;

pub(crate) use art::Marker;
use art::{Frame, SIDE};
use serde::{Deserialize, Serialize};
use x11rb::connection::Connection;
use x11rb::protocol::randr::{ConnectionExt as _, MonitorInfo};
use x11rb::protocol::shape::{ConnectionExt as _, SK, SO};
use x11rb::protocol::xproto::{
    ClipOrdering, ColormapAlloc, ConfigureWindowAux, ConnectionExt as _, CreateGCAux,
    CreateWindowAux, ImageFormat, WindowClass,
};
use x11rb::rust_connection::RustConnection;

const ARGB_DEPTH: u8 = 32;
pub(crate) use art::MARKER_REACH;
const APPEARANCE: Duration = Duration::from_millis(96);
const MAX_CACHED_PICTURES: usize = 128;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
pub(crate) struct Monitor {
    x: i32,
    y: i32,
    width: u16,
    height: u16,
    scale: f32,
}

impl Monitor {
    pub(crate) fn vertical_bounds(&self, panel_x: i32, panel_y: i32) -> Option<(i32, i32)> {
        let bottom = self.y + i32::from(self.height);
        let is_shared = (self.x..self.x + i32::from(self.width)).contains(&panel_x)
            && (self.y..bottom).contains(&panel_y);
        is_shared.then_some((self.y, bottom))
    }

    pub(crate) fn of_connector(connector: &str, logical_width: i32) -> Option<Self> {
        let (connection, index) = x11rb::connect(None).ok()?;
        let root = connection.setup().roots.get(index)?.root;
        let monitors = connection
            .randr_get_monitors(root, true)
            .ok()?
            .reply()
            .ok()?
            .monitors;
        let is_connector = |monitor: &&MonitorInfo| {
            read_atom(&connection, monitor.name).is_some_and(|name| name == connector.as_bytes())
        };
        let monitor = match monitors.as_slice() {
            [only] => only,
            _ => monitors.iter().find(is_connector)?,
        };
        Some(Self {
            x: monitor.x.into(),
            y: monitor.y.into(),
            width: monitor.width,
            height: monitor.height,
            scale: f32::from(monitor.width) / logical_width as f32,
        })
    }

    pub(crate) fn locate(&self, x: f64, y: f64) -> (i32, i32) {
        let horizontal = (x * f64::from(self.width)).floor() as i32;
        let vertical = (y * f64::from(self.height)).floor() as i32;
        (self.x + horizontal, self.y + vertical)
    }

    pub(crate) fn scaled(&self, length: u16) -> u16 {
        (f32::from(length) * self.scale).round() as u16
    }

    fn heading(&self, (x, y): (f64, f64)) -> Heading {
        let reach = f64::from(self.scaled(MARKER_REACH));
        let left = (1. - x) * f64::from(self.width) < reach;
        let above = (1. - y) * f64::from(self.height) < reach;
        Heading::inward(left, above)
    }

    fn logical_pixel(&self) -> (f64, f64) {
        let scale = f64::from(self.scale);
        (scale / f64::from(self.width), scale / f64::from(self.height))
    }

    fn glide(&self, path: Range<(f64, f64)>) -> Glide {
        let headings = self.heading(path.start)..self.heading(path.end);
        Glide::between(path, headings, self.logical_pixel())
    }

    fn place(&self, (x, y): (f64, f64), pose: Pose) -> Option<Placement> {
        if !(0.0..1.0).contains(&x) || !(0.0..1.0).contains(&y) {
            return None;
        }
        let (horizontal, vertical) = self.locate(x, y);
        let layout = pose.layout();
        Some(Placement {
            x: horizontal - i32::from(self.scaled(layout.tip_x)),
            y: vertical - i32::from(self.scaled(layout.tip_y)),
            pose,
        })
    }
}

struct Placement {
    x: i32,
    y: i32,
    pose: Pose,
}

pub(crate) struct AgentCursor {
    connection: RustConnection,
    monitor: Monitor,
    window: u32,
    graphics: u32,
    marker: Marker,
    opacity: WindowOpacity,
    reaction: Cell<Eyes>,
    pictures: RefCell<HashMap<Frame, u32>>,
    frame: Cell<Option<Frame>>,
    position: Cell<Option<(f64, f64)>>,
    trail: Cell<Trail>,
    trailed_at: Cell<Instant>,
    focused_at: Cell<Instant>,
}

impl AgentCursor {
    pub(crate) fn create(monitor: Monitor, marker: Marker) -> anyhow::Result<Self> {
        let (connection, index) = x11rb::connect(None)?;
        let screen = &connection.setup().roots[index];
        let visual = screen
            .allowed_depths
            .iter()
            .find(|depth| depth.depth == ARGB_DEPTH)
            .and_then(|depth| depth.visuals.first())
            .ok_or_else(|| anyhow::anyhow!("No transparent X11 visual"))?;
        let colormap = connection.generate_id()?;
        connection
            .create_colormap(ColormapAlloc::NONE, colormap, screen.root, visual.visual_id)?
            .check()?;
        let window = connection.generate_id()?;
        let side = monitor.scaled(SIDE);
        let attributes = CreateWindowAux::new()
            .override_redirect(1)
            .colormap(colormap)
            .border_pixel(0)
            .background_pixel(0);
        connection
            .create_window(
                ARGB_DEPTH,
                window,
                screen.root,
                0,
                0,
                side,
                side,
                0,
                WindowClass::INPUT_OUTPUT,
                visual.visual_id,
                &attributes,
            )?
            .check()?;
        connection
            .shape_rectangles(
                SO::SET,
                SK::INPUT,
                ClipOrdering::UNSORTED,
                window,
                0,
                0,
                &[],
            )?
            .check()?;
        let graphics = connection.generate_id()?;
        connection.create_gc(graphics, window, &CreateGCAux::new())?;
        let opacity = WindowOpacity::new(&connection, window)?;
        Ok(Self {
            connection,
            opacity,
            reaction: Cell::new(Eyes::Focused),
            monitor,
            window,
            graphics,
            marker,
            pictures: Default::default(),
            frame: Default::default(),
            focused_at: Cell::new(Instant::now()),
            trail: Cell::new(Trail::resting(Heading::inward(false, false))),
            trailed_at: Cell::new(Instant::now()),
            position: Default::default(),
        })
    }

    pub(crate) async fn glide_to(&self, destination: (f64, f64)) {
        let Some(start) = self.position() else {
            self.set_opacity(0.);
            self.show(destination.0, destination.1);
            animate_over(APPEARANCE, |progress| self.set_opacity(ease(progress))).await;
            return;
        };
        let glide = self.monitor.glide(start..destination);
        self.react(Eyes::Tracking);
        animate_over(glide.duration, |progress| {
            let (position, heading) = glide.sample(progress);
            self.carry_to(position, heading);
        })
        .await;
        self.react(Eyes::Focused);
    }

    pub(crate) async fn follow_drag(
        &self,
        path: Range<(f64, f64)>,
        segment: Range<f64>,
        interval: Duration,
    ) {
        let glide = self.monitor.glide(path);
        animate_over(interval, |progress| {
            let fraction = segment.start + (segment.end - segment.start) * progress;
            let (position, heading) = glide.interpolate(fraction);
            self.carry_to(position, heading);
        })
        .await;
    }

    pub(crate) fn react(&self, eyes: Eyes) {
        self.reaction.set(eyes);
        self.focused_at.set(Instant::now());
        self.refresh_eyes();
    }

    pub(crate) fn set_opacity(&self, opacity: f64) {
        self.opacity.set(&self.connection, opacity);
    }

    pub(crate) fn show(&self, x: f64, y: f64) {
        self.react(Eyes::Focused);
        self.trail.set(Trail::resting(self.monitor.heading((x, y))));
        self.place_at((x, y));
    }

    fn carry_to(&self, position: (f64, f64), rest: Heading) {
        let pixel = self.monitor.logical_pixel();
        let travel = self.position().map_or((0., 0.), |previous| {
            ((position.0 - previous.0) / pixel.0, (position.1 - previous.1) / pixel.1)
        });
        let mut trail = self.trail.get();
        trail.follow(travel, rest, self.trailed_at.replace(Instant::now()).elapsed());
        self.trail.set(trail);
        self.place_at(position);
    }

    fn place_at(&self, position: (f64, f64)) {
        let Some(placement) = self.monitor.place(position, self.trail.get().pose()) else {
            return;
        };
        if self.display(placement).is_ok() {
            self.position.set(Some(position));
        }
    }

    pub(crate) fn settle(&self) -> bool {
        let Some(position) = self.position().filter(|_| self.frame.get().is_some()) else {
            return false;
        };
        let rest = self.monitor.heading(position);
        if self.trail.get().has_settled_at(rest) {
            return false;
        }
        self.carry_to(position, rest);
        true
    }

    fn display(&self, placement: Placement) -> anyhow::Result<()> {
        let was_hidden = self.frame.get().is_none();
        let eyes = expression_after(self.reaction.get(), self.focused_at.get().elapsed()).0;
        self.paint(Frame {
            pose: placement.pose,
            eyes,
        })?;
        self.connection.configure_window(
            self.window,
            &ConfigureWindowAux::new().x(placement.x).y(placement.y),
        )?;
        if was_hidden {
            self.connection.map_window(self.window)?;
        }
        self.connection.flush()?;
        Ok(())
    }

    pub(crate) async fn animate(&self) {
        while let Some(delay) = self.refresh_eyes() {
            let pause = if self.settle() { FRAME_INTERVAL.min(delay) } else { delay };
            async_io::Timer::after(pause).await;
        }
    }

    fn refresh_eyes(&self) -> Option<Duration> {
        let frame = self.frame.get()?;
        let (eyes, delay) = expression_after(self.reaction.get(), self.focused_at.get().elapsed());
        if frame.eyes != eyes {
            self.paint(Frame { eyes, ..frame }).ok()?;
            self.connection.flush().ok()?;
        }
        Some(delay)
    }

    fn paint(&self, frame: Frame) -> anyhow::Result<()> {
        if self.frame.get() == Some(frame) {
            return Ok(());
        }
        let mut pictures = self.pictures.borrow_mut();
        if pictures.len() >= MAX_CACHED_PICTURES && !pictures.contains_key(&frame) {
            for (_, picture) in pictures.drain() {
                self.connection.free_pixmap(picture)?;
            }
        }
        let picture = match pictures.entry(frame) {
            std::collections::hash_map::Entry::Occupied(entry) => *entry.get(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                *entry.insert(self.render_frame(frame)?)
            }
        };
        let attributes =
            x11rb::protocol::xproto::ChangeWindowAttributesAux::new().background_pixmap(picture);
        self.connection
            .change_window_attributes(self.window, &attributes)?;
        self.connection.clear_area(false, self.window, 0, 0, 0, 0)?;
        self.frame.set(Some(frame));
        Ok(())
    }

    fn render_frame(&self, frame: Frame) -> anyhow::Result<u32> {
        let pixels =
            art::draw(&self.marker, frame, self.monitor.scale).map_err(anyhow::Error::msg)?;
        let (width, height) = (pixels.width as u16, pixels.height as u16);
        let picture = self.connection.generate_id()?;
        self.connection
            .create_pixmap(ARGB_DEPTH, picture, self.window, width, height)?;
        self.connection
            .put_image(
                ImageFormat::Z_PIXMAP,
                picture,
                self.graphics,
                width,
                height,
                0,
                0,
                0,
                ARGB_DEPTH,
                &pixels.rgba,
            )?
            .check()?;
        Ok(picture)
    }

    pub(crate) fn position(&self) -> Option<(f64, f64)> {
        self.position.get()
    }

    pub(crate) fn hide(&self) {
        self.position.set(None);
        self.suspend();
    }

    pub(crate) fn resume(&self) {
        if self.frame.get().is_none()
            && let Some(position) = self.position()
        {
            self.place_at(position);
        }
    }

    pub(crate) fn suspend(&self) {
        if self.frame.take().is_some() {
            let _ = self.connection.unmap_window(self.window);
            let _ = self.connection.flush();
        }
    }
}

fn read_atom(connection: &RustConnection, atom: u32) -> Option<Vec<u8>> {
    Some(connection.get_atom_name(atom).ok()?.reply().ok()?.name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_image_coordinates_and_keeps_the_tip_at_the_edge_when_the_avatar_flips() {
        let monitor = Monitor {
            x: 1920,
            y: 0,
            width: 2560,
            height: 1440,
            scale: 1.,
        };
        assert_eq!(monitor.locate(0.5, 0.25), (3200, 360));
        let center = (0.5, 0.5);
        let edge = (0.9999, 0.9999);
        assert_eq!(monitor.heading(center), Heading::inward(false, false));
        assert_eq!(monitor.heading(edge), Heading::inward(true, true));
        for scale in [1., 1.25, 2.] {
            let monitor = Monitor { scale, ..monitor };
            let glide = monitor.glide(center..edge);
            for frame in 0..=60u16 {
                let (position, heading) = glide.sample(f64::from(frame) / 60.);
                let pose = Pose { heading, reach: motion::MIN_REACH + frame % 10 * 4 };
                let placement = monitor.place(position, pose).unwrap();
                let layout = pose.layout();
                let x = placement.x + i32::from(monitor.scaled(layout.tip_x));
                let y = placement.y + i32::from(monitor.scaled(layout.tip_y));
                assert_eq!((x, y), monitor.locate(position.0, position.1));
            }
        }
        assert!(
            monitor
                .place((-0.1, 0.5), Pose::resting(monitor.heading(center)))
                .is_none()
        );
        assert!(monitor.place((1., 0.), Pose::resting(monitor.heading(center))).is_none());
    }
}
