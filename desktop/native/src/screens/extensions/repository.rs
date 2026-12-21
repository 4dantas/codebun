use super::{Extension, ExtensionsScreen, Kind, ui};
use crate::design::{
    format::{compact, date_time},
    i18n::pick,
    kit,
    theme::Theme,
};
use crate::design::inline_image::decode_inline_image;
use gpui_kit::component::text::TextView;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

const SELECTION_DELAY: Duration = Duration::from_millis(350);
const MAX_SOURCES: usize = 32;
const SUMMARY_TTL: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Default)]
pub(super) struct Repositories {
    active: Option<(String, bool)>,
    request: Option<Task<()>>,
    failed: bool,
    last_attempt: Option<Instant>,
    summaries: HashMap<String, Summary>,
    document: Document,
}

struct Summary {
    received: Instant,
    repository: Value,
    avatar: Option<Arc<Image>>,
    skills: HashMap<String, String>,
    skills_received: Option<Instant>,
    stale: bool,
}

#[derive(Default)]
struct Document {
    expanded: bool,
    request: Option<Task<()>>,
    response: Option<Value>,
}

fn github_source(extension: &Extension) -> Option<String> {
    let source = match extension.id.as_str() {
        "agent:codex" => "openai/codex",
        "agent:claude" => "anthropics/claude-code",
        "tool:lightpanda" => "lightpanda-io/browser",
        "tool:rtk" => "rtk-ai/rtk",
        "language:typescript" => "typescript-language-server/typescript-language-server",
        "language:rust" => "rust-lang/rust-analyzer",
        "language:python" => "detachhead/basedpyright",
        "language:go" => "golang/tools",
        _ if extension.kind == Kind::Skill => &extension.publisher,
        _ => extension.homepage.as_deref()?.strip_prefix("https://github.com/")?,
    };
    let (owner, suffix) = source.split_once('/')?;
    if extension.kind == Kind::Skill && suffix.contains(['/', '?', '#']) {
        return None;
    }
    let name = suffix.split(['/', '?', '#']).next()?;
    let name = name.strip_suffix(".git").unwrap_or(name);
    if owner.len() > 39
        || !owner.starts_with(|letter: char| letter.is_ascii_alphanumeric())
        || !owner.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        || matches!(name, "" | "." | "..")
        || name.len() > 100
        || !name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    {
        return None;
    }
    Some(format!("{owner}/{name}"))
}

fn skill_slug(url: &str) -> String {
    let name = url.rsplit('/').next().unwrap_or_default().trim().to_ascii_lowercase();
    let mut slug = String::new();
    let mut separator = false;
    for letter in name.chars() {
        if letter.is_ascii_alphanumeric() || "._-".contains(letter) {
            if separator {
                slug.push('-');
            }
            separator = false;
            slug.push(letter);
        } else {
            separator = true;
        }
    }
    slug.trim_matches('-').to_owned()
}

impl Repositories {
    pub(super) fn fill_descriptions(&self, entries: &mut [Extension]) {
        for entry in entries.iter_mut().filter(|entry| entry.description.trim().is_empty()) {
            let Some(source) = github_source(entry) else { continue };
            let Some(summary) = self.summaries.get(&source) else { continue };
            let description = if entry.kind == Kind::Skill {
                let url = entry.homepage.as_deref().unwrap_or(&entry.id);
                summary
                    .skills_received
                    .filter(|received| received.elapsed() < SUMMARY_TTL)
                    .and_then(|_| summary.skills.get(&skill_slug(url)))
                    .map(String::as_str)
            } else if summary.received.elapsed() < SUMMARY_TTL {
                summary.repository["description"].as_str()
            } else {
                None
            };
            if let Some(description) = description {
                entry.description = description.to_owned();
            }
        }
    }

    fn remember(&mut self, source: String, mut response: Value) {
        if response["source"] != source || (!response["repository"].is_object() && !response["skills"].is_array()) {
            return;
        }
        if self.summaries.len() >= MAX_SOURCES
            && !self.summaries.contains_key(&source)
            && let Some(oldest) = self.summaries.iter().min_by_key(|(_, summary)| summary.received).map(|(source, _)| source.clone())
        {
            self.summaries.remove(&oldest);
        }
        let summary = self.summaries.entry(source).or_insert_with(|| Summary {
            received: Instant::now(),
            repository: Value::Null,
            avatar: None,
            skills: HashMap::new(),
            skills_received: None,
            stale: false,
        });
        let has_repository = response["repository"].is_object();
        if has_repository {
            summary.received = Instant::now();
            summary.repository = response["repository"].take();
            summary.avatar = summary.repository["avatar"].as_str().and_then(decode_inline_image).map(Arc::new);
        }
        if let Some(entries) = response["skills"].as_array() {
            summary.skills_received = Some(Instant::now());
            summary.skills =
                entries.iter().filter_map(|entry| Some((entry["skillId"].as_str()?.to_owned(), entry["description"].as_str()?.to_owned()))).collect();
        }
        summary.stale = response["stale"] == true || !has_repository && !summary.repository.is_null();
    }
}

impl ExtensionsScreen {
    pub(super) fn follow_repository(&mut self, extension: Option<&Extension>, cx: &mut Context<Self>) {
        let selection = extension.and_then(|entry| Some((github_source(entry)?, entry.kind == Kind::Skill)));
        if selection == self.repositories.active {
            if self.repositories.last_attempt.is_some_and(|attempt| attempt.elapsed() >= SUMMARY_TTL) && self.repositories.request.is_none() {
                self.request_repository(false, cx);
            }
            return;
        }
        self.repositories.active = selection;
        self.repositories.request = None;
        self.repositories.document = Document::default();
        self.repositories.last_attempt = None;
        self.request_repository(false, cx);
    }

    pub(super) fn request_repository(&mut self, retry: bool, cx: &mut Context<Self>) {
        let Some((source, include_skills)) = self.repositories.active.clone() else { return };
        self.repositories.last_attempt = Some(Instant::now());
        self.repositories.failed = false;
        let model = self.model.clone();
        self.repositories.request = Some(cx.spawn(async move |screen, cx| {
            cx.background_executor().timer(SELECTION_DELAY).await;
            let input = json!({"source":source, "includeSkills":include_skills, "retry":retry});
            let request = model.read_with(cx, |model, cx| model.call("extensionRepository", input, cx));
            let response = request.await.unwrap_or_default();
            let _ = screen.update(cx, |screen, cx| {
                let repositories = &mut screen.repositories;
                if repositories.active.as_ref().is_some_and(|key| key.0 == source && key.1 == include_skills) {
                    repositories.request = None;
                    repositories.failed =
                        response["source"] != source || !response["repository"].is_object() || (include_skills && !response["skills"].is_array());
                    repositories.remember(source, response);
                    cx.notify();
                }
            });
        }));
    }

    fn toggle_readme(&mut self, cx: &mut Context<Self>) {
        let Some((source, _)) = self.repositories.active.clone() else { return };
        let document = &mut self.repositories.document;
        document.expanded = !document.expanded;
        cx.notify();
        if !document.expanded || document.response.as_ref().is_some_and(Value::is_object) {
            return;
        }
        document.response = None;
        let request = self.model.read(cx).call("extensionReadme", json!({"source":source}), cx);
        document.request = Some(cx.spawn(async move |screen, cx| {
            let response = request.await.unwrap_or_default();
            let _ = screen.update(cx, |screen, cx| {
                if screen.repositories.active.as_ref().is_some_and(|key| key.0 == source) {
                    screen.repositories.document.response = Some(response);
                    cx.notify();
                }
            });
        }));
    }

    fn repository_retry(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = &self.shown.locale;
        div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(8.))
            .child(ui::line(pick(locale, "Alguns dados do GitHub estão indisponíveis.", "Some GitHub details are unavailable."), theme.muted, theme))
            .child(ui::button(
                "repository-retry",
                pick(locale, "Tentar novamente", "Try again"),
                ui::Variant::Ghost,
                true,
                false,
                theme,
                cx.listener(|screen, _, _, cx| {
                    screen.request_repository(true, cx);
                    cx.notify();
                }),
            ))
    }

    pub(super) fn repository_panel(&self, extension: &Extension, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        let (source, _) = self.repositories.active.as_ref()?;
        let summary = self.repositories.summaries.get(source);
        let document = &self.repositories.document;
        let locale = &self.shown.locale;
        let url = format!("https://github.com/{source}");
        let label = if document.expanded { pick(locale, "Ocultar README", "Hide README") } else { "README" };
        let header = div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(8.))
            .children(summary.and_then(|summary| summary.avatar.clone()).map(|avatar| img(avatar).size(px(22.)).rounded_full()))
            .child(ui::button_icon("repository-source", "ExternalLink", source.clone(), ui::Variant::Ghost, false, theme, move |_, _, cx| {
                cx.open_url(&url)
            }))
            .child(div().flex_1())
            .child(ui::button(
                "repository-readme",
                label,
                ui::Variant::Secondary,
                true,
                false,
                theme,
                cx.listener(|screen, _, _, cx| screen.toggle_readme(cx)),
            ));
        let mut panel = div().flex().flex_col().gap(px(8.)).p(px(12.)).border_1().border_color(theme.line_subtle).rounded(px(10.)).child(header);
        if let Some(summary) = summary {
            let repository = &summary.repository;
            if let Some(description) =
                repository["description"].as_str().filter(|description| !description.is_empty() && **description != extension.description)
            {
                panel = panel.child(div().text_color(theme.muted).child(description.to_owned()));
            }
            panel = panel.children(repository_stats(repository, locale, theme));
        }
        if self.repositories.request.is_some() && summary.is_none() {
            panel = panel.child(ui::skeleton(None, 16.));
        } else if self.repositories.failed {
            panel = panel.child(self.repository_retry(theme, cx));
        }
        if summary.is_some_and(|summary| summary.stale || summary.received.elapsed() >= SUMMARY_TTL)
            || (document.expanded && document.response.as_ref().is_some_and(|response| response["stale"] == true))
        {
            panel = panel.child(ui::line(pick(locale, "Exibindo resultados salvos.", "Showing cached results."), theme.muted, theme));
        }
        Some(panel.when(document.expanded, |panel| panel.child(document.render(source, locale, theme))))
    }
}

fn repository_stats(repository: &Value, locale: &str, theme: &Theme) -> Option<Div> {
    let stars = compact(repository["stars"].as_f64()?, locale);
    Some(
        div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(8.))
            .child(kit::icon("Star", theme.icon.sm, theme.muted))
            .child(ui::line(stars, theme.muted, theme))
            .children(repository["license"].as_str().map(|license| ui::line(license.to_owned(), theme.muted, theme)))
            .children(
                repository["pushedAt"]
                    .as_str()
                    .map(|date| ui::line(format!("{} · {}", pick(locale, "Último envio", "Last push"), date_time(date, locale)), theme.muted, theme)),
            ),
    )
}

impl Document {
    fn render(&self, source: &str, locale: &str, theme: &Theme) -> AnyElement {
        let Some(response) = self.response.as_ref() else { return ui::skeleton(None, 60.).into_any_element() };
        let Some(markdown) = response["markdown"].as_str() else {
            return ui::line(pick(locale, "README indisponível.", "README unavailable."), theme.muted, theme).into_any_element();
        };
        TextView::markdown(SharedString::from(format!("readme-{source}")), markdown.to_owned())
            .selectable(true)
            .link(|_, _| None)
            .image_source(|_| ImageSource::Custom(Arc::new(|_, _| None)))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::{Extension, Kind, Repositories, github_source};
    use serde_json::json;

    #[test]
    fn matches_normalized_ids_and_preserves_successful_resources() {
        let mut repositories = Repositories::default();
        let source = "org/repo";
        repositories.remember(source.into(), json!({"source":source,"repository":{"description":"Summary"}}));
        repositories.remember(source.into(), json!({"source":source,"skills":[{"skillId":"ckm-design","description":"Specific"}]}));
        let mut entries = [Extension::new("https://skills.sh/org/repo/ckm:design".into(), Kind::Skill, "Design", source, "")];
        repositories.fill_descriptions(&mut entries);
        assert_eq!(entries[0].description, "Specific");
        assert_eq!(repositories.summaries[source].repository["description"], "Summary");
        assert!(repositories.summaries[source].stale);
    }

    #[test]
    fn resolves_only_known_repositories() {
        let mut extension = Extension::new("feature:sample".into(), Kind::Feature, "Sample", "", "");
        for url in ["https://github.com.example/org/repo", "https://github.com/../repo", "https://github.com/user/..", "file:///local"] {
            extension.homepage = Some(url.into());
            assert_eq!(github_source(&extension), None);
        }
        extension.homepage = Some("https://github.com/owner/repo.git/tree/main".into());
        assert_eq!(github_source(&extension).as_deref(), Some("owner/repo"));
        extension.id = "tool:lightpanda".into();
        extension.homepage = None;
        assert_eq!(github_source(&extension).as_deref(), Some("lightpanda-io/browser"));
    }

    #[test]
    fn distinguishes_manifest_descriptions_from_repository_descriptions() {
        let mut repositories = Repositories::default();
        let source = "org/repo";
        repositories.remember(
            source.into(),
            json!({"source":source,"repository":{"description":"Summary"},"skills":[{"skillId":"one","description":"First"}]}),
        );
        let mut entries = [
            Extension::new("https://skills.sh/org/repo/one".into(), Kind::Skill, "One", source, ""),
            Extension::new("https://skills.sh/org/repo/two".into(), Kind::Skill, "Two", source, ""),
            Extension::new("feature:example".into(), Kind::Feature, "Example", "", ""),
            Extension::new("feature:local".into(), Kind::Feature, "Local", "", "Traduzido"),
        ];
        for entry in &mut entries[2..] {
            entry.homepage = Some("https://github.com/org/repo".into());
        }
        repositories.fill_descriptions(&mut entries);
        assert_eq!(entries.map(|entry| entry.description), ["First", "", "Summary", "Traduzido"]);
    }
}
