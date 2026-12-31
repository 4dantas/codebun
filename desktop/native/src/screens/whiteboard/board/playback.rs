use std::time::{Duration, Instant};

use gpui_kit::*;
use serde_json::Value;

use super::Board;
use crate::design::{i18n::pick, kit, theme::Theme};
use crate::screens::whiteboard::geometry::{ScenePoint, world_points};
use crate::screens::whiteboard::scene::bounds;

const SEQUENCE_BUDGET_MS: u64 = 6400;
const MIN_ELEMENT_MS: u64 = 160;
const MAX_ELEMENT_MS: u64 = 820;
const ELLIPSE_SEGMENTS: usize = 36;
const TRAVEL_SHARE: f64 = 0.3;
const TRACE_FADE_SHARE: f64 = 0.7;
const CURSOR_FADE_IN_SHARE: f64 = 0.25;
const TRACE_WIDTH: Pixels = px(2.2);
const TRACE_OPACITY: f32 = 0.85;
const INK_DOT_SIZE: Pixels = px(10.);
const INK_DOT_OPACITY: f32 = 0.28;
const CURSOR_TIP_INSET: f32 = 2.;
const CURSOR_LABEL_DROP: Pixels = px(15.);

pub(super) struct DrawingPlayback {
    pub element_index: usize,
    first_element_index: usize,
    elements_per_step: usize,
    started: Instant,
    interval: Duration,
    _clock: Task<()>,
}

#[derive(Debug, PartialEq)]
struct CursorStep {
    tip: ScenePoint,
    stroke: Vec<ScenePoint>,
    previous_stroke_opacity: f64,
    cursor_opacity: f64,
}

fn ease_in_out(progress: f64) -> f64 {
    let progress = progress.clamp(0., 1.);
    progress * progress * (3. - 2. * progress)
}

fn cursor_step(previous_tip: Option<ScenePoint>, outline: &[ScenePoint], progress: f64) -> Option<CursorStep> {
    let &start = outline.first()?;
    let travel_share = if previous_tip.is_some() { TRAVEL_SHARE } else { 0. };
    let travelled = if travel_share > 0. { ease_in_out(progress / travel_share) } else { 1. };
    let stroke = stroke_prefix(outline, ease_in_out((progress - travel_share) / (1. - travel_share)));
    let tip = match previous_tip {
        Some(previous) if travelled < 1. => (previous.0 + (start.0 - previous.0) * travelled, previous.1 + (start.1 - previous.1) * travelled),
        _ => *stroke.last()?,
    };
    let cursor_opacity = if previous_tip.is_some() { 1. } else { ease_in_out(progress / CURSOR_FADE_IN_SHARE) };
    let previous_stroke_opacity = 1. - ease_in_out(progress / TRACE_FADE_SHARE);
    Some(CursorStep { tip, stroke, previous_stroke_opacity, cursor_opacity })
}

fn outline(element: &Value) -> Vec<ScenePoint> {
    let area = bounds(element);
    let (left, top) = (area.x, area.y);
    let (right, bottom) = (left + area.width, top + area.height);
    let (middle_x, middle_y) = ((left + right) / 2., (top + bottom) / 2.);
    match element["type"].as_str() {
        Some("arrow" | "line") => world_points(element),
        Some("text") => vec![(left, middle_y), (right, middle_y)],
        Some("diamond") => vec![(middle_x, top), (right, middle_y), (middle_x, bottom), (left, middle_y), (middle_x, top)],
        Some("ellipse") => (0..=ELLIPSE_SEGMENTS).map(|step| {
            let angle = std::f64::consts::TAU * step as f64 / ELLIPSE_SEGMENTS as f64;
            (middle_x + angle.sin() * area.width / 2., middle_y - angle.cos() * area.height / 2.)
        }).collect(),
        _ => vec![(left, top), (right, top), (right, bottom), (left, bottom), (left, top)],
    }
}

fn stroke_prefix(points: &[ScenePoint], progress: f64) -> Vec<ScenePoint> {
    let Some(&start) = points.first() else { return Vec::new() };
    let distance = |pair: &[ScenePoint]| (pair[1].0 - pair[0].0).hypot(pair[1].1 - pair[0].1);
    let mut remaining = points.windows(2).map(distance).sum::<f64>() * progress.clamp(0., 1.);
    let mut drawn = vec![start];
    for pair in points.windows(2) {
        let length = distance(pair);
        if remaining < length {
            let fraction = remaining / length;
            drawn.push((pair[0].0 + (pair[1].0 - pair[0].0) * fraction, pair[0].1 + (pair[1].1 - pair[0].1) * fraction));
            break;
        }
        drawn.push(pair[1]);
        remaining -= length;
    }
    drawn
}

impl Board {
    pub(in crate::screens::whiteboard) fn is_presenting(&self) -> bool {
        self.playback.is_some()
    }

    pub(in crate::screens::whiteboard) fn stop_playback(&mut self, cx: &mut Context<Self>) {
        if self.playback.take().is_some() {
            self.draw(cx);
            cx.notify();
        }
    }

    pub(super) fn start_playback(&mut self, first_added: usize, cx: &mut Context<Self>) {
        let count = self.scene.elements.len() - first_added;
        if count == 0 || cx.reduce_motion() {
            return;
        }
        let elements_per_step = (count as u64 * MIN_ELEMENT_MS).div_ceil(SEQUENCE_BUDGET_MS).max(1);
        let step_count = (count as u64).div_ceil(elements_per_step);
        let interval = Duration::from_millis((SEQUENCE_BUDGET_MS / step_count).clamp(MIN_ELEMENT_MS, MAX_ELEMENT_MS));
        let clock = cx.spawn(async move |board, cx| {
            loop {
                cx.background_executor().timer(interval).await;
                if board.update(cx, |board, cx| board.advance_playback(cx)).ok() != Some(true) {
                    break;
                }
            }
        });
        self.playback = Some(DrawingPlayback {
            element_index: first_added,
            first_element_index: first_added,
            elements_per_step: elements_per_step as usize,
            started: Instant::now(),
            interval,
            _clock: clock,
        });
    }

    pub(super) fn advance_playback(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(playback) = self.playback.as_mut() else { return false };
        let element_count = self.scene.elements.len();
        let has_drawn_every_element = playback.element_index >= element_count;
        playback.element_index = (playback.element_index + playback.elements_per_step).min(element_count);
        playback.started = Instant::now();
        if has_drawn_every_element || cx.reduce_motion() {
            self.playback = None;
        }
        self.draw(cx);
        cx.notify();
        self.is_presenting()
    }

    fn previously_drawn<'a>(&'a self, playback: &DrawingPlayback) -> Option<&'a Value> {
        let previous_index = playback.element_index.checked_sub(1)?;
        self.scene.elements.get(previous_index).filter(|_| previous_index >= playback.first_element_index)
    }

    fn playback_step(&self, playback: &DrawingPlayback) -> Option<CursorStep> {
        let progress = (playback.started.elapsed().as_secs_f64() / playback.interval.as_secs_f64()).clamp(0., 1.);
        let previous_tip = self.previously_drawn(playback).and_then(|element| outline(element).last().copied());
        match self.scene.elements.get(playback.element_index) {
            Some(element) => cursor_step(previous_tip, &outline(element), progress),
            None => {
                let fade = 1. - ease_in_out(progress);
                previous_tip.map(|tip| CursorStep { tip, stroke: Vec::new(), previous_stroke_opacity: fade, cursor_opacity: fade })
            }
        }
    }

    pub(super) fn drawing_cursor(&self, window: &mut Window, theme: &Theme, cx: &App) -> Option<Div> {
        let playback = self.playback.as_ref()?;
        let step = self.playback_step(playback)?;
        if !cx.reduce_motion() {
            window.request_animation_frame();
        }
        let to_screen = |points: Vec<ScenePoint>| -> Vec<(f32, f32)> { points.into_iter().map(|(x, y)| self.to_screen(x, y)).collect() };
        let is_text = self.scene.elements.get(playback.element_index).is_some_and(|element| element["type"] == "text");
        let stroke = if is_text { Vec::new() } else { to_screen(step.stroke) };
        let previous_stroke = self.previously_drawn(playback).filter(|element| element["type"] != "text")
            .map(|element| to_screen(outline(element))).unwrap_or_default();
        let previous_stroke_opacity = step.previous_stroke_opacity as f32;
        let (tip_x, tip_y) = self.to_screen(step.tip.0, step.tip.1);
        let tint = theme.info;
        let trace = canvas(
            |_, _, _| (),
            move |bounds, _, window, _| {
                for (points, opacity) in [(&previous_stroke, previous_stroke_opacity), (&stroke, 1.)] {
                    if points.len() < 2 || opacity <= 0. {
                        continue;
                    }
                    Self::paint_trace(points, bounds.origin, tint.opacity(TRACE_OPACITY * opacity), window);
                }
            },
        )
        .absolute()
        .size_full();
        let ink_dot = div()
            .absolute()
            .size(INK_DOT_SIZE)
            .rounded_full()
            .bg(tint.opacity(INK_DOT_OPACITY))
            .left(px(tip_x) - INK_DOT_SIZE / 2.)
            .top(px(tip_y) - INK_DOT_SIZE / 2.);
        Some(
            div().absolute().size_full().child(trace).child(
                div().absolute().size_full().opacity(step.cursor_opacity as f32).child(ink_dot).child(
                    div()
                        .absolute()
                        .left(px(tip_x - CURSOR_TIP_INSET))
                        .top(px(tip_y - CURSOR_TIP_INSET))
                        .flex()
                        .items_start()
                        .child(kit::icon("MousePointer2", theme.icon.lg, tint))
                        .child(
                            kit::badge_pill(theme.surface, tint, theme)
                                .mt(CURSOR_LABEL_DROP)
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(pick(&self.locale, "IA", "AI")),
                        ),
                ),
            ),
        )
    }

    fn paint_trace(points: &[(f32, f32)], origin: Point<Pixels>, color: Hsla, window: &mut Window) {
        let mut path = PathBuilder::stroke(TRACE_WIDTH);
        for (index, &(x, y)) in points.iter().enumerate() {
            let position = origin + point(px(x), px(y));
            if index == 0 {
                path.move_to(position);
            } else {
                path.line_to(position);
            }
        }
        if let Ok(path) = path.build() {
            window.paint_path(path, color);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{TRAVEL_SHARE, cursor_step, stroke_prefix};

    #[test]
    fn cursor_follows_the_length_and_direction_of_a_stroke() {
        let stroke = [(10., 10.), (10., 20.), (-20., 20.)];
        assert_eq!(stroke_prefix(&stroke, 0.5), vec![(10., 10.), (10., 20.), (0., 20.)]);
        assert_eq!(stroke_prefix(&stroke, 1.), stroke);
    }

    #[test]
    fn cursor_glides_from_the_previous_shape_before_it_starts_the_next_stroke() {
        let outline = [(100., 0.), (200., 0.)];
        let departing = cursor_step(Some((0., 0.)), &outline, 0.).unwrap();
        assert_eq!((departing.tip, departing.previous_stroke_opacity), ((0., 0.), 1.));
        assert!(cursor_step(Some((0., 0.)), &outline, TRAVEL_SHARE).unwrap().previous_stroke_opacity > 0., "the trace outlives the glide");
        let gliding = cursor_step(Some((0., 0.)), &outline, TRAVEL_SHARE / 2.).unwrap();
        assert_eq!((gliding.tip, gliding.stroke.as_slice()), ((50., 0.), &[(100., 0.), (100., 0.)][..]));
        let halfway = cursor_step(Some((0., 0.)), &outline, TRAVEL_SHARE + (1. - TRAVEL_SHARE) / 2.).unwrap();
        assert_eq!(halfway.tip, (150., 0.));
        assert_eq!(cursor_step(Some((0., 0.)), &outline, 1.).unwrap().previous_stroke_opacity, 0.);
        let slow_start = cursor_step(None, &outline, 0.1).unwrap();
        assert!(slow_start.tip.0 > 100. && slow_start.tip.0 < 110.);
        assert_eq!(cursor_step(None, &outline, 1.).unwrap().tip, (200., 0.));
    }
}
