import {
  isEngine,
  isRegistryEngine,
  registryEnginePrefix,
  type EngineId,
  type Probe,
} from "../../../../src/domain/types";
import { agentManifest } from "../../../../src/adapters/engines/manifest";
import { t } from "../../../../src/i18n/core";
import {
  solarExtensionId,
  type ExtensionInstallResult,
  type IconPackExtensionState,
} from "../../contracts/extensions";
import type { CommandInput, CommandResult } from "../../contracts/protocol";
import { isBuiltinTheme, type ThemeId } from "../../contracts/themes";
import type { ManagedToolTable } from "../ports/managed-tools";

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

interface ExtensionHost {
  commands(): ExtensionBackendCommands;
  probe(engine: EngineId): Promise<Probe>;
  installAgent(engine: EngineId, command: string): Promise<{ id: string }>;
  features(): string[];
  themes(): ThemeId[];
  installTheme(id: ThemeId): void;
  deactivateTheme(id: ThemeId): void;
  uninstallTheme(id: ThemeId): void;
  isSolarActive(): boolean;
  setSolarState(state: IconPackExtensionState): void;
  purgePreferences(prefix: string): void;
  managedTools(): ManagedToolTable;
}

export function extensionHandlers(host: ExtensionHost) {
  function parseExtensionId(id: string) {
    if (id === solarExtensionId) return { kind: "icons" } as const;
    if (typeof id === "string") {
      const separatorIndex = id.indexOf(":");
      const kind = id.slice(0, separatorIndex);
      const name = id.slice(separatorIndex + 1);
      if (kind === "agent" && isEngine(name)) return { kind, name } as const;
      if (kind === "tool") {
        const tools = host.managedTools();
        const entry = Object.hasOwn(tools, name) ? tools[name] : undefined;
        if (entry) return { kind, entry } as const;
      }
      if (kind === "feature" && host.features().includes(name))
        return { kind, name } as const;
      if (kind === "theme" && !isBuiltinTheme(name)) {
        const theme = host.themes().find((theme) => theme === name);
        if (theme) return { kind, name: theme } as const;
      }
    }
    throw new Error(t("extensions.unknown", { id }));
  }
  const rejectUnsupportedAction = (id: string, verb: string): never => {
    throw new Error(t("extensions.unsupported", { id, verb }));
  };

  async function installAgentExtension(
    engine: EngineId,
    commands: ExtensionBackendCommands,
  ): Promise<ExtensionInstallResult> {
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

  return {
    async extensionInstall({
      id,
    }: CommandInput<"extensionInstall">): Promise<ExtensionInstallResult> {
      const extension = parseExtensionId(id);
      const commands = host.commands();
      if (extension.kind === "agent")
        return installAgentExtension(extension.name, commands);
      if (extension.kind === "feature")
        await commands.featureEnable({ id: extension.name, enabled: true });
      else if (extension.kind === "theme") host.installTheme(extension.name);
      else if (extension.kind === "icons") host.setSolarState("active");
      else {
        const { entry } = extension;
        if (entry.installHomepage) return { homepage: entry.installHomepage };
        await entry.getTool().install?.();
      }
      return {};
    },
    async extensionCancelInstall({
      id,
    }: CommandInput<"extensionCancelInstall">) {
      const extension = parseExtensionId(id);
      const tool = extension.kind === "tool" ? extension.entry.getTool() : undefined;
      if (!tool?.cancelInstallAndReadStatus)
        return rejectUnsupportedAction(id, t("extensions.verb.cancelInstall"));
      await tool.cancelInstallAndReadStatus();
    },
    async extensionUninstall({
      id,
      purge,
    }: CommandInput<"extensionUninstall">) {
      const extension = parseExtensionId(id);
      if (extension.kind === "agent" && isRegistryEngine(extension.name))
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
      else {
        const tool = extension.kind === "tool" ? extension.entry.getTool() : undefined;
        if (!tool?.uninstall)
          return rejectUnsupportedAction(id, t("extensions.verb.uninstall"));
        await tool.uninstall();
      }
    },
    async extensionEnable({ id, enabled }: CommandInput<"extensionEnable">) {
      const extension = parseExtensionId(id);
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
      else if (extension.kind === "theme") {
        if (shouldEnable) host.installTheme(extension.name);
        else host.deactivateTheme(extension.name);
      } else if (extension.kind === "icons") {
        if (shouldEnable) host.setSolarState("active");
        else if (host.isSolarActive()) host.setSolarState("installed");
      } else await extension.entry.getTool().setEnabled(shouldEnable);
    },
  };
}

export const agentInstallCommand = (command: string): string[] => [
  process.env.SHELL || "/bin/sh",
  "-lc",
  command,
];
