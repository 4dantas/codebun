import type { AgentConnectionStatus } from "../../../src/domain/agent-connections";
import type { BrowserStatus, CodegraphStatus } from "../../../src/domain/managed-tools";
import type { RtkStatus } from "../../../src/domain/rtk";
import type { LocalizedText, FeatureManifest } from "../features/api/manifest";
import {
  solarExtensionId,
  type ExtensionId,
  type ExtensionInfo,
  type ExtensionState,
  type IconPackSnapshot,
} from "./extensions";
import {
  extensionThemes,
  type ThemeDefinition,
  type ThemeSnapshot,
} from "./themes";

export interface ExtensionSources {
  plugins: AgentConnectionStatus[];
  features: Record<string, boolean>;
  themes?: ThemeSnapshot;
  iconPacks?: IconPackSnapshot;
  themeCatalog?: readonly ThemeDefinition[];
  manifests: FeatureManifest[];
  rtk?: RtkStatus;
  browser?: BrowserStatus;
  codegraph?: CodegraphStatus;
  descriptions: Partial<Record<ExtensionId, LocalizedText>>;
  locale: "pt" | "en";
}

const noExtensionActions = {
  install: false,
  uninstall: false,
  enable: false,
  disable: false,
};
const emptyDescription: LocalizedText = { pt: "", en: "" };

function agentExtension(
  plugin: AgentConnectionStatus,
  description: LocalizedText,
): ExtensionInfo {
  const { probe, connected: isConnected } = plugin;
  const isAvailable = probe?.available === true;
  const isSignedOut = isAvailable && probe?.authenticated === false;
  const extensionState: ExtensionState = !probe
    ? "checking"
    : !isAvailable
      ? "notInstalled"
      : !isConnected
        ? "disabled"
        : isSignedOut || probe.error
          ? "attention"
          : "enabled";
  return {
    id: `agent:${plugin.id}`,
    kind: "agent",
    name: plugin.name,
    publisher: plugin.vendor,
    description,
    version: probe?.version,
    state: extensionState,
    actions: {
      ...noExtensionActions,
      install: !!probe && !isAvailable,
      enable: isAvailable && !isConnected,
      disable: isConnected,
    },
    engine: plugin.id,
    homepage: plugin.homepage,
    problem:
      extensionState === "attention"
        ? isSignedOut
          ? probe!.auth
          : probe!.error
        : undefined,
  };
}

function managedToolState(
  status: BrowserStatus | CodegraphStatus | undefined,
): ExtensionState {
  if (!status) return "checking";
  if (status.state === "absent" || status.state === "error")
    return "notInstalled";
  if (status.state === "installing" || status.state === "unsupported")
    return status.state;
  if (status.error) return "attention";
  return status.enabled ? "enabled" : "disabled";
}

function managedToolExtension(
  id: ExtensionId,
  name: string,
  publisher: string,
  homepage: string,
  status: BrowserStatus | CodegraphStatus | undefined,
  description: LocalizedText,
): ExtensionInfo {
  const isReady = status?.state === "ready";
  const problem = status?.error
    ? (status.error.detail ?? status.error.code)
    : undefined;
  const extensionState = managedToolState(status);
  return {
    id,
    kind: "tool",
    name,
    publisher,
    description,
    version: isReady ? status.version : undefined,
    state: extensionState,
    actions: {
      install: extensionState === "notInstalled",
      uninstall: isReady && status.source === "managed",
      enable: isReady && !status.enabled,
      disable: isReady && status.enabled,
    },
    homepage,
    problem:
      extensionState === "attention" ||
      extensionState === "notInstalled" ||
      extensionState === "unsupported"
        ? problem
        : undefined,
    progress:
      extensionState === "installing"
        ? (status?.progress ?? { received: 0 })
        : undefined,
  };
}

function rtkExtension(
  rtkStatus: RtkStatus | undefined,
  description: LocalizedText,
): ExtensionInfo {
  const extensionState: ExtensionState = !rtkStatus
    ? "checking"
    : !rtkStatus.available
      ? "notInstalled"
      : rtkStatus.enabled
        ? "enabled"
        : "disabled";
  return {
    id: "tool:rtk",
    kind: "tool",
    name: "RTK",
    publisher: "rtk-ai",
    description,
    version: rtkStatus?.version,
    state: extensionState,
    actions: {
      install: extensionState === "notInstalled",
      uninstall: false,
      enable: extensionState === "disabled",
      disable: extensionState === "enabled",
    },
    homepage: "https://www.rtk-ai.app/",
  };
}

function featureExtension(
  manifest: FeatureManifest,
  isEnabled: boolean,
  locale: "pt" | "en",
): ExtensionInfo {
  return {
    id: `feature:${manifest.id}`,
    kind: "feature",
    name: manifest.name[locale],
    publisher: manifest.publisher ?? "CodeBun",
    description: manifest.description ?? emptyDescription,
    version: manifest.version,
    homepage: manifest.homepage,
    license: manifest.license,
    state: isEnabled ? "enabled" : "notInstalled",
    actions: {
      ...noExtensionActions,
      install: !isEnabled,
      uninstall: isEnabled,
    },
  };
}

function appearanceExtensionActions<T extends string>(
  id: T,
  snapshot?: { active: T; installed: T[] },
): Pick<ExtensionInfo, "state" | "actions"> {
  const isInstalled = snapshot?.installed.includes(id) ?? false;
  const isActive = isInstalled && snapshot?.active === id;
  return {
    state: !isInstalled ? "notInstalled" : isActive ? "enabled" : "disabled",
    actions: {
      install: !isInstalled,
      uninstall: isInstalled,
      enable: isInstalled && !isActive,
      disable: isActive,
    },
  };
}

function themeExtension(
  theme: ThemeDefinition,
  snapshot?: ThemeSnapshot,
): ExtensionInfo {
  return {
    id: `theme:${theme.id}`,
    kind: "theme",
    name: theme.name,
    publisher: theme.publisher,
    description: theme.description,
    version: theme.version,
    ...appearanceExtensionActions(theme.id, snapshot),
    theme: { id: theme.id, scheme: theme.scheme, preview: theme.preview },
    homepage: theme.homepage,
  };
}

function toolExtensions(
  sources: ExtensionSources,
  describe: (id: ExtensionId) => LocalizedText,
) {
  return [
    managedToolExtension(
      "tool:lightpanda",
      "Lightpanda",
      "Lightpanda",
      "https://lightpanda.io/",
      sources.browser,
      describe("tool:lightpanda"),
    ),
    managedToolExtension(
      "tool:codegraph",
      "CodeGraph",
      "colbymchenry",
      "https://github.com/colbymchenry/codegraph",
      sources.codegraph,
      describe("tool:codegraph"),
    ),
    rtkExtension(sources.rtk, describe("tool:rtk")),
  ];
}

export function extensionsOf(sources: ExtensionSources): ExtensionInfo[] {
  const describe = (id: ExtensionId) =>
    sources.descriptions[id] ?? emptyDescription;
  return [
    ...sources.plugins.map((plugin) =>
      agentExtension(plugin, describe(`agent:${plugin.id}`)),
    ),
    ...toolExtensions(sources, describe),
    ...sources.manifests.map((manifest) =>
      featureExtension(
        manifest,
        sources.features[manifest.id] !== false,
        sources.locale,
      ),
    ),
    ...(sources.themeCatalog ?? extensionThemes).map((theme) =>
      themeExtension(theme, sources.themes),
    ),
    {
      id: solarExtensionId,
      kind: "icons",
      name: "Solar",
      publisher: "480 Design",
      description: describe(solarExtensionId),
      homepage: "https://www.figma.com/community/file/1166831539721848736",
      license: "CC BY 4.0",
      ...appearanceExtensionActions("solar", sources.iconPacks),
    },
  ];
}

export const isInstalled = ({ state: extensionState }: ExtensionInfo) =>
  extensionState === "enabled" ||
  extensionState === "disabled" ||
  extensionState === "attention";
