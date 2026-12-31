use super::*;

impl Inspector {
    pub(super) fn sync_clock_tick(&mut self, is_live: bool, cx: &mut Context<Self>) {
        if !is_live {
            self.clock_tick = None;
        } else if self.clock_tick.is_none() {
            self.clock_tick = Some(cx.spawn(async move |this, cx| {
                loop {
                    cx.background_executor().timer(Duration::from_secs(1)).await;
                    let alive = this.update(cx, |this, cx| {
                        if is_inspector_visible(&this.model, cx) {
                            cx.notify();
                        }
                    });
                    if alive.is_err() {
                        break;
                    }
                }
            }));
        }
    }
}
