#[derive(Clone, Copy, Default, Debug, PartialEq)]
pub struct Mods {
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
}

impl Mods {
    fn param(self) -> u8 {
        1 + self.shift as u8 + 2 * self.alt as u8 + 4 * self.ctrl as u8
    }
}

pub fn key_sequence(key: &str, typed: Option<&str>, mods: Mods, app_cursor: bool) -> Option<String> {
    let csi = |code: &str| -> String {
        match mods.param() {
            1 if app_cursor => format!("\x1bO{code}"),
            1 => format!("\x1b[{code}"),
            modifier_code => format!("\x1b[1;{modifier_code}{code}"),
        }
    };
    let tilde = |key_code: u8| match mods.param() {
        1 => format!("\x1b[{key_code}~"),
        modifier_code => format!("\x1b[{key_code};{modifier_code}~"),
    };
    let ss3 = |code: &str| match mods.param() {
        1 => format!("\x1bO{code}"),
        modifier_code => format!("\x1b[1;{modifier_code}{code}"),
    };
    let alt = |text: &str| if mods.alt { format!("\x1b{text}") } else { text.to_owned() };
    Some(match key {
        "up" => csi("A"),
        "down" => csi("B"),
        "right" => csi("C"),
        "left" => csi("D"),
        "home" => csi("H"),
        "end" => csi("F"),
        "insert" => tilde(2),
        "delete" => tilde(3),
        "pageup" => tilde(5),
        "pagedown" => tilde(6),
        "f1" => ss3("P"),
        "f2" => ss3("Q"),
        "f3" => ss3("R"),
        "f4" if cfg!(windows) && mods.alt && !mods.ctrl && !mods.shift => return None,
        "f4" => ss3("S"),
        "f5" => tilde(15),
        "f6" => tilde(17),
        "f7" => tilde(18),
        "f8" => tilde(19),
        "f9" => tilde(20),
        "f10" => tilde(21),
        "f11" => tilde(23),
        "f12" => tilde(24),
        "enter" => alt("\r"),
        "escape" => alt("\x1b"),
        "tab" if mods.shift => "\x1b[Z".into(),
        "tab" => alt("\t"),
        "backspace" if mods.ctrl => alt("\x08"),
        "backspace" => alt("\x7f"),
        "space" if mods.ctrl => alt("\0"),
        "space" => alt(" "),
        _ if mods.ctrl => alt(&control_byte(key)?.to_string()),
        _ => {
            let text = match typed {
                Some(text) if !mods.alt => text,
                _ if key.chars().count() == 1 => key,
                Some(text) => text,
                None => return None,
            };
            let text = if mods.alt && mods.shift { text.to_uppercase() } else { text.to_owned() };
            alt(&text)
        }
    })
}

fn control_byte(key: &str) -> Option<char> {
    let mut chars = key.chars();
    let (character, None) = (chars.next()?, chars.next()) else { return None };
    let code = match character.to_ascii_lowercase() {
        character @ 'a'..='z' => character as u8 - b'a' + 1,
        '@' | '2' => 0,
        '[' | '3' => 0x1b,
        '\\' | '4' => 0x1c,
        ']' | '5' => 0x1d,
        '^' | '6' => 0x1e,
        '_' | '7' | '/' | '-' => 0x1f,
        '8' | '?' => 0x7f,
        _ => return None,
    };
    Some(code as char)
}

pub(crate) struct MouseInput {
    pub(crate) button: u8,
    pub(crate) col: usize,
    pub(crate) row: usize,
    pub(crate) pressed: bool,
    pub(crate) mods: Mods,
}

pub fn mouse_report(MouseInput { button, col, row, pressed, mods }: MouseInput, sgr: bool) -> Option<String> {
    let code = button + 4 * mods.shift as u8 + 8 * mods.alt as u8 + 16 * mods.ctrl as u8;
    if sgr {
        let end = if pressed { 'M' } else { 'm' };
        return Some(format!("\x1b[<{code};{};{}{end}", col + 1, row + 1));
    }
    let code = if pressed { code } else { code | 3 };
    let byte = |coordinate: usize| u8::try_from(coordinate + 32).ok().filter(u8::is_ascii).map(char::from);
    Some(format!("\x1b[M{}{}{}", byte(code as usize)?, byte(col + 1)?, byte(row + 1)?))
}

pub fn paste_sequence(text: &str, bracketed: bool) -> String {
    let text = text.replace("\r\n", "\r").replace('\n', "\r");
    if bracketed {
        format!("\x1b[200~{}\x1b[201~", text.replace("\x1b[201~", ""))
    } else {
        text
    }
}

#[cfg(test)]
mod tests {
    use super::{Mods, key_sequence, mouse_report, paste_sequence};
    use core::prelude::rust_2024::test;

    const NONE: Mods = Mods { ctrl: false, alt: false, shift: false };
    const CTRL: Mods = Mods { ctrl: true, alt: false, shift: false };
    const ALT: Mods = Mods { ctrl: false, alt: true, shift: false };
    const SHIFT: Mods = Mods { ctrl: false, alt: false, shift: true };

    fn send(key: &str, typed: Option<&str>, mods: Mods) -> Option<String> {
        key_sequence(key, typed, mods, false)
    }

    #[test]
    fn windows_keeps_its_close_shortcut_when_the_terminal_has_focus() {
        let alt_f4 = if cfg!(windows) { None } else { Some("\x1b[1;3S") };
        assert_eq!(send("f4", None, ALT).as_deref(), alt_f4);
        assert_eq!(send("f4", None, NONE).as_deref(), Some("\x1bOS"));
        assert_eq!(send("f4", None, CTRL).as_deref(), Some("\x1b[1;5S"));
    }

    #[test]
    fn control_chords_send_control_bytes() {
        assert_eq!(send("c", Some("c"), CTRL).as_deref(), Some("\x03"));
        assert_eq!(send("d", None, CTRL).as_deref(), Some("\x04"));
        assert_eq!(send("[", None, CTRL).as_deref(), Some("\x1b"));
        assert_eq!(send("space", None, CTRL).as_deref(), Some("\0"));
        assert_eq!(send("c", None, Mods { alt: true, ..CTRL }).as_deref(), Some("\x1b\x03"));
        assert_eq!(send("é", None, CTRL), None);
    }

    #[test]
    fn cursor_keys_follow_the_cursor_mode_and_modifiers() {
        assert_eq!(send("up", None, NONE).as_deref(), Some("\x1b[A"));
        assert_eq!(key_sequence("up", None, NONE, true).as_deref(), Some("\x1bOA"));
        assert_eq!(send("left", None, CTRL).as_deref(), Some("\x1b[1;5D"));
        assert_eq!(key_sequence("right", None, SHIFT, true).as_deref(), Some("\x1b[1;2C"));
        assert_eq!(send("home", None, NONE).as_deref(), Some("\x1b[H"));
        assert_eq!(key_sequence("end", None, NONE, true).as_deref(), Some("\x1bOF"));
        assert_eq!(send("pageup", None, NONE).as_deref(), Some("\x1b[5~"));
        assert_eq!(send("pagedown", None, SHIFT).as_deref(), Some("\x1b[6;2~"));
        assert_eq!(send("delete", None, NONE).as_deref(), Some("\x1b[3~"));
        assert_eq!(send("f1", None, NONE).as_deref(), Some("\x1bOP"));
        assert_eq!(send("f5", None, CTRL).as_deref(), Some("\x1b[15;5~"));
    }

    #[test]
    fn editing_keys_send_their_escape_sequences() {
        assert_eq!(send("enter", None, NONE).as_deref(), Some("\r"));
        assert_eq!(send("backspace", None, NONE).as_deref(), Some("\x7f"));
        assert_eq!(send("backspace", None, CTRL).as_deref(), Some("\x08"));
        assert_eq!(send("tab", None, NONE).as_deref(), Some("\t"));
        assert_eq!(send("tab", None, SHIFT).as_deref(), Some("\x1b[Z"));
        assert_eq!(send("escape", None, NONE).as_deref(), Some("\x1b"));
    }

    #[test]
    fn typed_text_passes_and_alt_prefixes_escape() {
        assert_eq!(send("a", Some("a"), NONE).as_deref(), Some("a"));
        assert_eq!(send("a", Some("A"), SHIFT).as_deref(), Some("A"));
        assert_eq!(send("ç", Some("ç"), NONE).as_deref(), Some("ç"));
        assert_eq!(send("b", Some("∫"), ALT).as_deref(), Some("\x1bb"));
        assert_eq!(send("enter", None, ALT).as_deref(), Some("\x1b\r"));
        assert_eq!(send("shift", None, SHIFT), None);
    }

    #[test]
    fn mouse_reports_follow_the_protocol_asked_for() {
        assert_eq!(
            mouse_report(super::MouseInput { button: 0, col: 0, row: 0, pressed: true, mods: NONE }, true).as_deref(),
            Some("\x1b[<0;1;1M")
        );
        assert_eq!(
            mouse_report(super::MouseInput { button: 2, col: 9, row: 4, pressed: false, mods: CTRL }, true).as_deref(),
            Some("\x1b[<18;10;5m")
        );
        assert_eq!(
            mouse_report(super::MouseInput { button: 64, col: 2, row: 3, pressed: true, mods: NONE }, true).as_deref(),
            Some("\x1b[<64;3;4M")
        );
        assert_eq!(
            mouse_report(super::MouseInput { button: 0, col: 0, row: 0, pressed: true, mods: NONE }, false).as_deref(),
            Some("\x1b[M !!")
        );
        assert_eq!(
            mouse_report(super::MouseInput { button: 0, col: 0, row: 0, pressed: false, mods: NONE }, false).as_deref(),
            Some("\x1b[M#!!")
        );
        assert_eq!(mouse_report(super::MouseInput { button: 0, col: 200, row: 0, pressed: true, mods: NONE }, false), None);
    }

    #[test]
    fn pastes_are_bracketed_when_the_program_asks() {
        assert_eq!(paste_sequence("a\nb\r\n", false), "a\rb\r");
        assert_eq!(paste_sequence("x\x1b[201~y", true), "\x1b[200~xy\x1b[201~");
    }
}
