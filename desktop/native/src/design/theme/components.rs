use std::sync::Arc;

use gpui_kit::Hsla;
use gpui_kit::component::{Theme as ComponentTheme, ThemeColor};

use super::Theme;

impl Theme {
    pub(super) fn configure_components(&self, component_theme: &mut ComponentTheme) {
        component_theme.font_family = self.sans.clone();
        component_theme.mono_font_family = self.mono.clone();
        component_theme.font_size = self.font_size;
        component_theme.radius = self.radius;
        component_theme.radius_lg = self.radius_xl;
        component_theme.background = self.app;
        component_theme.tokens.background = self.app.into();
        component_theme.foreground = self.fg;
        component_theme.border = self.line;
        component_theme.muted_foreground = self.muted;
        component_theme.primary = self.accent;
        component_theme.primary_foreground = self.on_accent;
        component_theme.tokens.button_primary = self.accent.into();
        component_theme.tokens.button_primary_hover = self.accent_hover.into();
        component_theme.tokens.button_primary_active = self.accent_hover.into();
        component_theme.button_primary_foreground = self.on_accent;
        component_theme.tokens.button_secondary = self.hover.into();
        component_theme.tokens.button_secondary_hover = self.active.into();
        component_theme.tokens.button_secondary_active = self.active.into();
        component_theme.button_secondary_foreground = self.fg;
        component_theme.secondary_foreground = self.fg;
        component_theme.popover = self.overlay;
        component_theme.popover_foreground = self.fg;
        component_theme.accent = self.hover;
        component_theme.accent_foreground = self.fg;
        component_theme.secondary = self.chrome;
        component_theme.secondary_hover = self.hover;
        component_theme.secondary_active = self.active;
        component_theme.danger = self.error;
        component_theme.danger_foreground = self.on_accent;
        component_theme.danger_active = self.error;
        component_theme.title_bar = self.surface;
        component_theme.title_bar_border = self.line_subtle;
        component_theme.tokens.table = self.app.into();
        component_theme.tokens.table_even = self.surface.into();
        component_theme.tokens.table_head = self.raised.into();
        component_theme.table_head_foreground = self.fg;
        component_theme.table_row_border = self.line_subtle;
        component_theme.table_hover = self.hover;
        component_theme.tokens.table_hover = self.hover.into();
        component_theme.tokens.table_active = self.active.into();
        component_theme.table_active_border = self.accent;
        self.paint_components(&mut component_theme.colors);
        let mut syntax_highlight = super::highlight_theme(self);
        syntax_highlight.style.editor_gutter_background = Some(self.app);
        syntax_highlight.style.editor_active_line = Some(self.surface);
        component_theme.highlight_theme = Arc::new(syntax_highlight);
    }

    pub(super) fn paint_components(&self, colors: &mut ThemeColor) {
        let transparent = gpui_kit::transparent_black();
        let blend_on_app = |color: Hsla| self.app.blend(color.opacity(0.8));
        for (component_color, color) in [
            (&mut colors.input, self.line_strong),
            (&mut colors.caret, self.fg),
            (&mut colors.ring, self.accent.opacity(0.7)),
            (&mut colors.selection, self.chrome_line.opacity(0.4)),
            (&mut colors.muted, self.raised),
            (&mut colors.button, self.raised),
            (&mut colors.button_hover, self.hover),
            (&mut colors.button_active, self.active),
            (&mut colors.button_foreground, self.fg),
            (&mut colors.primary_hover, self.accent_hover),
            (&mut colors.primary_active, self.accent_hover),
            (&mut colors.danger_hover, self.error),
            (&mut colors.success, self.success),
            (&mut colors.success_hover, self.success),
            (&mut colors.success_active, self.success),
            (&mut colors.success_foreground, self.on_accent),
            (&mut colors.warning, self.warning),
            (&mut colors.warning_hover, self.warning),
            (&mut colors.warning_active, self.warning),
            (&mut colors.warning_foreground, self.on_accent),
            (&mut colors.info, self.info),
            (&mut colors.info_hover, self.info),
            (&mut colors.info_active, self.info),
            (&mut colors.info_foreground, self.on_accent),
            (&mut colors.link, self.info),
            (&mut colors.link_hover, self.info),
            (&mut colors.link_active, self.info),
            (&mut colors.list, self.app),
            (&mut colors.list_even, self.app),
            (&mut colors.list_head, self.raised),
            (&mut colors.list_hover, self.hover),
            (&mut colors.list_active, self.chrome),
            (&mut colors.list_active_border, self.accent),
            (&mut colors.switch, self.line_strong),
            (&mut colors.switch_thumb, self.app),
            (&mut colors.scrollbar_thumb, self.line_strong),
            (&mut colors.scrollbar_thumb_hover, self.subtle),
            (&mut colors.tab, transparent),
            (&mut colors.tab_active, transparent),
            (&mut colors.tab_bar, transparent),
            (&mut colors.tab_bar_segmented, self.raised),
            (&mut colors.tab_foreground, self.muted),
            (&mut colors.tab_active_foreground, self.fg),
            (&mut colors.sidebar, self.surface),
            (&mut colors.sidebar_border, self.line_subtle),
            (&mut colors.sidebar_foreground, self.fg),
            (&mut colors.sidebar_accent, self.hover),
            (&mut colors.sidebar_accent_foreground, self.fg),
            (&mut colors.sidebar_primary, self.accent),
            (&mut colors.sidebar_primary_foreground, self.on_accent),
            (&mut colors.skeleton, self.raised),
            (&mut colors.progress_bar, self.accent),
            (&mut colors.slider_bar, self.accent),
            (&mut colors.slider_thumb, self.on_accent),
            (&mut colors.accordion, self.app),
            (&mut colors.group_box, self.surface),
            (&mut colors.group_box_foreground, self.fg),
            (&mut colors.description_list_label, self.surface),
            (&mut colors.description_list_label_foreground, self.muted),
            (&mut colors.drag_border, self.accent.opacity(0.65)),
            (&mut colors.drop_target, self.accent.opacity(0.2)),
            (&mut colors.status_bar, self.surface),
            (&mut colors.status_bar_border, self.line_subtle),
            (&mut colors.table_foot, self.raised),
            (&mut colors.table_foot_foreground, self.muted),
            (&mut colors.overlay, self.scrim),
            (&mut colors.window_border, self.line),
            (&mut colors.chart_1, self.info),
            (&mut colors.chart_2, self.success),
            (&mut colors.chart_3, self.warning),
            (&mut colors.chart_4, self.reasoning),
            (&mut colors.chart_5, self.teal),
            (&mut colors.list_highlight_foreground, self.info),
            (&mut colors.scrollbar, transparent),
            (&mut colors.chart_bullish, self.success),
            (&mut colors.chart_bearish, self.error),
            (&mut colors.chart_grid, self.line.opacity(0.6)),
            (&mut colors.red, self.error),
            (&mut colors.red_light, blend_on_app(self.error)),
            (&mut colors.green, self.success),
            (&mut colors.green_light, blend_on_app(self.success)),
            (&mut colors.blue, self.info),
            (&mut colors.blue_light, blend_on_app(self.info)),
            (&mut colors.yellow, self.warning),
            (&mut colors.yellow_light, blend_on_app(self.warning)),
            (&mut colors.cyan, self.teal),
            (&mut colors.cyan_light, blend_on_app(self.teal)),
            (&mut colors.magenta, self.reasoning),
            (&mut colors.magenta_light, blend_on_app(self.reasoning)),
        ] {
            *component_color = color;
        }
        for (button, hover, active, text, tone) in [
            (&mut colors.button_danger, &mut colors.button_danger_hover, &mut colors.button_danger_active, &mut colors.button_danger_foreground, self.error),
            (&mut colors.button_success, &mut colors.button_success_hover, &mut colors.button_success_active, &mut colors.button_success_foreground, self.success),
            (&mut colors.button_warning, &mut colors.button_warning_hover, &mut colors.button_warning_active, &mut colors.button_warning_foreground, self.warning),
            (&mut colors.button_info, &mut colors.button_info_hover, &mut colors.button_info_active, &mut colors.button_info_foreground, self.info),
        ] {
            (*button, *hover, *active, *text) = (tone.opacity(0.2), tone.opacity(0.3), tone.opacity(0.4), tone);
        }
    }

}
