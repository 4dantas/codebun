use super::protocol::{ErrorCode, Failure};

const MAX_IMAGE_SIDE: u32 = 1440;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Point {
    pub(super) x: f64,
    pub(super) y: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Size {
    pub(super) width: u32,
    pub(super) height: u32,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct ScreenGeometry {
    logical: Size,
    pub(super) image: Size,
    pixels_per_unit: f64,
}

impl ScreenGeometry {
    pub(super) fn new(width: i32, height: i32, pixels_per_unit: f64) -> Option<Self> {
        let logical = Size {
            width: u32::try_from(width).ok()?,
            height: u32::try_from(height).ok()?,
        };
        if width == 0 || height == 0 {
            return None;
        }
        let max_side = logical.width.max(logical.height);
        let reduce = |side| {
            (f64::from(side) * f64::from(MAX_IMAGE_SIDE.min(max_side)) / f64::from(max_side))
                .round()
                .max(1.0) as u32
        };
        let image = Size {
            width: reduce(logical.width),
            height: reduce(logical.height),
        };
        Some(Self {
            logical,
            image,
            pixels_per_unit,
        })
    }

    pub(super) fn validate_point(self, x: f64, y: f64) -> Result<Point, Failure> {
        if (0.0..f64::from(self.image.width)).contains(&x)
            && (0.0..f64::from(self.image.height)).contains(&y)
        {
            return Ok(Point { x, y });
        }
        Err(Failure::with_detail(
            ErrorCode::InvalidInput,
            "Coordinates outside the image",
        ))
    }

    pub(super) fn to_monitor_pixels(self, point: Point) -> Point {
        let scale = |position, logical_side, image_side| {
            position * f64::from(logical_side) / f64::from(image_side) * self.pixels_per_unit
        };
        Point {
            x: scale(point.x, self.logical.width, self.image.width),
            y: scale(point.y, self.logical.height, self.image.height),
        }
    }

    pub(super) fn to_image_size(self, logical: Size) -> Size {
        let scale = |side, image_side, logical_side| {
            (f64::from(side) * f64::from(image_side) / f64::from(logical_side)).ceil() as u32
        };
        Size {
            width: scale(logical.width, self.image.width, self.logical.width),
            height: scale(logical.height, self.image.height, self.logical.height),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scales_landscape_and_portrait_coordinates() {
        let screen = ScreenGeometry::new(2560, 1440, 1.0).unwrap();
        assert_eq!(
            screen.image,
            Size {
                width: 1440,
                height: 810
            }
        );
        assert_eq!(
            screen.to_monitor_pixels(Point { x: 720.0, y: 405.0 }),
            Point {
                x: 1280.0,
                y: 720.0
            }
        );
        let portrait = ScreenGeometry::new(1200, 1920, 1.5).unwrap();
        assert_eq!(
            portrait.image,
            Size {
                width: 900,
                height: 1440
            }
        );
        assert_eq!(
            portrait.to_monitor_pixels(Point { x: 450.0, y: 720.0 }),
            Point { x: 900.0, y: 1440.0 }
        );
    }

    #[test]
    fn keeps_small_screens_and_coordinates_in_bounds() {
        let screen = ScreenGeometry::new(640, 480, 1.0).unwrap();
        assert_eq!(
            screen.image,
            Size {
                width: 640,
                height: 480
            }
        );
        for x in [f64::NAN, f64::INFINITY, -0.01, 640.0] {
            assert!(screen.validate_point(x, 0.0).is_err());
        }
        assert!(screen.validate_point(639.99, 479.99).is_ok());
    }
}
