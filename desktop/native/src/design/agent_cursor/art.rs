use super::expression::Eyes;
use super::motion::{MAX_REACH, Pose, REST_REACH};
use crate::design::raster::{self, Pixels};
use crate::design::format::seed_hash;

const MARGIN: u16 = 22;
pub(super) const SIDE: u16 = MAX_REACH + 2 * MARGIN;
pub(crate) const MARKER_REACH: u16 = MARGIN + REST_REACH;
const ARROW_DIAGONAL: i16 = 45;

pub(super) struct Layout {
    pub tip_x: u16,
    pub tip_y: u16,
    face_x: i32,
    face_y: i32,
}

impl Pose {
    pub(super) fn layout(self) -> Layout {
        let radians = f64::from(self.heading.degrees()).to_radians();
        let positions = |direction: f64| {
            let offset = (direction * f64::from(self.reach)).round() as i32;
            let tip = (i32::from(SIDE) - offset) / 2;
            (tip as u16, tip + offset)
        };
        let (tip_x, face_x) = positions(radians.cos());
        let (tip_y, face_y) = positions(radians.sin());
        Layout {
            tip_x,
            tip_y,
            face_x,
            face_y,
        }
    }
}

#[derive(Clone, Copy)]
struct Palette {
    face: &'static str,
    pointer: &'static str,
}

const PALETTES: [Palette; 8] = [
    Palette {
        face: "#12ebd5",
        pointer: "#008c85",
    },
    Palette {
        face: "#ffbe66",
        pointer: "#c4660b",
    },
    Palette {
        face: "#ad9aff",
        pointer: "#7050d8",
    },
    Palette {
        face: "#ff91b7",
        pointer: "#d62f72",
    },
    Palette {
        face: "#7fd7ff",
        pointer: "#107bbd",
    },
    Palette {
        face: "#b3ed78",
        pointer: "#518b1e",
    },
    Palette {
        face: "#ff937f",
        pointer: "#cf4638",
    },
    Palette {
        face: "#f9de67",
        pointer: "#aa7600",
    },
];
const SILHOUETTES: [&str; 4] = [
    "M-17 3C-16-9-10-16 0-16C10-16 17-8 17 2C17 11 9 16 0 16C-10 16-18 12-17 3Z",
    "M-17 0C-17-9-10-15 1-15C13-15 17-9 17 1C17 11 10 16 0 16C-12 16-17 11-17 0Z",
    "M-17 2C-17-7-8-16 0-16C8-16 17-6 17 3C17 12 9 15 0 15C-11 15-17 11-17 2Z",
    "M-17 0C-17-12-10-16-1-16C10-16 17-9 17 2C17 10 10 16 1 16C-8 16-17 10-17 0Z",
];
const TILTS: [i32; 5] = [-9, -5, 0, 5, 9];
const EYE_GAPS: [i32; 3] = [8, 9, 10];

pub(crate) enum Marker {
    Active(String),
    Permission,
    Destination(String),
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(super) struct Frame {
    pub pose: Pose,
    pub eyes: Eyes,
}

struct Avatar {
    palette: Palette,
    outline: &'static str,
    tilt: i32,
    gap: i32,
}

impl Avatar {
    fn from_seed(seed: &str) -> Self {
        let mut features = seed_hash(seed) as usize;
        let mut choose = |count: usize| {
            let index = features % count;
            features /= count;
            index
        };
        Avatar {
            palette: PALETTES[choose(PALETTES.len())],
            outline: SILHOUETTES[choose(SILHOUETTES.len())],
            tilt: TILTS[choose(TILTS.len())],
            gap: EYE_GAPS[choose(EYE_GAPS.len())],
        }
    }
}

fn draw_eyes(eyes: Eyes, gap: i32) -> String {
    let (path, stroke) = match eyes {
        Eyes::Happy => ("M-2.45 1.5Q0 -3.4 2.45 1.5", 2.65),
        Eyes::Tracking => ("M0 -1.5v3", 3.8),
        Eyes::Curious => ("M0 -1.25v3.5", 3.4),
        Eyes::LookingUp | Eyes::LookingDown => ("M0 -2.4v4.8", 3.65),
        Eyes::Focused => ("M0 -2.9v5.8", 3.7),
        Eyes::Open => ("M0 -2.1v4.2", 3.5),
        Eyes::Glancing => ("M0 -2.5v5", 3.5),
        Eyes::Closing => ("M0 -.65v1.3", 3.5),
        Eyes::Closed => ("M-1.9 0Q0 1.2 1.9 0", 2.1),
    };
    let right = if eyes == Eyes::Curious {
        "M0 -3.4v5.6"
    } else {
        path
    };
    let half = gap as f32 / 2.;
    format!(
        r##"<g stroke="#14222b" stroke-width="{stroke}" stroke-linecap="round" fill="none">
        <path transform="translate(-{half} 0)" d="{path}"/>
        <path transform="translate({half} 0)" d="{right}"/>
    </g>"##
    )
}

impl Avatar {
    fn draw(&self, frame: Frame) -> String {
        let radians = f64::from(frame.pose.heading.degrees()).to_radians();
        let horizontal = (radians.cos() * std::f64::consts::SQRT_2).round() as i32;
        let vertical = (radians.sin() * std::f64::consts::SQRT_2).round() as i32;
        let (gaze_x, gaze_y) = match frame.eyes {
            Eyes::Focused => (-horizontal * 3, -vertical * 3),
            Eyes::Tracking => (-horizontal * 4, -vertical * 2),
            Eyes::Curious => (horizontal * 2, -3),
            Eyes::LookingUp => (0, -4),
            Eyes::LookingDown => (0, 4),
            Eyes::Happy | Eyes::Glancing => (0, 0),
            _ => (-horizontal * 2, -vertical),
        };
        let eyes = draw_eyes(frame.eyes, self.gap);
        let Self { outline, tilt, .. } = self;
        let color = self.palette.face;
        format!(
            r##"<g transform="rotate({tilt})">
            <path d="{outline}" transform="translate(0 1.7)" fill="#18152d" stroke="#18152d" stroke-width="2" opacity=".24"/>
            <path d="{outline}" fill="{color}" stroke="white" stroke-width="1.8"/>
            <g transform="translate({gaze_x} {gaze_y})">{eyes}</g>
        </g>"##
        )
    }
}

fn permission_badge(horizontal: i32) -> String {
    let notice_x = horizontal * 12;
    format!(
        r##"<g transform="translate({notice_x} -13)">
        <path d="M-1.5-5Q0-7 1.5-5L6 3Q7 5 5 5H-5Q-7 5-6 3Z" fill="#ffba49" stroke="white" stroke-width="1.3"/>
        <path d="M0-2V.6M0 3V3.1" stroke="#573308" stroke-width="1.6" stroke-linecap="round"/>
    </g>"##
    )
}

fn marker_svg(marker: &Marker, frame: Frame) -> String {
    let Layout {
        tip_x,
        tip_y,
        face_x,
        face_y,
    } = frame.pose.layout();
    let svg = |content: String| {
        format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="{SIDE}" height="{SIDE}">{content}</svg>"#
        )
    };
    let seed = match marker {
        Marker::Permission => {
            let notice = permission_badge((face_x - i32::from(tip_x)).signum());
            return svg(format!(
                r#"<g transform="translate({face_x} {face_y})">{notice}</g>"#
            ));
        }
        Marker::Active(seed) | Marker::Destination(seed) => seed,
    };
    let avatar = Avatar::from_seed(seed);
    let cursor_color = avatar.palette.pointer;
    let badge = if matches!(marker, Marker::Destination(_)) {
        format!(r#"<circle cx="{tip_x}" cy="{tip_y}" r="4" fill="{cursor_color}"/>"#)
    } else {
        let face = avatar.draw(frame);
        let angle = frame.pose.heading.degrees() - ARROW_DIAGONAL;
        format!(
            r#"<path transform="translate({tip_x} {tip_y}) rotate({angle})"
            d="M0 0 L23 11 Q25 13 22 14 L14 16 L10 24 Q9 26 8 23 Z"
            fill="{cursor_color}" stroke="white" stroke-width="2.2" stroke-linejoin="round"/>
            <g transform="translate({face_x} {face_y})">{face}</g>"#
        )
    };
    svg(format!(
        r#"<circle cx="{tip_x}" cy="{tip_y}" r="13" fill="{cursor_color}" fill-opacity=".18" stroke="white" stroke-width="2"/>
        <circle cx="{tip_x}" cy="{tip_y}" r="11.5" fill="none" stroke="{cursor_color}" stroke-width="2"/>
        {badge}"#
    ))
}

pub(super) fn draw(marker: &Marker, frame: Frame, scale: f32) -> Result<Pixels, String> {
    let svg = marker_svg(marker, frame);
    let (mut pixels, _) = raster::render(&raster::tree(&svg)?, scale, [0; 4])?;
    for pixel in pixels.rgba.chunks_exact_mut(4) {
        pixel.swap(0, 2);
    }
    Ok(pixels)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::design::agent_cursor::motion::Heading;

    const OPEN: Frame = Frame {
        pose: Pose::resting(Heading::inward(false, false)),
        eyes: Eyes::Open,
    };

    #[test]
    fn each_session_keeps_its_face_and_matching_pointer_across_permission_and_drag() {
        let active = Marker::Active("seed-a".into());
        let first = marker_svg(&active, OPEN);
        assert_eq!(first, marker_svg(&active, OPEN));
        assert_ne!(first, marker_svg(&Marker::Active("seed-b".into()), OPEN));
        assert!(!first.contains("seed-a") && !first.contains("<text"));
        let notice = marker_svg(&Marker::Permission, OPEN);
        let destination = marker_svg(&Marker::Destination("seed-a".into()), OPEN);
        let face = Avatar::from_seed("seed-a").draw(OPEN);
        assert!(first.contains(&face) && !notice.contains(&face));
        let pointer = Avatar::from_seed("seed-a").palette.pointer;
        assert_eq!(first.matches(pointer).count(), 3);
        assert!(!notice.contains(pointer) && notice.contains("#ffba49"));
        assert_eq!(destination.matches(pointer).count(), 3);
        assert_eq!(
            notice,
            marker_svg(
                &Marker::Permission,
                Frame {
                    eyes: Eyes::Curious,
                    ..OPEN
                }
            )
        );
    }

    #[test]
    fn changing_expression_moves_only_the_eyes_and_leaves_the_destination_still() {
        let active = Marker::Active("session".into());
        let ring = Marker::Destination("session".into());
        let open = draw(&active, OPEN, 1.).unwrap();
        for eyes in [
            Eyes::Focused,
            Eyes::Closing,
            Eyes::Closed,
            Eyes::Glancing,
            Eyes::Curious,
            Eyes::Tracking,
            Eyes::Happy,
            Eyes::LookingUp,
            Eyes::LookingDown,
        ] {
            let frame = Frame { eyes, ..OPEN };
            let changed = draw(&active, frame, 1.).unwrap();
            assert_ne!(changed.rgba, open.rgba);
            for (index, (before, after)) in open
                .rgba
                .chunks_exact(4)
                .zip(changed.rgba.chunks_exact(4))
                .enumerate()
            {
                if before != after {
                    let column = index % usize::from(SIDE);
                    let row = index / usize::from(SIDE);
                    let layout = frame.pose.layout();
                    assert!((column as i32 - layout.face_x).abs() <= 13);
                    assert!((row as i32 - layout.face_y).abs() <= 11);
                }
            }
            assert_eq!(marker_svg(&ring, frame), marker_svg(&ring, OPEN));
        }
    }

    #[test]
    fn the_avatar_follows_the_tip_in_every_corner_and_the_drag_destination_stays_a_ring() {
        for left in [false, true] {
            for above in [false, true] {
                for scale in [1., 1.25, 2.] {
                    let frame = Frame {
                        pose: Pose::resting(Heading::inward(left, above)),
                        ..OPEN
                    };
                    let pointer = draw(&Marker::Active("session".into()), frame, scale).unwrap();
                    let ring = draw(&Marker::Destination("session".into()), frame, scale).unwrap();
                    let layout = frame.pose.layout();
                    let column = (layout.face_x as f32 * scale) as u32;
                    let row = (layout.face_y as f32 * scale) as u32;
                    let alpha = ((row * pointer.width + column) * 4 + 3) as usize;
                    assert_eq!(pointer.rgba[alpha], 255);
                    assert_eq!(ring.rgba[alpha], 0);
                }
            }
        }
    }
}
