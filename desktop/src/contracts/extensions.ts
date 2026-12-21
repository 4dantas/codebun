import type { EngineId } from "../../../src/domain/types";
import type { ThemeId, ThemeScheme } from "./themes";

export type ExtensionKind = "agent" | "tool" | "feature" | "theme" | "icons";

export type ExtensionId = `${ExtensionKind}:${string}`;

export const defaultIconPackId = "lucide";
export const solarExtensionId = "icons:solar";
export type IconPackId = typeof defaultIconPackId | "solar";
export type IconPackExtensionState = "uninstalled" | "installed" | "active";

export interface IconPackSnapshot {
  active: IconPackId;
  installed: IconPackId[];
}

export function iconPackSnapshot(solarPreference: unknown): IconPackSnapshot {
  return {
    active: solarPreference === "active" ? "solar" : defaultIconPackId,
    installed:
      solarPreference === "active" || solarPreference === "installed"
        ? ["solar"]
        : [],
  };
}

export type ExtensionState =
  | "checking"
  | "notInstalled"
  | "installing"
  | "enabled"
  | "disabled"
  | "attention"
  | "unsupported";

export interface ExtensionInfo {
  id: ExtensionId;
  kind: ExtensionKind;
  name: string;
  publisher: string;
  description: { pt: string; en: string; es?: string; fr?: string; de?: string };
  version?: string;
  state: ExtensionState;
  actions: {
    install: boolean;
    uninstall: boolean;
    enable: boolean;
    disable: boolean;
  };
  engine?: EngineId;
  theme?: { id: ThemeId; scheme: ThemeScheme; preview: readonly string[] };
  homepage?: string;
  license?: string;
  problem?: string;
  progress?: { received: number; total?: number };
}

export interface ExtensionInstallResult {
  terminal?: { id: string };
  homepage?: string;
}
