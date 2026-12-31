use std::ops::Range;
use std::time::{Duration, Instant};

pub(super) const FRAME_INTERVAL: Duration = Duration::from_millis(16);
const MIN_TRAVEL: f64 = 2.;
const SHORTEST_GLIDE_MS: f64 = 180.;
const LONGEST_GLIDE_MS: f64 = 520.;
const PIXELS_PER_EXTRA_MS: f64 = 2.6;
const BOW_PER_TRAVEL: f64 = 0.12;
const MAX_BOW: f64 = 36.;
const ANGLE_STEP: f64 = 5.;
const FULL_TURN: f64 = 360.;
const HALF_TURN: f64 = FULL_TURN / 2.;
pub(super) const REST_REACH: u16 = 44;
pub(super) const MIN_REACH: u16 = 28;
pub(super) const MAX_REACH: u16 = 64;
const REACH_STEP: f64 = 4.;
const SPRING_STIFFNESS: f64 = 900.;
const LIQUID_DRAG: f64 = 30.;
const SIMULATION_STEP: f64 = 0.004;
const LONGEST_SIMULATED_PAUSE: f64 = 0.032;
const SETTLED_DISTANCE: f64 = 0.5;
const SETTLED_SPEED: f64 = 6.;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) struct Heading(i16);

impl Heading {
    pub(super) const fn inward(left: bool, above: bool) -> Self {
        match (left, above) {
            (false, false) => Self(45),
            (true, false) => Self(135),
            (true, true) => Self(225),
            (false, true) => Self(315),
        }
    }

    pub(super) fn degrees(self) -> i16 {
        self.0
    }

    fn rounding(angle: f64) -> Self {
        let rounded = (angle / ANGLE_STEP).round() * ANGLE_STEP;
        Self(rounded.rem_euclid(FULL_TURN) as i16)
    }

    fn toward(self, end: Self, progress: f64) -> Self {
        let difference = f64::from(end.0 - self.0);
        let turn = if difference.abs() > HALF_TURN {
            difference - difference.signum() * FULL_TURN
        } else {
            difference
        };
        Self::rounding(f64::from(self.0) + turn * progress)
    }

    fn direction(self) -> (f64, f64) {
        let (vertical, horizontal) = f64::from(self.0).to_radians().sin_cos();
        (horizontal, vertical)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) struct Pose {
    pub heading: Heading,
    pub reach: u16,
}

impl Pose {
    #[cfg(test)]
    pub(super) const fn resting(heading: Heading) -> Self {
        Self {
            heading,
            reach: REST_REACH,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Trail {
    offset: (f64, f64),
    velocity: (f64, f64),
}

impl Trail {
    pub(super) fn resting(heading: Heading) -> Self {
        Self {
            offset: rest_offset(heading),
            velocity: (0., 0.),
        }
    }

    pub(super) fn follow(&mut self, tip_travel: (f64, f64), rest: Heading, elapsed: Duration) {
        let seconds = elapsed.as_secs_f64().min(LONGEST_SIMULATED_PAUSE);
        let steps = (seconds / SIMULATION_STEP).ceil().max(1.);
        let step = seconds / steps;
        let anchor = rest_offset(rest);
        for _ in 0..steps as usize {
            let pull = |offset: f64, anchor: f64, velocity: f64| {
                SPRING_STIFFNESS * (anchor - offset) - LIQUID_DRAG * velocity
            };
            self.velocity.0 += pull(self.offset.0, anchor.0, self.velocity.0) * step;
            self.velocity.1 += pull(self.offset.1, anchor.1, self.velocity.1) * step;
            self.offset.0 += self.velocity.0 * step - tip_travel.0 / steps;
            self.offset.1 += self.velocity.1 * step - tip_travel.1 / steps;
            self.keep_within_reach(rest);
        }
        if self.is_near(anchor) {
            *self = Self::resting(rest);
        }
    }

    fn keep_within_reach(&mut self, rest: Heading) {
        let length = self.offset.0.hypot(self.offset.1);
        let allowed = length.clamp(f64::from(MIN_REACH), f64::from(MAX_REACH));
        if length < f64::EPSILON {
            let direction = rest.direction();
            self.offset = (direction.0 * allowed, direction.1 * allowed);
        } else if allowed != length {
            self.offset = (self.offset.0 * allowed / length, self.offset.1 * allowed / length);
        }
    }

    fn is_near(&self, anchor: (f64, f64)) -> bool {
        (self.offset.0 - anchor.0).hypot(self.offset.1 - anchor.1) < SETTLED_DISTANCE
            && self.velocity.0.hypot(self.velocity.1) < SETTLED_SPEED
    }

    pub(super) fn has_settled_at(&self, rest: Heading) -> bool {
        self.offset == rest_offset(rest) && self.velocity == (0., 0.)
    }

    pub(super) fn pose(&self) -> Pose {
        let length = self.offset.0.hypot(self.offset.1);
        let reach = (length / REACH_STEP).round() * REACH_STEP;
        Pose {
            heading: Heading::rounding(self.offset.1.atan2(self.offset.0).to_degrees()),
            reach: reach.clamp(f64::from(MIN_REACH), f64::from(MAX_REACH)) as u16,
        }
    }
}

fn rest_offset(heading: Heading) -> (f64, f64) {
    let (horizontal, vertical) = heading.direction();
    (horizontal * f64::from(REST_REACH), vertical * f64::from(REST_REACH))
}

pub(super) struct Glide {
    path: Range<(f64, f64)>,
    bend: (f64, f64),
    headings: Range<Heading>,
    pub(super) duration: Duration,
}

impl Glide {
    pub(super) fn between(
        path: Range<(f64, f64)>,
        headings: Range<Heading>,
        pixel: (f64, f64),
    ) -> Self {
        let horizontal = (path.end.0 - path.start.0) / pixel.0;
        let vertical = (path.end.1 - path.start.1) / pixel.1;
        let distance = horizontal.hypot(vertical);
        let duration = if distance < MIN_TRAVEL && headings.start == headings.end {
            Duration::ZERO
        } else {
            let millis = SHORTEST_GLIDE_MS + distance / PIXELS_PER_EXTRA_MS;
            Duration::from_millis(millis.min(LONGEST_GLIDE_MS) as u64)
        };
        let bow = (distance * BOW_PER_TRAVEL).min(MAX_BOW) / distance.max(MIN_TRAVEL);
        let upward = if horizontal < 0. { -bow } else { bow };
        let bend = (vertical * upward * pixel.0, -horizontal * upward * pixel.1);
        Self {
            path,
            bend,
            headings,
            duration,
        }
    }

    pub(super) fn sample(&self, progress: f64) -> ((f64, f64), Heading) {
        let amount = ease(progress);
        let (position, heading) = self.interpolate(amount);
        let bow = 4. * amount * (1. - amount);
        ((position.0 + self.bend.0 * bow, position.1 + self.bend.1 * bow), heading)
    }

    pub(super) fn interpolate(&self, amount: f64) -> ((f64, f64), Heading) {
        if amount >= 1. {
            return (self.path.end, self.headings.end);
        }
        let from = self.path.start;
        let to = self.path.end;
        let horizontal = from.0 + (to.0 - from.0) * amount;
        let vertical = from.1 + (to.1 - from.1) * amount;
        let heading = self.headings.start.toward(self.headings.end, amount);
        ((horizontal, vertical), heading)
    }
}

pub(crate) fn ease(progress: f64) -> f64 {
    progress * progress * progress * (progress * (progress * 6. - 15.) + 10.)
}

pub(crate) async fn animate_over(duration: Duration, mut draw: impl FnMut(f64)) {
    let started = Instant::now();
    loop {
        let elapsed = started.elapsed();
        if elapsed >= duration {
            draw(1.);
            return;
        }
        draw(elapsed.as_secs_f64() / duration.as_secs_f64());
        async_io::Timer::at(started + duration.min(elapsed + FRAME_INTERVAL)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NORMAL: Heading = Heading::inward(false, false);
    const PIXEL: (f64, f64) = (0.001, 0.001);
    const FRAME: Duration = Duration::from_millis(16);

    #[test]
    fn glides_accelerate_then_settle_exactly_on_the_target_along_a_shallow_arc() {
        let start = (0.9, 0.2);
        let target = (0.11, 0.35);
        let glide = Glide::between(start..target, NORMAL..NORMAL, PIXEL);
        assert_eq!(glide.sample(0.), (start, NORMAL));
        assert_eq!(glide.sample(1.), (target, NORMAL));
        assert!(ease(0.25) < 0.25 && ease(0.75) > 0.75);
        let halfway = glide.sample(0.5).0;
        let on_the_line = glide.interpolate(0.5).0;
        let bow = ((halfway.0 - on_the_line.0) / PIXEL.0).hypot((halfway.1 - on_the_line.1) / PIXEL.1);
        assert!((bow - MAX_BOW).abs() < 0.001 && halfway.1 < on_the_line.1);
        let mut previous = start;
        for frame in 1..=60 {
            let (position, _) = glide.sample(f64::from(frame) / 60.);
            assert!(position.0 < previous.0);
            previous = position;
        }
    }

    #[test]
    fn animation_reaches_full_opacity_once_even_without_a_delay() {
        let mut opacity = Vec::new();
        async_io::block_on(animate_over(Duration::ZERO, |step| {
            opacity.push(ease(step))
        }));
        assert_eq!(opacity, vec![1.]);
        opacity.clear();
        async_io::block_on(animate_over(FRAME_INTERVAL * 2, |step| {
            opacity.push(ease(step))
        }));
        assert_eq!(opacity.last(), Some(&1.));
        assert!(opacity.windows(2).all(|pair| pair[0] < pair[1]));
    }

    #[test]
    fn travel_is_bounded_and_drag_segments_remain_linear() {
        let vertical = |pixels: f64| {
            Glide::between((0., 0.)..(0., pixels * PIXEL.1), NORMAL..NORMAL, PIXEL)
        };
        assert_eq!(vertical(0.).duration, Duration::ZERO);
        assert!(vertical(90.).duration < vertical(800.).duration);
        assert_eq!(vertical(8000.).duration, vertical(80000.).duration);
        let diagonal = Glide::between((0., 1.)..(1., 0.), NORMAL..NORMAL, PIXEL);
        assert_eq!(diagonal.interpolate(0.25).0, (0.25, 0.75));
    }

    #[test]
    fn turns_through_the_short_arc_at_edges_without_flipping_the_face() {
        let above = Heading::inward(false, true);
        let left = Heading::inward(true, false);
        assert_eq!(NORMAL.toward(above, 0.5), Heading(0));
        assert_eq!(above.toward(NORMAL, 0.5), Heading(0));
        assert_eq!(NORMAL.toward(left, 0.5), Heading(90));
        let crossing = Glide::between((0.5, 0.5)..(0.5, 0.501), NORMAL..above, PIXEL);
        assert!(!crossing.duration.is_zero());
    }

    #[test]
    fn the_avatar_trails_behind_a_moving_tip_then_overshoots_and_comes_to_rest() {
        let mut trail = Trail::resting(NORMAL);
        assert_eq!(trail.pose(), Pose::resting(NORMAL));
        for _ in 0..12 {
            trail.follow((60., 0.), NORMAL, FRAME);
        }
        let dragged = trail.pose();
        assert_eq!(dragged.reach, MAX_REACH);
        assert!((135..=225).contains(&dragged.heading.degrees()));
        let mut has_overshot = false;
        let mut frames = 0;
        while !trail.has_settled_at(NORMAL) {
            trail.follow((0., 0.), NORMAL, FRAME);
            has_overshot |= trail.offset.0 > rest_offset(NORMAL).0 + 1.;
            frames += 1;
            assert!(frames < 60);
        }
        assert!(has_overshot);
        assert_eq!(trail.pose(), Pose::resting(NORMAL));
    }

    #[test]
    fn the_avatar_is_squeezed_ahead_of_a_tip_that_moves_into_it_and_a_stall_is_not_replayed() {
        let mut trail = Trail::resting(NORMAL);
        for _ in 0..12 {
            trail.follow((30., 30.), NORMAL, FRAME);
            let pose = trail.pose();
            assert!((MIN_REACH..=MAX_REACH).contains(&pose.reach));
            assert_eq!(pose.reach % REACH_STEP as u16, 0);
        }
        assert_eq!(trail.pose().reach, MIN_REACH);
        trail.follow((0., 0.), NORMAL, Duration::from_secs(5));
        assert!(!trail.has_settled_at(NORMAL));
    }
}
