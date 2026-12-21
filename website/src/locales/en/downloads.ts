export const repository = "https://github.com/4dantas/codebun";
export const releases = repository + "/releases/latest";
export const desktopBuilds =
  repository + "/actions/workflows/desktop-build.yml";
export const installCommand =
  "curl -fsSL " + repository + "/raw/main/install.sh | sh";

export const packages = [
  {
    platform: "linux",
    name: "Linux x64",
    archive: "CodeBun-linux-x64.tar.gz",
    instructions:
      "Run the command in a terminal, then run cbun in your project. For a manual install, extract the archive and launch CodeBun/codebun.",
  },
  {
    platform: "macos",
    name: "macOS · Apple Silicon",
    archive: "CodeBun-macos-arm64.zip",
    instructions:
      "For Apple Silicon Macs only. Extract the unsigned archive and open CodeBun.app.",
  },
  {
    platform: "windows",
    name: "Windows x64",
    archive: "CodeBun-windows-x64.zip",
    instructions:
      "Extract the entire unsigned archive and open CodeBun.exe inside the CodeBun folder.",
  },
] as const;

export const downloads = {
  label: "Desktop installer",
  fallback: "Choose the computer you want to install CodeBun on.",
  download: "Download for",
  builds: "View desktop builds",
  missing:
    "This package is missing from the latest release. Check the build artifacts on GitHub.",
  offline:
    "We couldn’t check the latest release. Look for this package on GitHub.",
  all: "All downloads",
  latest: "View latest release",
  copy: "Copy the install command",
  copied: "Copied",
};
