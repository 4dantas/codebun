import { win32 } from "node:path";
import { run, type RunOptions } from "../../../../src/adapters/process/process";

export const CONNECTION_ENV = new Set([
  "CONTAINER_CONNECTION",
  "CONTAINER_HOST",
  "CONTAINER_SSHKEY",
  "PODMAN_CONNECTIONS_CONF",
]);

export interface PodmanPlatformDependencies {
  platform: string;
  findExecutable: (name: string) => string | null;
  run: typeof run;
  connectionsPath?: string;
  prepareConnections?: (path: string) => Promise<void>;
}

export function localPodmanEnvironment(
  connectionsPath?: string,
  overrides: RunOptions["env"] = {},
) {
  const env = { ...overrides };
  for (const key of CONNECTION_ENV) env[key] = undefined;
  for (const key of [...Object.keys(process.env), ...Object.keys(overrides)]) {
    if (CONNECTION_ENV.has(key.toUpperCase())) env[key] = undefined;
  }
  env.PODMAN_CONNECTIONS_CONF = connectionsPath;
  return env;
}

export function findInstalledPodman(
  platform: string,
  locate: PodmanPlatformDependencies["findExecutable"],
) {
  const executable = locate("podman");
  if (executable) return executable;
  if (platform === "darwin")
    return (
      locate("/opt/podman/bin/podman") ??
      locate("/opt/homebrew/bin/podman") ??
      locate("/usr/local/bin/podman")
    );
  if (platform !== "win32") return null;

  const {
    LOCALAPPDATA: localAppData,
    ProgramFiles: programFiles,
    ProgramW6432: nativeProgramFiles,
  } = process.env;
  const installationRoots = [
    localAppData && win32.join(localAppData, "Programs"),
    nativeProgramFiles,
    programFiles,
  ];
  for (const directory of new Set(installationRoots)) {
    if (!directory) continue;
    const installed =
      locate(win32.join(directory, "Podman", "podman.exe")) ??
      locate(win32.join(directory, "RedHat", "Podman", "podman.exe"));
    if (installed) return installed;
  }
  return null;
}
