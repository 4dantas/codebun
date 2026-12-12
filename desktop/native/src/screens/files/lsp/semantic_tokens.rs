use std::ops::Range;

use gpui_kit::component::input::{DocumentRangeSemanticTokensProvider, Rope, RopeExt as _};
use gpui_kit::{App, Task, Window};
use lsp_types::{Position, SemanticToken, SemanticTokenType, SemanticTokens, SemanticTokensLegend};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{Client, lsp_position, offset_of_lsp_position};

const SYNTAX_TOKEN_NAMES: &[&str] = &[
    "attribute",
    "comment",
    "constant",
    "enum",
    "function",
    "keyword",
    "number",
    "operator",
    "property",
    "string",
    "string.regex",
    "type",
    "variable",
    "variable.special",
    "variant",
];

#[derive(Deserialize)]
struct ServerTokens {
    legend: SemanticTokensLegend,
    #[serde(flatten)]
    tokens: SemanticTokens,
}

struct ModifierMasks {
    readonly: u32,
    static_member: u32,
    deprecated: u32,
}

impl ModifierMasks {
    fn from_legend(legend: &SemanticTokensLegend) -> Self {
        let mask = |name| {
            legend
                .token_modifiers
                .iter()
                .position(|modifier| modifier.as_str() == name)
                .and_then(|index| 1u32.checked_shl(index as u32))
                .unwrap_or_default()
        };
        Self {
            readonly: mask("readonly"),
            static_member: mask("static"),
            deprecated: mask("deprecated"),
        }
    }

    fn syntax_name(&self, token_type: &str, modifiers: u32) -> Option<&'static str> {
        let syntax_name = match token_type {
            "parameter" => "variable.special",
            "variable" => "variable",
            "property" | "event" => "property",
            "function" | "method" | "macro" => "function",
            "type" | "class" | "struct" | "interface" | "typeParameter" | "namespace" => "type",
            "enum" => "enum",
            "enumMember" => "variant",
            "keyword" | "modifier" => "keyword",
            "decorator" => "attribute",
            "comment" => "comment",
            "string" => "string",
            "regexp" => "string.regex",
            "number" => "number",
            "operator" => "operator",
            _ => return None,
        };
        if modifiers & self.deprecated != 0 {
            return Some("comment");
        }
        if matches!(token_type, "parameter" | "variable" | "property") && modifiers & (self.readonly | self.static_member) != 0 {
            return Some("constant");
        }
        Some(syntax_name)
    }
}

fn decode_positions(tokens: &[SemanticToken]) -> impl Iterator<Item = (Position, &SemanticToken)> {
    tokens.iter().scan(Position::default(), |position, token| {
        position.line = position.line.checked_add(token.delta_line)?;
        position.character = if token.delta_line == 0 {
            position.character.checked_add(token.delta_start)?
        } else {
            token.delta_start
        };
        Some((*position, token))
    })
}

fn editor_columns(text: &Rope, position: Position, length: u32) -> Option<Range<u32>> {
    let end_column = position.character.checked_add(length)?;
    if length == 0 || position.line as usize >= text.lines_len() {
        return None;
    }
    let editor_column = |column: u32| {
        let offset = offset_of_lsp_position(text, position.line.into(), column.into());
        (lsp_position(text, offset) == (position.line, column)).then(|| text.offset_to_position(offset).character)
    };
    Some(editor_column(position.character)?..editor_column(end_column)?)
}

fn remap_tokens(text: &Rope, response: ServerTokens) -> SemanticTokens {
    let masks = ModifierMasks::from_legend(&response.legend);
    let mut previous = Position::default();
    let data = decode_positions(&response.tokens.data)
        .filter_map(|(position, token)| {
            let token_type = response.legend.token_types.get(token.token_type as usize)?;
            let syntax_name = masks.syntax_name(token_type.as_str(), token.token_modifiers_bitset)?;
            let index = SYNTAX_TOKEN_NAMES.iter().position(|name| *name == syntax_name)?;
            let columns = editor_columns(text, position, token.length)?;
            let delta_line = position.line - previous.line;
            let delta_start = if delta_line == 0 {
                columns.start - previous.character
            } else {
                columns.start
            };
            previous = Position::new(position.line, columns.start);
            Some(SemanticToken {
                delta_line,
                delta_start,
                length: columns.end - columns.start,
                token_type: index as u32,
                token_modifiers_bitset: 0,
            })
        })
        .collect();
    SemanticTokens { result_id: None, data }
}

fn range_endpoint(text: &Rope, offset: usize) -> Value {
    let (line, character) = lsp_position(text, offset);
    json!({ "line": line, "character": character })
}

impl DocumentRangeSemanticTokensProvider for Client {
    fn legend(&self) -> SemanticTokensLegend {
        SemanticTokensLegend {
            token_types: SYNTAX_TOKEN_NAMES.iter().copied().map(SemanticTokenType::new).collect(),
            token_modifiers: Vec::new(),
        }
    }

    fn semantic_tokens(&self, text: &Rope, range: Range<usize>, _: &mut Window, cx: &mut App) -> Task<anyhow::Result<SemanticTokens>> {
        self.sync(&text.to_string(), cx);
        let reply = self.request(
            "semanticTokens",
            json!({
                "path": self.path,
                "range": { "start": range_endpoint(text, range.start), "end": range_endpoint(text, range.end) },
            }),
            cx,
        );
        let text = text.clone();
        cx.spawn(async move |_| {
            let reply = reply.await.map_err(anyhow::Error::msg)?;
            let tokens: Option<ServerTokens> = serde_json::from_value(reply)?;
            Ok(tokens.map(|tokens| remap_tokens(&text, tokens)).unwrap_or_default())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{ModifierMasks, SYNTAX_TOKEN_NAMES, ServerTokens, decode_positions, remap_tokens};
    use crate::design::theme::{Theme, highlight_theme};
    use gpui_kit::component::input::Rope;
    use lsp_types::{Position, SemanticTokensLegend};
    use serde_json::json;

    #[test]
    fn remaps_relative_tokens_in_utf16_to_relative_editor_columns() {
        let response: ServerTokens = serde_json::from_value(json!({
            "legend": { "tokenTypes": ["variable", "unrecognized", "method"], "tokenModifiers": ["readonly"] },
            "data": [0, 0, 2, 1, 0, 0, 2, 1, 0, 1, 0, 1, 1, 1, 0, 0, 1, 1, 2, 0, 1, 1, 2, 2, 0],
        }))
        .unwrap();
        let tokens = remap_tokens(&Rope::from("😀abc\n xyz"), response);
        let positions: Vec<_> = decode_positions(&tokens.data)
            .map(|(position, token)| (position, token.length, SYNTAX_TOKEN_NAMES[token.token_type as usize]))
            .collect();
        assert_eq!(
            positions,
            [
                (Position::new(0, 1), 1, "constant"),
                (Position::new(0, 3), 1, "function"),
                (Position::new(1, 1), 2, "function"),
            ]
        );
    }

    #[test]
    fn maps_server_types_and_modifier_order_to_syntax_styles() {
        let legend: SemanticTokensLegend = serde_json::from_value(json!({
            "tokenTypes": [], "tokenModifiers": ["static", "declaration", "deprecated", "readonly"],
        }))
        .unwrap();
        let masks = ModifierMasks::from_legend(&legend);
        for (token_type, modifiers, syntax_name) in [
            ("parameter", 0, "variable.special"),
            ("property", 0, "property"),
            ("function", 0, "function"),
            ("macro", 0, "function"),
            ("namespace", 0, "type"),
            ("enum", 0, "enum"),
            ("enumMember", 0, "variant"),
            ("property", 0b0001, "constant"),
            ("variable", 0b1000, "constant"),
            ("property", 0b1101, "comment"),
        ] {
            assert_eq!(masks.syntax_name(token_type, modifiers), Some(syntax_name));
        }
        assert_eq!(masks.syntax_name("unrecognized", 0), None);
        let syntax = highlight_theme(&Theme::default()).style.syntax;
        assert!(
            SYNTAX_TOKEN_NAMES
                .iter()
                .all(|name| syntax.style(name).and_then(|style| style.color).is_some())
        );
    }
}
