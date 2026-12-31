mod authorization;
mod clipboard;
mod input;
mod pixels;

use crate::process::{DISPLAY, ManagedProcess, Processes, ROOT_XAUTHORITY};
use crate::protocol::{Command, FAILED, INVALID_INPUT, Reply, SCREEN_CHANGED};
use authorization::{AUTH_PROTOCOL, write_agent_authorization, write_desktop_authorizations};
use pixels::Pixels;
use serde_json::{Value, json};
use std::error::Error;
use std::os::unix::net::UnixStream;
use std::process::{Command as ChildCommand, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use x11rb::connection::Connection;
use x11rb::protocol::Event;
use x11rb::protocol::damage::{ConnectionExt as _, ReportLevel};
use x11rb::protocol::res::{ClientIdMask, ClientIdSpec, ConnectionExt as _};
use x11rb::protocol::xproto::{AtomEnum, ConnectionExt as _, Window};
use x11rb::rust_connection::{DefaultStream, RustConnection};

pub(crate) const WIDTH: u16 = 1280;
pub(crate) const HEIGHT: u16 = 800;
const X_SOCKET: &str = "/tmp/.X11-unix/X99";
const DESKTOP_START_TIMEOUT: Duration = Duration::from_secs(30);
const START_RETRY: Duration = Duration::from_millis(25);

pub(crate) type XResult<Output> = Result<Output, Box<dyn Error>>;

x11rb::atom_manager! {
    Atoms: AtomCookies {
        _NET_CLIENT_LIST,
        _NET_ACTIVE_WINDOW,
        WM_CLASS,
        CLIPBOARD,
        TARGETS,
        UTF8_STRING,
        TEXT,
        INCR,
    }
}

pub(crate) struct Desktop {
    connection: RustConnection,
    atoms: Atoms,
    root: Window,
    damage: u32,
    is_dirty: bool,
    pixels: Pixels,
    baseline: Option<Vec<u8>>,
    watch_pixels: Option<Vec<u8>>,
    clipboard: clipboard::Clipboard,
    keyboard: input::Keyboard,
}

impl Desktop {
    pub(crate) fn start(processes: &Processes) -> XResult<Self> {
        let cookie = write_desktop_authorizations()?;
        let xserver = launch_xserver(processes)?;
        let connection = wait_for_xserver(&xserver, &cookie)?;
        write_agent_authorization(&connection)?;
        connection.res_query_version(1, 2)?.reply()?;
        let root = connection.setup().roots[0].root;
        let atoms = Atoms::new(&connection)?.reply()?;
        let manager = launch_manager(processes)?;
        wait_for_manager(&connection, root, &atoms, &manager)?;
        let damage = setup_damage(&connection, root)?;
        let pixels = Pixels::new(&connection)?;
        let clipboard = clipboard::Clipboard::new(&connection, root)?;
        let keyboard = input::Keyboard::read(&connection)?;
        monitor_desktop(xserver, manager);
        Ok(Self {
            connection,
            atoms,
            root,
            damage,
            is_dirty: true,
            pixels,
            baseline: None,
            watch_pixels: None,
            clipboard,
            keyboard,
        })
    }

    pub(crate) fn read_events(&mut self) -> XResult<()> {
        self.clipboard.forget_expired_offer();
        while let Some(event) = self.connection.poll_for_event()? {
            match event {
                Event::DamageNotify(_) => self.is_dirty = true,
                Event::SelectionRequest(request) => {
                    let program = self.read_window_owner(request.requestor);
                    self.clipboard.answer_request(
                        &self.connection,
                        &self.atoms,
                        request,
                        program,
                    )?
                }
                Event::PropertyNotify(change) => {
                    self.clipboard.continue_transfer(&self.connection, change)?
                }
                _ => {}
            }
        }
        Ok(())
    }

    pub(crate) fn describe_screen() -> Value {
        json!({"screens": [{"name": "Autopiloto", "isPrimary": true, "x": 0, "y": 0, "width": WIDTH, "height": HEIGHT}]})
    }

    pub(crate) fn screenshot(&mut self, screen: usize) -> Reply {
        if screen != 0 {
            return Err(INVALID_INPUT);
        }
        let pixels = self
            .pixels
            .capture(&self.connection, self.root)
            .map_err(|_| FAILED)?;
        let screenshot = pixels::encode_screenshot(&pixels).map_err(|_| FAILED)?;
        self.baseline = Some(pixels);
        Ok(screenshot)
    }

    pub(crate) fn reset_watch(&mut self) {
        self.is_dirty = true;
        self.watch_pixels = None;
    }

    pub(crate) fn watch(&mut self, channel: &crate::channel::Channel) -> XResult<()> {
        if !self.is_dirty || !channel.can_watch() {
            return Ok(());
        }
        self.connection
            .damage_subtract(self.damage, 0u32, 0u32)?
            .check()?;
        let pixels = self.pixels.capture(&self.connection, self.root)?;
        self.is_dirty = false;
        if self.watch_pixels.as_ref() != Some(&pixels) {
            let mut screenshot = pixels::encode_screenshot(&pixels)?;
            screenshot["event"] = json!("frame");
            if channel.send_watch(screenshot)? {
                self.watch_pixels = Some(pixels);
            } else {
                self.is_dirty = true;
            }
        }
        Ok(())
    }

    pub(crate) fn is_browser_focused(&self, browser_pid: i32) -> bool {
        self.active_program() == Some(browser_pid as u32)
    }

    fn active_program(&self) -> Option<u32> {
        self.active_window()
            .and_then(|window| self.read_window_owner(window))
    }

    fn read_window_owner(&self, window: Window) -> Option<u32> {
        let clients = [ClientIdSpec {
            client: window,
            mask: ClientIdMask::LOCAL_CLIENT_PID,
        }];
        self.connection
            .res_query_client_ids(&clients)
            .ok()?
            .reply()
            .ok()?
            .ids
            .into_iter()
            .find(|identity| identity.spec.mask == ClientIdMask::LOCAL_CLIENT_PID)?
            .value
            .first()
            .copied()
    }

    fn active_window(&self) -> Option<Window> {
        self.read_window_number(self.root, self.atoms._NET_ACTIVE_WINDOW, AtomEnum::WINDOW)
            .filter(|window| *window != 0)
    }

    fn read_window_number(&self, window: Window, property: u32, kind: AtomEnum) -> Option<u32> {
        self.connection
            .get_property(false, window, property, kind, 0, 1)
            .ok()?
            .reply()
            .ok()?
            .value32()?
            .next()
    }

    fn is_xterm_focused(&self) -> bool {
        self.active_window()
            .and_then(|window| {
                self.connection
                    .get_property(false, window, self.atoms.WM_CLASS, AtomEnum::STRING, 0, 64)
                    .ok()?
                    .reply()
                    .ok()
            })
            .is_some_and(|property| {
                property
                    .value
                    .split(|byte| *byte == 0)
                    .any(|part| part.eq_ignore_ascii_case(b"xterm"))
            })
    }

    pub(crate) fn send_input(&mut self, command: Command) -> Reply {
        let input = input::Input::validate(command)?;
        if let Some(comparison) = &input.comparison {
            let baseline = self.baseline.as_ref().ok_or(SCREEN_CHANGED)?;
            let current = self
                .pixels
                .capture(&self.connection, self.root)
                .map_err(|_| FAILED)?;
            if comparison.has_changed(baseline, &current) {
                return Err(SCREEN_CHANGED);
            }
        }
        input.apply(self).map_err(|_| FAILED)?;
        Ok(Value::Null)
    }
}

fn monitor_desktop(xserver: ManagedProcess, manager: ManagedProcess) {
    thread::spawn(move || {
        while xserver.status().is_none() && manager.status().is_none() {
            thread::sleep(START_RETRY);
        }
        eprintln!("Autopiloto guest: desktop process exited");
        std::process::exit(1);
    });
}

fn launch_xserver(processes: &Processes) -> std::io::Result<ManagedProcess> {
    let mut command = ChildCommand::new("/usr/bin/Xvfb");
    command
        .args([
            DISPLAY,
            "-screen",
            "0",
            &format!("{WIDTH}x{HEIGHT}x24"),
            "-nolisten",
            "tcp",
            "-auth",
            ROOT_XAUTHORITY,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit());
    processes.spawn(&mut command).map(|(process, _)| process)
}

fn launch_manager(processes: &Processes) -> std::io::Result<ManagedProcess> {
    let mut command = ChildCommand::new("/usr/bin/openbox");
    command
        .env("DISPLAY", DISPLAY)
        .env("XAUTHORITY", ROOT_XAUTHORITY)
        .env("HOME", "/run/autopilot")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit());
    processes.spawn(&mut command).map(|(process, _)| process)
}

fn wait_for_xserver(process: &ManagedProcess, cookie: &[u8]) -> XResult<RustConnection> {
    let deadline = Instant::now() + DESKTOP_START_TIMEOUT;
    while process.status().is_none() && Instant::now() < deadline {
        if let Ok(socket) = UnixStream::connect(X_SOCKET) {
            let (stream, _) = DefaultStream::from_unix_stream(socket)?;
            if let Ok(connection) = RustConnection::connect_to_stream_with_auth_info(
                stream,
                0,
                AUTH_PROTOCOL.to_vec(),
                cookie.to_vec(),
            ) {
                return Ok(connection);
            }
        }
        thread::sleep(START_RETRY);
    }
    Err("Xvfb did not become ready".into())
}

fn wait_for_manager(
    connection: &RustConnection,
    root: Window,
    atoms: &Atoms,
    process: &ManagedProcess,
) -> XResult<()> {
    let deadline = Instant::now() + DESKTOP_START_TIMEOUT;
    while process.status().is_none() && Instant::now() < deadline {
        let property = connection
            .get_property(false, root, atoms._NET_CLIENT_LIST, AtomEnum::WINDOW, 0, 1)?
            .reply()?;
        if property.type_ == u32::from(AtomEnum::WINDOW) {
            return Ok(());
        }
        thread::sleep(START_RETRY);
    }
    Err("Openbox did not become ready".into())
}

fn setup_damage(connection: &RustConnection, root: Window) -> XResult<u32> {
    connection.damage_query_version(1, 1)?.reply()?;
    let damage = connection.generate_id()?;
    connection
        .damage_create(damage, root, ReportLevel::NON_EMPTY)?
        .check()?;
    Ok(damage)
}
