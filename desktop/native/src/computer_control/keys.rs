use super::protocol::{ErrorCode, Failure};
use xkeysym::Keysym;

pub(super) fn read_chord(keys: &str) -> Result<Vec<Keysym>, Failure> {
    let invalid_key =
        || Failure::with_detail(ErrorCode::InvalidInput, "Unknown key or invalid chord");
    let mut parts = keys.split('+').map(str::trim).peekable();
    let mut symbols = Vec::new();
    while let Some(part) = parts.next() {
        let name = part.to_ascii_lowercase();
        let symbol = if parts.peek().is_some() {
            read_modifier(&name)
        } else {
            read_named_key(&name).or_else(|| read_single_character(part))
        };
        symbols.push(
            symbol
                .filter(|symbol| !symbols.contains(symbol))
                .ok_or_else(invalid_key)?,
        );
    }
    Ok(symbols)
}

fn read_single_character(part: &str) -> Option<Keysym> {
    let mut characters = part.chars();
    let character = characters.next()?;
    (characters.next().is_none() && !character.is_control())
        .then(|| Keysym::from_char(character.to_ascii_lowercase()))
}

fn read_modifier(name: &str) -> Option<Keysym> {
    Some(match name {
        "ctrl" | "control" => Keysym::Control_L,
        "alt" => Keysym::Alt_L,
        "shift" => Keysym::Shift_L,
        "super" | "meta" | "win" => Keysym::Super_L,
        _ => return None,
    })
}

fn read_named_key(name: &str) -> Option<Keysym> {
    Some(match name {
        "enter" | "return" => Keysym::Return,
        "escape" | "esc" => Keysym::Escape,
        "tab" => Keysym::Tab,
        "space" => Keysym::space,
        "backspace" => Keysym::BackSpace,
        "delete" | "del" => Keysym::Delete,
        "up" | "arrowup" => Keysym::Up,
        "down" | "arrowdown" => Keysym::Down,
        "left" | "arrowleft" => Keysym::Left,
        "right" | "arrowright" => Keysym::Right,
        "home" => Keysym::Home,
        "end" => Keysym::End,
        "pageup" => Keysym::Page_Up,
        "pagedown" => Keysym::Page_Down,
        "f1" => Keysym::F1,
        "f2" => Keysym::F2,
        "f3" => Keysym::F3,
        "f4" => Keysym::F4,
        "f5" => Keysym::F5,
        "f6" => Keysym::F6,
        "f7" => Keysym::F7,
        "f8" => Keysym::F8,
        "f9" => Keysym::F9,
        "f10" => Keysym::F10,
        "f11" => Keysym::F11,
        "f12" => Keysym::F12,
        _ => return read_modifier(name),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_named_keys_and_chords() {
        assert_eq!(
            read_chord("CTRL+shift+T").unwrap(),
            [Keysym::Control_L, Keysym::Shift_L, Keysym::t]
        );
        assert_eq!(read_chord("alt+F4").unwrap(), [Keysym::Alt_L, Keysym::F4]);
        assert_eq!(read_chord("ReTuRn").unwrap(), [Keysym::Return]);
        assert_eq!(read_chord("super").unwrap(), [Keysym::Super_L]);
        for keys in ["", "F13", "ctrl+", "shift+SHIFT+a", "b+a", "ctrl+notakey"] {
            assert!(read_chord(keys).is_err());
        }
    }
}
