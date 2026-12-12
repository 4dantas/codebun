use std::borrow::Cow;
use std::path::PathBuf;
use std::sync::Arc;

use gpui_kit::{App, AssetSource, Result, SharedString};

use super::icon_pack::SolarIcons;

#[derive(Clone)]
pub(crate) struct Assets {
    directory: PathBuf,
    solar_icons: Arc<SolarIcons>,
}

impl Assets {
    pub(crate) fn from_directory(directory: PathBuf) -> Self {
        let solar_icons = Arc::new(SolarIcons::read_assets(&directory));
        Self { directory, solar_icons }
    }

    pub(crate) fn install_icon_resolver(&self, cx: &mut App) {
        self.solar_icons.install(cx);
    }
}

impl AssetSource for Assets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        if let Some(drawing) = self.solar_icons.svg_bytes(path) {
            return Ok(Some(Cow::Owned(drawing.to_vec())));
        }
        match std::fs::read(self.directory.join(path)) {
            Ok(bytes) => Ok(Some(bytes.into())),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                gpui_kit::assets::Assets.load(path)
            }
            Err(error) => Err(error.into()),
        }
    }

    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        let mut names: Vec<SharedString> = std::fs::read_dir(self.directory.join(path))
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                format!("{}/{name}", path.trim_end_matches('/')).into()
            })
            .collect();
        names.sort();
        for bundled in gpui_kit::assets::Assets.list(path).unwrap_or_default() {
            if !names.contains(&bundled) {
                names.push(bundled);
            }
        }
        Ok(names)
    }
}
