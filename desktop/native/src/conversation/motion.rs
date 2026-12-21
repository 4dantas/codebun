use gpui_kit::*;

const STATUS_FADE: std::time::Duration = std::time::Duration::from_millis(160);
const INITIAL_OPACITY: f32 = 0.55;

pub(super) fn reveal(content: Div, key: impl Into<ElementId>, cx: &App) -> AnyElement {
    if cx.reduce_motion() {
        return content.into_any_element();
    }
    content.with_animation(key, Animation::new(STATUS_FADE), |layer, phase| {
        layer.opacity(INITIAL_OPACITY + (1. - INITIAL_OPACITY) * phase)
    }).into_any_element()
}
