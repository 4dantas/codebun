import { existsSync } from "node:fs";
import { join } from "node:path";
import { run } from "../../../../src/adapters/process/process";

const INSTALL_TIMEOUT_MS = 15 * 60_000;

export function podmanInstaller(
  platform: string = process.platform,
  exists = existsSync,
  home = process.env.LOCALAPPDATA,
) {
  if (platform === "linux" && exists("/usr/bin/pkexec")) {
    for (const manager of ["apt-get", "dnf"]) {
      const executable = `/usr/bin/${manager}`;
      if (exists(executable))
        return {
          name: manager,
          argv: [
            "/usr/bin/pkexec",
            executable,
            "-y",
            "install",
            "podman",
            "crun",
          ],
        };
    }
  }
  if (platform === "darwin") {
    const brew = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"].find(exists);
    if (brew) return { name: "Homebrew", argv: [brew, "install", "podman"] };
  }
  if (platform === "win32" && home) {
    const winget = join(home, "Microsoft", "WindowsApps", "winget.exe");
    if (exists(winget))
      return {
        name: "WinGet",
        argv: [
          winget,
          "install",
          "--exact",
          "--id",
          "RedHat.Podman",
          "--source",
          "winget",
          "--disable-interactivity",
        ],
      };
  }
}

let pendingInstall: Promise<boolean> | undefined;

export function installPodman() {
  const installer = podmanInstaller();
  if (!installer) return false;
  pendingInstall ??= run(installer.argv, {
    timeoutMs: INSTALL_TIMEOUT_MS,
    keep: "tail",
  })
    .then((response) => response.code === 0 && !response.timedOut)
    .catch(() => false)
    .finally(() => {
      pendingInstall = undefined;
    });
  return pendingInstall;
}
