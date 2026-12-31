mod idle;

use super::desktop_session::{DesktopSession, IdleSample, InputEvent, Press, unavailable};
use super::protocol::{ErrorCode, Event, Failure, Message};
use async_io::Timer;
use futures::channel::oneshot;
use futures::future::try_join;
use futures::lock::Mutex;
use futures::{FutureExt, StreamExt, pin_mut, select_biased};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

const MONITOR_INTERVAL: Duration = Duration::from_millis(100);
const QUIET_POLL_INTERVAL: Duration = Duration::from_millis(35);
const REGISTRATION_POLL_INTERVAL: Duration = Duration::from_millis(3);
const MAX_REGISTRATION_WAIT: Duration = Duration::from_millis(250);
const SAME_INPUT_SPREAD: Duration = Duration::from_millis(20);
const REQUIRED_IDLE_TIME: Duration = Duration::from_millis(700);
const MAX_WAIT_FOR_QUIET: Duration = Duration::from_secs(10);
const COUNTDOWN_START_IDLE: Duration = Duration::from_millis(400);
const SHARED_INPUT_GAP: Duration = Duration::from_millis(400);
const MAX_WAIT_FOR_GAP: Duration = Duration::from_secs(60);
const FOCUS_RADIUS: i32 = 24;

#[derive(Clone, Copy)]
pub(super) struct Focus {
    pub(super) desktop_spot: (i32, i32),
    pub(super) is_by_mouse: bool,
}

impl Focus {
    fn serves(self, wanted: Focus) -> bool {
        let (held, asked) = (self.desktop_spot, wanted.desktop_spot);
        let is_same_field =
            (held.0 - asked.0).abs() <= FOCUS_RADIUS && (held.1 - asked.1).abs() <= FOCUS_RADIUS;
        is_same_field && (self.is_by_mouse || !wanted.is_by_mouse)
    }
}

struct Quiet {
    idle: Duration,
    patience: Option<Duration>,
    reports_countdown: bool,
}

impl Quiet {
    fn before_resuming() -> Self {
        Self {
            idle: REQUIRED_IDLE_TIME,
            patience: Some(MAX_WAIT_FOR_QUIET),
            reports_countdown: false,
        }
    }

    fn after_the_person(idle: Duration) -> Self {
        Self {
            idle,
            patience: None,
            reports_countdown: true,
        }
    }

    fn between_person_inputs() -> Self {
        Self {
            idle: SHARED_INPUT_GAP,
            patience: Some(MAX_WAIT_FOR_GAP),
            reports_countdown: false,
        }
    }
}

#[derive(Clone, Copy)]
enum Phase {
    Waiting,
    Active { last_synthetic: Instant },
    Taken,
    Unavailable,
    Closed,
    Stopping,
}

struct Activity {
    phase: Phase,
    pause_revision: u64,
    pressed: Vec<Press>,
    is_scrolling: bool,
    is_touching: bool,
    focus: Option<Focus>,
}

pub(super) struct Control {
    pub(super) desktop: DesktopSession,
    pub(super) shares_desktop: bool,
    activity: Mutex<Activity>,
    output: mpsc::Sender<Message>,
}

impl Control {
    pub(super) fn new(
        desktop: DesktopSession,
        shares_desktop: bool,
        output: mpsc::Sender<Message>,
    ) -> Self {
        let activity = Activity {
            phase: Phase::Waiting,
            pause_revision: 0,
            pressed: Vec::new(),
            is_scrolling: false,
            is_touching: false,
            focus: None,
        };
        Self {
            desktop,
            shares_desktop,
            activity: Mutex::new(activity),
            output,
        }
    }

    pub(super) async fn start_monitor(self: &Arc<Self>) -> Result<(), Failure> {
        let (ready, monitor) = oneshot::channel();
        let control = Arc::clone(self);
        std::thread::Builder::new()
            .name("computer-control-idle".into())
            .spawn(move || async_io::block_on(control.monitor_session(ready)))
            .map_err(unavailable)?;
        monitor.await.map_err(unavailable)?
    }

    async fn monitor_session(&self, ready: oneshot::Sender<Result<(), Failure>>) {
        let signals = try_join(
            self.desktop.receive_closed(),
            self.desktop.receive_monitor_changes(),
        );
        let (mut closed, mut monitor_changes) = match signals.await {
            Ok(signals) => signals,
            Err(error) => {
                let _ = ready.send(Err(unavailable(error)));
                return;
            }
        };
        if ready.send(Ok(())).is_err() {
            return;
        }
        let did_close = {
            let poll = self.poll_idle().fuse();
            pin_mut!(poll);
            select_biased! {
                signal = closed.next().fuse() => signal.is_some(),
                _ = monitor_changes.next().fuse() => false,
                _ = poll => return,
            }
        };
        if did_close {
            self.mark_closed().await;
        } else {
            let mut activity = self.activity.lock().await;
            self.disable_input(&mut activity).await;
        }
    }

    async fn poll_idle(&self) {
        loop {
            Timer::after(MONITOR_INTERVAL).await;
            let mut activity = self.activity.lock().await;
            if matches!(
                activity.phase,
                Phase::Closed | Phase::Stopping | Phase::Unavailable
            ) {
                return;
            }
            if matches!(activity.phase, Phase::Active { .. }) {
                let _ = self.check_before_input(&mut activity).await;
            }
        }
    }

    pub(super) async fn has_closed(&self) -> bool {
        matches!(self.activity.lock().await.phase, Phase::Closed)
    }

    pub(super) async fn check_available(&self) -> Result<(), Failure> {
        check_phase(self.activity.lock().await.phase)
    }

    pub(super) async fn check_active(&self) -> Result<(), Failure> {
        let mut activity = self.activity.lock().await;
        if self.shares_desktop {
            return check_not_paused(activity.phase);
        }
        self.check_before_input(&mut activity).await.map(|_| ())
    }

    pub(super) async fn pause(&self) -> Result<(), Failure> {
        let mut activity = self.activity.lock().await;
        check_phase(activity.phase)?;
        activity.pause_revision = activity.pause_revision.wrapping_add(1);
        self.mark_taken(&mut activity).await;
        check_phase(activity.phase)
    }

    pub(super) async fn has_yielded(&self) -> bool {
        let phase = self.activity.lock().await.phase;
        if self.shares_desktop {
            return matches!(phase, Phase::Taken);
        }
        !matches!(phase, Phase::Active { .. })
    }

    pub(super) async fn resume(&self, after_idle: Option<Duration>) -> Result<(), Failure> {
        match after_idle {
            Some(idle) => {
                let quiet = Quiet::after_the_person(idle);
                self.wait_until_quiet(quiet, self.shares_desktop).await
            }
            None if self.shares_desktop => self.stop_yielding().await,
            None => self.wait_until_quiet(Quiet::before_resuming(), false).await,
        }
    }

    pub(super) async fn check_person_is_idle(&self) -> Result<(), Failure> {
        let mut activity = self.activity.lock().await;
        check_not_paused(activity.phase)?;
        if self.check_before_input(&mut activity).await.is_ok() {
            return Ok(());
        }
        check_phase(activity.phase)?;
        Err(ErrorCode::PersonActive.into())
    }

    pub(super) async fn send(&self, event: InputEvent<'_>) -> Result<(), Failure> {
        let mut activity = self.activity.lock().await;
        let previous = self.check_before_input(&mut activity).await?;
        activity.track_pending_input(event);
        if let Err(failure) = self.desktop.send_input(event).await {
            self.release_inputs(&mut activity, true).await;
            return Err(failure);
        }
        activity.confirm_input(event);
        let last_synthetic = self
            .wait_for_registration(&mut activity, previous.latest_input)
            .await?;
        activity.phase = Phase::Active { last_synthetic };
        Ok(())
    }

    pub(super) async fn send_touch(&self, event: InputEvent<'_>) -> Result<(), Failure> {
        let mut activity = self.activity.lock().await;
        if matches!(activity.phase, Phase::Active { .. }) {
            let _ = self.check_before_input(&mut activity).await;
        }
        check_not_paused(activity.phase)?;
        let previous = self.sample_idle(&mut activity).await?;
        activity.track_pending_input(event);
        if let Err(failure) = self.desktop.send_input(event).await {
            self.release_inputs(&mut activity, true).await;
            return Err(failure);
        }
        activity.confirm_input(event);
        if matches!(activity.phase, Phase::Active { .. }) {
            let last_synthetic = self
                .wait_for_registration(&mut activity, previous.latest_input)
                .await?;
            activity.phase = Phase::Active { last_synthetic };
        }
        Ok(())
    }

    pub(super) async fn wake_pointer(&self) -> Result<(), Failure> {
        self.send_touch(InputEvent::PointerWake).await
    }

    async fn wait_for_registration(
        &self,
        activity: &mut Activity,
        previous_input: Instant,
    ) -> Result<Instant, Failure> {
        let deadline = Instant::now() + MAX_REGISTRATION_WAIT;
        loop {
            let idle = self.sample_idle(activity).await?;
            if idle.earliest_input > previous_input {
                return Ok(idle.latest_input);
            }
            if Instant::now() >= deadline {
                return Ok(Instant::now());
            }
            Timer::after(REGISTRATION_POLL_INTERVAL).await;
        }
    }

    pub(super) async fn shutdown(&self) {
        let mut activity = self.activity.lock().await;
        if !matches!(
            activity.phase,
            Phase::Closed | Phase::Stopping | Phase::Unavailable
        ) {
            activity.phase = Phase::Stopping;
            self.release_inputs(&mut activity, true).await;
            self.desktop.close().await;
        }
    }

    async fn check_before_input(&self, activity: &mut Activity) -> Result<IdleSample, Failure> {
        check_phase(activity.phase)?;
        let Phase::Active { last_synthetic } = activity.phase else {
            return Err(ErrorCode::Takeover.into());
        };
        let idle = self.sample_idle(activity).await?;
        if has_physical_input(idle.earliest_input, last_synthetic) {
            self.yield_to_person(activity).await;
            return Err(ErrorCode::Takeover.into());
        }
        Ok(idle)
    }

    async fn sample_idle(&self, activity: &mut Activity) -> Result<IdleSample, Failure> {
        match self.desktop.read_idle().await {
            Ok(idle) => Ok(idle),
            Err(failure) => {
                self.disable_input(activity).await;
                Err(failure)
            }
        }
    }

    async fn mark_taken(&self, activity: &mut Activity) {
        if matches!(activity.phase, Phase::Taken) {
            return;
        }
        activity.phase = Phase::Taken;
        activity.focus = None;
        self.release_inputs(activity, true).await;
        let _ = self.output.send(Event::Takeover.into());
    }

    async fn yield_to_person(&self, activity: &mut Activity) {
        if !self.shares_desktop {
            return self.mark_taken(activity).await;
        }
        activity.phase = Phase::Waiting;
        activity.focus = None;
        self.release_inputs(activity, false).await;
        let _ = self.output.send(Event::Takeover.into());
    }

    async fn mark_closed(&self) {
        let mut activity = self.activity.lock().await;
        if matches!(
            activity.phase,
            Phase::Closed | Phase::Stopping | Phase::Unavailable
        ) {
            return;
        }
        activity.phase = Phase::Closed;
        activity.pressed.clear();
        activity.is_scrolling = false;
        activity.is_touching = false;
        let _ = self.output.send(Event::Closed.into());
    }

    async fn disable_input(&self, activity: &mut Activity) {
        if check_phase(activity.phase).is_ok() {
            activity.phase = Phase::Unavailable;
            self.release_inputs(activity, true).await;
            self.desktop.close().await;
        }
    }

    async fn release_inputs(&self, activity: &mut Activity, lifts_touch: bool) {
        let mut should_close = false;
        if lifts_touch && activity.is_touching {
            should_close |= self.desktop.send_input(InputEvent::TouchUp).await.is_err();
            activity.is_touching = false;
        }
        while let Some(press) = activity.pressed.last().copied() {
            should_close |= self
                .desktop
                .send_input(InputEvent::Release(press))
                .await
                .is_err();
            activity.pressed.pop();
        }
        if activity.is_scrolling {
            let ended = InputEvent::Scroll {
                horizontal: 0.0,
                vertical: 0.0,
                finished: true,
            };
            should_close |= self.desktop.send_input(ended).await.is_err();
            activity.is_scrolling = false;
        }
        if should_close {
            self.desktop.close().await;
            if !matches!(activity.phase, Phase::Stopping | Phase::Unavailable) {
                activity.phase = Phase::Closed;
                let _ = self.output.send(Event::Closed.into());
            }
        }
    }
}

impl Activity {
    fn track_pending_input(&mut self, event: InputEvent<'_>) {
        match event {
            InputEvent::Press(press) => self.pressed.push(press),
            InputEvent::Scroll {
                finished: false, ..
            } => self.is_scrolling = true,
            InputEvent::TouchDown { .. } => self.is_touching = true,
            _ => {}
        }
    }

    fn confirm_input(&mut self, event: InputEvent<'_>) {
        match event {
            InputEvent::Release(press) => self.pressed.retain(|held| *held != press),
            InputEvent::Scroll { finished: true, .. } => self.is_scrolling = false,
            InputEvent::TouchUp => self.is_touching = false,
            _ => {}
        }
    }
}

fn check_phase(phase: Phase) -> Result<(), Failure> {
    match phase {
        Phase::Closed | Phase::Stopping => Err(ErrorCode::Closed.into()),
        Phase::Unavailable => Err(unavailable(
            "GNOME closed the desktop session or the monitors changed",
        )),
        _ => Ok(()),
    }
}

fn check_not_paused(phase: Phase) -> Result<(), Failure> {
    check_phase(phase)?;
    if matches!(phase, Phase::Taken) {
        return Err(ErrorCode::Takeover.into());
    }
    Ok(())
}

fn has_physical_input(earliest_input: Instant, last_synthetic: Instant) -> bool {
    earliest_input > last_synthetic + SAME_INPUT_SPREAD
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_remembered_focus_serves_the_same_field_and_a_touch_never_stands_for_a_real_click() {
        let focus = |desktop_spot, is_by_mouse| Focus {
            desktop_spot,
            is_by_mouse,
        };
        let touched = focus((100, 200), false);
        assert!(touched.serves(focus((110, 190), false)));
        assert!(!touched.serves(focus((100, 200 + FOCUS_RADIUS + 1), false)));
        assert!(!touched.serves(focus((100 + 1920, 200), false)));
        assert!(!touched.serves(focus((100, 200), true)));
        assert!(focus((100, 200), true).serves(touched));
    }

    #[test]
    fn only_input_after_the_registered_one_is_physical() {
        let last_synthetic = Instant::now();
        assert!(!has_physical_input(last_synthetic, last_synthetic));
        assert!(!has_physical_input(
            last_synthetic + SAME_INPUT_SPREAD,
            last_synthetic
        ));
        assert!(has_physical_input(
            last_synthetic + SAME_INPUT_SPREAD + Duration::from_millis(1),
            last_synthetic
        ));
    }
}
