import {
  isRegistryEngine,
  registryEnginePrefix,
  type EngineId,
  type Probe,
} from "../../../../src/domain/types";
import { agentManifest, connectionManifest } from "../../../../src/adapters/engines/manifest";
import { t } from "../../../../src/i18n/core";
import {
  type ExtensionInstallResult,
  type IconPackExtensionState,
} from "../../contracts/extensions";
import type { CommandInput, CommandResult } from "../../contracts/protocol";
import type { ThemeId } from "../../contracts/themes";
import { parseExtensionId, type ExtensionCatalog } from "./extension-ids";

type ExtensionBackendCommand =
  | "pluginConnect"
  | "pluginDisconnect"
  | "featureEnable"
  | "agentRegistryRemove";
type ExtensionBackendCommands = {
  [K in ExtensionBackendCommand]: (
    input: CommandInput<K>,
  ) => CommandResult<K> | Promise<CommandResult<K>>;
};

interface ExtensionHost extends ExtensionCatalog {
  commands(): ExtensionBackendCommands;
  probe(engine: EngineId): Promise<Probe>;
  installAgent(engine: EngineId, command: string): Promise<{ id: string }>;
  installTheme(id: ThemeId): void;
  deactivateTheme(id: ThemeId): void;
  uninstallTheme(id: ThemeId): void;
  isSolarActive(): boolean;
  setSolarState(state: IconPackExtensionState): void;
  purgePreferences(prefix: string): void;
}

function rejectUnsupportedAction(id: string, verb: string): never {
  throw new Error(t("extensions.unsupported", { id, verb }));
}

async function installAgentExtension(
  host: ExtensionHost,
  engine: EngineId,
): Promise<ExtensionInstallResult> {
  const commands = host.commands();
  if ((await host.probe(engine)).available) {
    await commands.pluginConnect({ id: engine });
    return {};
  }
  const manifest = agentManifest(engine);
  return manifest.install
    ? {
        terminal: await host.installAgent(engine, manifest.install),
      }
    : { homepage: manifest.homepage };
}

async function installExtension(
  host: ExtensionHost,
  id: string,
): Promise<ExtensionInstallResult> {
  const extension = parseExtensionId(host, id);
  if (extension.kind === "agent")
    return installAgentExtension(host, extension.name);
  if (extension.kind === "feature")
    await host.commands().featureEnable({ id: extension.name, enabled: true });
  else if (extension.kind === "theme") host.installTheme(extension.name);
  else if (extension.kind === "icons") host.setSolarState("active");
  else await extension.entry.getTool().install?.();
  return {};
}

async function cancelExtensionInstall(host: ExtensionHost, id: string) {
  const extension = parseExtensionId(host, id);
  const tool = extension.kind === "tool" ? extension.entry.getTool() : undefined;
  if (!tool?.cancelInstallAndReadStatus)
    return rejectUnsupportedAction(id, t("extensions.verb.cancelInstall"));
  await tool.cancelInstallAndReadStatus();
}

type ParsedExtension = ReturnType<typeof parseExtensionId>;

function isRegistryManagedAgent(extension: ParsedExtension): extension is ParsedExtension & { kind: "agent" } {
  return extension.kind === "agent" && isRegistryEngine(extension.name) &&
    connectionManifest(extension.name).registryManaged !== false;
}

async function uninstallExtension(
  host: ExtensionHost,
  { id, purge }: CommandInput<"extensionUninstall">,
) {
  const extension = parseExtensionId(host, id);
  if (isRegistryManagedAgent(extension))
    await host.commands().agentRegistryRemove({
      id: extension.name.slice(registryEnginePrefix.length),
    });
  else if (extension.kind === "feature") {
    await host
      .commands()
      .featureEnable({ id: extension.name, enabled: false });
    if (purge) host.purgePreferences(`feature:${extension.name}:`);
  } else if (extension.kind === "theme")
    host.uninstallTheme(extension.name);
  else if (extension.kind === "icons") host.setSolarState("uninstalled");
  else await uninstallTool(extension, id);
}

async function uninstallTool(extension: ParsedExtension, id: string) {
  const tool = extension.kind === "tool" ? extension.entry.getTool() : undefined;
  if (!tool?.uninstall)
    return rejectUnsupportedAction(id, t("extensions.verb.uninstall"));
  await tool.uninstall();
}

async function enableExtension(
  host: ExtensionHost,
  { id, enabled }: CommandInput<"extensionEnable">,
) {
  const extension = parseExtensionId(host, id);
  const commands = host.commands();
  const shouldEnable = enabled === true;
  if (extension.kind === "agent")
    await commands[shouldEnable ? "pluginConnect" : "pluginDisconnect"]({
      id: extension.name,
    });
  else if (extension.kind === "feature")
    await commands.featureEnable({
      id: extension.name,
      enabled: shouldEnable,
    });
  else if (extension.kind === "theme") enableTheme(host, extension.name, shouldEnable);
  else if (extension.kind === "icons") enableSolarIcons(host, shouldEnable);
  else await extension.entry.getTool().setEnabled(shouldEnable);
}

function enableTheme(host: ExtensionHost, theme: ThemeId, shouldEnable: boolean) {
  if (shouldEnable) host.installTheme(theme);
  else host.deactivateTheme(theme);
}

function enableSolarIcons(host: ExtensionHost, shouldEnable: boolean) {
  if (shouldEnable) host.setSolarState("active");
  else if (host.isSolarActive()) host.setSolarState("installed");
}

export function extensionHandlers(host: ExtensionHost) {
  return {
    extensionInstall: ({ id }: CommandInput<"extensionInstall">) =>
      installExtension(host, id),
    extensionCancelInstall: ({ id }: CommandInput<"extensionCancelInstall">) =>
      cancelExtensionInstall(host, id),
    extensionUninstall: (input: CommandInput<"extensionUninstall">) =>
      uninstallExtension(host, input),
    extensionEnable: (input: CommandInput<"extensionEnable">) =>
      enableExtension(host, input),
  };
}

export const agentInstallCommand = (command: string): string[] => [
  process.env.SHELL || "/bin/sh",
  "-lc",
  command,
];
