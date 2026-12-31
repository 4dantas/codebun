use std::time::Duration;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(crate) enum Eyes {
    Tracking,
    Curious,
    Happy,
    LookingUp,
    LookingDown,
    Focused,
    Open,
    Glancing,
    Closing,
    Closed,
}

const TRACKING: Duration = Duration::from_millis(650);
const INSPECT: Duration = Duration::from_millis(900);
const FOCUS: Duration = Duration::from_millis(380);
const GLANCE: Duration = Duration::from_millis(640);
const LID_MOTION: Duration = Duration::from_millis(55);
const BLINK: Duration = Duration::from_millis(90);
const REST: Duration = Duration::from_millis(2_480);
const LONG_REST: Duration = Duration::from_millis(3_350);
const SHORT_REST: Duration = Duration::from_millis(930);
const CYCLE: [(Eyes, Duration); 10] = [
    (Eyes::Open, REST),
    (Eyes::Closing, LID_MOTION),
    (Eyes::Closed, BLINK),
    (Eyes::Closing, LID_MOTION),
    (Eyes::Open, SHORT_REST),
    (Eyes::Glancing, GLANCE),
    (Eyes::Open, LONG_REST),
    (Eyes::Closing, LID_MOTION),
    (Eyes::Closed, BLINK),
    (Eyes::Closing, LID_MOTION),
];

pub(super) fn expression_after(reaction: Eyes, elapsed: Duration) -> (Eyes, Duration) {
    let hold = match reaction {
        Eyes::Curious => INSPECT,
        Eyes::Tracking => TRACKING,
        _ => FOCUS,
    };
    if elapsed < hold {
        return (reaction, hold - elapsed);
    }
    let period: Duration = CYCLE.iter().map(|(_, duration)| *duration).sum();
    let mut offset = (elapsed - hold).as_millis() % period.as_millis();
    for (eyes, duration) in CYCLE {
        if offset < duration.as_millis() {
            let expression = match (reaction, eyes) {
                (Eyes::Curious, Eyes::Glancing) => Eyes::Curious,
                _ => eyes,
            };
            return (expression, duration - Duration::from_millis(offset as u64));
        }
        offset -= duration.as_millis();
    }
    unreachable!()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expressions_relax_and_curiosity_returns_only_while_pointing() {
        for reaction in [
            Eyes::Happy,
            Eyes::LookingUp,
            Eyes::LookingDown,
            Eyes::Focused,
        ] {
            assert_eq!(
                expression_after(reaction, Duration::ZERO),
                (reaction, FOCUS)
            );
            assert_eq!(expression_after(reaction, FOCUS), (Eyes::Open, REST));
        }
        let glance = INSPECT + REST + LID_MOTION * 2 + BLINK + SHORT_REST;
        assert_eq!(
            expression_after(Eyes::Curious, glance),
            (Eyes::Curious, GLANCE)
        );
        assert_eq!(expression_after(Eyes::Tracking, FOCUS).0, Eyes::Tracking);
    }

    #[test]
    fn focuses_on_arrival_then_blinks_and_looks_around_without_replaying_missed_frames() {
        assert_eq!(
            expression_after(Eyes::Focused, Duration::ZERO),
            (Eyes::Focused, FOCUS)
        );
        let mut elapsed = FOCUS;
        for _ in 0..2 {
            for (eyes, duration) in CYCLE {
                assert_eq!(expression_after(Eyes::Focused, elapsed), (eyes, duration));
                elapsed += duration;
            }
        }
        let remaining = Duration::from_millis(1);
        assert_eq!(
            expression_after(Eyes::Focused, elapsed - remaining),
            (Eyes::Closing, remaining)
        );
        assert_eq!(expression_after(Eyes::Focused, elapsed), (Eyes::Open, REST));
    }
}
