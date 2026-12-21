use gpui_kit::{Keystroke, Modifiers};
use serde_json::{Value, json};

use super::PreviewMode;

const SEARCH_URL: &str = "https://duckduckgo.com/?q=";
const LOCAL_HOSTS: [&str; 3] = ["localhost", "127.0.0.1", "0.0.0.0"];
const ALT_FLAG: u8 = 1;
const CONTROL_FLAG: u8 = 2;
const META_FLAG: u8 = 4;
const SHIFT_FLAG: u8 = 8;
const SPACE_KEY_CODE: u32 = 32;

fn has_scheme(text: &str, scheme: &str) -> bool {
    text.get(..scheme.len()).is_some_and(|prefix| prefix.eq_ignore_ascii_case(scheme))
}

pub fn is_web_url(url: &str) -> bool {
    has_scheme(url, "https://") || has_scheme(url, "http://")
}

pub(super) fn encode_query(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (byte as char).to_string(),
            b' ' => "+".to_owned(),
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

pub fn address_url(typed: &str) -> Option<String> {
    let typed = typed.trim();
    if typed.is_empty() {
        return None;
    }
    if is_web_url(typed) {
        return Some(typed.to_owned());
    }
    if typed.contains("://") {
        return None;
    }
    let host = typed.split(['/', ':']).next().unwrap_or_default();
    let is_local = LOCAL_HOSTS.contains(&host);
    let looks_like_address = !typed.contains(char::is_whitespace) && (host.contains('.') || is_local);
    Some(match (looks_like_address, is_local) {
        (true, true) => format!("http://{typed}"),
        (true, false) => format!("https://{typed}"),
        (false, _) => format!("{SEARCH_URL}{}", encode_query(typed)),
    })
}

pub fn modifier_flags(modifiers: &Modifiers) -> u8 {
    [(modifiers.alt, ALT_FLAG), (modifiers.control, CONTROL_FLAG), (modifiers.platform, META_FLAG), (modifiers.shift, SHIFT_FLAG)]
        .into_iter()
        .filter(|(is_held, _)| *is_held)
        .map(|(_, flag)| flag)
        .sum()
}

struct NamedKey {
    key: &'static str,
    virtual_key: u32,
    text: Option<&'static str>,
}

fn named_key(key: &str) -> Option<NamedKey> {
    let (name, virtual_key, text) = match key {
        "enter" => ("Enter", 13, Some("\r")),
        "backspace" => ("Backspace", 8, None),
        "tab" => ("Tab", 9, None),
        "escape" => ("Escape", 27, None),
        "delete" => ("Delete", 46, None),
        "left" => ("ArrowLeft", 37, None),
        "up" => ("ArrowUp", 38, None),
        "right" => ("ArrowRight", 39, None),
        "down" => ("ArrowDown", 40, None),
        "home" => ("Home", 36, None),
        "end" => ("End", 35, None),
        "pageup" => ("PageUp", 33, None),
        "pagedown" => ("PageDown", 34, None),
        _ => return None,
    };
    Some(NamedKey { key: name, virtual_key, text })
}

pub(crate) fn dom_key_name(key: &str) -> Option<&'static str> {
    named_key(key).map(|named| named.key)
}

fn editing_command(key: &str, modifiers: &Modifiers) -> Option<(&'static str, u32)> {
    if !modifiers.control || modifiers.alt {
        return None;
    }
    match (key, modifiers.shift) {
        ("a", false) => Some(("selectAll", 65)),
        ("z", false) => Some(("undo", 90)),
        ("z", true) | ("y", false) => Some(("redo", 89)),
        _ => None,
    }
}

pub enum PageKey {
    Press([Value; 2]),
    Copy,
    Paste,
}

fn press(key: &str, virtual_key: u32, text: Option<&str>, flags: u8, commands: &[&str]) -> [Value; 2] {
    let mut down = json!({ "type": if text.is_some() { "keyDown" } else { "rawKeyDown" }, "key": key, "windowsVirtualKeyCode": virtual_key, "modifiers": flags });
    if let Some(text) = text {
        down["text"] = text.into();
    }
    if !commands.is_empty() {
        down["commands"] = json!(commands);
    }
    let up = json!({ "type": "keyUp", "key": key, "windowsVirtualKeyCode": virtual_key, "modifiers": flags });
    [down, up]
}

pub(super) fn preview_key(keystroke: &Keystroke, mode: PreviewMode) -> Option<[Value; 2]> {
    let key = keystroke.key.as_str();
    let modifiers = &keystroke.modifiers;
    if mode == PreviewMode::Static && !matches!(key, "up" | "down" | "left" | "right" | "pageup" | "pagedown" | "home" | "end" | "space") {
        return None;
    }
    if mode != PreviewMode::Static && (modifiers.control || modifiers.platform || modifiers.alt || key == "tab") {
        return None;
    }
    let text = if key == "space" { Some(" ") } else { keystroke.key_char.as_deref() };
    let PageKey::Press(mut events) = page_key(key, text, modifiers)? else { return None };
    if let Some(code) = physical_key_code(key) {
        for event in &mut events {
            event["code"] = json!(code);
        }
    }
    Some(events)
}

fn physical_key_code(key: &str) -> Option<String> {
    match key.as_bytes() {
        b"space" => Some("Space".to_owned()),
        [b'a'..=b'z' | b'A'..=b'Z'] => Some(format!("Key{}", key.to_ascii_uppercase())),
        [b'0'..=b'9'] => Some(format!("Digit{key}")),
        _ => dom_key_name(key).map(str::to_owned),
    }
}

pub fn page_key(key: &str, key_char: Option<&str>, modifiers: &Modifiers) -> Option<PageKey> {
    let flags = modifier_flags(modifiers);
    if modifiers.control && !modifiers.alt && key == "c" {
        return Some(PageKey::Copy);
    }
    if modifiers.control && !modifiers.alt && key == "v" {
        return Some(PageKey::Paste);
    }
    if let Some((command, virtual_key)) = editing_command(key, modifiers) {
        return Some(PageKey::Press(press(key, virtual_key, None, flags, &[command])));
    }
    if let Some(named) = named_key(key) {
        return Some(PageKey::Press(press(named.key, named.virtual_key, named.text, flags, &[])));
    }
    let is_plain = !modifiers.control && !modifiers.platform;
    let text = key_char.filter(|text| is_plain && !text.is_empty())?;
    Some(PageKey::Press(press(text, character_key_code(text), Some(text), flags, &[])))
}

fn character_key_code(text: &str) -> u32 {
    match text.chars().next() {
        Some(character) if character.is_ascii_alphanumeric() => u32::from(character.to_ascii_uppercase()),
        Some(' ') => SPACE_KEY_CODE,
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::{PageKey, PreviewMode, address_url, is_web_url, modifier_flags, page_key, preview_key};
    use gpui_kit::{Keystroke, Modifiers};

    #[test]
    fn preview_arrows_have_matching_key_and_code_on_press_and_release() {
        for (key, expected) in [("left", "ArrowLeft"), ("up", "ArrowUp"), ("right", "ArrowRight"), ("down", "ArrowDown")] {
            let [down, up] = preview_key(&Keystroke::parse(key).unwrap(), PreviewMode::Interactive).unwrap();
            assert_eq!(down["type"], "rawKeyDown");
            assert_eq!(up["type"], "keyUp");
            for event in [down, up] {
                assert_eq!(event["key"], expected);
                assert_eq!(event["code"], expected);
            }
        }
    }

    #[test]
    fn preview_keys_leave_app_shortcuts_and_clipboard_alone() {
        let letter = Keystroke { key: "w".into(), key_char: Some("w".into()), ..Default::default() };
        assert!(preview_key(&letter, PreviewMode::Static).is_none());
        assert_eq!(preview_key(&letter, PreviewMode::Interactive).unwrap()[0]["code"], "KeyW");
        for key in ["ctrl-c", "ctrl-v", "ctrl-a", "alt-left", "tab"] {
            assert!(preview_key(&Keystroke::parse(key).unwrap(), PreviewMode::Interactive).is_none());
        }
    }

    #[test]
    fn typed_addresses_become_web_urls_and_other_schemes_are_refused() {
        assert_eq!(address_url("https://example.com/a").as_deref(), Some("https://example.com/a"));
        assert_eq!(address_url("  docs.rs/gpui ").as_deref(), Some("https://docs.rs/gpui"));
        assert_eq!(address_url("localhost:3000/app").as_deref(), Some("http://localhost:3000/app"));
        assert_eq!(address_url("127.0.0.1:8080").as_deref(), Some("http://127.0.0.1:8080"));
        assert_eq!(address_url("rust gpui webview").as_deref(), Some("https://duckduckgo.com/?q=rust+gpui+webview"));
        assert_eq!(address_url("ação").as_deref(), Some("https://duckduckgo.com/?q=a%C3%A7%C3%A3o"));
        assert_eq!(address_url("file:///etc/passwd"), None);
        assert_eq!(address_url("javascript:alert(1)").as_deref(), Some("https://duckduckgo.com/?q=javascript%3Aalert%281%29"));
        assert_eq!(address_url("   "), None);
        assert!(is_web_url("HTTPS://x.dev") && !is_web_url("file:///tmp") && !is_web_url("data:text/html,x"));
    }

    #[test]
    fn keys_become_text_presses_or_clipboard_actions() {
        let plain = Modifiers::default();
        let control = Modifiers { control: true, ..Modifiers::default() };
        let shift = Modifiers { shift: true, ..Modifiers::default() };
        let Some(PageKey::Press(letter)) = page_key("a", Some("a"), &plain) else { panic!("a letter is a press") };
        assert_eq!((letter[0]["type"].as_str(), letter[0]["key"].as_str(), letter[0]["text"].as_str(), letter[0]["windowsVirtualKeyCode"].as_u64()), (Some("keyDown"), Some("a"), Some("a"), Some(65)));
        let Some(PageKey::Press(capital)) = page_key("a", Some("A"), &shift) else { panic!("a capital is a press") };
        assert_eq!((capital[0]["text"].as_str(), capital[0]["modifiers"].as_u64()), (Some("A"), Some(8)));
        assert!(matches!(page_key("c", None, &control), Some(PageKey::Copy)));
        assert!(matches!(page_key("v", None, &control), Some(PageKey::Paste)));
        let Some(PageKey::Press(enter)) = page_key("enter", None, &plain) else { panic!("enter is a press") };
        assert_eq!((enter[0]["type"].as_str(), enter[0]["text"].as_str(), enter[1]["type"].as_str()), (Some("keyDown"), Some("\r"), Some("keyUp")));
        let Some(PageKey::Press(select_all)) = page_key("a", None, &control) else { panic!("ctrl-a selects all") };
        assert_eq!((select_all[0]["commands"][0].as_str(), select_all[0]["modifiers"].as_u64()), (Some("selectAll"), Some(2)));
        assert!(page_key("f5", None, &plain).is_none());
        assert_eq!(modifier_flags(&Modifiers { alt: true, shift: true, ..Modifiers::default() }), 9);
    }
}
