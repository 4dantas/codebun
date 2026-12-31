mod capture;
use capture::share_screens;

use super::activity::Control;
use super::capture::{capture_frame, encode_screenshot};
use super::desktop_session::{DesktopSession, Stream};
use super::frame::{Comparison, Frame, Region};
use super::geometry::Point;
use super::input::Input;
use super::overlays::CaptureOverlays;
use super::panel_window::PanelWindow;
use crate::design::agent_cursor::{AgentCursor, Eyes, Marker};
use super::protocol::{
    Command, ErrorCode, Failure, Message, Request, ResponseId, read_request, write_message,
};
use async_io::Timer;
use futures::channel::{mpsc, oneshot};
use futures::future::{Either, join, select};
use futures::{FutureExt, StreamExt, pin_mut, select_biased};
use serde_json::{Value, json};
use signal_hook::{
    consts::{SIGINT, SIGTERM},
    iterator::Signals,
};
use std::io::{self, BufRead};
use std::sync::{Arc, Mutex, mpsc as output_channel};
use std::time::Duration;

const INTERRUPTION_INTERVAL: Duration = Duration::from_millis(25);
const OVERLAY_SETTLE: Duration = Duration::from_millis(60);
const CURSOR_WATCH_INTERVAL: Duration = Duration::from_millis(100);
const PANEL_SCAN_SPACING: usize = 8;
const PANEL_EDGE_INSET: f64 = 12.0;

type Output = output_channel::Sender<Message>;
type PendingCommand = (ResponseId, Result<Command, serde_json::Error>);
type Reply = Result<Value, Failure>;

#[derive(Default)]
struct SessionSlot(Mutex<Option<Arc<Control>>>);

#[derive(Default)]
struct SharedScreens {
    streams: Vec<Stream>,
    current: usize,
    avatar_seed: Option<String>,
    last_frame: Option<Frame>,
    is_keyboard_ready: bool,
    is_pointing: bool,
}

pub fn serve_requests() {
    let Ok(mut signals) = Signals::new([SIGTERM, SIGINT]) else {
        return;
    };
    let (terminate, termination) = oneshot::channel();
    std::thread::spawn(move || {
        signals.forever().next();
        let _ = terminate.send(());
    });
    let (output, messages) = output_channel::channel();
    let (stdin, incoming) = mpsc::unbounded();
    std::thread::spawn(move || read_stdin(stdin));
    std::thread::spawn(move || write_stdout(messages));
    async_io::block_on(serve_session(output, termination, incoming));
}

fn read_stdin(sender: mpsc::UnboundedSender<Request>) {
    for line in io::stdin().lock().lines().map_while(Result::ok) {
        if let Some(request) = read_request(&line) {
            if sender.unbounded_send(request).is_err() {
                return;
            }
        }
    }
}

fn write_stdout(messages: output_channel::Receiver<Message>) {
    let mut stdout = io::stdout().lock();
    for message in messages {
        if write_message(&mut stdout, &message).is_err() {
            break;
        }
    }
}

async fn serve_session(
    output: Output,
    termination: oneshot::Receiver<()>,
    incoming: mpsc::UnboundedReceiver<Request>,
) {
    let session = SessionSlot::default();
    {
        let (queue, pending) = mpsc::unbounded();
        let routing = route_requests(&session, &output, incoming, queue).fuse();
        let worker = serve_commands(&session, &output, pending).fuse();
        let termination = termination.fuse();
        pin_mut!(routing, worker, termination);
        select_biased! { _ = termination => {}, _ = routing => {}, _ = worker => {} }
    }
    if let Some(control) = session.current() {
        control.shutdown().await;
    }
}

async fn route_requests(
    session: &SessionSlot,
    output: &Output,
    mut incoming: mpsc::UnboundedReceiver<Request>,
    queue: mpsc::UnboundedSender<PendingCommand>,
) {
    while let Some(request) = incoming.next().await {
        if matches!(request.command, Ok(Command::Pause)) {
            let reply = match session.require_control() {
                Ok(control) => control.pause().await.map(|()| Value::Null),
                Err(error) => Err(error),
            };
            let _ = output.send(request.response_id.reply(reply));
        } else if queue
            .unbounded_send((request.response_id, request.command))
            .is_err()
        {
            return;
        }
    }
}

async fn serve_commands(
    session: &SessionSlot,
    output: &Output,
    mut pending: mpsc::UnboundedReceiver<PendingCommand>,
) {
    let mut screens = SharedScreens::default();
    loop {
        let received = {
            let next = screens.wait_with_cursor(pending.next()).fuse();
            let watch = screens.hide_cursor_when_taken(session).fuse();
            pin_mut!(next, watch);
            select_biased! { received = next => received, _ = watch => None }
        };
        let Some((response_id, command)) = received else {
            return;
        };
        let reply = screens.execute(session, output, command).await;
        let _ = output.send(response_id.reply(reply));
    }
}

impl SessionSlot {
    fn current(&self) -> Option<Arc<Control>> {
        self.0.lock().unwrap().clone()
    }

    fn require_control(&self) -> Result<Arc<Control>, Failure> {
        self.current()
            .ok_or_else(|| Failure::with_detail(ErrorCode::Failed, "No active desktop session"))
    }

    async fn open(&self, output: &Output, shares_desktop: bool) -> Result<Vec<Stream>, Failure> {
        let control = Arc::new(Control::new(
            DesktopSession::connect().await?,
            shares_desktop,
            output.clone(),
        ));
        *self.0.lock().unwrap() = Some(Arc::clone(&control));
        let shared = share_screens(&control).await;
        if shared.is_err() {
            self.discard(&control).await;
        }
        shared
    }

    async fn discard(&self, control: &Control) {
        control.shutdown().await;
        if !control.has_closed().await {
            *self.0.lock().unwrap() = None;
        }
    }
}

impl SharedScreens {
    async fn point(&mut self, control: &Control, x: f64, y: f64) -> Reply {
        let stream = self.require_stream(self.current)?;
        let point = stream.geometry.validate_point(x, y)?;
        stream.glide_cursor(point).await;
        control.check_active().await?;
        if let Some(cursor) = &stream.cursor {
            cursor.react(Eyes::Curious);
        }
        self.is_pointing = true;
        if control.shares_desktop {
            control.watch_for_person().await?;
        }
        Ok(Value::Null)
    }

    async fn wake_devices(&self, control: &Control) {
        let _ = control.wake_pointer().await;
        let primary = self.streams.iter().find(|stream| stream.is_primary);
        let spot = primary.and_then(|stream| Some((stream, find_panel_edge(stream)?)));
        if let Some((stream, edge)) = spot {
            let _ = Input::tap_once(control, stream, edge).await;
        }
    }

    fn prepare_cursor(&mut self) {
        let stream = &mut self.streams[self.current];
        if let (None, Some(monitor), Some(seed)) = (&stream.cursor, stream.monitor, &self.avatar_seed) {
            stream.cursor = AgentCursor::create(monitor, Marker::Active(seed.clone())).ok();
        }
    }

    async fn send_input(&mut self, control: &Control, command: Command) -> Reply {
        control.check_active().await?;
        let stream = self.require_stream(self.current)?;
        let layout = control.desktop.read_keyboard_layout().await?;
        let input = Input::validate(command, stream.geometry, &layout)?;
        let overlays = input.comparison
            .map(|comparison| CaptureOverlays::covering(stream, comparison))
            .unwrap_or_default();
        let target = input.pointer_targets().first().copied();
        let should_glide_first = overlays.includes_cursor();
        if should_glide_first && let Some(point) = target {
            stream.glide_cursor(point).await;
        }
        if let Some(comparison) = input.comparison {
            self.verify_screen(control, stream, comparison, &overlays).await?;
        }
        let should_prepare_keyboard = input.uses_keyboard() && !self.is_keyboard_ready;
        let send = async {
            if !should_glide_first && let Some(point) = target {
                stream.glide_cursor(point).await;
            }
            control.check_active().await?;
            if control.shares_desktop {
                control.check_person_is_idle().await?;
            }
            if should_prepare_keyboard {
                Input::prepare_keyboard(control).await?;
            }
            send_past_panel(input, control, stream).await
        };
        let ((), sent) = join(overlays.reveal(), send).await;
        self.is_pointing = false;
        sent?;
        self.is_keyboard_ready |= should_prepare_keyboard;
        Ok(Value::Null)
    }

    async fn verify_screen(
        &self,
        control: &Control,
        stream: &Stream,
        comparison: Comparison,
        overlays: &CaptureOverlays<'_>,
    ) -> Result<(), Failure> {
        let previous = self.last_frame.as_ref().ok_or_else(|| {
            Failure::with_detail(
                ErrorCode::ScreenChanged,
                "Capture a screenshot before requiring an unchanged screen",
            )
        })?;
        let current = self.capture_without_overlays(control, stream, overlays).await?;
        control.check_active().await?;
        if previous.has_changed(&current, comparison) {
            return Err(ErrorCode::ScreenChanged.into());
        }
        Ok(())
    }
}

async fn send_past_panel(input: Input, control: &Control, stream: &Stream) -> Result<(), Failure> {
    let panel = find_panel_over(&input, stream);
    if let Some(panel) = &panel {
        panel.let_pointer_through();
        Timer::after(OVERLAY_SETTLE).await;
    }
    let focused = input.take_focus(control, stream).await;
    if let (Some(panel), true) = (&panel, input.uses_keyboard()) {
        panel.receive_pointer();
    }
    let sent = match focused {
        Ok(()) => input.send(control, stream).await,
        failed => failed,
    };
    if let Some(panel) = &panel {
        panel.receive_pointer();
    }
    sent
}

fn find_panel_over(input: &Input, stream: &Stream) -> Option<PanelWindow> {
    let targets: Vec<_> = input
        .pointer_targets()
        .into_iter()
        .filter_map(|point| stream.locate_on_desktop(point))
        .collect();
    if targets.is_empty() || !stream.is_primary {
        return None;
    }
    PanelWindow::find().filter(|panel| targets.iter().any(|target| panel.holds(*target)))
}

fn find_panel_edge(stream: &Stream) -> Option<Point> {
    let panel = PanelWindow::find()?;
    let is_on_panel = |point: &Point| {
        stream
            .locate_on_desktop(*point)
            .is_some_and(|spot| panel.holds(spot))
    };
    let edge = Region::floating_panel(stream.geometry)
        .points(PANEL_SCAN_SPACING)
        .find(is_on_panel)?;
    let inside = Point {
        x: edge.x + PANEL_EDGE_INSET,
        y: edge.y + PANEL_EDGE_INSET,
    };
    is_on_panel(&inside).then_some(inside)
}

fn describe_screen(stream: &Stream) -> Value {
    let (x, y) = stream.origin;
    let size = stream.geometry.image;
    json!({
        "name": stream.name,
        "isPrimary": stream.is_primary,
        "x": x,
        "y": y,
        "width": size.width,
        "height": size.height,
        "monitor": stream.monitor,
    })
}

async fn capture_while_active(control: &Control, stream: &Stream) -> Result<Frame, Failure> {
    let capture = capture_frame(stream);
    let interrupt = wait_for_interruption(control);
    pin_mut!(capture, interrupt);
    match select(interrupt, capture).await {
        Either::Left((failure, _)) => Err(failure),
        Either::Right((frame, _)) => frame,
    }
}

async fn wait_for_interruption(control: &Control) -> Failure {
    loop {
        Timer::after(INTERRUPTION_INTERVAL).await;
        if let Err(failure) = control.check_active().await {
            return failure;
        }
    }
}
