use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use gpui_kit::component::set_icon_resolver;
use gpui_kit::{App, Global, SharedString};

const SOLAR_CATALOG: &str = "icon-packs/solar.json";
const SOLAR_PATH_PREFIX: &str = "icon-packs/solar/";
const ACTIVE_SUFFIX: &str = ".active";

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum IconPack {
    #[default]
    Lucide,
    Solar,
}

impl Global for IconPack {}

pub(crate) fn select_icon_pack(selection: Option<&str>, cx: &mut App) {
    let pack = if selection == Some("solar") {
        IconPack::Solar
    } else {
        IconPack::Lucide
    };
    if cx.try_global::<IconPack>().copied().unwrap_or_default() != pack {
        cx.set_global(pack);
        cx.refresh_windows();
    }
}

#[derive(Default)]
pub(crate) struct SolarIcons(HashMap<String, [String; 2]>);

impl SolarIcons {
    pub(crate) fn read_assets(asset_directory: &Path) -> Self {
        let catalog_path = asset_directory.join(SOLAR_CATALOG);
        let drawings = std::fs::read(&catalog_path)
            .map_err(anyhow::Error::from)
            .and_then(|bytes| Ok(serde_json::from_slice(&bytes)?));
        match drawings {
            Ok(drawings) => Self(drawings),
            Err(error) => {
                eprintln!(
                    "codebun-ui: could not load {}: {error}",
                    catalog_path.display()
                );
                Self::default()
            }
        }
    }

    pub(crate) fn install(self: &Arc<Self>, cx: &mut App) {
        let icons = self.clone();
        set_icon_resolver(cx, move |path, cx| {
            if cx.try_global::<IconPack>() == Some(&IconPack::Solar) {
                icons.solar_path(path)
            } else {
                None
            }
        });
    }

    fn solar_path(&self, path: &str) -> Option<SharedString> {
        let (name, is_active) = split_icon_path(path, "icons/")?;
        let mut normalized_name = name.replace('-', "");
        normalized_name.make_ascii_lowercase();
        let (name, is_active) = match normalized_name.as_str() {
            "starfill" => ("star", true),
            name => (name, is_active),
        };
        let suffix = if is_active { ACTIVE_SUFFIX } else { "" };
        self.0
            .contains_key(name)
            .then(|| format!("{SOLAR_PATH_PREFIX}{name}{suffix}.svg").into())
    }

    pub(crate) fn svg_bytes(&self, path: &str) -> Option<&[u8]> {
        let (name, is_active) = split_icon_path(path, SOLAR_PATH_PREFIX)?;
        let [normal, active] = self.0.get(name)?;
        Some(if is_active { active } else { normal }.as_bytes())
    }
}

fn split_icon_path<'path>(path: &'path str, prefix: &str) -> Option<(&'path str, bool)> {
    let stem = path.strip_prefix(prefix)?.strip_suffix(".svg")?;
    Some(
        stem.strip_suffix(ACTIVE_SUFFIX)
            .map_or((stem, false), |name| (name, true)),
    )
}
