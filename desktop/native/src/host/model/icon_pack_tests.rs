use std::borrow::Cow;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use gpui_kit::component::{Icon, IconName, resolve_icon_path};
use gpui_kit::{
    AnyWindowHandle, App, AppContext as _, AssetSource, Context, Entity, IntoElement,
    ParentElement, Render, Result, SharedString, StyleRefinement, Styled as _, Window,
    WindowOptions, div, platform, px, white,
};

use super::{Bridge, Model};
use crate::design::assets::Assets;
use crate::design::kit;
use serde_json::{Value, json};

struct RecordingAssets {
    source: Assets,
    loaded_paths: Arc<Mutex<HashSet<String>>>,
}

impl AssetSource for RecordingAssets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        let bytes = self.source.load(path)?;
        if bytes.is_some() {
            self.loaded_paths.lock().unwrap().insert(path.to_owned());
        }
        Ok(bytes)
    }

    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        self.source.list(path)
    }
}

#[derive(Default)]
struct IconView {
    renders: usize,
}

impl Render for IconView {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        self.renders += 1;
        div()
            .flex()
            .child(kit::icon("Folder", px(16.), white()))
            .child(kit::icon("Star.active", px(16.), white()))
            .child(Icon::new(IconName::Search).size(px(16.)))
            .child(Icon::default().path("providers/openai.svg").size(px(16.)))
    }
}

struct CachedIcons(Entity<IconView>);

impl Render for CachedIcons {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().child(
            self.0
                .clone()
                .cached(StyleRefinement::default().size(px(100.))),
        )
    }
}

fn assert_pack_paths(cx: &App, expected: [&str; 3]) {
    for (path, expected_path) in [
        "icons/Folder.svg",
        "icons/Star.active.svg",
        "icons/search.svg",
    ]
    .into_iter()
    .zip(expected)
    {
        assert_eq!(resolve_icon_path(path.into(), cx), expected_path);
    }
    for path in [
        "providers/openai.svg",
        "brand/codebun-logo.svg",
        "icons/github.svg",
        "icons/StrokeDashed.svg",
    ] {
        assert_eq!(resolve_icon_path(path.into(), cx), path);
    }
}

#[test]
fn solar_snapshot_redraws_open_cached_views_and_restores_lucide() {
    let lucide_paths = [
        "icons/Folder.svg",
        "icons/Star.active.svg",
        "icons/search.svg",
    ];
    let solar_paths = [
        "icon-packs/solar/folder.svg",
        "icon-packs/solar/star.active.svg",
        "icon-packs/solar/search.svg",
    ];
    let assets = Assets::from_directory(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("assets"));
    let loaded_paths = Arc::new(Mutex::new(HashSet::new()));
    let recording = RecordingAssets {
        source: assets.clone(),
        loaded_paths: loaded_paths.clone(),
    };
    platform::headless().with_assets(recording).run(move |cx| {
        gpui_kit::init(cx);
        assets.install_icon_resolver(cx);
        let (bridge, _sender) = Bridge::replay(Value::Null, Vec::new(), std::time::Duration::ZERO);
        let (_inbound_sender, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let icons = cx.new(|_| IconView::default());
        let window: AnyWindowHandle = cx
            .open_window(WindowOptions::default(), |_, cx| {
                cx.new(|_| CachedIcons(icons.clone()))
            })
            .unwrap()
            .into();
        cx.spawn(async move |cx| {
            let draw = |cx: &mut App| {
                window
                    .update(cx, |_, window, cx| window.draw(cx).clear(cx))
                    .unwrap();
                icons.read(cx).renders
            };
            let original_renders = cx.update(|cx| {
                assert_pack_paths(cx, lucide_paths);
                draw(cx)
            });
            cx.update(|cx| {
                model.update(cx, |model, cx| {
                    model.apply_ready_reply(
                        Ok(json!({"snapshot": {"iconPacks": {"active": "solar"}}})),
                        &mut Default::default(),
                        cx,
                    );
                })
            });
            let solar_renders = cx.update(|cx| {
                assert_pack_paths(cx, solar_paths);
                assert_eq!(
                    resolve_icon_path("icons/Star.svg".into(), cx),
                    "icon-packs/solar/star.svg"
                );
                let renders = draw(cx);
                assert!(renders > original_renders);
                let paths = loaded_paths.lock().unwrap();
                for path in lucide_paths
                    .into_iter()
                    .chain(solar_paths)
                    .chain(["providers/openai.svg"])
                {
                    assert!(paths.contains(path), "{path} was not loaded during drawing");
                }
                renders
            });
            cx.update(|cx| {
                model.update(cx, |model, cx| {
                    model.apply(
                        "snapshot",
                        json!({"notice": "unrelated"}),
                        &mut Default::default(),
                        cx,
                    );
                })
            });
            cx.update(|cx| {
                assert_pack_paths(cx, solar_paths);
                assert_eq!(draw(cx), solar_renders);
            });
            cx.update(|cx| {
                model.update(cx, |model, cx| {
                    model.apply(
                        "snapshot",
                        json!({"iconPacks": {"active": "lucide"}}),
                        &mut Default::default(),
                        cx,
                    );
                })
            });
            cx.update(|cx| {
                assert_pack_paths(cx, lucide_paths);
                assert!(draw(cx) > solar_renders);
                cx.quit();
            });
        })
        .detach();
    });
}
