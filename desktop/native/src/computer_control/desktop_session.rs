use super::geometry::{Point, ScreenGeometry};
use super::layout::KeyboardLayout;
use super::monitors::{ConnectedMonitor, list_monitors, receive_monitor_changes};
use super::protocol::{ErrorCode, Failure};
use crate::design::agent_cursor::{AgentCursor, Monitor};
use async_io::Timer;
use futures::StreamExt;
use futures::future::{Either, select};
use std::collections::HashMap;
use std::ops::Range;
use std::time::{Duration, Instant};
use xkeysym::Keysym;
use zbus::proxy::{CacheProperties, SignalStream};
use zbus::zvariant::{ObjectPath, OwnedObjectPath, OwnedValue, Value};
use zbus::{Connection, Proxy};

const METHOD_TIMEOUT: Duration = Duration::from_secs(1);
const STREAM_START_TIMEOUT: Duration = Duration::from_secs(5);
const REMOTE_DESKTOP: &str = "org.gnome.Mutter.RemoteDesktop";
const REMOTE_DESKTOP_PATH: &str = "/org/gnome/Mutter/RemoteDesktop";
const REMOTE_DESKTOP_SESSION: &str = "org.gnome.Mutter.RemoteDesktop.Session";
const SCREEN_CAST: &str = "org.gnome.Mutter.ScreenCast";
const SCREEN_CAST_PATH: &str = "/org/gnome/Mutter/ScreenCast";
const SCREEN_CAST_SESSION: &str = "org.gnome.Mutter.ScreenCast.Session";
const SCREEN_CAST_STREAM: &str = "org.gnome.Mutter.ScreenCast.Stream";
const CURSOR_DRAWN_IN_FRAME: u32 = 1;
const SCROLL_FINISHED: u32 = 1;
const SCROLL_CONTINUES: u32 = 0;
const TOUCH_SLOT: u32 = 0;
const SYSTEM_SETTINGS: &str = "org.freedesktop.portal.Desktop";
const SYSTEM_SETTINGS_PATH: &str = "/org/freedesktop/portal/desktop";
const SYSTEM_SETTINGS_INTERFACE: &str = "org.freedesktop.portal.Settings";
const INPUT_SOURCES: &str = "org.gnome.desktop.input-sources";
const DEFAULT_LAYOUT: &str = "us";
const IDLE_RESOLUTION: Duration = Duration::from_millis(1);
const IDLE_MONITOR: &str = "org.gnome.Mutter.IdleMonitor";
const IDLE_MONITOR_PATH: &str = "/org/gnome/Mutter/IdleMonitor/Core";

pub(super) struct DesktopSession {
    session: Proxy<'static>,
    idle_monitor: Proxy<'static>,
}

pub(super) struct Stream {
    pub(super) name: String,
    pub(super) is_primary: bool,
    pub(super) origin: (i32, i32),
    pub(super) monitor: Option<Monitor>,
    pub(super) cursor: Option<AgentCursor>,
    pub(super) path: OwnedObjectPath,
    pub(super) node: u32,
    pub(super) geometry: ScreenGeometry,
}

impl Stream {
    fn relative(&self, point: Point) -> (f64, f64) {
        let size = self.geometry.image;
        (
            point.x / f64::from(size.width),
            point.y / f64::from(size.height),
        )
    }

    pub(super) async fn glide_cursor(&self, point: Point) {
        if let Some(cursor) = &self.cursor {
            cursor.glide_to(self.relative(point)).await;
        }
    }

    pub(super) async fn follow_drag(
        &self,
        path: Range<Point>,
        segment: Range<f64>,
        interval: Duration,
    ) {
        if let Some(cursor) = &self.cursor {
            let relative = self.relative(path.start)..self.relative(path.end);
            cursor.follow_drag(relative, segment, interval).await;
        } else {
            Timer::after(interval).await;
        }
    }

    pub(super) fn locate_on_desktop(&self, point: Point) -> Option<(i32, i32)> {
        let (x, y) = self.relative(point);
        Some(self.monitor?.locate(x, y))
    }
}

struct Recording {
    monitor: ConnectedMonitor,
    stream: Proxy<'static>,
    started: SignalStream<'static>,
}

pub(super) struct IdleSample {
    pub(super) idle_for: Duration,
    pub(super) earliest_input: Instant,
    pub(super) latest_input: Instant,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Press {
    Button(i32),
    Key(Keysym),
}

#[derive(Clone, Copy)]
pub(super) enum InputEvent<'stream> {
    Motion {
        stream: &'stream ObjectPath<'stream>,
        point: Point,
    },
    Scroll {
        horizontal: f64,
        vertical: f64,
        finished: bool,
    },
    Press(Press),
    Release(Press),
    TouchDown {
        stream: &'stream ObjectPath<'stream>,
        point: Point,
    },
    TouchMotion {
        stream: &'stream ObjectPath<'stream>,
        point: Point,
    },
    TouchUp,
    PointerWake,
}

impl DesktopSession {
    pub(super) async fn connect() -> Result<Self, Failure> {
        let connection = zbus::connection::Builder::session()
            .map_err(unavailable)?
            .method_timeout(METHOD_TIMEOUT)
            .build()
            .await
            .map_err(unavailable)?;
        let idle_monitor = open_proxy(&connection, IDLE_MONITOR, IDLE_MONITOR_PATH, IDLE_MONITOR)
            .await
            .map_err(idle_unavailable)?;
        read_idle(&idle_monitor).await?;
        let session = create_session(&connection).await.map_err(unavailable)?;
        Ok(Self {
            session,
            idle_monitor,
        })
    }

    pub(super) async fn share_screens(&self) -> Result<Vec<Stream>, Failure> {
        let monitors = list_monitors(self.session.connection()).await?;
        let recordings = self.record(monitors).await.map_err(unavailable)?;
        self.session
            .call::<_, _, ()>("Start", &())
            .await
            .map_err(unavailable)?;
        let mut streams = Vec::with_capacity(recordings.len());
        for recording in recordings {
            streams.push(recording.wait_for_stream().await?);
        }
        Ok(streams)
    }

    async fn record(&self, monitors: Vec<ConnectedMonitor>) -> zbus::Result<Vec<Recording>> {
        let connection = self.session.connection();
        let session_id: String = self.session.get_property("SessionId").await?;
        let screen_cast =
            open_proxy(connection, SCREEN_CAST, SCREEN_CAST_PATH, SCREEN_CAST).await?;
        let options = HashMap::from([("remote-desktop-session-id", Value::from(session_id))]);
        let path: OwnedObjectPath = screen_cast.call("CreateSession", &(options,)).await?;
        let session = open_proxy(connection, SCREEN_CAST, path, SCREEN_CAST_SESSION).await?;
        let options = HashMap::from([("cursor-mode", Value::from(CURSOR_DRAWN_IN_FRAME))]);
        let mut recordings = Vec::with_capacity(monitors.len());
        for monitor in monitors {
            let path: OwnedObjectPath = session
                .call("RecordMonitor", &(&monitor.connector, &options))
                .await?;
            let stream = open_proxy(connection, SCREEN_CAST, path, SCREEN_CAST_STREAM).await?;
            let started = stream.receive_signal("PipeWireStreamAdded").await?;
            recordings.push(Recording {
                monitor,
                stream,
                started,
            });
        }
        Ok(recordings)
    }

    pub(super) async fn receive_closed(&self) -> zbus::Result<SignalStream<'static>> {
        self.session.receive_signal("Closed").await
    }

    pub(super) async fn receive_monitor_changes(&self) -> zbus::Result<SignalStream<'static>> {
        receive_monitor_changes(self.session.connection()).await
    }

    pub(super) async fn close(&self) {
        let _ = self.session.call::<_, _, ()>("Stop", &()).await;
    }

    pub(super) async fn read_idle(&self) -> Result<IdleSample, Failure> {
        read_idle(&self.idle_monitor).await
    }

    pub(super) async fn read_keyboard_layout(&self) -> Result<KeyboardLayout, Failure> {
        let mut input_source = None;
        for recent_first in ["mru-sources", "sources"] {
            if input_source.is_none() {
                input_source = self.read_input_source(recent_first).await;
            }
        }
        input_source
            .as_deref()
            .and_then(KeyboardLayout::compile)
            .or_else(|| KeyboardLayout::compile(DEFAULT_LAYOUT))
            .ok_or_else(|| unavailable("No keyboard layout is available"))
    }

    async fn read_input_source(&self, key: &str) -> Option<String> {
        let settings = open_proxy(
            self.session.connection(),
            SYSTEM_SETTINGS,
            SYSTEM_SETTINGS_PATH,
            SYSTEM_SETTINGS_INTERFACE,
        )
        .await
        .ok()?;
        let sources: OwnedValue = settings.call("ReadOne", &(INPUT_SOURCES, key)).await.ok()?;
        let sources: Vec<(String, String)> = sources.try_into().ok()?;
        sources
            .into_iter()
            .find_map(|(kind, name)| (kind == "xkb").then_some(name))
    }

    pub(super) async fn send_input(&self, input: InputEvent<'_>) -> Result<(), Failure> {
        match input {
            InputEvent::Motion { stream, point } => {
                let motion = (stream.as_str(), point.x, point.y);
                self.session
                    .call("NotifyPointerMotionAbsolute", &motion)
                    .await
            }
            InputEvent::PointerWake => {
                self.session
                    .call("NotifyPointerMotionRelative", &(0.0, 0.0))
                    .await
            }
            InputEvent::Scroll {
                horizontal,
                vertical,
                finished,
            } => {
                let progress = if finished {
                    SCROLL_FINISHED
                } else {
                    SCROLL_CONTINUES
                };
                self.session
                    .call("NotifyPointerAxis", &(horizontal, vertical, progress))
                    .await
            }
            InputEvent::Press(press) => self.send_press(press, true).await,
            InputEvent::Release(press) => self.send_press(press, false).await,
            InputEvent::TouchDown { stream, point } => {
                let touch = (stream.as_str(), TOUCH_SLOT, point.x, point.y);
                self.session.call("NotifyTouchDown", &touch).await
            }
            InputEvent::TouchMotion { stream, point } => {
                let touch = (stream.as_str(), TOUCH_SLOT, point.x, point.y);
                self.session.call("NotifyTouchMotion", &touch).await
            }
            InputEvent::TouchUp => self.session.call("NotifyTouchUp", &(TOUCH_SLOT,)).await,
        }
        .map_err(|error| Failure::with_detail(ErrorCode::Failed, error))
    }

    async fn send_press(&self, press: Press, is_pressed: bool) -> zbus::Result<()> {
        match press {
            Press::Key(symbol) => {
                let key = (symbol.raw(), is_pressed);
                self.session.call("NotifyKeyboardKeysym", &key).await
            }
            Press::Button(button) => {
                self.session
                    .call("NotifyPointerButton", &(button, is_pressed))
                    .await
            }
        }
    }
}

impl Recording {
    async fn wait_for_stream(mut self) -> Result<Stream, Failure> {
        let timeout = Timer::after(STREAM_START_TIMEOUT);
        let Either::Left((Some(started), _)) = select(self.started.next(), timeout).await else {
            let name = self.monitor.name;
            return Err(unavailable(format!("GNOME did not start showing {name}")));
        };
        let node: u32 = started.body().deserialize().map_err(unavailable)?;
        let mut parameters: HashMap<String, OwnedValue> = self
            .stream
            .get_property("Parameters")
            .await
            .map_err(unavailable)?;
        let mut read_pair = |key| <(i32, i32)>::try_from(parameters.remove(key)?).ok();
        let origin = read_pair("position").unwrap_or_default();
        let (geometry, width) = read_pair("size")
            .and_then(|(width, height)| {
                let geometry = ScreenGeometry::new(width, height, self.monitor.pixels_per_unit)?;
                Some((geometry, width))
            })
            .ok_or_else(|| unavailable("GNOME did not report the monitor's logical size"))?;
        let path = self.stream.path().to_owned().into();
        Ok(Stream {
            monitor: Monitor::of_connector(&self.monitor.connector, width),
            name: self.monitor.name,
            is_primary: self.monitor.is_primary,
            origin,
            cursor: None,
            path,
            node,
            geometry,
        })
    }
}

async fn create_session(connection: &Connection) -> zbus::Result<Proxy<'static>> {
    let remote_desktop = open_proxy(
        connection,
        REMOTE_DESKTOP,
        REMOTE_DESKTOP_PATH,
        REMOTE_DESKTOP,
    )
    .await?;
    let path: OwnedObjectPath = remote_desktop.call("CreateSession", &()).await?;
    open_proxy(connection, REMOTE_DESKTOP, path, REMOTE_DESKTOP_SESSION).await
}

pub(super) async fn open_proxy<Path>(
    connection: &Connection,
    service: &'static str,
    path: Path,
    interface: &'static str,
) -> zbus::Result<Proxy<'static>>
where
    Path: TryInto<ObjectPath<'static>>,
    Path::Error: Into<zbus::Error>,
{
    zbus::proxy::Builder::<Proxy<'static>>::new(connection)
        .destination(service)?
        .path(path)?
        .interface(interface)?
        .cache_properties(CacheProperties::No)
        .build()
        .await
}

pub(super) fn unavailable(error: impl ToString) -> Failure {
    Failure::with_detail(ErrorCode::Unavailable, error)
}

async fn read_idle(monitor: &Proxy<'_>) -> Result<IdleSample, Failure> {
    let asked_at = Instant::now();
    let milliseconds: u64 = monitor
        .call("GetIdletime", &())
        .await
        .map_err(idle_unavailable)?;
    let answered_at = Instant::now();
    let idle_for = Duration::from_millis(milliseconds);
    Ok(IdleSample {
        idle_for,
        earliest_input: asked_at
            .checked_sub(idle_for + IDLE_RESOLUTION)
            .unwrap_or(asked_at),
        latest_input: answered_at.checked_sub(idle_for).unwrap_or(answered_at),
    })
}

fn idle_unavailable(error: impl std::fmt::Display) -> Failure {
    unavailable(format!("{IDLE_MONITOR}.GetIdletime: {error}"))
}
