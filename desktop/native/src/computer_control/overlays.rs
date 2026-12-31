use super::desktop_session::Stream;
use super::frame::{Comparison, Region};
use super::panel_window::PanelWindow;
use crate::design::agent_cursor::{AgentCursor, animate_over, ease};
use std::time::Duration;

const FADE_DURATION: Duration = Duration::from_millis(96);

#[derive(Default)]
pub(super) struct CaptureOverlays<'screen> {
    cursor: Option<&'screen AgentCursor>,
    panel: Option<PanelWindow>,
}

impl<'screen> CaptureOverlays<'screen> {
    pub(super) fn covering(stream: &'screen Stream, comparison: Comparison) -> Self {
        let screen = stream.geometry;
        let is_covered = |region| comparison.covers(region, screen.image);
        let cursor = stream.cursor.as_ref().filter(|cursor| {
            cursor
                .position()
                .is_some_and(|position| is_covered(Region::marker(screen, position)))
        });
        let panel = (stream.is_primary && is_covered(Region::floating_panel(screen)))
            .then(PanelWindow::find)
            .flatten();
        Self { cursor, panel }
    }

    pub(super) fn includes_cursor(&self) -> bool {
        self.cursor.is_some()
    }

    pub(super) async fn conceal(&self, settle: Duration) {
        if self.cursor.is_none() && self.panel.is_none() {
            return;
        }
        animate_over(FADE_DURATION, |progress| {
            self.set_opacity(1. - ease(progress))
        })
        .await;
        if let Some(cursor) = self.cursor {
            cursor.suspend();
        }
        async_io::Timer::after(settle).await;
    }

    pub(super) async fn reveal(mut self) {
        if self.cursor.is_none() && self.panel.is_none() {
            return;
        }
        if let Some(cursor) = self.cursor {
            cursor.resume();
        }
        animate_over(FADE_DURATION, |progress| self.set_opacity(ease(progress))).await;
        self.cursor = None;
        self.panel = None;
    }

    fn set_opacity(&self, opacity: f64) {
        if let Some(panel) = &self.panel {
            panel.set_opacity(opacity);
        }
        if let Some(cursor) = self.cursor {
            cursor.set_opacity(opacity);
            cursor.settle();
        }
    }
}

impl Drop for CaptureOverlays<'_> {
    fn drop(&mut self) {
        if let Some(cursor) = self.cursor {
            cursor.resume();
        }
        self.set_opacity(1.);
    }
}
