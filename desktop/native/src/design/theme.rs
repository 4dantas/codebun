use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use super::agents::Agents;

use gpui_kit::component::{Theme as ComponentTheme, ThemeMode};
use gpui_kit::*;
use serde::Deserialize;
use serde_json::Value;

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct ThemeDefinition {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    builtin: bool,
    scheme: ThemeMode,
    colors: HashMap<String, String>,
    #[serde(default)]
    syntax: HashMap<String, String>,
    #[serde(default)]
    terminal: HashMap<String, String>,
}

impl ThemeDefinition {
    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn name(&self) -> &str {
        if self.name.is_empty() { &self.id } else { &self.name }
    }

    pub fn builtin(&self) -> bool {
        self.builtin
    }

    pub fn is_dark(&self) -> bool {
        self.scheme.is_dark()
    }

    pub fn preview(&self, base: &Theme) -> Theme {
        base.clone().with_definition(self)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct AppearancePreferences {
    pub sans: Option<SharedString>,
    pub mono: Option<SharedString>,
    pub ui_scale: f32,
    pub code_size: Option<f32>,
    pub style: Style,
    pub reduce_motion: bool,
    pub shows_prompt_suggestions: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Style {
    #[default]
    Default,
    Brutal,
    Glass,
}

impl Default for AppearancePreferences {
    fn default() -> Self {
        Self { sans: None, mono: None, ui_scale: 1., code_size: None, style: Style::Default, reduce_motion: false, shows_prompt_suggestions: true }
    }
}

impl Theme {
    fn apply_style(&mut self, style: Style) {
        match style {
            Style::Default => {}
            Style::Brutal => {
                (self.radius_sm, self.radius_md, self.radius, self.radius_xl, self.radius_pill) = (px(2.), px(2.), px(2.), px(2.), px(2.));
                self.line = self.line_strong;
                self.line_subtle = self.line_strong;
            }
            Style::Glass => {
                self.radius = px(10.);
                self.surface = self.surface.opacity(0.88);
                let edge: Hsla = match self.mode.is_dark() {
                    true => gpui_kit::white(),
                    false => rgb(0x0f172a).into(),
                };
                let alpha = if self.mode.is_dark() { 0.08 } else { 0.1 };
                self.line = edge.opacity(alpha);
                self.line_subtle = edge.opacity(alpha);
            }
        }
    }

    pub fn scale_with_text(&self, length: Pixels) -> Pixels {
        length * (self.font_size / DESIGN_FONT_SIZE)
    }

    fn with_appearance(mut self, appearance: &AppearancePreferences) -> Self {
        self.apply_style(appearance.style);
        self.reduce_motion = appearance.reduce_motion;
        self.shows_prompt_suggestions = appearance.shows_prompt_suggestions;
        if let Some(sans) = &appearance.sans {
            self.sans = sans.clone();
        }
        if let Some(mono) = &appearance.mono {
            self.mono = mono.clone();
        }
        if appearance.ui_scale != 1. {
            self.font_size = self.font_size * appearance.ui_scale;
            for step in [&mut self.text_xs, &mut self.text_sm, &mut self.text_base, &mut self.text_md, &mut self.text_lg, &mut self.text_xl] {
                step.size = step.size * appearance.ui_scale;
                step.line = step.line * appearance.ui_scale;
            }
            let scale = appearance.ui_scale;
            for size in [&mut self.icon.xs, &mut self.icon.sm, &mut self.icon.md, &mut self.icon.lg, &mut self.control.xs, &mut self.control.sm, &mut self.control.md, &mut self.control.lg] {
                *size = (*size * scale).round();
            }
        }
        if let Some(size) = appearance.code_size {
            self.text_code = text_step(size, size * CODE_LINE_HEIGHT_FACTOR);
        }
        self
    }
}

pub struct ThemeCatalog {
    appearance: AppearancePreferences,
    fallback: Theme,
    definitions: Vec<ThemeDefinition>,
    active_definition: Option<ThemeDefinition>,
}

impl ThemeCatalog {
    pub fn new(fallback: Theme) -> Self {
        Self {
            appearance: AppearancePreferences::default(),
            fallback,
            definitions: Vec::new(),
            active_definition: None,
        }
    }

    pub fn replace(&mut self, definitions: Vec<ThemeDefinition>) {
        self.definitions = definitions;
    }

    pub fn definitions(&self) -> &[ThemeDefinition] {
        &self.definitions
    }

    pub fn set_appearance(&mut self, appearance: AppearancePreferences, cx: &mut App) {
        if self.appearance != appearance {
            use gpui_kit::base::{ReduceMotionPreference, set_reduce_motion_preference};
            let motion = if appearance.reduce_motion { ReduceMotionPreference::Reduce } else { ReduceMotionPreference::System };
            set_reduce_motion_preference(motion, cx);
            self.appearance = appearance;
            self.install_active_theme(cx);
        }
    }

    fn install_active_theme(&self, cx: &mut App) {
        let mut theme = self.fallback.clone();
        if let Some(current) = cx.try_global::<Theme>() {
            theme.agents = current.agents.clone();
        }
        if let Some(definition) = &self.active_definition {
            theme = theme.with_definition(definition);
        }
        theme.with_appearance(&self.appearance).install(cx);
    }

    pub fn select(&mut self, id: Option<&str>, cx: &mut App) {
        let selected_definition = id.and_then(|id| self.definitions.iter().find(|definition| definition.id == id));
        if self.active_definition.as_ref() == selected_definition {
            return;
        }
        self.active_definition = selected_definition.cloned();
        self.install_active_theme(cx);
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TextStep {
    pub size: Pixels,
    pub line: Pixels,
}

const fn text_step(size: f32, line: f32) -> TextStep {
    TextStep { size: px(size), line: px(line) }
}

#[derive(Clone, Debug)]
pub struct Theme {
    pub mode: ThemeMode,
    pub(crate) agents: Arc<Agents>,
    pub reduce_motion: bool,
    pub shows_prompt_suggestions: bool,
    pub(crate) syntax: HashMap<String, Hsla>,
    pub(crate) terminal: HashMap<String, Hsla>,
    pub app: Hsla,
    pub surface: Hsla,
    pub raised: Hsla,
    pub overlay: Hsla,
    pub hover: Hsla,
    pub active: Hsla,
    pub fg: Hsla,
    pub muted: Hsla,
    pub subtle: Hsla,
    pub disabled: Hsla,
    pub line_subtle: Hsla,
    pub line: Hsla,
    pub line_strong: Hsla,
    pub accent: Hsla,
    pub accent_hover: Hsla,
    pub on_accent: Hsla,
    pub chrome: Hsla,
    pub chrome_line: Hsla,
    pub teal: Hsla,
    pub error: Hsla,
    pub success: Hsla,
    pub warning: Hsla,
    pub info: Hsla,
    pub reasoning: Hsla,
    pub scrim: Hsla,
    pub sans: SharedString,
    pub mono: SharedString,
    pub(crate) emoji_fallbacks: Option<FontFallbacks>,
    pub font_size: Pixels,
    pub text_xs: TextStep,
    pub text_sm: TextStep,
    pub text_base: TextStep,
    pub text_md: TextStep,
    pub text_lg: TextStep,
    pub text_xl: TextStep,
    pub text_code: TextStep,
    pub icon: IconSizes,
    pub control: ControlHeights,
    pub radius_sm: Pixels,
    pub radius_md: Pixels,
    pub radius: Pixels,
    pub radius_xl: Pixels,
    pub radius_pill: Pixels,
    pub read_width: Pixels,
    pub title_bar_height: Pixels,
    pub status_bar_height: Pixels,
    pub sidebar_width: Pixels,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct IconSizes {
    pub xs: Pixels,
    pub sm: Pixels,
    pub md: Pixels,
    pub lg: Pixels,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ControlHeights {
    pub xs: Pixels,
    pub sm: Pixels,
    pub md: Pixels,
    pub lg: Pixels,
}

const DESIGN_FONT_SIZE: Pixels = px(13.);
const READING_COLUMN_FRACTION: f32 = 0.65;
const MAX_READING_COLUMN_WIDTH: Pixels = px(880.);
const MAX_RGB_CHANNEL: f32 = 255.;
const CODE_LINE_HEIGHT_FACTOR: f32 = 1.5;

impl Global for Theme {}

fn parse_color_tokens(tokens: &HashMap<String, String>) -> HashMap<String, Hsla> {
    tokens.iter()
        .filter_map(|(token, value)| Some((token.clone(), parse_color(value)?.into())))
        .collect()
}

#[path = "theme/components.rs"]
mod components;
mod highlight;

pub(crate) use highlight::highlight_theme;

impl Default for Theme {
    fn default() -> Self {
        let color = |hex: u32| Hsla::from(rgb(hex));
        Self {
            mode: ThemeMode::Dark,
            agents: Arc::default(),
            reduce_motion: false,
            shows_prompt_suggestions: true,
            syntax: HashMap::new(),
            terminal: HashMap::new(),
            app: color(0x08090a),
            surface: color(0x101114),
            raised: color(0x17181b),
            overlay: color(0x1b1c20),
            hover: color(0x212327),
            active: color(0x2a2c31),
            fg: color(0xf5f3ee),
            muted: color(0xa5a7ab),
            subtle: color(0x8b8d92),
            disabled: color(0x5c5e63),
            line_subtle: color(0x1a1b1e),
            line: color(0x26282c),
            line_strong: color(0x3b3d43),
            accent: color(0xece9e2),
            accent_hover: color(0xffffff),
            on_accent: color(0x08090a),
            chrome: color(0x1d1f23),
            chrome_line: color(0x6f7279),
            teal: color(0xb1b3b7),
            error: color(0xff7a85),
            success: color(0x8fd694),
            warning: color(0xffb627),
            info: color(0x7db8f7),
            reasoning: color(0xb1b3b7),
            scrim: Hsla::from(Rgba { r: 0., g: 0., b: 0., a: 0.7 }),
            sans: "DM Sans Variable".into(),
            emoji_fallbacks: None,
            mono: "DM Mono".into(),
            font_size: DESIGN_FONT_SIZE,
            text_xs: text_step(11., 16.),
            text_sm: text_step(12., 16.),
            text_base: text_step(13., 20.),
            text_md: text_step(14., 20.),
            text_lg: text_step(16., 24.),
            text_xl: text_step(20., 28.),
            text_code: text_step(12., 18.),
            icon: IconSizes { xs: px(12.), sm: px(14.), md: px(16.), lg: px(20.) },
            control: ControlHeights { xs: px(24.), sm: px(28.), md: px(32.), lg: px(36.) },
            radius_sm: px(4.),
            radius_md: px(6.),
            radius: px(8.),
            radius_xl: px(12.),
            radius_pill: px(9999.),
            read_width: px(720.),
            title_bar_height: px(36.),
            status_bar_height: px(24.),
            sidebar_width: px(260.),
        }
    }
}

impl Theme {
    pub fn global(cx: &App) -> &Self {
        cx.global::<Self>()
    }

    pub fn read_width_for(minimum_width: Pixels, width: Pixels) -> Pixels {
        (width * READING_COLUMN_FRACTION).clamp(minimum_width, minimum_width.max(MAX_READING_COLUMN_WIDTH))
    }

    pub fn load(assets: &Path) -> Self {
        let path = assets.join("themes/codebun.json");
        let Ok(text) = std::fs::read_to_string(&path) else {
            return Self::default();
        };
        Self::parse_tokens(&text).unwrap_or_else(|error| {
            eprintln!("codebun-ui: ignoring {}: {error}", path.display());
            Self::default()
        })
    }

    fn parse_tokens(text: &str) -> serde_json::Result<Self> {
        let json: Value = serde_json::from_str(text)?;
        let mut theme = Self::default();
        theme.apply_colors(|key| json["dark"][key].as_str());
        for (key, slot) in [("sans", &mut theme.sans), ("mono", &mut theme.mono)] {
            if let Some(family) = json["typography"][key].as_str() {
                *slot = family.to_string().into();
            }
        }
        for (group, key, slot) in [
            ("typography", "base", &mut theme.font_size),
            ("typography", "baseLineHeight", &mut theme.text_base.line),
            ("typography", "code", &mut theme.text_code.size),
            ("typography", "codeLineHeight", &mut theme.text_code.line),
            ("radius", "default", &mut theme.radius),
            ("spacing", "titleBarHeight", &mut theme.title_bar_height),
            ("spacing", "statusBarHeight", &mut theme.status_bar_height),
        ] {
            if let Some(value) = json[group][key]
                .as_str()
                .and_then(|value| value.trim_end_matches("px").parse::<f32>().ok())
            {
                *slot = px(value);
            }
        }
        theme.text_base.size = theme.font_size;
        Ok(theme)
    }

    fn with_definition(mut self, definition: &ThemeDefinition) -> Self {
        self.mode = definition.scheme;
        self.apply_colors(|key| definition.colors.get(key).map(String::as_str));
        self.syntax = parse_color_tokens(&definition.syntax);
        self.terminal = parse_color_tokens(&definition.terminal);
        self
    }

    pub fn terminal_color(&self, token: &str) -> Option<Hsla> {
        self.terminal.get(token).copied()
    }

    pub fn engine(&self, engine: &str) -> Option<Hsla> {
        self.agents.color(engine, self.mode.is_dark())
    }

    pub fn syntax_color(&self, token: &str, fallback: Hsla) -> Hsla {
        self.syntax.get(token).copied().unwrap_or(fallback)
    }

    fn apply_colors<'a>(&mut self, value: impl Fn(&str) -> Option<&'a str>) {
        for (key, slot) in [
            ("app", &mut self.app),
            ("surface", &mut self.surface),
            ("raised", &mut self.raised),
            ("overlay", &mut self.overlay),
            ("hover", &mut self.hover),
            ("active", &mut self.active),
            ("fg", &mut self.fg),
            ("muted", &mut self.muted),
            ("subtle", &mut self.subtle),
            ("disabled", &mut self.disabled),
            ("line-subtle", &mut self.line_subtle),
            ("line", &mut self.line),
            ("line-strong", &mut self.line_strong),
            ("accent", &mut self.accent),
            ("accent-hover", &mut self.accent_hover),
            ("on-accent", &mut self.on_accent),
            ("chrome", &mut self.chrome),
            ("chrome-line", &mut self.chrome_line),
            ("teal", &mut self.teal),
            ("error", &mut self.error),
            ("success", &mut self.success),
            ("warning", &mut self.warning),
            ("info", &mut self.info),
            ("reasoning", &mut self.reasoning),
            ("scrim", &mut self.scrim),
        ] {
            if let Some(color) = value(key).and_then(parse_color) {
                *slot = color.into();
            }
        }
    }

    pub fn prose_font(&self) -> Font {
        let mut prose_font = font(self.sans.clone());
        prose_font.fallbacks = self.emoji_fallbacks.clone();
        prose_font
    }

    pub fn install(mut self, cx: &mut App) {
        let installed_families = cx.text_system().all_font_names();
        self.sans = resolve_family(&self.sans, &installed_families, ".SystemUIFont");
        self.mono = resolve_family(&self.mono, &installed_families, "DejaVu Sans Mono");
        self.emoji_fallbacks = emoji_fallbacks(&installed_families);
        eprintln!("codebun-ui: fonts sans={:?} mono={:?}", self.sans, self.mono);

        ComponentTheme::change(self.mode, None, cx);
        ComponentTheme::update(cx, |component_theme| self.configure_components(component_theme));
        cx.set_global(self);
    }
}

fn parse_color(value: &str) -> Option<Rgba> {
    if let Ok(color) = Rgba::try_from(value) {
        return Some(color);
    }
    let inner = value.trim().strip_prefix("rgb(")?.strip_suffix(')')?;
    let (channels, alpha) = inner.split_once('/').unwrap_or((inner, "1"));
    let channels: Vec<f32> = channels.split_whitespace().map(str::parse).collect::<Result<_, _>>().ok()?;
    let [red, green, blue] = channels[..] else { return None };
    Some(Rgba { r: red / MAX_RGB_CHANNEL, g: green / MAX_RGB_CHANNEL, b: blue / MAX_RGB_CHANNEL, a: alpha.trim().parse().ok()? })
}

fn emoji_fallbacks(installed_families: &[String]) -> Option<FontFallbacks> {
    const EMOJI_FAMILIES: &[&str] = &[
        "Apple Color Emoji", "Segoe UI Emoji", "Symbola", "Noto Emoji", "Noto Color Emoji", "Twemoji Mozilla",
    ];
    let families: Vec<_> = EMOJI_FAMILIES.iter()
        .filter_map(|family| installed_families.iter().find(|installed| installed.eq_ignore_ascii_case(family)))
        .cloned()
        .collect();
    (!families.is_empty()).then(|| FontFallbacks::from_fonts(families))
}

fn resolve_family(requested_family: &str, installed_families: &[String], fallback: &'static str) -> SharedString {
    [requested_family, requested_family.trim_end_matches(" Variable")]
        .into_iter()
        .find(|name| installed_families.iter().any(|family| family == name))
        .map(|name| name.to_string().into())
        .unwrap_or_else(|| fallback.into())
}

#[cfg(test)]
mod tests {
    use super::{MAX_RGB_CHANNEL, Theme, ThemeDefinition, ThemeMode, emoji_fallbacks, resolve_family};
    use gpui_kit::{Hsla, Rgba, px, rgb};
    use serde_json::json;

    #[test]
    fn the_emoji_chain_uses_installed_families_in_order() {
        assert!(emoji_fallbacks(&["DM Sans Variable".into()]).is_none());
        let installed = ["Noto Color Emoji".into(), "DM Sans Variable".into(), "Noto Emoji".into(), "Symbola".into()];
        let fallbacks = emoji_fallbacks(&installed).unwrap();
        assert_eq!(fallbacks.fallback_list(), ["Symbola", "Noto Emoji", "Noto Color Emoji"]);
    }

    #[test]
    fn reading_column_widens_with_the_chat_up_to_880() {
        let minimum_width = Theme::default().read_width;
        assert_eq!(Theme::read_width_for(minimum_width, px(600.)), minimum_width);
        assert_eq!(Theme::read_width_for(minimum_width, px(1200.)), px(780.));
        assert_eq!(Theme::read_width_for(minimum_width, px(2400.)), px(880.));
    }

    #[test]
    fn reads_a_light_definition_and_keeps_asset_typography() {
        let definition: ThemeDefinition = serde_json::from_value(json!({
            "id": "test-light",
            "scheme": "light",
            "colors": {
                "app": "#fafafa", "fg": "#202020", "line-subtle": "#aaaaaa",
                "scrim": "rgb(10 20 30 / 0.4)",
            },
            "syntax": { "keyword": "#9900ff" },
        })).unwrap();
        let base = Theme::parse_tokens(r#"{"typography":{"base":"14px"}}"#).unwrap();
        let theme = base.with_definition(&definition);

        assert_eq!(theme.mode, ThemeMode::Light);
        assert_eq!(theme.app, Hsla::from(rgb(0xfafafa)));
        assert_eq!(theme.fg, Hsla::from(rgb(0x202020)));
        assert_eq!(theme.line_subtle, Hsla::from(rgb(0xaaaaaa)));
        assert_eq!(theme.scrim.a, 0.4);
        assert_eq!(theme.font_size, px(14.));
        assert_eq!(theme.syntax_color("keyword", theme.reasoning), Hsla::from(rgb(0x9900ff)));
        assert_eq!(theme.syntax_color("string", theme.success), theme.success);
    }

    #[test]
    fn reads_tokens_and_keeps_defaults_for_the_rest() {
        let theme = Theme::parse_tokens(
            r##"{"dark":{"app":"#ff0000","fg":"rgb(1 2 3)"},"spacing":{"statusBarHeight":"30px"}}"##,
        )
        .unwrap();
        assert_eq!(theme.app, Hsla::from(rgb(0xff0000)));
        assert_eq!(theme.fg, Hsla::from(Rgba { r: 1. / MAX_RGB_CHANNEL, g: 2. / MAX_RGB_CHANNEL, b: 3. / MAX_RGB_CHANNEL, a: 1. }));
        assert_eq!(Theme::parse_tokens(r#"{"dark":{"scrim":"rgb(4 6 9 / 0.5)","fg":"red"}}"#).unwrap().scrim.a, 0.5);
        assert_eq!(Theme::parse_tokens(r#"{"dark":{"fg":"rgb(1 2)"}}"#).unwrap().fg, Theme::default().fg);
        assert_eq!(theme.status_bar_height, px(30.));
        let type_scale = Theme::parse_tokens(r#"{"typography":{"base":"14px","baseLineHeight":"22px","code":"11px"},"radius":{"default":"6px"}}"#).unwrap();
        assert_eq!((type_scale.font_size, type_scale.text_base.size, type_scale.text_base.line), (px(14.), px(14.), px(22.)));
        assert_eq!((type_scale.text_code.size, type_scale.text_code.line, type_scale.radius), (px(11.), px(18.), px(6.)));
        assert!(Theme::parse_tokens("not json").is_err());
    }

    #[test]
    fn lengths_scale_with_the_chosen_text_size() {
        let larger = super::AppearancePreferences { ui_scale: 18. / 13., ..Default::default() };
        assert_eq!(Theme::default().scale_with_text(px(520.)), px(520.));
        assert_eq!(Theme::default().with_appearance(&larger).scale_with_text(px(520.)), px(720.));
    }

    #[test]
    fn styles_change_tokens_and_flags_follow_the_choices() {
        let choose = |style, reduce_motion| super::AppearancePreferences { style, reduce_motion, ..Default::default() };
        let brutal = Theme::default().with_appearance(&choose(super::Style::Brutal, true));
        assert_eq!((brutal.radius, brutal.radius_pill, brutal.line, brutal.reduce_motion), (px(2.), px(2.), brutal.line_strong, true));
        let glass = Theme::default().with_appearance(&choose(super::Style::Glass, false));
        assert_eq!((glass.radius, glass.surface.a, glass.line.a), (px(10.), 0.88, 0.08));
        assert_eq!(Theme::default().with_appearance(&Default::default()).line, Theme::default().line);
    }

    #[test]
    fn component_corners_follow_the_style() {
        let brutal = Theme::default().with_appearance(&super::AppearancePreferences { style: super::Style::Brutal, ..Default::default() });
        for theme in [Theme::default(), brutal] {
            let mut component_theme = gpui_kit::component::Theme::default();
            theme.configure_components(&mut component_theme);
            assert_eq!((component_theme.radius, component_theme.radius_lg), (theme.radius, theme.radius_xl));
        }
    }

    #[test]
    fn component_palette_follows_the_theme() {
        let theme = Theme { line_strong: rgb(0x112233).into(), raised: rgb(0x445566).into(), ..Theme::default() };
        let mut colors = gpui_kit::component::ThemeColor::default();
        theme.paint_components(&mut colors);
        assert_eq!((colors.input, colors.button, colors.muted), (theme.line_strong, theme.raised, theme.raised));
        assert_eq!((colors.button_danger, colors.button_danger_foreground), (theme.error.opacity(0.2), theme.error));
        assert_eq!((colors.list_hover, colors.list_active, colors.switch), (theme.hover, theme.chrome, theme.line_strong));
        assert_eq!((colors.selection, colors.tab_bar.a), (theme.chrome_line.opacity(0.4), 0.));
        assert_eq!((colors.list_highlight_foreground, colors.chart_1, colors.scrollbar.a), (theme.info, theme.info, 0.));
    }

    #[test]
    fn falls_back_when_the_family_is_missing() {
        let installed_families = vec!["DM Sans".to_string()];
        assert_eq!(
            resolve_family("DM Sans Variable", &installed_families, "x"),
            "DM Sans"
        );
        assert_eq!(resolve_family("DM Mono", &installed_families, "x"), "x");
    }
}
