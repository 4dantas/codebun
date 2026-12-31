use super::*;

impl TerminalScreen {
    pub(super) fn terminal_grid(&self, window: &Window, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let theme = Theme::global(cx);
        let palette = Palette::new(theme);
        let face = Face::new(theme);
        let focused = self.focus.is_focused(window);
        let hover = self.hover.clone();
        let link = theme.info;
        let this = cx.entity().downgrade();
        let input = (self.focus.clone(), cx.entity());
        canvas(
            move |bounds, window, cx| {
                let cell = face.cell(window);
                this.update(cx, |this, cx| {
                    this.fit_to_bounds(bounds, cell, cx);
                    this.emulator.frame(&palette, focused)
                })
                .ok()
                .map(|frame| (frame, cell, face, palette))
            },
            move |bounds, prepared, window, cx| {
                window.handle_input(&input.0, ElementInputHandler::new(bounds, input.1.clone()), cx);
                if let Some((frame, cell, face, palette)) = prepared {
                    paint(
                        TerminalPaint { origin: bounds.origin, frame: &frame, cell, face: &face, palette: &palette },
                        window,
                        cx,
                    );
                    for (row, cols) in hover.iter().flat_map(|(spans, _)| spans) {
                        let origin =
                            bounds.origin + point(cell.width * cols.start as f32, cell.height * (*row + 1) as f32 - px(1.));
                        window.paint_quad(fill(Bounds::new(origin, size(cell.width * cols.len() as f32, px(1.))), link));
                    }
                }
            },
        )
        .size_full()
    }
}

pub(super) fn paint(TerminalPaint { origin, frame, cell, face, palette }: TerminalPaint<'_>, window: &mut Window, cx: &mut App) {
    let at = |col: usize, row: usize| origin + point(cell.width * col as f32, cell.height * row as f32);
    for (y, row) in frame.rows.iter().enumerate() {
        for (cols, color) in &row.backgrounds {
            window.paint_quad(fill(Bounds::new(at(cols.start, y), size(cell.width * cols.len() as f32, cell.height)), *color));
        }
    }
    if let Some((col, row, caret)) = frame.caret {
        let bounds = Bounds::new(at(col, row), cell);
        let bar = |w: Pixels, h: Pixels, bottom: bool| {
            let y = if bottom { cell.height - h } else { px(0.) };
            fill(Bounds::new(bounds.origin + point(px(0.), y), size(w, h)), palette.cursor)
        };
        let quad = match caret {
            Caret::Block => None,
            Caret::Beam => Some(bar(px(2.), cell.height, false)),
            Caret::Underline => Some(bar(cell.width, px(2.), true)),
            Caret::Hollow => Some(outline(bounds, palette.cursor, BorderStyle::Solid)),
        };
        if let Some(quad) = quad {
            window.paint_quad(quad);
        }
    }
    for (y, row) in frame.rows.iter().enumerate() {
        if row.text.trim_end().is_empty() {
            continue;
        }
        let runs: Vec<TextRun> = row
            .runs
            .iter()
            .map(|run| TextRun {
                len: run.len,
                font: Font {
                    weight: if run.bold { FontWeight::MEDIUM } else { FontWeight::NORMAL },
                    style: if run.italic { FontStyle::Italic } else { FontStyle::Normal },
                    ..face.font.clone()
                },
                color: run.fg,
                background_color: None,
                underline: run.underline.then_some(UnderlineStyle { thickness: px(1.), color: Some(run.fg), wavy: false }),
                strikethrough: run.strike.then_some(StrikethroughStyle { thickness: px(1.), color: Some(run.fg) }),
            })
            .collect();
        let line = window.text_system().shape_line(row.text.clone().into(), face.size, &runs, Some(cell.width));
        let _ = line.paint(at(0, y), cell.height, TextAlign::Left, None, window, cx);
    }
}
