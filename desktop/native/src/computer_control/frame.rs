use super::geometry::{Point, ScreenGeometry, Size};
use crate::design::agent_cursor::MARKER_REACH;
use crate::design::kit::{COMPUTER_CONTROL_BAND_HEIGHT, COMPUTER_CONTROL_BAND_WIDTH};

const TARGET_RADIUS: u32 = 48;
const COMPARISON_TILE_SIDE: u32 = TARGET_RADIUS * 2;
const CHANNEL_DIFFERENCE: u8 = 24;
const LOCAL_CHANGED_PIXELS: usize = 240;
const SCREEN_CHANGED_PIXELS: usize = 900;
const RGB_CHANNELS: usize = 3;

#[derive(Debug)]
pub(super) struct Frame {
    pub(super) size: Size,
    pub(super) pixels: Vec<u8>,
}

#[derive(Clone, Copy)]
pub(super) enum Comparison {
    Screen,
    Target(Point),
    Drag { from: Point, to: Point },
}

#[derive(Clone, Copy)]
pub(super) struct Region {
    left: u32,
    top: u32,
    right: u32,
    bottom: u32,
}

impl Region {
    fn around(point: Point, size: Size) -> Self {
        let horizontal = point.x as u32;
        let vertical = point.y as u32;
        Self {
            left: horizontal.saturating_sub(TARGET_RADIUS),
            top: vertical.saturating_sub(TARGET_RADIUS),
            right: (horizontal + TARGET_RADIUS + 1).min(size.width),
            bottom: (vertical + TARGET_RADIUS + 1).min(size.height),
        }
    }

    pub(super) fn marker(geometry: ScreenGeometry, (x, y): (f64, f64)) -> Self {
        const SAMPLING_MARGIN: u32 = 2;
        let reach = u32::from(MARKER_REACH);
        let radius = geometry.to_image_size(Size { width: reach, height: reach });
        let horizontal = (x * f64::from(geometry.image.width)) as u32;
        let vertical = (y * f64::from(geometry.image.height)) as u32;
        Self {
            left: horizontal.saturating_sub(radius.width + SAMPLING_MARGIN),
            top: vertical.saturating_sub(radius.height + SAMPLING_MARGIN),
            right: horizontal + radius.width + SAMPLING_MARGIN + 1,
            bottom: vertical + radius.height + SAMPLING_MARGIN + 1,
        }
    }

    pub(super) fn floating_panel(geometry: ScreenGeometry) -> Self {
        let panel = geometry.to_image_size(Size {
            width: COMPUTER_CONTROL_BAND_WIDTH as u32,
            height: COMPUTER_CONTROL_BAND_HEIGHT as u32,
        });
        let left = geometry.image.width.saturating_sub(panel.width) / 2;
        Self {
            left,
            top: 0,
            right: left + panel.width.min(geometry.image.width),
            bottom: panel.height,
        }
    }

    pub(super) fn points(self, spacing: usize) -> impl Iterator<Item = Point> {
        (self.top..self.bottom).step_by(spacing).flat_map(move |y| {
            (self.left..self.right).step_by(spacing).map(move |x| Point {
                x: f64::from(x),
                y: f64::from(y),
            })
        })
    }

    fn overlaps(self, other: Self) -> bool {
        self.left < other.right && other.left < self.right && self.top < other.bottom && other.top < self.bottom
    }
}

impl Comparison {
    pub(super) fn covers(self, region: Region, size: Size) -> bool {
        let is_near = |point| Region::around(point, size).overlaps(region);
        match self {
            Self::Screen => true,
            Self::Target(point) => is_near(point),
            Self::Drag { from, to } => is_near(from) || is_near(to),
        }
    }
}

impl Frame {
    pub(super) fn has_changed(&self, current: &Self, comparison: Comparison) -> bool {
        if self.size != current.size {
            return true;
        }
        let target_changed = |point| {
            self.count_changes(current, Region::around(point, self.size)) >= LOCAL_CHANGED_PIXELS
        };
        match comparison {
            Comparison::Screen => self.has_screen_changed(current),
            Comparison::Target(point) => target_changed(point),
            Comparison::Drag { from, to } => target_changed(from) || target_changed(to),
        }
    }

    fn has_screen_changed(&self, current: &Self) -> bool {
        let mut total_changes = 0;
        self.changed_pixels_per_tile(current).any(|changes| {
            total_changes += changes;
            changes >= LOCAL_CHANGED_PIXELS || total_changes >= SCREEN_CHANGED_PIXELS
        })
    }

    fn changed_pixels_per_tile(&self, current: &Self) -> impl Iterator<Item = usize> {
        let size = self.size;
        let spacing = COMPARISON_TILE_SIDE as usize;
        (0..size.height).step_by(spacing).flat_map(move |top| {
            (0..size.width).step_by(spacing).map(move |left| {
                self.count_changes(current, Region {
                    left,
                    top,
                    right: (left + COMPARISON_TILE_SIDE).min(size.width),
                    bottom: (top + COMPARISON_TILE_SIDE).min(size.height),
                })
            })
        })
    }

    fn count_changes(&self, current: &Self, region: Region) -> usize {
        let mut changed = 0;
        let stride = self.size.width as usize * RGB_CHANNELS;
        for y in region.top..region.bottom {
            let row = y as usize * stride;
            let start = row + region.left as usize * RGB_CHANNELS;
            let end = row + region.right as usize * RGB_CHANNELS;
            let before = self.pixels[start..end].chunks_exact(RGB_CHANNELS);
            let after = current.pixels[start..end].chunks_exact(RGB_CHANNELS);
            changed += before
                .zip(after)
                .filter(|(before, after)| {
                    before
                        .iter()
                        .zip(*after)
                        .any(|(before, after)| before.abs_diff(*after) > CHANNEL_DIFFERENCE)
                })
                .count();
        }
        changed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_conceals_the_marker_when_a_compared_region_can_contain_it() {
        for scale in [1., 1.25, 2.] {
            let screen = ScreenGeometry::new(2560, 1440, scale).unwrap();
            let marker = Region::marker(screen, (0.5, 0.5));
            let far = Point { x: 100., y: 150. };
            let near = Point { x: 796., y: 405. };
            assert!(Comparison::Screen.covers(marker, screen.image));
            assert!(!Comparison::Target(far).covers(marker, screen.image));
            assert!(Comparison::Target(near).covers(marker, screen.image));
            assert!(Comparison::Drag { from: far, to: near }.covers(marker, screen.image));
            assert!(Comparison::Drag { from: near, to: far }.covers(marker, screen.image));
            let edge = Region::marker(screen, (0.999, 0.999));
            assert!(Comparison::Target(Point { x: 1370., y: 760. }).covers(edge, screen.image));
        }
    }

    fn blank_frame(size: Size) -> Frame {
        Frame {
            size,
            pixels: vec![0; size.width as usize * size.height as usize * RGB_CHANNELS],
        }
    }

    struct CaptureRegion {
        left: u32,
        top: u32,
        width: u32,
        height: u32,
    }

    fn paint_region(frame: &mut Frame, CaptureRegion { left, top, width, height }: CaptureRegion) {
        for row in top..top + height {
            let start = (row * frame.size.width + left) as usize * RGB_CHANNELS;
            frame.pixels[start..start + width as usize * RGB_CHANNELS].fill(255);
        }
    }

    #[test]
    fn ignores_small_blinks_and_sees_a_change_where_the_panel_floats() {
        let geometry = ScreenGeometry::new(1920, 1080, 1.0).unwrap();
        let before = blank_frame(geometry.image);
        let mut after = blank_frame(geometry.image);
        paint_region(&mut after, CaptureRegion { left: 20, top: 400, width: 2, height: 20 });
        paint_region(&mut after, CaptureRegion { left: 50, top: 10, width: 25, height: 5 });
        assert!(!before.has_changed(&after, Comparison::Screen));
        paint_region(&mut after, CaptureRegion { left: 610, top: 15, width: 200, height: 100 });
        assert!(before.has_changed(&after, Comparison::Screen));
    }

    #[test]
    fn only_a_target_near_the_panel_needs_the_panel_out_of_the_frame() {
        let geometry = ScreenGeometry::new(1920, 1080, 1.0).unwrap();
        let panel = Region::floating_panel(geometry);
        let under_the_panel = Point { x: 960.0, y: 80.0 };
        let far_away = Point { x: 200.0, y: 900.0 };
        assert!(Comparison::Screen.covers(panel, geometry.image));
        assert!(Comparison::Target(under_the_panel).covers(panel, geometry.image));
        assert!(!Comparison::Target(far_away).covers(panel, geometry.image));
        assert!(Comparison::Drag { from: far_away, to: under_the_panel }.covers(panel, geometry.image));
    }

    #[test]
    fn checks_both_drag_targets_and_ignores_unrelated_regions() {
        let geometry = ScreenGeometry::new(1280, 800, 1.0).unwrap();
        let before = blank_frame(geometry.image);
        let mut after = blank_frame(geometry.image);
        let from = Point { x: 3.0, y: 3.0 };
        let to = Point { x: 660.0, y: 230.0 };
        paint_region(&mut after, CaptureRegion { left: 640, top: 240, width: 30, height: 30 });
        assert!(!before.has_changed(&after, Comparison::Target(from)));
        assert!(before.has_changed(&after, Comparison::Drag { from, to }));
    }
}
