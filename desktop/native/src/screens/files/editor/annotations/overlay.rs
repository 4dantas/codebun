use crate::design::WindowScope;
use crate::screens::files::blame::InlineFeatures;
use std::collections::BTreeMap;
use std::rc::Rc;

use gpui_kit::component::input::{EditorState, RopeExt as _};
use gpui_kit::*;

use super::{Annotations, FileTab};
use crate::design::theme::Theme;
use crate::screens::files::{EditorPreferences, blame};

const LABEL_GAP: Pixels = px(12.);

#[derive(Clone, Copy)]
enum AnnotationTarget {
    Lens { row: usize, index: usize },
    Hint { row: usize, index: usize },
}

struct Label {
    target: AnnotationTarget,
    text: ShapedLine,
    origin: Point<Pixels>,
    hitbox: Option<Hitbox>,
}

struct Layout {
    frame: Bounds<Pixels>,
    height: Pixels,
    labels: Vec<Label>,
}

pub(in crate::screens::files::editor) fn annotation_overlay(tab: &FileTab, cx: &Context<FileTab>) -> Option<AnyElement> {
    let editor = tab.editor.clone()?;
    let annotations = tab.annotations.visible.clone();
    if annotations.lenses.is_empty() && annotations.hints.is_empty() {
        return None;
    }
    let blame = tab.git.as_ref().map(|(git, _)| git.clone());
    let painter_annotations = annotations.clone();
    let weak_tab = cx.entity().downgrade();
    Some(
        canvas(
            move |_, window, cx| {
                let show_diagnostics =
                    !cx.try_global::<EditorPreferences>().is_some_and(|preferences| preferences.hide_error_lens);
                let label_ends = blame::inline_label_ends(
                    editor.read(cx),
                    InlineFeatures { git: blame.as_ref().map(|git| git.read(cx)), show_diagnostics },
                    window,
                    cx,
                );
                layout(editor.read(cx), InlineLabels { annotations: &annotations, label_ends: &label_ends }, window, cx)
            },
            move |_, layout, window, cx| {
                if let Some(layout) = layout {
                    paint_layout(layout, &weak_tab, &painter_annotations, WindowScope { window, cx });
                }
            },
        )
        .absolute()
        .inset_0()
        .into_any_element(),
    )
}

struct LabelLayout<'a> {
    frame: Bounds<Pixels>,
    height: Pixels,
    theme: &'a Theme,
}

impl LabelLayout<'_> {
    fn shape(&self, text: &str, window: &mut Window) -> ShapedLine {
        let style = TextRun {
            len: text.len(),
            font: font(self.theme.mono.clone()),
            color: self.theme.muted,
            background_color: None,
            underline: None,
            strikethrough: None,
        };
        window
            .text_system()
            .shape_line(text.to_owned().into(), self.theme.text_xs.size, &[style], None)
    }

    fn place(&self, text: ShapedLine, origin: Point<Pixels>, target: AnnotationTarget, window: &mut Window) -> Label {
        let bounds = Bounds::new(origin, size(text.width, self.height)).intersect(&self.frame);
        let hitbox = (bounds.size.width > px(0.) && bounds.size.height > px(0.)).then(|| window.insert_hitbox(bounds, HitboxBehavior::Normal));
        Label {
            target,
            text,
            origin,
            hitbox,
        }
    }
}

struct InlineLabels<'a> {
    annotations: &'a Annotations,
    label_ends: &'a BTreeMap<usize, Pixels>,
}

fn layout(
    editor: &EditorState,
    InlineLabels { annotations, label_ends }: InlineLabels<'_>,
    window: &mut Window,
    cx: &App,
) -> Option<Layout> {
    let rows = editor.visible_row_range()?;
    let frame = editor.text_bounds()?;
    let height = editor.line_height()?;
    let text_left = frame.left() + editor.text_origin_offset()?;
    let label_layout = LabelLayout {
        frame,
        height,
        theme: Theme::global(cx),
    };
    let mut labels = Vec::new();
    for (&row, lenses) in annotations.lenses.range(rows.clone()) {
        let Some(bounds) = editor.row_bounds(row) else { continue };
        let mut origin = point(text_left, bounds.top() - height);
        for (index, lens) in lenses.iter().enumerate() {
            if index > 0 {
                let separator = label_layout.shape(" · ", window);
                let width = separator.width;
                labels.push(Label {
                    target: AnnotationTarget::Lens { row, index },
                    origin,
                    hitbox: None,
                    text: separator,
                });
                origin.x += width;
            }
            let text = label_layout.shape(&lens.title, window);
            let width = text.width;
            labels.push(label_layout.place(text, origin, AnnotationTarget::Lens { row, index }, window));
            origin.x += width;
        }
    }
    for (&row, hints) in annotations.hints.range(rows) {
        let end = editor.text().line_end_offset(row);
        let Some(caret) = editor.range_to_bounds(&(end..end)) else { continue };
        let x = label_ends.get(&row).copied().unwrap_or(caret.right());
        let mut origin = point(x + LABEL_GAP, caret.top());
        for (index, hint) in hints.iter().enumerate() {
            let text = label_layout.shape(&hint.label, window);
            let width = text.width;
            labels.push(label_layout.place(text, origin, AnnotationTarget::Hint { row, index }, window));
            origin.x += width + LABEL_GAP;
        }
    }
    Some(Layout { frame, height, labels })
}

fn paint_layout(
    layout: Layout,
    tab: &WeakEntity<FileTab>,
    annotations: &Rc<Annotations>,
    WindowScope { window, cx }: WindowScope<'_, App>,
) {
    window.with_content_mask(Some(ContentMask { bounds: layout.frame }), |window| {
        for label in layout.labels {
            if let Some(hitbox) = label.hitbox {
                wire_label(LabelLink { hitbox, target: label.target }, tab, annotations, window);
            }
            let _ = label.text.paint(label.origin, layout.height, TextAlign::Left, None, window, cx);
        }
    });
}

struct LabelLink {
    hitbox: Hitbox,
    target: AnnotationTarget,
}

fn wire_label(
    LabelLink { hitbox, target }: LabelLink,
    tab: &WeakEntity<FileTab>,
    annotations: &Rc<Annotations>,
    window: &mut Window,
) {
    let is_lens = matches!(target, AnnotationTarget::Lens { .. });
    if is_lens
        || matches!(target, AnnotationTarget::Hint { row, index } if annotations.hints[&row][index].raw["textEdits"].is_array()
        || !annotations.hints[&row][index].raw["data"].is_null())
    {
        window.set_cursor_style(CursorStyle::PointingHand, &hitbox);
    }
    let tab = tab.clone();
    let annotations = annotations.clone();
    window.on_mouse_event(move |event: &MouseDownEvent, phase, window, cx| {
        if phase != DispatchPhase::Bubble || event.button != MouseButton::Left || !hitbox.is_hovered(window) {
            return;
        }
        cx.stop_propagation();
        let _ = tab.update(cx, |tab, cx| {
            if !Rc::ptr_eq(&tab.annotations.visible, &annotations) {
                return;
            }
            match target {
                AnnotationTarget::Lens { row, index } if event.click_count == 1 => tab.activate_lens(&annotations.lenses[&row][index], window, cx),
                AnnotationTarget::Hint { row, index } if event.click_count == 2 => tab.apply_hint(&annotations.hints[&row][index], window, cx),
                _ => {}
            }
        });
    });
}
