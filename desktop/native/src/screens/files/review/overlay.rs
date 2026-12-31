use crate::design::WindowScope;
use gpui_kit::component::input::{EditorState, RopeExt as _, Spacer};
use gpui_kit::*;

use super::patch::Hunk;
use super::round::locale;
use super::tab::{hunk_spacer, keep_hunk, undo_hunks};
use crate::design::i18n::pick;
use crate::screens::files::editor::FileTab;
use crate::design::theme::Theme;

struct Block {
    index: usize,
    top: Pixels,
    removed: Vec<ShapedLine>,
    buttons: [HunkButton; 2],
}

#[derive(Default)]
struct Layout {
    blocks: Vec<Block>,
    frame: Bounds<Pixels>,
    text_left: Pixels,
    scroll: Pixels,
    line: Pixels,
}

pub(in crate::screens::files) fn overlay(tab: &FileTab, cx: &mut Context<FileTab>) -> Option<AnyElement> {
    let editor = tab.editor.clone()?;
    let hunks = tab.review.hunks.clone();
    let lens_rows: Vec<_> = tab.code_lens_rows().collect();
    if hunks.is_empty() {
        return None;
    }
    let theme = Theme::global(cx).clone();
    let locale_code = locale(cx);
    let weak_tab = cx.entity().downgrade();
    let labels = [(pick(locale_code, "Manter", "Keep"), "Alt+Y"), (pick(locale_code, "Desfazer", "Undo"), "Alt+U")];
    let (prepaint_theme, paint_theme) = (theme.clone(), theme);
    let element = canvas(
        move |_, window, cx| lay_out_blocks(&editor, (&hunks, &lens_rows), OverlayLabels { labels, theme: &prepaint_theme, window }, cx),
        move |_, layout, window, cx| paint_blocks(OverlayPaint { layout, theme: &paint_theme, weak_tab: &weak_tab }, window, cx),
    )
    .absolute()
    .inset_0();
    Some(element.into_any_element())
}

struct OverlayLabels<'a> {
    labels: [(&'a str, &'a str); 2],
    theme: &'a Theme,
    window: &'a mut Window,
}

fn lay_out_blocks(
    editor: &Entity<EditorState>,
    (hunks, lens_rows): (&[Hunk], &[usize]),
    OverlayLabels { labels, theme, window }: OverlayLabels<'_>,
    cx: &App,
) -> Layout {
    let font = gpui_kit::font(theme.mono.clone());
    let state = editor.read(cx);
    let (Some(line), Some(frame), Some(origin)) = (state.line_height(), state.text_bounds(), state.text_origin_offset()) else {
        return Layout::default();
    };
    let rows = state.text().lines_len();
    let text_left = frame.origin.x + origin;
    let scroll = state.scroll_offset().x;
    let mut blocks = Vec::new();
    for (index, hunk) in hunks.iter().enumerate() {
        let spacer = hunk_spacer(hunk, rows);
        let has_lens = lens_rows.binary_search(&spacer.line()).is_ok();
        let Some(top) = block_top(state, &spacer, line, has_lens) else { continue };
        if top > frame.bottom() || top + line * spacer.rows() as f32 <= frame.top() {
            continue;
        }
        let removed = shape_removed_lines(hunk, &font, theme, window);
        let buttons = place_buttons(labels, ButtonPlacement { origin: point(text_left, top), line, font: &font, theme }, window);
        blocks.push(Block { index, top, removed, buttons });
    }
    Layout { blocks, frame, text_left, scroll, line }
}

struct OverlayPaint<'a> {
    layout: Layout,
    theme: &'a Theme,
    weak_tab: &'a WeakEntity<FileTab>,
}

fn paint_blocks(OverlayPaint { layout, theme, weak_tab }: OverlayPaint<'_>, window: &mut Window, cx: &mut App) {
    let Layout { blocks, frame, text_left, scroll, line } = layout;
    window.with_content_mask(Some(ContentMask { bounds: frame }), |window| {
        for block in blocks {
            paint_removed_lines(&block, RemovedLineLayout { frame, text_left, scroll, line, theme }, window, cx);
            for (which, button) in block.buttons.into_iter().enumerate() {
                let is_hovered = button.3.is_hovered(window);
                paint_button(&button, is_hovered, theme, WindowScope { window, cx });
                wire_button(ButtonHit { hitbox: button.3, which, index: block.index, is_hovered }, weak_tab, window);
            }
        }
    });
}

fn text_run(font: &Font, length: usize, color: Hsla, struck_color: Option<Hsla>) -> TextRun {
    TextRun {
        len: length,
        font: font.clone(),
        color,
        background_color: None,
        underline: None,
        strikethrough: struck_color.map(|color| StrikethroughStyle { thickness: px(1.), color: Some(color) }),
    }
}

fn block_top(state: &EditorState, spacer: &Spacer, line: Pixels, has_lens: bool) -> Option<Pixels> {
    if spacer.is_above() && has_lens {
        return state.row_bounds(spacer.line()).map(|row| row.top() - line * (spacer.rows() + 1) as f32);
    }
    if spacer.is_above() {
        spacer
            .line()
            .checked_sub(1)
            .and_then(|row| state.row_bounds(row))
            .map(|row| row.bottom())
            .or_else(|| state.row_bounds(spacer.line()).map(|row| row.top() - line * spacer.rows() as f32))
    } else {
        state.row_bounds(spacer.line()).map(|row| row.bottom())
    }
}

fn shape_removed_lines(hunk: &Hunk, font: &Font, theme: &Theme, window: &mut Window) -> Vec<ShapedLine> {
    hunk
        .removed
        .split_inclusive('\n')
        .map(|text| {
            let text: SharedString = text.trim_end_matches(['\n', '\r']).replace('\t', "    ").into();
            window.text_system().shape_line(text.clone(), theme.text_code.size, &[text_run(font, text.len(), theme.muted, Some(theme.error.opacity(0.7)))], None)
        })
        .collect()
}

type HunkButton = (Bounds<Pixels>, ShapedLine, Pixels, Hitbox);

struct ButtonPlacement<'a> {
    origin: Point<Pixels>,
    line: Pixels,
    font: &'a Font,
    theme: &'a Theme,
}

fn place_buttons(
    labels: [(&str, &str); 2],
    ButtonPlacement { origin, line, font, theme }: ButtonPlacement<'_>,
    window: &mut Window,
) -> [HunkButton; 2] {
    let mut x = origin.x;
    labels.map(|(label, keys)| {
        let text: SharedString = format!("{label}  {keys}").into();
        let shaped = window.text_system().shape_line(
            text.clone(),
            theme.text_xs.size,
            &[text_run(font, label.len() + 2, theme.fg, None), text_run(font, keys.len(), theme.subtle, None)],
            None,
        );
        let bounds = Bounds::new(point(x, origin.y + px(1.)), size(shaped.width + px(12.), line - px(2.)));
        x += bounds.size.width + px(6.);
        let hitbox = window.insert_hitbox(bounds, HitboxBehavior::BlockMouse);
        let keys_offset = shaped.x_for_index(label.len() + 2);
        (bounds, shaped, keys_offset, hitbox)
    })
}

struct RemovedLineLayout<'a> {
    frame: Bounds<Pixels>,
    text_left: Pixels,
    scroll: Pixels,
    line: Pixels,
    theme: &'a Theme,
}

fn paint_removed_lines(
    block: &Block,
    RemovedLineLayout { frame, text_left, scroll, line, theme }: RemovedLineLayout<'_>,
    window: &mut Window,
    cx: &mut App,
) {
    let lines = block.removed.len() as f32;
    window.paint_quad(fill(
        Bounds::new(point(frame.left(), block.top + line), size(frame.size.width, line * lines)),
        theme.error.opacity(0.10),
    ));
    let text_area = Bounds::from_corners(point(text_left, frame.top()), frame.bottom_right());
    window.with_content_mask(Some(ContentMask { bounds: text_area }), |window| {
        for (row, shaped) in block.removed.iter().enumerate() {
            let position = point(text_left + scroll, block.top + line * (row + 1) as f32);
            let _ = shaped.paint(position, line, TextAlign::Left, None, window, cx);
        }
    });
}

fn paint_button(button: &HunkButton, is_hovered: bool, theme: &Theme, WindowScope { window, cx }: WindowScope<'_, App>) {
    let (bounds, shaped, keys_offset, _) = button;
    let (bounds, keys_offset) = (*bounds, *keys_offset);
    window.paint_quad(fill(bounds, if is_hovered { theme.hover } else { theme.raised }).corner_radii(theme.radius_sm));
    let y = bounds.top() + (bounds.size.height - theme.text_xs.line) / 2.;
    let badge = Bounds::new(
        point(bounds.left() + px(6.) + keys_offset - px(3.), bounds.top() + px(1.)),
        size(shaped.width - keys_offset + px(6.), bounds.size.height - px(2.)),
    );
    window.paint_quad(quad(badge, theme.radius_sm, theme.hover, px(1.), theme.line, BorderStyle::default()));
    let _ = shaped.paint(point(bounds.left() + px(6.), y), theme.text_xs.line, TextAlign::Left, None, window, cx);
}

struct ButtonHit {
    hitbox: Hitbox,
    which: usize,
    index: usize,
    is_hovered: bool,
}

fn wire_button(ButtonHit { hitbox, which, index, is_hovered }: ButtonHit, weak_tab: &WeakEntity<FileTab>, window: &mut Window) {
    window.set_cursor_style(CursorStyle::PointingHand, &hitbox);
    let weak_tab = weak_tab.clone();
    let click_target = hitbox.clone();
    window.on_mouse_event(move |event: &MouseDownEvent, phase, window, cx| {
        if phase != DispatchPhase::Bubble || event.button != MouseButton::Left || !click_target.is_hovered(window) {
            return;
        }
        cx.stop_propagation();
        let _ = weak_tab.update(cx, |tab, cx| match which {
            0 => keep_hunk(tab, index, cx),
            _ => undo_hunks(tab, index..index + 1, window, cx),
        });
    });
    window.on_mouse_event(move |_: &MouseMoveEvent, phase, window, _| {
        if phase == DispatchPhase::Bubble && hitbox.is_hovered(window) != is_hovered {
            window.refresh();
        }
    });
}
