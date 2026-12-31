use super::*;

impl TerminalScreen {
    pub(super) fn cell_at(&self, position: Point<Pixels>) -> Option<(usize, usize, Side)> {
        let (origin, cell) = self.grid_geometry?;
        let x = (position.x - origin.x).max(px(0.));
        let y = (position.y - origin.y).max(px(0.));
        let col = (x / cell.width).floor() as usize;
        let side = if (x / cell.width).fract() > 0.5 { Side::Right } else { Side::Left };
        Some((col, (y / cell.height).floor() as usize, side))
    }

    pub(super) fn forwards_mouse_to_process(&self, modifiers: Modifiers) -> bool {
        !self.has_exited && !modifiers.shift && self.emulator.mode().intersects(TermMode::MOUSE_MODE)
    }

    pub(super) fn report(
        &self,
        button: u8,
        (col, row): (usize, usize),
        MouseState { pressed, m }: MouseState,
        cx: &mut Context<Self>,
    ) {
        let size = self.emulator.size();
        let mods = keys::Mods { ctrl: m.control, alt: m.alt, shift: m.shift };
        let sgr = self.emulator.mode().contains(TermMode::SGR_MOUSE);
        let (col, row) = (col.min(size.cols - 1), row.min(size.rows - 1));
        if let Some(data) = keys::mouse_report(MouseInput { button, col, row, pressed, mods }, sgr) {
            self.write(data, cx);
        }
    }

    pub(super) fn mouse_down(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        window.focus(&self.focus, cx);
        let Some((col, row, side)) = self.cell_at(event.position) else { return };
        let button = match event.button {
            MouseButton::Left => 0,
            MouseButton::Middle => 1,
            MouseButton::Right => 2,
            _ => return,
        };
        if self.forwards_mouse_to_process(event.modifiers) {
            self.last_mouse_report = (Some(button), Some((col, row)));
            self.report(button, (col, row), MouseState { pressed: true, m: event.modifiers }, cx);
            return;
        }
        match event.button {
            MouseButton::Left => {}
            MouseButton::Middle => {
                #[cfg(target_os = "linux")]
                self.paste_clipboard(cx.read_from_primary(), cx);
                return;
            }
            _ => return,
        }
        let point = self.emulator.grid_point_at(col, row);
        self.pressed_link = (event.click_count == 1 && !event.modifiers.shift)
            .then(|| self.emulator.link_at(point).map(|(_, url)| url))
            .flatten();
        if event.modifiers.shift && self.emulator.selected_text().is_some() {
            self.emulator.extend(point, side);
        } else {
            self.emulator.select(point, side, event.click_count);
        }
        self.selecting = true;
        cx.notify();
    }

    pub(super) fn mouse_move(&mut self, event: &MouseMoveEvent, _: &mut Window, cx: &mut Context<Self>) {
        let Some((col, row, side)) = self.cell_at(event.position) else { return };
        if self.forwards_mouse_to_process(event.modifiers) {
            let mode = self.emulator.mode();
            let held = self.last_mouse_report.0.filter(|_| event.pressed_button.is_some());
            let wanted = mode.contains(TermMode::MOUSE_MOTION) || (held.is_some() && mode.contains(TermMode::MOUSE_DRAG));
            if wanted && self.last_mouse_report.1 != Some((col, row)) {
                self.last_mouse_report.1 = Some((col, row));
                self.report(32 + held.unwrap_or(3), (col, row), MouseState { pressed: true, m: event.modifiers }, cx);
            }
            return;
        }
        let point = self.emulator.grid_point_at(col, row);
        if self.selecting && event.dragging() {
            self.pressed_link = None;
            self.emulator.extend(point, side);
            cx.notify();
            return;
        }
        let hover = self.emulator.link_at(point);
        if hover != self.hover {
            self.hover = hover;
            cx.notify();
        }
    }

    pub(super) fn mouse_up(&mut self, event: &MouseUpEvent, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(button) = self.last_mouse_report.0.take() {
            if let Some((col, row, _)) = self.cell_at(event.position) {
                self.report(button, (col, row), MouseState { pressed: false, m: event.modifiers }, cx);
            }
            return;
        }
        if !std::mem::take(&mut self.selecting) {
            return;
        }
        if !self.copy_selection(cx) {
            self.emulator.clear_selection();
            if let Some(url) = self.pressed_link.take() {
                self.open_link(url, window, cx);
            }
        }
        cx.notify();
    }

    pub(super) fn open_link(&self, url: String, window: &mut Window, cx: &mut Context<Self>) {
        if links::is_web_url(&url) {
            crate::shell::open_external(&self.model, &url, window, cx).detach();
            return;
        }
        let terminals = self.model.read(cx).store.snapshot["terminals"].as_array();
        let cwd = terminals
            .and_then(|all| all.iter().find(|t| t["id"] == self.id.as_str()))
            .and_then(|t| t["cwd"].as_str())
            .map(str::to_owned);
        links::open_file(&url, cwd, &self.model, cx);
    }

    pub fn clear(&mut self, cx: &mut Context<Self>) {
        if !self.is_output_replayed {
            self.is_clear_pending = true;
            return;
        }
        self.emulator.clear_keeping_cursor_line();
        cx.notify();
    }

    pub(super) fn wheel(&mut self, event: &ScrollEvent, _: &mut Window, cx: &mut Context<Self>) {
        let Some((_, cell)) = self.grid_geometry else { return };
        self.pending_wheel_distance += event.delta.pixel_delta(cell.height).y;
        let lines = (self.pending_wheel_distance / cell.height).trunc() as i32;
        if lines == 0 {
            return;
        }
        self.pending_wheel_distance -= cell.height * lines as f32;
        let mode = self.emulator.mode();
        if self.forwards_mouse_to_process(event.modifiers) {
            if let Some((col, row, _)) = self.cell_at(event.position) {
                let button = if lines > 0 { 64 } else { 65 };
                for _ in 0..lines.unsigned_abs() {
                    self.report(button, (col, row), MouseState { pressed: true, m: event.modifiers }, cx);
                }
            }
            return;
        }
        if mode.contains(TermMode::ALT_SCREEN | TermMode::ALTERNATE_SCROLL) && !mode.intersects(TermMode::MOUSE_MODE) {
            let key = if lines > 0 { "up" } else { "down" };
            let arrow =
                keys::key_sequence(key, None, keys::Mods::default(), mode.contains(TermMode::APP_CURSOR)).unwrap_or_default();
            self.write(arrow.repeat(lines.unsigned_abs() as usize), cx);
        } else {
            self.emulator.scroll(lines);
        }
        cx.notify();
    }
}
