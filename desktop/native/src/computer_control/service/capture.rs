use super::*;

pub(super) async fn share_screens(control: &Arc<Control>) -> Result<Vec<Stream>, Failure> {
    control.start_monitor().await?;
    control.desktop.share_screens().await
}

impl SharedScreens {
    pub(super) async fn execute(
        &mut self,
        session: &SessionSlot,
        output: &Output,
        command: Result<Command, serde_json::Error>,
    ) -> Reply {
        if let Some(control) = session.current() {
            control.check_available().await?;
        }
        let command = command.map_err(|error| Failure::with_detail(ErrorCode::InvalidInput, error))?;
        if let Command::Start { agent, avatar_seed, shares_desktop } = command {
            return self.start(session, output, avatar_seed.or(agent), shares_desktop).await;
        }
        let control = session.require_control()?;
        match command {
            Command::Screenshot { screen } => self.screenshot(&control, screen).await,
            Command::Point { x, y } => self.point(&control, x, y).await,
            Command::WaitForGap => self.wait_with_cursor(control.wait_for_gap()).await.map(|()| Value::Null),
            Command::Resume { after_idle_ms } => {
                match after_idle_ms {
                    Some(_) if !self.is_pointing && !control.shares_desktop => self.hide_cursor(),
                    Some(_) => {}
                    None => self.is_pointing = false,
                }
                let after_idle = after_idle_ms.map(Duration::from_millis);
                self.wait_with_cursor(control.resume(after_idle)).await.map(|()| Value::Null)
            }
            command => self.send_input(&control, command).await,
        }
    }

    pub(super) async fn start(
        &mut self,
        session: &SessionSlot,
        output: &Output,
        avatar_seed: Option<String>,
        shares_desktop: bool,
    ) -> Reply {
        if session.current().is_some() {
            return Err(Failure::with_detail(ErrorCode::Failed, "A desktop session already exists"));
        }
        self.streams = session.open(output, shares_desktop).await?;
        self.avatar_seed = avatar_seed;
        if let Some(panel) = PanelWindow::find() {
            panel.restore();
        }
        if shares_desktop {
            let control = session.require_control()?;
            self.wake_devices(&control).await;
        }
        let screens: Vec<_> = self.streams.iter().map(describe_screen).collect();
        Ok(json!({ "screens": screens }))
    }

    pub(super) fn require_stream(&self, screen: usize) -> Result<&Stream, Failure> {
        self.streams.get(screen).ok_or_else(|| Failure::with_detail(ErrorCode::InvalidInput, "There is no such screen"))
    }

    pub(super) async fn hide_cursor_when_taken(&self, session: &SessionSlot) {
        loop {
            Timer::after(CURSOR_WATCH_INTERVAL).await;
            let Some(control) = session.current() else {
                continue;
            };
            if !self.is_pointing && control.has_yielded().await {
                self.hide_cursor();
            }
        }
    }

    pub(super) fn current_cursor(&self) -> Option<&AgentCursor> {
        self.streams.get(self.current)?.cursor.as_ref()
    }

    pub(super) async fn wait_with_cursor<T>(&self, waiting: impl Future<Output = T>) -> T {
        let Some(cursor) = self.current_cursor() else { return waiting.await };
        let animation = cursor.animate();
        pin_mut!(waiting, animation);
        match select(waiting, animation).await {
            Either::Left((completed, _)) => completed,
            Either::Right(((), waiting)) => waiting.await,
        }
    }

    pub(super) fn hide_cursor(&self) {
        if let Some(cursor) = self.current_cursor() {
            cursor.hide();
        }
    }

    pub(super) async fn screenshot(&mut self, control: &Control, screen: usize) -> Reply {
        control.check_active().await?;
        if screen != self.current {
            self.hide_cursor();
        }
        let stream = self.require_stream(screen)?;
        let overlays = CaptureOverlays::covering(stream, Comparison::Screen);
        let captured = self.capture_without_overlays(control, stream, &overlays).await;
        overlays.reveal().await;
        let frame = captured?;
        let screenshot = encode_screenshot(&frame)?;
        control.check_active().await?;
        self.current = screen;
        self.last_frame = Some(frame);
        self.prepare_cursor();
        Ok(screenshot)
    }

    pub(super) async fn capture_without_overlays(
        &self,
        control: &Control,
        stream: &Stream,
        overlays: &CaptureOverlays<'_>,
    ) -> Result<Frame, Failure> {
        overlays.conceal(OVERLAY_SETTLE).await;
        let frame = capture_while_active(control, stream).await;
        if frame.is_err() && !self.is_pointing {
            self.hide_cursor();
        }
        frame
    }
}
