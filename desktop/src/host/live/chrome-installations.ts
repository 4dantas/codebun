import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

const EXECUTABLE_NAMES: Partial<Record<NodeJS.Platform, string[]>> = {
  linux: [
    "google-chrome-stable",
    "google-chrome",
    "chromium",
    "chromium-browser",
    "brave-browser",
    "microsoft-edge-stable",
    "vivaldi-stable",
  ],
  darwin: ["google-chrome", "chromium", "brave", "microsoft-edge", "vivaldi"],
  win32: ["chrome.exe", "chromium.exe", "msedge.exe", "brave.exe", "vivaldi.exe"],
};

const MACOS_BUNDLES = [
  "Google Chrome.app/Contents/MacOS/Google Chrome",
  "Chromium.app/Contents/MacOS/Chromium",
  "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  "Brave Browser.app/Contents/MacOS/Brave Browser",
  "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "Vivaldi.app/Contents/MacOS/Vivaldi",
];

const WINDOWS_INSTALL_PATHS = [
  "Google/Chrome/Application/chrome.exe",
  "Chromium/Application/chrome.exe",
  "Microsoft/Edge/Application/msedge.exe",
  "BraveSoftware/Brave-Browser/Application/brave.exe",
  "Vivaldi/Application/vivaldi.exe",
];

const WINDOWS_PROGRAM_VARIABLES = ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"];

function systemInstallations() {
  if (process.platform === "darwin")
    return ["/Applications", join(homedir(), "Applications")].flatMap((folder) =>
      MACOS_BUNDLES.map((bundle) => join(folder, bundle)),
    );
  if (process.platform === "win32")
    return WINDOWS_PROGRAM_VARIABLES.flatMap((variable) => process.env[variable] ?? []).flatMap((folder) =>
      WINDOWS_INSTALL_PATHS.map((path) => join(folder, path)),
    );
  return [];
}

export function findChrome(): string | undefined {
  const names = EXECUTABLE_NAMES[process.platform] ?? [];
  const onSearchPath = (process.env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .flatMap((folder) => names.map((name) => join(folder, name)));
  return [...onSearchPath, ...systemInstallations()].find((candidate) => {
    try {
      accessSync(candidate, constants.X_OK);
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}
