use super::*;

pub(super) fn style_sample(sample: StyleSample, ink: Hsla) -> impl IntoElement {
    canvas(|_, _, _| (), move |bounds, _, window, _| {
        let at = |x, y| bounds.origin + point(px(x), px(y));
        let width = match sample { StyleSample::Width(width) => width, _ => 1.5 };
        let mut path = PathBuilder::stroke(px(width));
        match sample {
            StyleSample::Fill(2) => {
                window.paint_quad(fill(Bounds::new(at(4., 2.), size(px(17.), px(12.))), ink));
                return;
            }
            StyleSample::Fill(pattern) => {
                draw_fill_pattern(&mut path, pattern, at);
            }
            StyleSample::Alignment(anchor) => {
                for (height, length) in [(3., 18.), (8., 12.), (13., 16.)] {
                    let left = 4. + (18. - length) * anchor;
                    path.move_to(at(left, height));
                    path.line_to(at(left + length, height));
                }
            }
            StyleSample::Width(_) => {
                path.move_to(at(2., 8.));
                path.line_to(at(24., 8.));
            }
            StyleSample::Roughness(amplitude) => {
                path.move_to(at(1., 9.));
                for step in 1..=24 {
                    let x = step as f32;
                    path.line_to(at(x, 9. - x * 0.1 + (x * 0.48).sin() * amplitude));
                }
            }
        }
        if let Ok(path) = path.build() { window.paint_path(path, ink); }
    }).w(px(26.)).h(px(16.))
}

fn draw_fill_pattern(path: &mut PathBuilder, pattern: usize, at: impl Fn(f32, f32) -> Point<Pixels>) {
    for offset in [0., 4., 8., 12.] {
        path.move_to(at(4. + offset, 13.));
        path.line_to(at(9. + offset, 3.));
        if pattern == 1 {
            path.move_to(at(4. + offset, 3.));
            path.line_to(at(9. + offset, 13.));
        }
    }
}
