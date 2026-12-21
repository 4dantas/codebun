use std::sync::OnceLock;

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::Value;

use crate::design::i18n::pick;
use crate::design::theme::Theme;

use super::catalog::{self, Extension, Kind, LanguageServer, abbreviate_home_dir};
use super::ui::{self, Tone, labeled, labeled_value};
use super::ExtensionsScreen;

impl ExtensionsScreen {
    pub(super) fn render_extension_details(&self, extension: &Extension, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let theme = &theme;
        let locale = self.shown.locale.clone();
        let plugin = extension.engine.as_ref().and_then(|engine| self.plugin(engine));
        let facts = extension_facts(extension, plugin.as_ref(), &locale, theme)
            .children(extension.homepage.clone().map(|url| self.homepage_fact(url, &locale, theme)));
        let mut body = div().flex().flex_col().gap(px(16.)).child(facts);
        if let Some(server) = extension.mcp_server.as_ref().filter(|_| extension.installed()) {
            body = body.child(self.mcp_controls(server, theme, cx));
        }
        if let Some((_, colors)) = &extension.theme {
            body = body.child(theme_palette(colors, &locale, theme));
        }
        if extension.id == "icons:solar" {
            body = body.child(icon_pack_preview(&locale, theme));
        }
        if !extension.contributes.is_empty() {
            body = body.child(feature_contributions(&extension.contributes, &locale, theme));
        }
        body
    }

    fn homepage_fact(&self, url: String, locale: &str, theme: &Theme) -> Div {
        let model = self.model.clone();
        let hover = theme.fg;
        let link = div()
            .id("homepage")
            .tab_index(0)
            .cursor_pointer()
            .truncate()
            .font_family(theme.mono.clone())
            .text_color(theme.muted)
            .hover(move |style| style.text_color(hover).underline())
            .child(url.clone())
            .on_click(move |_, window, cx| {
                crate::shell::open_external(&model, &url, window, cx).detach()
            });
        labeled(pick(locale, "Site", "Website"), link, theme)
    }
}

fn extension_facts(extension: &Extension, plugin: Option<&Value>, locale: &str, theme: &Theme) -> Div {
    let mut facts = div()
        .flex()
        .flex_col()
        .gap(px(8.))
        .when(!extension.publisher.is_empty(), |facts| {
            facts.child(labeled_value(pick(locale, "Publicado por", "Published by"), extension.publisher.clone(), theme))
        })
        .child(labeled_value(pick(locale, "Identificador", "Identifier"), extension.id.clone(), theme))
        .children(extension.license.clone().map(|license| labeled_value(pick(locale, "Licença", "License"), license, theme)))
        .children(extension.version.clone().map(|version| labeled_value(pick(locale, "Versão", "Version"), version, theme)));
    if let Some(plugin) = plugin {
        if let Some(binary) = plugin["binary"].as_str() {
            facts = facts.child(labeled_value(pick(locale, "Comando", "Command"), binary.to_owned(), theme));
        }
        if let Some(install_command) = plugin["install"].as_str() {
            facts = facts.child(labeled_value(pick(locale, "Instalador", "Installer"), install_command.to_owned(), theme));
        }
    }
    if let Some((scheme, _)) = &extension.theme {
        let scheme_label = if scheme == "light" { pick(locale, "Claro", "Light") } else { pick(locale, "Escuro", "Dark") };
        facts = facts.child(labeled_value(pick(locale, "Esquema de cores", "Color scheme"), scheme_label, theme));
    }
    if let Some(server) = extension.mcp_server.as_ref().filter(|_| extension.kind == Kind::Mcp) {
        let is_installed = extension.state != catalog::State::NotInstalled;
        facts = facts.children(mcp_server_facts(server, is_installed, locale).into_iter().map(|(label, fact)| labeled_value(label, fact, theme)));
    }
    if let Some(server) = &extension.language {
        facts = facts.children(
            language_server_facts(server, locale).into_iter().map(|(label, fact)| labeled_value(label, fact, theme)),
        );
    }
    facts
}

fn mcp_server_facts(server: &Value, is_installed: bool, locale: &str) -> Vec<(&'static str, String)> {
    let words = |key: &str| server[key].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>();
    let uses_http = server["transport"] == "http";
    let command = std::iter::once(server["command"].as_str().unwrap_or_default().to_owned()).chain(words("args")).collect::<Vec<_>>().join(" ");
    let variables = match server["env"].as_object() {
        Some(environment) => environment.keys().cloned().collect(),
        None => words("envKeys"),
    };
    let scope = match server["scope"].as_str() {
        _ if !is_installed => None,
        Some("project") => Some(pick(locale, "Este projeto", "This project").to_owned()),
        _ => Some("Global".to_owned()),
    };
    [
        (pick(locale, "Transporte", "Transport"), Some(if uses_http { "HTTP" } else { "stdio" }.to_owned())),
        (pick(locale, "Endereço", "URL"), server["url"].as_str().filter(|_| uses_http).map(str::to_owned)),
        (pick(locale, "Comando", "Command"), (!uses_http).then_some(command)),
        (pick(locale, "Escopo", "Scope"), scope),
        (pick(locale, "Variáveis de ambiente", "Environment variables"), Some(variables.join(", "))),
    ]
    .into_iter()
    .filter_map(|(label, fact)| Some((label, fact.filter(|fact| !fact.trim().is_empty())?)))
    .collect()
}

fn language_server_facts(server: &LanguageServer, locale: &str) -> Vec<(&'static str, String)> {
    let files = server.file_extensions.iter().map(|extension| format!(".{extension}")).collect::<Vec<_>>().join(" ");
    [
        (pick(locale, "Caminho", "Path"), server.found_path.as_deref().map(abbreviate_home_dir)),
        (pick(locale, "Arquivos", "Files"), Some(files)),
        (pick(locale, "Instalador", "Installer"), server.install_command.clone()),
        (pick(locale, "Erro", "Error"), server.error.clone()),
    ]
    .into_iter()
    .filter_map(|(label, fact)| Some((label, fact.filter(|fact| !fact.is_empty())?)))
    .collect()
}

fn theme_palette(preview: &[String], locale: &str, theme: &Theme) -> Div {
    section(pick(locale, "Paleta de cores", "Color palette"), theme).child(
        div().flex().flex_wrap().gap(px(8.)).children(preview.iter().filter_map(|color| {
            let color = Rgba::try_from(color.as_str()).ok()?;
            Some(div().size(theme.control.sm).rounded_full().border_1().border_color(theme.line).bg(color))
        })),
    )
}

fn icon_pack_preview(locale: &str, theme: &Theme) -> Div {
    section(pick(locale, "Prévia dos ícones", "Icon preview"), theme).child(
        div()
            .flex()
            .flex_wrap()
            .gap(px(4.))
            .max_w(px(448.))
            .p(px(8.))
            .rounded(theme.radius)
            .border_1()
            .border_color(theme.line_subtle)
            .bg(theme.surface)
            .children(load_solar_icons().iter().map(|source| {
                div().size(theme.control.md).flex().items_center().justify_center().child(
                    svg().data(source.as_bytes()).size(theme.icon.md).text_color(theme.muted),
                )
            })),
    )
}

fn feature_contributions(contributions: &[String], locale: &str, theme: &Theme) -> Div {
    section(pick(locale, "Contribui com", "Contributes"), theme).child(
        div().flex().flex_wrap().gap(px(4.)).children(contributions.iter().map(|piece| {
            let label = match piece.as_str() {
                "view" => pick(locale, "Visão", "View"),
                "panel" => pick(locale, "Painel", "Panel"),
                "status" => pick(locale, "Barra de status", "Status bar"),
                "settings" => pick(locale, "Configurações", "Settings"),
                "commands" => pick(locale, "Comandos", "Commands"),
                "editor" => pick(locale, "Editor", "Editor"),
                "whiteboard" => pick(locale, "Quadro branco", "Whiteboard"),
                _ => pick(locale, "Editor de arquivos", "File editor"),
            };
            ui::badge(label, Tone::Neutral, theme)
        })),
    )
}

fn section(title: &'static str, theme: &Theme) -> Div {
    div()
        .flex()
        .flex_col()
        .gap(px(8.))
        .child(div().text_size(theme.text_sm.size).font_weight(FontWeight::MEDIUM).text_color(theme.muted).child(title))
}

fn load_solar_icons() -> &'static [SharedString] {
    static ICONS: OnceLock<Vec<SharedString>> = OnceLock::new();
    ICONS.get_or_init(|| {
        let preview = include_str!("../../../assets/icon-packs/solar-preview.json");
        let drawings: Vec<String> = serde_json::from_str(preview)
            .expect("The embedded Solar preview must contain an array of SVG bodies");
        drawings
            .into_iter()
            .map(|svg_body| {
                format!(r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" color="black">{svg_body}</svg>"#)
                    .into()
            })
            .collect()
    })
}

#[cfg(test)]
mod tests {
    use super::load_solar_icons;

    #[test]
    fn loads_all_solar_preview_drawings_as_svg_documents() {
        let drawings = load_solar_icons();
        assert_eq!(drawings.len(), 24);
        for drawing in drawings {
            assert!(drawing.starts_with(r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" color="black">"#));
            assert!(drawing.ends_with("</svg>"));
        }
    }
}
