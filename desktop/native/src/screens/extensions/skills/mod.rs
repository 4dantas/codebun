mod actions;
mod browser;
mod details;

use crate::screens::extensions::catalog::ExtensionMetadata;
use super::catalog::{Extension, Kind, State};
use super::hub_components::{items, text};
use super::{ExtensionsScreen, skeletons, ui};
use crate::design::i18n::pick;
use gpui_kit::*;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::time::Duration;

const SEARCH_DELAY: Duration = Duration::from_millis(300);
const VIEWS: [&str; 4] = ["all-time", "trending", "hot", "official"];
const CATALOG_PREFIX: &str = "https://skills.sh/";

#[derive(Default)]
pub(super) struct Skills {
    installed: Vec<Value>,
    pub(super) registry_error: Option<String>,
    registry_request: Option<Task<()>>,
    is_local: bool,
    ranking: usize,
    entries: Vec<Value>,
    next_page: Option<u64>,
    catalog_error: Option<String>,
    stale: bool,
    catalog_request: Option<Task<()>>,
    scroll: UniformListScrollHandle,
    preview: Preview,
    preview_request: Option<Task<()>>,
    import_path: Option<String>,
}

#[derive(Default)]
struct Preview {
    key: String,
    content: Value,
    error: Option<String>,
    loading: bool,
    tab: usize,
}

fn catalog_url(entry: &Value) -> String {
    format!("{CATALOG_PREFIX}{}/{}", text(entry, "source"), text(entry, "skillId"))
}

fn catalog_ref(url: &str) -> Option<Value> {
    let (source, slug) = url.strip_prefix(CATALOG_PREFIX)?.rsplit_once('/')?;
    if source.split('/').count() != 2 || slug.is_empty() {
        return None;
    }
    Some(json!({"source":source, "skillId":slug}))
}

fn local_extension(record: &Value) -> Extension {
    let name = text(record, "name");
    let publisher = catalog_ref(&text(record, "source")).map(|reference| text(&reference, "source")).unwrap_or_default();
    let mut extension = Extension::new(
        format!("skill:{name}"),
        Kind::Skill,
        ExtensionMetadata { name: &name, publisher: &publisher, description: &text(record, "description") },
    );
    if !publisher.is_empty() {
        extension.homepage = Some(text(record, "source"));
    }
    extension.state = if record["enabled"] == true { State::Enabled } else { State::Disabled };
    extension
}

impl Skills {
    pub(super) fn is_loading_installed(&self) -> bool {
        self.registry_request.is_some() && self.installed.is_empty()
    }

    fn is_loading_list(&self) -> bool {
        if self.is_local { self.is_loading_installed() } else { self.catalog_request.is_some() }
    }

    fn is_refreshing_list(&self) -> bool {
        if self.is_local {
            return self.registry_request.is_some() && !self.installed.is_empty();
        }
        self.catalog_request.is_some() && !self.entries.is_empty() && self.next_page.is_none()
    }

    pub(super) fn clear_preview(&mut self) {
        self.preview_request = None;
        self.preview = Preview::default();
        self.import_path = None;
    }

    pub(super) fn local_extensions(&self) -> impl Iterator<Item = Extension> + '_ {
        self.installed.iter().map(local_extension)
    }

    fn record(&self, key: &str) -> Option<&Value> {
        self.installed.iter().find(|record| match key.strip_prefix("skill:") {
            Some(name) => record["name"] == name,
            None => record["source"] == key,
        })
    }

    fn listing(&self, query: &str) -> Vec<Extension> {
        if self.is_local {
            return self.local_extensions().filter(|extension| super::catalog::matches(extension, super::Filter::All, None, query)).collect();
        }
        let sources: std::collections::HashMap<_, _> =
            self.installed.iter().filter_map(|record| Some((record["source"].as_str()?, record["enabled"] == true))).collect();
        self.entries
            .iter()
            .map(|entry| {
                let key = catalog_url(entry);
                let mut extension = Extension::new(
                    key.clone(),
                    Kind::Skill,
                    ExtensionMetadata { name: &text(entry, "name"), publisher: &text(entry, "source"), description: "" },
                );
                extension.state = match sources.get(key.as_str()) {
                    Some(true) => State::Enabled,
                    Some(false) => State::Disabled,
                    None if self.is_loading_installed() => State::Checking,
                    None => State::NotInstalled,
                };
                extension
            })
            .collect()
    }

    fn append_page(&mut self, mut page: Value) {
        let mut known: HashSet<_> = self.entries.iter().map(catalog_url).collect();
        self.entries.extend(items(page["skills"].take()).into_iter().filter(|entry| known.insert(catalog_url(entry))));
        self.stale |= page["stale"] == true;
        self.next_page = page["page"].as_u64().filter(|_| page["hasMore"] == true).map(|page| page + 1);
    }

    fn accept_page(&mut self, page_number: u64, reply: Result<Value, String>) {
        self.catalog_request = None;
        match reply {
            Ok(page) => {
                self.catalog_error = None;
                if page_number == 0 {
                    self.entries.clear();
                    self.stale = false;
                }
                self.append_page(page);
            }
            Err(error) => self.catalog_error = Some(error),
        }
    }
}

impl ExtensionsScreen {
    pub(super) fn reload_skills(&mut self, cx: &mut Context<Self>) {
        self.skills.registry_error = None;
        let request = self.model.read(cx).call("skillRegistryList", Value::Null, cx);
        self.skills.registry_request = Some(cx.spawn(async move |screen, cx| {
            let reply = request.await;
            let _ = screen.update(cx, |screen, cx| {
                screen.skills.registry_request = None;
                match reply {
                    Ok(records) => screen.skills.installed = items(records),
                    Err(error) => screen.skills.registry_error = Some(error),
                }
                cx.notify();
            });
        }));
    }

    pub(super) fn change_kind(&mut self, kind: Option<Kind>, window: &mut Window, cx: &mut Context<Self>) {
        let changes_skills = self.kind_filter == Some(Kind::Skill) || kind == Some(Kind::Skill);
        if kind == Some(Kind::Mcp) {
            self.reload_mcp_registry(cx);
        }
        self.kind_filter = kind;
        if changes_skills {
            self.search.update(cx, |search, cx| search.set_value("", window, cx));
            self.query.clear();
            self.skills.is_local = false;
            self.search_skills(cx);
        }
        cx.notify();
    }

    pub(super) fn search_skills(&mut self, cx: &mut Context<Self>) {
        self.reset_skill_listing(false, cx);
    }

    fn reset_skill_listing(&mut self, refresh: bool, cx: &mut Context<Self>) {
        if !refresh {
            self.selected.clear();
            self.skills.clear_preview();
            self.skills.entries.clear();
            self.skills.stale = false;
            self.skills.scroll = UniformListScrollHandle::new();
        }
        self.skills.catalog_request = None;
        self.skills.next_page = None;
        self.skills.catalog_error = None;
        if self.kind_filter == Some(Kind::Skill) && !self.skills.is_local && self.query.trim().chars().count() != 1 {
            self.load_skill_page(refresh, cx);
        }
        cx.notify();
    }

    fn load_skill_page(&mut self, refresh: bool, cx: &mut Context<Self>) {
        let page = self.skills.next_page.unwrap_or_default();
        let query = self.query.trim();
        let should_delay = !query.is_empty() && !refresh;
        let input = json!({"query":query, "page":page, "view":VIEWS[self.skills.ranking], "refresh":refresh});
        let model = self.model.clone();
        self.skills.catalog_error = None;
        self.skills.catalog_request = Some(cx.spawn(async move |screen, cx| {
            if should_delay {
                cx.background_executor().timer(SEARCH_DELAY).await;
            }
            let request = model.read_with(cx, |model, cx| model.call("skillCatalogList", input, cx));
            let reply = request.await;
            let _ = screen.update(cx, |screen, cx| {
                screen.skills.accept_page(page, reply);
                cx.notify();
            });
        }));
        cx.notify();
    }

    fn request_skill_preview(&mut self, key: String, input: Value, cx: &mut Context<Self>) {
        self.skills.preview = Preview { key, loading: true, tab: 1, ..Default::default() };
        let request = self.model.read(cx).call("skillPreview", input, cx);
        self.skills.preview_request = Some(cx.spawn(async move |screen, cx| {
            let reply = request.await;
            let _ = screen.update(cx, |screen, cx| {
                let preview = &mut screen.skills.preview;
                preview.loading = false;
                match reply {
                    Ok(content) => preview.content = content,
                    Err(error) => preview.error = Some(error),
                }
                cx.notify();
            });
        }));
        cx.notify();
    }
}

#[cfg(test)]
mod tests {
    use super::{Skills, State, Task};
    use serde_json::json;

    #[test]
    fn catalog_entries_wait_for_the_local_registry_before_offering_installation() {
        let mut skills = Skills { registry_request: Some(Task::ready(())), ..Default::default() };
        skills.append_page(json!({"skills":[{"source":"org/tools","skillId":"search","name":"Search"}]}));
        assert!(!skills.is_loading_list());
        assert_eq!(skills.listing("")[0].state, State::Checking);
        skills.is_local = true;
        assert!(skills.is_loading_list());
        skills.registry_request = None;
        assert!(!skills.is_loading_list());
        skills.is_local = false;
        assert_eq!(skills.listing("")[0].state, State::NotInstalled);
    }

    #[test]
    fn refresh_keeps_the_previous_catalog_until_a_new_first_page_arrives() {
        let mut skills = Skills::default();
        skills.append_page(json!({"skills":[{"name":"Existing"}],"stale":true}));
        skills.catalog_request = Some(Task::ready(()));
        assert!(skills.is_refreshing_list());
        assert_eq!(skills.listing("")[0].name, "Existing");
        skills.accept_page(0, Err("offline".into()));
        assert!(!skills.is_refreshing_list());
        assert!(!skills.is_loading_list());
        assert_eq!(skills.catalog_error.as_deref(), Some("offline"));
        assert_eq!(skills.listing("")[0].name, "Existing");
        skills.accept_page(0, Ok(json!({"skills":[{"name":"Replacement"}]})));
        assert!(skills.catalog_error.is_none());
        assert_eq!(skills.listing("")[0].name, "Replacement");
        assert!(!skills.stale);
        skills.accept_page(0, Ok(json!({"skills":[]})));
        assert!(skills.listing("").is_empty());
    }

    #[test]
    fn installed_identity_includes_repository_and_catalog_pages_preserve_order() {
        let mut skills = Skills::default();
        skills.installed.push(json!({"name":"review","source":"https://skills.sh/a/b/review","enabled":true}));
        let first = json!({"source":"a/b","skillId":"review","name":"review"});
        let second = json!({"source":"c/d","skillId":"review","name":"review"});
        skills.append_page(json!({"skills":[first],"page":0,"hasMore":true}));
        assert_eq!(skills.next_page, Some(1));
        skills.catalog_request = Some(Task::ready(()));
        assert!(!skills.is_refreshing_list());
        skills.catalog_request = None;
        skills.append_page(json!({"skills":[first,second],"page":1,"hasMore":false}));
        let rows = skills.listing("");
        assert_eq!(rows.len(), 2);
        assert!(rows[0].installed());
        assert!(!rows[1].installed());
        assert!(skills.next_page.is_none());
        skills.is_local = true;
        assert_eq!(skills.listing("review").len(), 1);
        assert!(skills.listing("unknown").is_empty());
    }
}
