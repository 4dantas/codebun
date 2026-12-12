use std::path::PathBuf;

#[cfg(target_os = "linux")]
const CHROME_NAMES: &[&str] = &[
    "google-chrome-stable",
    "google-chrome",
    "chromium",
    "chromium-browser",
    "brave-browser",
    "microsoft-edge-stable",
    "vivaldi-stable",
];

#[cfg(target_os = "macos")]
const CHROME_NAMES: &[&str] = &["google-chrome", "chromium", "brave", "microsoft-edge", "vivaldi"];

#[cfg(windows)]
const CHROME_NAMES: &[&str] = &["chrome.exe", "chromium.exe", "msedge.exe", "brave.exe", "vivaldi.exe"];

pub(super) fn find_chrome() -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .filter(|directory| !directory.as_os_str().is_empty())
        .flat_map(|directory| CHROME_NAMES.iter().map(move |name| directory.join(name)))
        .chain(system_installations())
        .find(|candidate| candidate.is_file())
}

#[cfg(target_os = "linux")]
fn system_installations() -> impl Iterator<Item = PathBuf> {
    std::iter::empty()
}

#[cfg(target_os = "macos")]
fn system_installations() -> impl Iterator<Item = PathBuf> {
    const BUNDLES: &[&str] = &[
        "Google Chrome.app/Contents/MacOS/Google Chrome",
        "Chromium.app/Contents/MacOS/Chromium",
        "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "Brave Browser.app/Contents/MacOS/Brave Browser",
        "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "Vivaldi.app/Contents/MacOS/Vivaldi",
    ];
    [
        Some(PathBuf::from("/Applications")),
        std::env::var_os("HOME").map(|home| PathBuf::from(home).join("Applications")),
    ]
    .into_iter()
    .flatten()
    .flat_map(|directory| BUNDLES.iter().map(move |bundle| directory.join(bundle)))
}

#[cfg(windows)]
fn system_installations() -> impl Iterator<Item = PathBuf> {
    const INSTALL_PATHS: &[&str] = &[
        "Google/Chrome/Application/chrome.exe",
        "Chromium/Application/chrome.exe",
        "Microsoft/Edge/Application/msedge.exe",
        "BraveSoftware/Brave-Browser/Application/brave.exe",
        "Vivaldi/Application/vivaldi.exe",
    ];
    ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from)
        .flat_map(|directory| INSTALL_PATHS.iter().map(move |path| directory.join(path)))
}
