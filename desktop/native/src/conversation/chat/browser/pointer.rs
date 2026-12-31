use super::*;

impl BrowserView {
    pub(super) fn send_mouse(&mut self, kind: &str, position: Point<Pixels>, details: Value) {
        let Some(page) = &mut self.page else { return };
        let mut params = json!({ "type": kind, "x": f32::from(position.x - self.viewport.origin.x), "y": f32::from(position.y - self.viewport.origin.y) });
        if let (Value::Object(params), Value::Object(details)) = (&mut params, details) {
            params.extend(details);
        }
        page.send("Input.dispatchMouseEvent", params);
    }

    pub(super) fn pressed(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        window.focus(&self.surface, cx);
        let Some(button) = mouse_button_name(event.button) else { return };
        let details = json!({ "button": button, "clickCount": event.click_count, "modifiers": modifier_flags(&event.modifiers) });
        self.send_mouse("mousePressed", event.position, details);
    }

    pub(super) fn released(&mut self, event: &MouseUpEvent) {
        let Some(button) = mouse_button_name(event.button) else { return };
        let details = json!({ "button": button, "clickCount": event.click_count, "modifiers": modifier_flags(&event.modifiers) });
        self.send_mouse("mouseReleased", event.position, details);
    }

    pub(super) fn moved(&mut self, event: &MouseMoveEvent) {
        let button = event.pressed_button.and_then(mouse_button_name);
        let details = json!({ "button": button.unwrap_or("none"), "buttons": u8::from(button == Some("left")), "modifiers": modifier_flags(&event.modifiers) });
        self.send_mouse("mouseMoved", event.position, details);
    }

    pub(super) fn scrolled(&mut self, event: &ScrollEvent) {
        let delta = event.delta.pixel_delta(px(WHEEL_LINE_HEIGHT));
        let details = json!({ "deltaX": -f32::from(delta.x), "deltaY": -f32::from(delta.y), "modifiers": modifier_flags(&event.modifiers) });
        self.send_mouse("mouseWheel", event.position, details);
    }
}
