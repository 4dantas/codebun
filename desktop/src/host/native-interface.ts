import { existsSync } from "node:fs";
import { join } from "node:path";
import type { NativeInterface } from "./windows/native-window";

export function defaultInterface(
  env: NodeJS.ProcessEnv = process.env,
  hostDir = import.meta.dir,
  platform = process.platform,
): NativeInterface {
  const installedDirectory = join(hostDir, "../native");
  const extension = platform === "win32" ? ".exe" : "";
  const installedBinary = join(installedDirectory, `codebun-ui${extension}`);
  const buildOutput = join(hostDir, "../../native/.out");
  const releaseBinary = join(buildOutput, `codebun-ui-release${extension}`);
  const isBundled = existsSync(join(hostDir, "native.js"));
  const cargoTarget = join(hostDir, "../../native/target");
  const developmentBinaries = [
    releaseBinary,
    join(buildOutput, `codebun-ui${extension}`),
    join(cargoTarget, "release", `codebun-ui${extension}`),
    join(cargoTarget, "debug", `codebun-ui${extension}`),
  ];
  const binary =
    env.CODEBUN_UI_BIN ??
    (isBundled || existsSync(installedBinary)
      ? installedBinary
      : (developmentBinaries.find(existsSync) ?? releaseBinary));
  const assets =
    env.CODEBUN_UI_ASSETS ??
    (existsSync(join(installedDirectory, "assets"))
      ? join(installedDirectory, "assets")
      : undefined);
  return { command: [binary], env: { CODEBUN_UI_ASSETS: assets } };
}
