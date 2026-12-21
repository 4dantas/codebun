use std::ops::Range;

use alacritty_terminal::index::Side;
use alacritty_terminal::term::TermMode;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::json;

use super::emulator::{Caret, Emulator, Frame, Palette, Size as Cells};
use super::{keys, links};
use crate::design::key_badge::is_terminal_toggle_key;
use crate::host::model::{Model, ModelEvent};
use crate::design::theme::Theme;

actions!(codebun_terminal, [SendTab, SendBackTab, SendInterrupt]);

pub fn bind_keys(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new("tab", SendTab, Some("Terminal")),
        KeyBinding::new("shift-tab", SendBackTab, Some("Terminal")),
        KeyBinding::new("ctrl-c", SendInterrupt, Some("Terminal")),
    ]);
}

pub struct CycleTab(pub i32);

pub struct TerminalScreen {
    pub id: String,
    model: Entity<Model>,
    emulator: Emulator,
    pub focus: FocusHandle,
    is_output_replayed: bool,
    is_clear_pending: bool,
    has_exited: bool,
    grid_geometry: Option<(Point<Pixels>, Size<Pixels>)>,
    selecting: bool,
    pressed_link: Option<String>,
    last_mouse_report: (Option<u8>, Option<(usize, usize)>),
    hover: Option<(Vec<(usize, Range<usize>)>, String)>,
    pending_wheel_distance: Pixels,
    _subscriptions: [Subscription; 3],
}

impl EventEmitter<CycleTab> for TerminalScreen {}

impl TerminalScreen {
    pub fn new(id: String, model: Entity<Model>, cells: Cells, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus = cx.focus_handle();
        let focused = cx.on_focus(&focus, window, |_, _, cx| cx.notify());
        let blurred = cx.on_blur(&focus, window, |_, _, cx| cx.notify());
        let terminal_output = cx.subscribe(&model, |this: &mut Self, _, event: &ModelEvent, cx| {
            if let ModelEvent::Other(name, payload) = event
                && name == "terminalData"
                && this.is_output_replayed
                && payload["id"].as_str() == Some(this.id.as_str())
                && let Some(output_text) = payload["outputText"].as_str()
            {
                this.output(output_text, cx);
            }
        });
        let attach = model.read(cx).call("terminalAttach", json!({ "id": id }), cx);
        cx.spawn(async move |this, cx| {
            let earlier = attach.await.ok().and_then(|value| value.as_str().map(str::to_owned)).unwrap_or_default();
            let _ = this.update(cx, |this, cx| {
                this.output(&earlier, cx);
                if this.has_exited {
                    this.emulator.feed(b"\x1b[?25l");
                }
                this.is_output_replayed = true;
                if std::mem::take(&mut this.is_clear_pending) {
                    this.clear(cx);
                }
                this.send_size(cx);
            });
        })
        .detach();
        Self {
            id,
            model,
            emulator: Emulator::new(cells),
            focus,
            is_output_replayed: false,
            is_clear_pending: false,
            has_exited: false,
            grid_geometry: None,
            selecting: false,
            pressed_link: None,
            last_mouse_report: (None, None),
            hover: None,
            pending_wheel_distance: px(0.),
            _subscriptions: [terminal_output, focused, blurred],
        }
    }

    fn output(&mut self, data: &str, cx: &mut Context<Self>) {
        self.emulator.feed(data.as_bytes());
        for reply in self.emulator.take_replies() {
            self.write(reply, cx);
        }
        cx.notify();
    }

    pub fn mark_exited(&mut self, cx: &mut Context<Self>) {
        if !self.has_exited {
            self.has_exited = true;
            self.emulator.feed(b"\x1b[?25l");
            cx.notify();
        }
    }

    fn write(&self, data: String, cx: &mut Context<Self>) {
        if !self.has_exited {
            self.model.read(cx).call("terminalWrite", json!({ "id": self.id, "inputText": data }), cx).detach();
        }
    }

    fn send_size(&self, cx: &mut Context<Self>) {
        let Cells { cols, rows } = self.emulator.size();
        super::LAST_FITTED_SIZE.set((cols, rows));
        self.model
            .read(cx)
            .call("terminalResize", json!({ "id": self.id, "cols": cols, "rows": rows }), cx)
            .detach();
    }

    fn fit_to_bounds(&mut self, bounds: Bounds<Pixels>, cell: Size<Pixels>, cx: &mut Context<Self>) {
        self.grid_geometry = Some((bounds.origin, cell));
        if bounds.size.width < cell.width || bounds.size.height < cell.height {
            return;
        }
        let cells = Cells {
            cols: (bounds.size.width / cell.width).floor() as usize,
            rows: (bounds.size.height / cell.height).floor() as usize,
        };
        if self.emulator.resize(cells) && self.is_output_replayed {
            self.hover = None;
            self.send_size(cx);
        }
    }

    fn copy_selection(&self, cx: &mut App) -> bool {
        let Some(text) = self.emulator.selected_text() else { return false };
        let clipboard = ClipboardItem::new_string(text);
        #[cfg(target_os = "linux")]
        let primary = clipboard.clone();
        cx.write_to_clipboard(clipboard);
        #[cfg(target_os = "linux")]
        cx.write_to_primary(primary);
        true
    }

    fn paste_clipboard(&mut self, clipboard: Option<ClipboardItem>, cx: &mut Context<Self>) {
        let Some(text) = clipboard.and_then(|item| item.text()) else { return };
        let bracketed = self.emulator.mode().contains(TermMode::BRACKETED_PASTE);
        self.send_user_input(keys::paste_sequence(&text, bracketed), cx);
    }

    fn send_user_input(&mut self, data: String, cx: &mut Context<Self>) {
        if self.has_exited {
            return;
        }
        self.emulator.scroll_to_bottom();
        self.emulator.clear_selection();
        self.write(data, cx);
        cx.notify();
    }

    fn key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let stroke = &event.keystroke;
        let modifiers = stroke.modifiers;
        let key = stroke.key.as_str();
        match (modifiers.control, modifiers.shift, key) {
            (true, true, "c") => {
                self.copy_selection(cx);
            }
            (true, true, "v") | (false, true, "insert") => self.paste_clipboard(cx.read_from_clipboard(), cx),
            (false, true, "pageup" | "pagedown") if !self.emulator.mode().contains(TermMode::ALT_SCREEN) => {
                let page = self.emulator.size().rows.saturating_sub(1).max(1) as i32;
                self.emulator.scroll(if key == "pageup" { page } else { -page });
                cx.notify();
            }
            (true, _, key) if is_terminal_toggle_key(key) => self.model.update(cx, |m, cx| m.set_ui(cx, |ui| ui.panel = false)),
            (true, _, "pagedown") => cx.emit(CycleTab(1)),
            (true, _, "pageup") => cx.emit(CycleTab(-1)),
            _ => {
                let mods = keys::Mods { ctrl: modifiers.control, alt: modifiers.alt, shift: modifiers.shift };
                let app_cursor = self.emulator.mode().contains(TermMode::APP_CURSOR);
                match keys::key_sequence(key, stroke.key_char.as_deref(), mods, app_cursor) {
                    Some(data) if !modifiers.platform => self.send_user_input(data, cx),
                    _ => return,
                }
            }
        }
        window.prevent_default();
        cx.stop_propagation();
    }

    fn cell_at(&self, position: Point<Pixels>) -> Option<(usize, usize, Side)> {
        let (origin, cell) = self.grid_geometry?;
        let x = (position.x - origin.x).max(px(0.));
        let y = (position.y - origin.y).max(px(0.));
        let col = (x / cell.width).floor() as usize;
        let side = if (x / cell.width).fract() > 0.5 { Side::Right } else { Side::Left };
        Some((col, (y / cell.height).floor() as usize, side))
    }

    fn forwards_mouse_to_process(&self, modifiers: Modifiers) -> bool {
        !self.has_exited && !modifiers.shift && self.emulator.mode().intersects(TermMode::MOUSE_MODE)
    }

    fn report(&self, button: u8, (col, row): (usize, usize), pressed: bool, m: Modifiers, cx: &mut Context<Self>) {
        let size = self.emulator.size();
        let mods = keys::Mods { ctrl: m.control, alt: m.alt, shift: m.shift };
        let sgr = self.emulator.mode().contains(TermMode::SGR_MOUSE);
        let (col, row) = (col.min(size.cols - 1), row.min(size.rows - 1));
        if let Some(data) = keys::mouse_report(button, col, row, pressed, mods, sgr) {
            self.write(data, cx);
        }
    }

    fn mouse_down(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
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
            self.report(button, (col, row), true, event.modifiers, cx);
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

    fn mouse_move(&mut self, event: &MouseMoveEvent, _: &mut Window, cx: &mut Context<Self>) {
        let Some((col, row, side)) = self.cell_at(event.position) else { return };
        if self.forwards_mouse_to_process(event.modifiers) {
            let mode = self.emulator.mode();
            let held = self.last_mouse_report.0.filter(|_| event.pressed_button.is_some());
            let wanted = mode.contains(TermMode::MOUSE_MOTION) || (held.is_some() && mode.contains(TermMode::MOUSE_DRAG));
            if wanted && self.last_mouse_report.1 != Some((col, row)) {
                self.last_mouse_report.1 = Some((col, row));
                self.report(32 + held.unwrap_or(3), (col, row), true, event.modifiers, cx);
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

    fn mouse_up(&mut self, event: &MouseUpEvent, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(button) = self.last_mouse_report.0.take() {
            if let Some((col, row, _)) = self.cell_at(event.position) {
                self.report(button, (col, row), false, event.modifiers, cx);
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

    fn open_link(&self, url: String, window: &mut Window, cx: &mut Context<Self>) {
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

    fn wheel(&mut self, event: &ScrollEvent, _: &mut Window, cx: &mut Context<Self>) {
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
                    self.report(button, (col, row), true, event.modifiers, cx);
                }
            }
            return;
        }
        if mode.contains(TermMode::ALT_SCREEN | TermMode::ALTERNATE_SCROLL) && !mode.intersects(TermMode::MOUSE_MODE) {
            let key = if lines > 0 { "up" } else { "down" };
            let arrow = keys::key_sequence(key, None, keys::Mods::default(), mode.contains(TermMode::APP_CURSOR)).unwrap_or_default();
            self.write(arrow.repeat(lines.unsigned_abs() as usize), cx);
        } else {
            self.emulator.scroll(lines);
        }
        cx.notify();
    }
}

impl EntityInputHandler for TerminalScreen {
    fn text_for_range(&mut self, _: Range<usize>, _: &mut Option<Range<usize>>, _: &mut Window, _: &mut Context<Self>) -> Option<String> {
        None
    }

    fn selected_text_range(&mut self, _: bool, _: &mut Window, _: &mut Context<Self>) -> Option<UTF16Selection> {
        Some(UTF16Selection { range: 0..0, reversed: false })
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        None
    }

    fn unmark_text(&mut self, _: &mut Window, _: &mut Context<Self>) {}

    fn replace_text_in_range(&mut self, _: Option<Range<usize>>, text: &str, _: &mut Window, cx: &mut Context<Self>) {
        if !text.is_empty() {
            self.send_user_input(text.to_owned(), cx);
        }
    }

    fn replace_and_mark_text_in_range(&mut self, _: Option<Range<usize>>, _: &str, _: Option<Range<usize>>, _: &mut Window, _: &mut Context<Self>) {}

    fn bounds_for_range(&mut self, _: Range<usize>, bounds: Bounds<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<Bounds<Pixels>> {
        Some(bounds)
    }

    fn character_index_for_point(&mut self, _: Point<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        None
    }
}

#[derive(Clone)]
struct Face {
    font: Font,
    size: Pixels,
}

impl Face {
    fn new(theme: &Theme) -> Self {
        Self { font: font(theme.mono.clone()), size: theme.text_code.size }
    }

    fn cell(&self, window: &Window) -> Size<Pixels> {
        let text = window.text_system();
        let id = text.resolve_font(&self.font);
        let width = text.advance(id, self.size, 'm').map(|s| s.width).unwrap_or(self.size * 0.6);
        let height = (text.ascent(id, self.size) + text.descent(id, self.size).abs()).ceil();
        size(width, height.max(self.size))
    }
}

impl TerminalScreen {
    fn terminal_grid(&self, window: &Window, cx: &mut Context<Self>) -> impl IntoElement + use<> {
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
                    paint(bounds.origin, &frame, cell, &face, &palette, window, cx);
                    for (row, cols) in hover.iter().flat_map(|(spans, _)| spans) {
                        let origin = bounds.origin + point(cell.width * cols.start as f32, cell.height * (*row + 1) as f32 - px(1.));
                        window.paint_quad(fill(Bounds::new(origin, size(cell.width * cols.len() as f32, px(1.))), link));
                    }
                }
            },
        )
        .size_full()
    }
}

impl Render for TerminalScreen {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let grid = self.terminal_grid(window, cx);
        let background = Theme::global(cx).terminal_color("background");
        div()
            .id(SharedString::from(format!("terminal-{}", self.id)))
            .key_context("Terminal")
            .track_focus(&self.focus)
            .size_full()
            .when_some(background, |element, color| element.bg(color))
            .overflow_hidden()
            .map(|el| if self.hover.is_some() { el.cursor_pointer() } else { el.cursor_text() })
            .on_key_down(cx.listener(Self::key))
            .on_action(cx.listener(|this, _: &SendTab, _, cx| this.send_user_input("\t".into(), cx)))
            .on_action(cx.listener(|this, _: &SendBackTab, _, cx| this.send_user_input("\x1b[Z".into(), cx)))
            .on_action(cx.listener(|this, _: &SendInterrupt, _, cx| this.send_user_input("\x03".into(), cx)))
            .on_mouse_down(MouseButton::Left, cx.listener(Self::mouse_down))
            .on_mouse_down(MouseButton::Middle, cx.listener(Self::mouse_down))
            .on_mouse_down(MouseButton::Right, cx.listener(Self::mouse_down))
            .on_mouse_move(cx.listener(Self::mouse_move))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::mouse_up))
            .on_mouse_up_out(MouseButton::Left, cx.listener(Self::mouse_up))
            .on_mouse_up(MouseButton::Middle, cx.listener(Self::mouse_up))
            .on_mouse_up(MouseButton::Right, cx.listener(Self::mouse_up))
            .on_scroll(cx.listener(Self::wheel))
            .child(grid)
    }
}

fn paint(origin: Point<Pixels>, frame: &Frame, cell: Size<Pixels>, face: &Face, palette: &Palette, window: &mut Window, cx: &mut App) {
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
