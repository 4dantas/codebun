use gpui_kit::component::button::Button;
use gpui_kit::component::{Icon, Sizable as _};
use gpui_kit::*;
use serde_json::Value;

use crate::conversation::bars::approval_button;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum AutomaticPermissions {
    On,
    Evaluating,
    Bypass,
}

impl AutomaticPermissions {
    pub(super) fn read(state: &Value) -> Option<Self> {
        match state["automaticPermissions"].as_str()? {
            "on" => Some(Self::On),
            "evaluating" => Some(Self::Evaluating),
            "bypass" => Some(Self::Bypass),
            _ => None,
        }
    }

    pub(super) fn disable_button(self, locale: &str, theme: &Theme) -> Button {
        let label = match self {
            Self::On => pick(locale, "Auto", "Auto"),
            Self::Evaluating => pick(locale, "IA avaliando", "AI checking"),
            Self::Bypass => pick(locale, "Bypass", "Bypass"),
        };
        let hint = match self {
            Self::Bypass => pick(locale, "Desativar Bypass e voltar a pedir permissão", "Turn off Bypass and ask for permission again"),
            _ => pick(locale, "Desativar permissões automáticas", "Turn off automatic permissions"),
        };
        approval_button("disable-auto-permissions", label, false, theme)
            .px(px(8.))
            .accessibility_label(hint)
            .tooltip(hint)
            .icon(Icon::default().path(kit::icon_path("X")).with_size(theme.icon.xs))
    }
}

pub(super) fn menu_arrow(is_open: bool, locale: &str, theme: &Theme) -> Button {
    let hint = pick(locale, "Mais opções de permissão", "More permission options");
    let glyph = if is_open { "ChevronUp" } else { "ChevronDown" };
    approval_button("permission-options", "", true, theme)
        .px(px(6.))
        .accessibility_label(hint)
        .tooltip(hint)
        .icon(Icon::default().path(kit::icon_path(glyph)).with_size(theme.icon.sm))
}

#[cfg(test)]
pub(super) fn click_at(position: Point<Pixels>, window: &mut Window, cx: &mut App) {
    let button = MouseButton::Left;
    window.dispatch_event(PlatformInput::MouseDown(MouseDownEvent { position, button, click_count: 1, ..Default::default() }), cx);
    window.dispatch_event(PlatformInput::MouseUp(MouseUpEvent { position, button, click_count: 1, ..Default::default() }), cx);
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum PermissionChoice {
    Automatic,
    Bypass,
}

pub(super) enum PermissionScope {
    Control,
    Screen,
}

impl PermissionChoice {
    pub(super) fn available(active: Option<AutomaticPermissions>) -> &'static [Self] {
        match active {
            None => &[Self::Automatic, Self::Bypass],
            Some(AutomaticPermissions::On) => &[Self::Bypass],
            Some(AutomaticPermissions::Bypass | AutomaticPermissions::Evaluating) => &[],
        }
    }

    pub(super) fn label(self, locale: &str) -> &'static str {
        match self {
            Self::Automatic => pick(locale, "Permitir e ativar modo automático", "Allow and enable automatic mode"),
            Self::Bypass => pick(locale, "Permitir e ativar Bypass", "Allow and enable Bypass"),
        }
    }

    fn description(self, locale: &str, scope: PermissionScope) -> &'static str {
        match (self, scope) {
            (Self::Automatic, PermissionScope::Control) => pick(locale,
                "Até o controle terminar, a IA avalia os próximos cliques e pergunta se houver risco ou dúvida. Usa tokens.",
                "Until control ends, AI checks the next clicks and asks if unsure or at risk. Uses tokens."),
            (Self::Automatic, PermissionScope::Screen) => pick(locale,
                "Até esta tela fechar, a IA avalia os próximos cliques e pergunta se houver risco ou dúvida. Usa tokens.",
                "Until this screen closes, AI checks the next clicks and asks if unsure or at risk. Uses tokens."),
            (Self::Bypass, PermissionScope::Control) => pick(locale,
                "Dispensa confirmação e avaliação da IA até o fim do controle, inclusive para enviar e excluir.",
                "Skip confirmation and AI checks until control ends, including for sending and deleting."),
            (Self::Bypass, PermissionScope::Screen) => pick(locale,
                "Dispensa confirmação e avaliação da IA até fechar esta tela, inclusive para enviar e excluir.",
                "Skip confirmation and AI checks until this screen closes, including for sending and deleting."),
        }
    }

    pub(super) fn answer(self, permission_id: &str) -> Value {
        let field = match self {
            Self::Automatic => "automatic",
            Self::Bypass => "bypass",
        };
        serde_json::json!({"id": permission_id, "allow": true, (field): true})
    }

    pub(super) fn option(self, scope: PermissionScope, locale: &str, theme: &Theme) -> Stateful<Div> {
        let label = self.label(locale);
        let description = self.description(locale, scope);
        let (id, glyph, color) = match self {
            Self::Automatic => ("allow-auto-permissions", "Sparkles", theme.accent),
            Self::Bypass => ("allow-bypass-permissions", "TriangleAlert", theme.warning),
        };
        kit::focusable_choice(div().id(id), format!("{label}. {description}"), false, theme)
            .flex()
            .flex_shrink_0()
            .gap(px(8.))
            .py(px(6.))
            .px(px(10.))
            .rounded(theme.radius_md)
            .bg(theme.surface)
            .hover(|style| style.bg(theme.hover))
            .cursor_pointer()
            .child(kit::icon(glyph, theme.icon.sm, color))
            .child(div().flex_1().min_w_0()
                .child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).font_weight(FontWeight::MEDIUM).child(label))
                .child(div().text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.muted).child(description)))
    }
}
