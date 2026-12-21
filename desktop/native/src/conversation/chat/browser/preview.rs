mod media;

use std::io::Read as _;
use std::path::{Path, PathBuf};

use base64::Engine as _;

use super::*;
use crate::conversation::chat::links::decode;

const ORIGIN: &str = "https://codebun.invalid/";
const RESOURCE_POLICY: &str = "default-src 'none'; style-src 'unsafe-inline' https://codebun.invalid; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; worker-src 'none'";
const MAX_ASSETS: usize = 32;
const MAX_ASSET_BYTES: u64 = 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum PreviewMode {
    Static,
    Interactive,
    Media,
}

impl PreviewMode {
    fn policy(self) -> String {
        let scripts = match self {
            Self::Media => return media::PLAYER_POLICY.into(),
            Self::Static => "sandbox",
            Self::Interactive => "sandbox allow-scripts; script-src 'unsafe-inline' https://codebun.invalid",
        };
        format!("{scripts}; {RESOURCE_POLICY}")
    }
}

pub(crate) struct PreviewDocument {
    url: String,
    html: Option<SharedString>,
    root: Option<PathBuf>,
    media: Option<media::MediaFile>,
    assets: usize,
    revision: usize,
    pub(super) mode: PreviewMode,
}

impl PreviewDocument {
    pub(crate) fn new(path: &Path, source: SharedString, snapshot: &Value, mode: PreviewMode) -> Self {
        let root = snapshot.pointer("/conversation/workspace/folders")
            .and_then(Value::as_array).into_iter().flatten()
            .filter_map(|folder| folder["path"].as_str().map(PathBuf::from))
            .filter(|folder| path.starts_with(folder))
            .max_by_key(|folder| folder.components().count());
        let relative = root.as_ref().and_then(|folder| path.strip_prefix(folder).ok()).unwrap_or(Path::new("index.html"));
        let encoded = relative.iter().map(|segment| {
            super::input::encode_query(&segment.to_string_lossy()).replace('+', "%20")
        }).collect::<Vec<_>>().join("/");
        Self { url: format!("{ORIGIN}{encoded}"), html: Some(source), root, media: None, assets: 0, revision: 0, mode }
    }

    fn asset(&mut self, resource_type: &str, url: &str) -> Option<PreviewAsset> {
        let kind = match resource_type {
            "Stylesheet" => AssetKind::Stylesheet,
            "Script" if self.mode == PreviewMode::Interactive => AssetKind::Script,
            _ => return None,
        };
        if self.assets >= MAX_ASSETS {
            return None;
        }
        let root = self.root.clone()?;
        let relative = decode(url.strip_prefix(ORIGIN)?.split(['?', '#']).next()?)?;
        if relative.contains(['\\', ':', '\0']) || relative.split('/').any(|part| matches!(part, "" | "." | "..")) {
            return None;
        }
        let path = root.join(relative);
        if !kind.accepts(&path) {
            return None;
        }
        self.assets += 1;
        Some(PreviewAsset { root, path, kind })
    }
}

#[derive(Clone, Copy)]
enum AssetKind {
    Stylesheet,
    Script,
}

impl AssetKind {
    fn accepts(self, path: &Path) -> bool {
        path.extension().is_some_and(|extension| match self {
            Self::Stylesheet => extension.eq_ignore_ascii_case("css"),
            Self::Script => extension.eq_ignore_ascii_case("js") || extension.eq_ignore_ascii_case("mjs"),
        })
    }
}

struct PreviewAsset {
    root: PathBuf,
    path: PathBuf,
    kind: AssetKind,
}

impl PreviewAsset {
    fn read(&self) -> Option<Vec<u8>> {
        let path = self.path.canonicalize().ok()?;
        if !path.starts_with(self.root.canonicalize().ok()?) || !self.kind.accepts(&path) || !path.is_file() {
            return None;
        }
        let mut bytes = Vec::new();
        std::fs::File::open(path).ok()?.take(MAX_ASSET_BYTES + 1).read_to_end(&mut bytes).ok()?;
        (bytes.len() as u64 <= MAX_ASSET_BYTES).then_some(bytes)
    }
}

enum PreviewContent {
    Document(PreviewMode),
    Asset(AssetKind),
}

fn response(request: &str, content: PreviewContent, bytes: &[u8]) -> Value {
    let mut headers = vec![
        json!({ "name": "Cache-Control", "value": "no-store" }),
        json!({ "name": "X-DNS-Prefetch-Control", "value": "off" }),
        json!({ "name": "X-Content-Type-Options", "value": "nosniff" }),
    ];
    let mime = match content {
        PreviewContent::Document(mode) => {
            headers.push(json!({ "name": "Content-Security-Policy", "value": mode.policy() }));
            "text/html; charset=utf-8"
        }
        PreviewContent::Asset(AssetKind::Stylesheet) => "text/css; charset=utf-8",
        PreviewContent::Asset(AssetKind::Script) => {
            headers.push(json!({ "name": "Access-Control-Allow-Origin", "value": "null" }));
            "text/javascript; charset=utf-8"
        }
    };
    headers.push(json!({ "name": "Content-Type", "value": mime }));
    json!({
        "requestId": request,
        "responseCode": 200,
        "responseHeaders": headers,
        "body": base64::engine::general_purpose::STANDARD.encode(bytes),
    })
}

fn reject_request(page: &mut Page, request: &str) {
    page.send("Fetch.failRequest", json!({ "requestId": request, "errorReason": "BlockedByClient" }));
}

impl BrowserView {
    pub(crate) fn has_page(&self) -> bool {
        self.page.is_some()
    }

    pub(crate) fn preview_html(&mut self, mut preview: PreviewDocument, window: &mut Window, cx: &mut Context<Self>) {
        self.release_preview_keys();
        if let Some(previous) = &self.preview {
            preview.revision = previous.revision + 1;
            preview.url.push_str(&format!("?revision={}", preview.revision));
            if previous.mode != preview.mode {
                self.close_page(cx);
                if preview.mode == PreviewMode::Interactive {
                    window.focus(&self.surface, cx);
                }
            }
        }
        let url = preview.url.clone();
        self.preview = Some(preview);
        self.error = None;
        self.is_shown = true;
        if let Some(page) = &mut self.page {
            page.navigate(&url);
        } else {
            self.launch(&url, window, cx);
        }
    }

    pub(super) fn serve_preview(&mut self, params: &Value, cx: &mut Context<Self>) {
        let (Some(preview), Some(page)) = (&mut self.preview, &mut self.page) else { return };
        let Some(request) = params["requestId"].as_str() else { return };
        let url = params["request"]["url"].as_str().unwrap_or_default();
        match params["resourceType"].as_str() {
            Some("Document") if url == preview.url && let Some(source) = preview.html.take() => {
                page.send("Fetch.fulfillRequest", response(request, PreviewContent::Document(preview.mode), source.as_bytes()));
            }
            Some("Media") if let Some(media) = preview.media.as_ref().filter(|_| url == media::STREAM_URL) => {
                let read = media.request(params);
                self.serve_resource(request, move |request| read.response(request), cx);
            }
            Some(resource_type) if let Some(asset) = preview.asset(resource_type, url) => {
                self.serve_resource(request, move |request| {
                    Some(response(request, PreviewContent::Asset(asset.kind), &asset.read()?))
                }, cx);
            }
            _ => reject_request(page, request),
        }
    }

    fn serve_resource(&self, request: &str, load: impl FnOnce(&str) -> Option<Value> + Send + 'static, cx: &mut Context<Self>) {
        let Some(revision) = self.preview.as_ref().map(|preview| preview.revision) else { return };
        let request = request.to_owned();
        let read = cx.background_spawn(async move { (load(&request), request) });
        cx.spawn(async move |this, cx| {
            let (response, request) = read.await;
            let _ = this.update(cx, |this, _| {
                if this.preview.as_ref().is_none_or(|preview| preview.revision != revision) { return; }
                let Some(page) = &mut this.page else { return };
                if let Some(response) = response {
                    page.send("Fetch.fulfillRequest", response);
                } else {
                    reject_request(page, &request);
                }
            });
        }).detach();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::rust_2024::test;

    fn document(root: &Path) -> PreviewDocument {
        let snapshot = json!({ "conversation": { "workspace": { "folders": [{ "path": root }] } } });
        PreviewDocument::new(&root.join("docs/visão geral.html"), "<html>".into(), &snapshot, PreviewMode::Static)
    }

    #[test]
    fn resolves_encoded_stylesheets_relative_to_the_workspace() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        let mut preview = document(root);
        assert_eq!(preview.url, format!("{ORIGIN}docs/vis%C3%A3o%20geral.html"));
        std::fs::create_dir(root.join("css")).unwrap();
        std::fs::write(root.join("css/página clara.css"), "body { color: red }").unwrap();
        let url = format!("{ORIGIN}css/p%C3%A1gina%20clara.css?v=2#theme");
        let asset = preview.asset("Stylesheet", &url).unwrap();
        assert_eq!(asset.read().unwrap(), b"body { color: red }");
        preview.assets = MAX_ASSETS;
        assert!(preview.asset("Stylesheet", &url).is_none());
    }

    #[test]
    fn only_interactive_previews_serve_workspace_scripts() {
        let folder = tempfile::tempdir().unwrap();
        let mut preview = document(folder.path());
        let script_url = format!("{ORIGIN}move.js");
        assert!(preview.asset("Script", &script_url).is_none());
        assert!(!preview.mode.policy().contains("allow-scripts"));
        preview.mode = PreviewMode::Interactive;
        let policy = preview.mode.policy();
        assert!(policy.contains("sandbox allow-scripts;"));
        assert!(policy.contains("default-src 'none'"));
        assert!(!policy.contains("allow-same-origin"));
        for resource in ["move.js", "module.mjs"] {
            std::fs::write(folder.path().join(resource), "animate()").unwrap();
            let script = preview.asset("Script", &format!("{ORIGIN}{resource}?v=1")).unwrap();
            assert_eq!(script.read().unwrap(), b"animate()");
        }
        for resource_type in ["Document", "Fetch", "Stylesheet", "XHR", "Image"] {
            assert!(preview.asset(resource_type, &script_url).is_none());
        }
        for url in ["https://cdn.example/move.js", "file:///move.js", "https://codebun.invalid/%2e%2e/outside.js",
            "https://codebun.invalid/credentials.json", "https://codebun.invalid/style.css"] {
            assert!(preview.asset("Script", url).is_none());
        }
    }

    #[test]
    fn rejects_remote_and_out_of_scope_assets() {
        let folder = tempfile::tempdir().unwrap();
        let mut preview = document(folder.path());
        for url in ["file:///etc/theme.css", "https://cdn.example/theme.css", "https://codebun.invalid.example/theme.css"] {
            assert!(preview.asset("Stylesheet", url).is_none());
        }
        for path in ["logo.png", "private.txt", "../outside.css", "%2e%2e%2foutside.css", "a%5c..%5coutside.css", "/outside.css", "C:/outside.css"] {
            assert!(preview.asset("Stylesheet", &format!("{ORIGIN}{path}")).is_none(), "{path}");
        }
        let mut standalone = PreviewDocument::new(&folder.path().join("page.html"), "".into(), &Value::Null, PreviewMode::Interactive);
        assert!(standalone.asset("Stylesheet", &format!("{ORIGIN}theme.css")).is_none());
        assert!(standalone.asset("Script", &format!("{ORIGIN}move.js")).is_none());
    }

    #[test]
    fn bounds_the_size_and_resolves_links_before_reading_assets() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path().join("project");
        std::fs::create_dir(&root).unwrap();
        let stylesheet = root.join("huge.css");
        let mut preview = document(&root);
        std::fs::File::create(&stylesheet).unwrap().set_len(MAX_ASSET_BYTES + 1).unwrap();
        assert!(preview.asset("Stylesheet", &format!("{ORIGIN}huge.css")).unwrap().read().is_none());
        let outside = folder.path().join("outside.css");
        std::fs::write(&outside, "*{}").unwrap();
        assert!(PreviewAsset { root: root.clone(), path: outside.clone(), kind: AssetKind::Stylesheet }.read().is_none());
        #[cfg(unix)]
        {
            let link = root.join("link.css");
            std::os::unix::fs::symlink(outside, &link).unwrap();
            assert!(preview.asset("Stylesheet", &format!("{ORIGIN}link.css")).unwrap().read().is_none());
            preview.mode = PreviewMode::Interactive;
            for target in [folder.path().join("outside.js"), root.join("secret.txt")] {
                std::fs::write(&target, "private").unwrap();
                let link = root.join("link.js");
                std::os::unix::fs::symlink(target, &link).unwrap();
                assert!(preview.asset("Script", &format!("{ORIGIN}link.js")).unwrap().read().is_none());
                std::fs::remove_file(link).unwrap();
            }
        }
    }
}
