mod pointer;
mod rendering;

use crate::design::WindowScope;
use crate::screens::terminal::keys::MouseInput;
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

struct MouseState {
    pressed: bool,
    m: Modifiers,
}

impl TerminalScreen {
    pub fn new(
        id: String,
        model: Entity<Model>,
        cells: Cells,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) -> Self {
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

struct TerminalPaint<'a> {
    origin: Point<Pixels>,
    frame: &'a Frame,
    cell: Size<Pixels>,
    face: &'a Face,
    palette: &'a Palette,
}
