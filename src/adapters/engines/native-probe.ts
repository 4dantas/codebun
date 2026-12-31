import type { AccountEngineId, Probe } from "../../domain/types";
import { t } from "../../i18n/core";
import { loginHint, nativeAuthStatus } from "../auth/native";
import { agentManifests } from "./manifest";
import { executableProbe } from "./rpc";

type NativeProvider = "claude" | "codex";

export async function probeNativeEngine(
  engine: NativeProvider | AccountEngineId,
  provider: NativeProvider,
  executable?: string,
): Promise<Probe> {
  const manifest = agentManifests[provider];
  const found = await executableProbe(executable || manifest.binary);
  if (!found.executable)
    return {
      engine,
      auth: t("auth.official", { name: manifest.name }),
      available: false,
      error: t(`${provider}.install`),
    };
  const status = await nativeAuthStatus(engine, found.executable);
  return {
    engine,
    ...found,
    ...status,
    available: true,
    error: status.authenticated === false
      ? t("auth.signInWith", { command: loginHint(engine) })
      : undefined,
  };
}
