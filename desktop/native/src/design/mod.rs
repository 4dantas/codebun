pub(crate) struct WindowScope<'a, C> {
    pub window: &'a mut gpui_kit::Window,
    pub cx: &'a mut C,
}

pub(crate) struct ViewStyle<'locale, 'theme> {
    pub locale: &'locale str,
    pub theme: &'theme theme::Theme,
}

#[cfg(target_os = "linux")]
pub(crate) mod agent_cursor;
#[cfg(target_os = "linux")]
pub(crate) mod window_opacity;
pub(crate) mod symbols;
pub(crate) mod assets;
pub(crate) mod glyph;
pub(crate) mod icon_pack;
pub(crate) mod inline_image;
pub mod agents;
pub(crate) mod raster;
pub(crate) mod mermaid;
pub mod art;
pub mod format;
pub mod fuzzy;
pub mod i18n;
pub(crate) mod key_badge;
pub mod kit;
pub mod measured;
pub(crate) mod scope_select;
pub mod theme;
