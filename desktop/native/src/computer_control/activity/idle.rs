use super::*;

impl Control {
    pub(in super::super) async fn wait_for_gap(&self) -> Result<(), Failure> {
        match self.check_person_is_idle().await {
            Err(failure) if failure.code == ErrorCode::PersonActive => {
                self.wait_until_quiet(Quiet::between_person_inputs(), true).await
            }
            checked => checked,
        }
    }

    pub(in super::super) async fn remember_focus(&self, focus: Option<Focus>) {
        let mut activity = self.activity.lock().await;
        let is_watching = matches!(activity.phase, Phase::Active { .. });
        activity.focus = focus.filter(|_| is_watching);
    }

    pub(in super::super) async fn holds_focus(&self, wanted: Focus) -> bool {
        let mut activity = self.activity.lock().await;
        let is_served = activity.focus.is_some_and(|held| held.serves(wanted));
        is_served && self.check_before_input(&mut activity).await.is_ok()
    }

    pub(in super::super) async fn watch_for_person(&self) -> Result<(), Failure> {
        let mut activity = self.activity.lock().await;
        check_not_paused(activity.phase)?;
        activity.focus = None;
        let idle = self.sample_idle(&mut activity).await?;
        activity.phase = Phase::Active { last_synthetic: idle.latest_input };
        Ok(())
    }

    pub(super) async fn stop_yielding(&self) -> Result<(), Failure> {
        let mut activity = self.activity.lock().await;
        check_phase(activity.phase)?;
        if matches!(activity.phase, Phase::Taken) {
            activity.phase = Phase::Waiting;
        }
        Ok(())
    }

    pub(super) async fn wait_until_quiet(&self, quiet: Quiet, keeps_pause: bool) -> Result<(), Failure> {
        let mut activity = self.activity.lock().await;
        let check_at_the_start = if keeps_pause { check_not_paused } else { check_phase };
        check_at_the_start(activity.phase)?;
        if matches!(activity.phase, Phase::Active { .. }) {
            activity.phase = Phase::Waiting;
        }
        activity.focus = None;
        let revision = activity.pause_revision;
        drop(activity);

        let required_idle = quiet.idle;
        let deadline = quiet.patience.map(|patience| Instant::now() + patience);
        let mut is_counting_down = false;
        loop {
            let mut activity = self.activity.lock().await;
            check_phase(activity.phase)?;
            if activity.pause_revision != revision {
                return Err(ErrorCode::Takeover.into());
            }
            if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                self.yield_to_person(&mut activity).await;
                let cause = if keeps_pause { ErrorCode::PersonActive } else { ErrorCode::Takeover };
                return Err(cause.into());
            }
            let idle = self.sample_idle(&mut activity).await?;
            if idle.idle_for >= required_idle {
                activity.phase = Phase::Active { last_synthetic: idle.latest_input };
                return Ok(());
            }
            drop(activity);
            if quiet.reports_countdown {
                let remaining = required_idle - idle.idle_for;
                self.report_countdown(&mut is_counting_down, idle.idle_for, remaining);
            }
            let next_poll = Instant::now() + QUIET_POLL_INTERVAL;
            Timer::at(deadline.map_or(next_poll, |deadline| next_poll.min(deadline))).await;
        }
    }

    pub(super) fn report_countdown(&self, is_counting_down: &mut bool, idle_for: Duration, remaining: Duration) {
        let has_stopped = idle_for >= COUNTDOWN_START_IDLE;
        if has_stopped == *is_counting_down {
            return;
        }
        *is_counting_down = has_stopped;
        let message = if has_stopped {
            Message::Event { event: Event::Returning, remaining_ms: Some(remaining.as_millis() as u64) }
        } else {
            Event::Busy.into()
        };
        let _ = self.output.send(message);
    }
}
