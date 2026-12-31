use crate::design::art::EmptyState;
use gpui_kit::*;
use super::{Board, Tool};
use crate::design::art::{self, Art};
use crate::design::{i18n::pick, theme::Theme};

const MIN_HINT_HEIGHT: Pixels = px(260.);
const DOT_SPACING: f32 = 24.;
const DOT_SIZE: f32 = 1.4;
const DOT_TINT: f32 = 0.25;
const WASH_CYCLE: std::time::Duration = std::time::Duration::from_secs(4);
const WASH_MAX_FPS: f32 = 20.;
const WASH_BOTTOM_HEIGHT: f32 = 0.68;
const WASH_BOTTOM_TINT: f32 = 0.14;
const WASH_TOP_HEIGHT: f32 = 0.40;
const WASH_TOP_TINT: f32 = 0.08;
const WASH_RESTING_OPACITY: f32 = 0.78;
const WASH_BREATH: f32 = 0.22;

pub(super) fn activity_wash(theme: &Theme, reduce_motion: bool) -> AnyElement {
    let fading = |angle, tint: Hsla, strength| linear_gradient(angle, linear_color_stop(tint.opacity(strength), 0.), linear_color_stop(tint.opacity(0.), 1.));
    let wash = div().absolute().size_full()
        .child(div().absolute().bottom_0().w_full().h(relative(WASH_BOTTOM_HEIGHT)).bg(fading(0., theme.info, WASH_BOTTOM_TINT)))
        .child(div().absolute().top_0().w_full().h(relative(WASH_TOP_HEIGHT)).bg(fading(180., theme.reasoning, WASH_TOP_TINT)));
    if reduce_motion {
        return wash.into_any_element();
    }
    wash.with_animation("whiteboard-activity", Animation::new(WASH_CYCLE).repeat().with_max_fps(WASH_MAX_FPS),
        |layer, phase| layer.opacity(WASH_RESTING_OPACITY - WASH_BREATH * (phase * std::f32::consts::TAU).cos())).into_any_element()
}

impl Board {
    pub(super) fn dot_grid(&self, theme: &Theme) -> impl IntoElement + use<> {
        let spacing = DOT_SPACING * 2f32.powf((self.zoom as f32).log2().rem_euclid(1.));
        let phase = |origin: f64| (-(origin * self.zoom) as f32).rem_euclid(spacing);
        let (start_x, start_y) = (phase(self.origin.0), phase(self.origin.1));
        let ink = theme.muted.opacity(DOT_TINT);
        canvas(|_, _, _| (), move |bounds, _, window, _| {
            let dot_size = size(px(DOT_SIZE), px(DOT_SIZE));
            let mut y = start_y;
            while y < f32::from(bounds.size.height) {
                let mut x = start_x;
                while x < f32::from(bounds.size.width) {
                    window.paint_quad(fill(Bounds::new(bounds.origin + point(px(x), px(y)), dot_size), ink));
                    x += spacing;
                }
                y += spacing;
            }
        }).absolute().size_full()
    }

    pub(super) fn empty_hint(&self, theme: &Theme) -> Option<Div> {
        let is_preview_unavailable =
            self.bounds.size.height < MIN_HINT_HEIGHT || self.read_only || self.ai_activity || self.drag.is_some();
        if is_preview_unavailable || self.typing.is_some() || self.tool != Tool::Select || self.scene.live().next().is_some() {
            return None;
        }
        let hint = pick(
            &self.locale,
            "Escolha uma ferramenta ou peça um desenho no chat",
            "Choose a tool or ask for a drawing in the chat",
        );
        Some(art::empty_state(EmptyState { art: Art::Whiteboard, title: hint, text: None, is_compact: true }, theme).absolute())
    }
}
