mod agent_pause;
mod archive;
mod browser;
mod channel;
mod display;
mod files;
mod process;
mod protocol;
mod socks;
mod stream;

use agent_pause::AgentPause;
use browser::{Browser, OpenFailure};
use channel::Channel;
use display::Desktop;
use process::{Processes, Script};
use protocol::{Command, FAILED, INVALID_INPUT, Reply, Request};
use serde_json::{Value, json};
use std::error::Error;
use std::io;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

const MAIN_INTERVAL: Duration = Duration::from_millis(8);
const MAX_WATCH_FPS: f64 = 60.0;
const MAX_COMMANDS: usize = 16;

struct Watch {
    interval: Duration,
    next_frame: Instant,
}

struct Guest {
    desktop: Desktop,
    processes: Processes,
    channel: Channel,
    browser: Option<Browser>,
    watch: Option<Watch>,
    commands: Arc<AtomicUsize>,
    should_exit: bool,
}

fn main() {
    if let Err(error) = start_guest() {
        eprintln!("Autopiloto guest: {error}");
        std::process::exit(1);
    }
}

fn start_guest() -> Result<(), Box<dyn Error>> {
    process::isolate_guest_process()?;
    let (channel, requests) = Channel::start();
    process::prepare_directories()?;
    let processes = Processes::start();
    socks::start_server(channel.clone())?;
    let desktop = Desktop::start(&processes)?;
    let mut guest = Guest {
        desktop,
        processes,
        channel,
        browser: None,
        watch: None,
        commands: Arc::new(AtomicUsize::new(0)),
        should_exit: false,
    };
    guest
        .channel
        .send_control(json!({"event": "ready", "version": 1}), false)?;
    guest.serve_requests(requests)
}

impl Guest {
    fn serve_requests(&mut self, requests: Receiver<Request>) -> Result<(), Box<dyn Error>> {
        while !self.should_exit {
            self.desktop.read_events()?;
            match requests.recv_timeout(MAIN_INTERVAL) {
                Ok(request) => self.answer_request(request)?,
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
            self.publish_frame()?;
        }
        Ok(())
    }

    fn publish_frame(&mut self) -> Result<(), Box<dyn Error>> {
        if !self.should_exit
            && let Some(watch) = &mut self.watch
            && Instant::now() >= watch.next_frame
        {
            let Some(next_frame) = Instant::now().checked_add(watch.interval) else {
                self.watch = None;
                return Ok(());
            };
            watch.next_frame = next_frame;
            self.desktop.watch(&self.channel)?;
        }
        Ok(())
    }

    fn answer_request(&mut self, request: Request) -> io::Result<()> {
        let reply = match request.command {
            Command::Run {
                script,
                is_background,
                timeout_ms,
            } => {
                return self.run_script(request.id, &script, is_background, timeout_ms);
            }
            Command::Open { url } => {
                let message = match self.open_page(&url) {
                    Ok(page) => response(request.id, Ok(page)),
                    Err(OpenFailure {
                        code,
                        detail: Some(detail),
                    }) => json!({"id": request.id, "error": code, "detail": detail}),
                    Err(OpenFailure { code, detail: None }) => response(request.id, Err(code)),
                };
                return self.channel.send_control(message, false);
            }
            command => self.execute_command(command),
        };
        self.channel
            .send_control(response(request.id, reply), self.should_exit)
    }

    fn execute_command(&mut self, command: Command) -> Reply {
        match command {
            Command::Start { .. } => Ok(Desktop::describe_screen()),
            Command::Screenshot { screen } => self.capture_screen(screen),
            Command::Click { .. }
            | Command::Drag { .. }
            | Command::Scroll { .. }
            | Command::Text { .. }
            | Command::Key { .. } => self.desktop.send_input(command),
            Command::Point { .. }
            | Command::WaitForGap
            | Command::Pause
            | Command::Resume { .. } => Ok(Value::Null),
            Command::Watch {
                is_enabled,
                frames_per_second,
            } => self.configure_watch(is_enabled, frames_per_second),
            Command::Page => match self.browser.as_mut().filter(|browser| browser.is_alive()) {
                Some(browser) => browser.page(),
                None => Ok(json!({"visibleOrigins": [], "embeddedOrigins": []})),
            },
            Command::InspectField { origin, selector } => self
                .browser
                .as_mut()
                .ok_or(INVALID_INPUT)?
                .inspect_field(&self.desktop, &origin, &selector),
            Command::FillSecret {
                origin,
                selector,
                secret,
                submits,
            } => self.fill_secret(&origin, &selector, secret, submits),
            Command::Shutdown => {
                if let Some(browser) = self.browser.as_mut().filter(|browser| browser.is_alive()) {
                    browser.close();
                }
                unsafe { libc::sync() };
                self.should_exit = true;
                Ok(Value::Null)
            }
            Command::Run { .. } | Command::Open { .. } => unreachable!(),
        }
    }

    fn capture_screen(&mut self, screen: usize) -> Reply {
        loop {
            let screenshot = self.desktop.screenshot(screen)?;
            let Some(browser) = self.browser.as_mut().filter(|browser| browser.is_alive()) else {
                return Ok(screenshot);
            };
            if !browser.hide_late_addresses().map_err(|_| FAILED)? {
                return Ok(screenshot);
            }
        }
    }

    fn run_script(
        &self,
        id: serde_json::Number,
        script: &str,
        is_background: bool,
        timeout_ms: u64,
    ) -> io::Result<()> {
        if !is_background && self.commands.load(Ordering::Acquire) >= MAX_COMMANDS {
            return self
                .channel
                .send_control(response(id, Err("unavailable")), false);
        }
        let Ok(script) = Script::spawn(&self.processes, script) else {
            return self.channel.send_control(response(id, Err(FAILED)), false);
        };
        if is_background {
            script.drain_in_background();
            let report =
                json!({"stdout": "", "stderr": "", "hasTimedOut": false, "isTruncated": false});
            return self.channel.send_control(response(id, Ok(report)), false);
        }
        self.commands.fetch_add(1, Ordering::AcqRel);
        let channel = self.channel.clone();
        let commands = self.commands.clone();
        thread::spawn(move || {
            let report = script.collect_report(timeout_ms);
            commands.fetch_sub(1, Ordering::AcqRel);
            let _ = channel.send_control(response(id, Ok(report)), false);
        });
        Ok(())
    }

    fn configure_watch(&mut self, is_enabled: bool, frames_per_second: f64) -> Reply {
        if is_enabled && frames_per_second <= 0.0 {
            return Err(INVALID_INPUT);
        }
        self.watch = if is_enabled {
            let seconds = 1.0 / frames_per_second.min(MAX_WATCH_FPS);
            let interval = Duration::try_from_secs_f64(seconds).map_err(|_| INVALID_INPUT)?;
            Some(Watch {
                interval,
                next_frame: Instant::now(),
            })
        } else {
            None
        };
        self.desktop.reset_watch();
        Ok(Value::Null)
    }

    fn open_page(&mut self, url: &str) -> Result<Value, OpenFailure> {
        if !url.split_once("://").is_some_and(|(scheme, _)| {
            scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")
        }) {
            return Err(INVALID_INPUT.into());
        }
        let mut browser = match self.browser.take().filter(Browser::is_alive) {
            Some(browser) => browser,
            None => Browser::launch(&self.processes).map_err(|_| FAILED)?,
        };
        let reply = self.open_with_watch(&mut browser, url);
        self.browser = Some(browser);
        reply
    }

    fn open_with_watch(&mut self, browser: &mut Browser, url: &str) -> Result<Value, OpenFailure> {
        let pid = browser.pid();
        let is_focused = AtomicBool::new(self.desktop.is_browser_focused(pid));
        thread::scope(|scope| {
            let navigation =
                scope.spawn(|| browser.open(url, || is_focused.load(Ordering::Acquire)));
            while !navigation.is_finished() {
                self.desktop.read_events().map_err(|_| FAILED)?;
                self.publish_frame().map_err(|_| FAILED)?;
                is_focused.store(self.desktop.is_browser_focused(pid), Ordering::Release);
                thread::sleep(MAIN_INTERVAL);
            }
            navigation.join().map_err(|_| FAILED)?
        })
    }

    fn fill_secret(
        &mut self,
        origin: &str,
        selector: &str,
        secret: String,
        submits: bool,
    ) -> Reply {
        let browser = self.browser.as_mut().ok_or(INVALID_INPUT)?;
        let paused = AgentPause::freeze().map_err(|_| "unavailable")?;
        let outcome = browser.fill_secret(&self.desktop, browser::FieldTarget { origin, selector }, secret, submits);
        if !outcome.can_resume {
            paused.keep_frozen();
            browser.stop();
            self.should_exit = true;
        }
        outcome.reply
    }
}

fn response(id: serde_json::Number, reply: Reply) -> Value {
    match reply {
        Ok(result) => json!({"id": id, "result": result}),
        Err(error) => json!({"id": id, "error": error}),
    }
}
