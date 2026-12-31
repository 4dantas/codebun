use super::protocol::{ErrorCode, Failure};
use std::collections::HashSet;
use xkbcommon::xkb;
use xkeysym::Keysym;

const MAX_KEYSTROKES: usize = 1500;
const FIRST_LAYOUT: xkb::LayoutIndex = 0;

pub(super) struct KeyboardLayout {
    symbols: HashSet<Keysym>,
}

impl KeyboardLayout {
    pub(super) fn compile(input_source: &str) -> Option<Self> {
        let (layout, variant) = input_source.split_once('+').unwrap_or((input_source, ""));
        let context = xkb::Context::new(xkb::CONTEXT_NO_FLAGS);
        let keymap = xkb::Keymap::new_from_names(
            &context,
            "",
            "",
            layout,
            variant,
            None,
            xkb::KEYMAP_COMPILE_NO_FLAGS,
        )?;
        let mut symbols = HashSet::new();
        keymap.key_for_each(|keymap, key| {
            for level in 0..keymap.num_levels_for_key(key, FIRST_LAYOUT) {
                symbols.extend(keymap.key_get_syms_by_level(key, FIRST_LAYOUT, level));
            }
        });
        Some(Self { symbols })
    }

    pub(super) fn locate(&self, chord: Vec<Keysym>) -> Result<Vec<Keysym>, Failure> {
        if chord.iter().all(|symbol| self.symbols.contains(symbol)) {
            return Ok(chord);
        }
        Err(invalid_text(
            "Nothing was pressed: the current keyboard layout lacks one of these keys".into(),
        ))
    }

    pub(super) fn spell(&self, text: &str) -> Result<Vec<Keysym>, Failure> {
        let mut symbols = Vec::new();
        for character in text.chars() {
            let typed = self.spell_character(character).ok_or_else(|| {
                invalid_text(format!(
                    "Nothing was typed: the current keyboard layout cannot type {character:?}"
                ))
            })?;
            symbols.extend(typed);
        }
        if symbols.len() > MAX_KEYSTROKES {
            return Err(invalid_text(format!(
                "Nothing was typed: the text needs more than {MAX_KEYSTROKES} keystrokes"
            )));
        }
        Ok(symbols)
    }

    fn spell_character(&self, character: char) -> Option<Vec<Keysym>> {
        let symbol = match character {
            '\n' => Keysym::Return,
            '\t' => Keysym::Tab,
            character if character.is_control() => return None,
            character => Keysym::from_char(character),
        };
        if self.symbols.contains(&symbol) {
            return Some(vec![symbol]);
        }
        let (dead_key, base) = split_accent(character)?;
        let base = Keysym::from_char(base);
        (self.symbols.contains(&dead_key) && self.symbols.contains(&base))
            .then(|| vec![dead_key, base])
    }
}

fn invalid_text(detail: String) -> Failure {
    Failure::with_detail(ErrorCode::InvalidInput, detail)
}

fn split_accent(character: char) -> Option<(Keysym, char)> {
    let accents = [
        (Keysym::dead_acute, "áéíóúýÁÉÍÓÚÝ", "aeiouyAEIOUY"),
        (Keysym::dead_grave, "àèìòùÀÈÌÒÙ", "aeiouAEIOU"),
        (Keysym::dead_circumflex, "âêîôûÂÊÎÔÛ", "aeiouAEIOU"),
        (Keysym::dead_tilde, "ãõñÃÕÑ", "aonAON"),
        (Keysym::dead_diaeresis, "äëïöüÿÄËÏÖÜ", "aeiouyAEIOU"),
        (Keysym::dead_cedilla, "çÇ", "cC"),
        (Keysym::dead_acute, "'", " "),
        (Keysym::dead_grave, "`", " "),
        (Keysym::dead_circumflex, "^", " "),
        (Keysym::dead_tilde, "~", " "),
        (Keysym::dead_diaeresis, "\"", " "),
    ];
    accents.into_iter().find_map(|(dead_key, accented, bases)| {
        let position = accented
            .chars()
            .position(|candidate| candidate == character)?;
        Some((dead_key, bases.chars().nth(position)?))
    })
}

#[cfg(test)]
mod tests {
    use super::super::keys::read_chord;
    use super::*;

    fn layout(input_source: &str) -> KeyboardLayout {
        KeyboardLayout::compile(input_source).unwrap()
    }

    #[test]
    fn brazilian_layouts_type_every_portuguese_accent() {
        for input_source in ["br", "us+intl"] {
            let layout = layout(input_source);
            assert!(
                layout
                    .spell("Olá, ação! Você às 10h, pinguim, \"Ç\" ~^`@#{}\n\tfim")
                    .is_ok(),
                "{input_source}"
            );
        }
        assert_eq!(
            layout("br").spell("Olá").unwrap(),
            [Keysym::O, Keysym::l, Keysym::dead_acute, Keysym::a],
        );
        assert_eq!(layout("br").spell("ç").unwrap(), [Keysym::ccedilla]);
    }

    #[test]
    fn a_character_the_layout_lacks_refuses_the_whole_text() {
        let layout = layout("us");
        assert!(layout.spell("plain ASCII ~'\"`^{}\n").is_ok());
        for text in ["Olá", "emoji 🙂", "bad\0"] {
            assert!(layout.spell(text).is_err());
        }
    }

    #[test]
    fn a_shortcut_the_layout_lacks_is_refused() {
        for input_source in ["br", "us", "us+intl", "de"] {
            let layout = layout(input_source);
            for keys in [
                "ctrl+shift+t",
                "alt+F4",
                "super",
                "shift+tab",
                "pagedown",
                "ctrl+1",
            ] {
                assert!(
                    layout.locate(read_chord(keys).unwrap()).is_ok(),
                    "{input_source} {keys}"
                );
            }
        }
        assert!(layout("us").locate(read_chord("ctrl+ç").unwrap()).is_err());
        assert!(layout("br").locate(read_chord("ctrl+ç").unwrap()).is_ok());
    }

    #[test]
    fn long_texts_and_unknown_layouts_are_refused() {
        assert!(layout("br").spell(&"a".repeat(MAX_KEYSTROKES)).is_ok());
        assert!(
            layout("br")
                .spell(&"ã".repeat(MAX_KEYSTROKES / 2 + 1))
                .is_err()
        );
        assert!(KeyboardLayout::compile("no-such-layout").is_none());
    }
}
