import { homedir } from "node:os";
import { t } from "../../../../src/i18n/core";
import { agentManifests } from "../../../../src/adapters/engines/manifest";
import type { DesktopSession } from "../ports/session-port";
import { solarExtensionId } from "../../contracts/extensions";
import {
  defaultThemeId,
  extensionThemes,
  isBuiltinTheme,
  isThemeId,
  themeById,
  workspaceThemeKey,
} from "../../contracts/themes";
import { agentInstallCommand, extensionHandlers } from "../services/extensions";
import type { Handlers } from "../ports/host-ports";
import type { HostCommandsContext } from "../ports/host-command-context";
import {
  activeThemePreference,
  installedThemePreference,
} from "../sessions/theme-snapshot";

export function extensionCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return extensionHandlers({
    commands: () => context.handlers,
    probe: (engine) => context.plugins.probe(engine),
    features: () => Object.keys(context.features.map()),
    themes: () => extensionThemes.map((theme) => theme.id),
    installTheme: (id) => {
      const { workspace } = context.themeSnapshot();
      context.core.store.setPreference(installedThemePreference(id), "1");
      context.handlers.setTheme({ id, scope: workspace ? "workspace" : "global" });
    },
    deactivateTheme: (id) => {
      const { active, workspace, global } = context.themeSnapshot();
      if (active !== id) return;
      if (workspace === id) {
        context.handlers.setTheme({
          id: global === id ? defaultThemeId : null,
          scope: "workspace",
        });
      } else {
        context.handlers.setTheme({ id: defaultThemeId });
      }
    },
    uninstallTheme: (id) => {
      const themeSelection = context.themeSnapshot();
      context.core.store.setPreference(installedThemePreference(id), "0");
      if (themeSelection.workspace === id && !context.isWelcomeScreen) {
        context.core.store.setPreference(
          workspaceThemeKey(context.core.conversation.workspace.id),
          "",
        );
      }
      if (themeSelection.global === id) {
        context.core.store.setPreference(activeThemePreference, defaultThemeId);
      }
      context.schedule();
    },
    isSolarActive: () =>
      context.core.store.preference(solarExtensionId) === "active",
    setSolarState: (state) => {
      context.core.store.setPreference(solarExtensionId, state);
      context.schedule();
    },
    purgePreferences: (prefix) => context.core.store.deletePreferences(prefix),
    managedTools: () => context.managedTools,
    installAgent: async (engine, command) => {
      const title = `Install · ${agentManifests[engine].name}`;
      const openInstaller = context.terminals
        .list()
        .find(
          (terminal) =>
            terminal.kind === "setup" &&
            terminal.engine === engine &&
            terminal.title === title &&
            terminal.exitCode === undefined,
        );
      if (openInstaller) return openInstaller;
      const { terminal, exited } = context.terminals.open({
        command:
          context.options.installCommand?.(engine, command) ??
          agentInstallCommand(command),
        cwd: homedir(),
        title,
        kind: "setup",
        engine,
      });
      context.guarded("setup terminal exit", () =>
        exited.then(() => context.refreshAgentConnections()),
      );
      return terminal;
    },
  });
}

export function featureAndThemeCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    plugin: ({ id, name, input }) =>
      context.workspaceFiles.request(String(id), String(name), input) ??
      context.features.call(String(id), String(name), input),
    featureEnable: ({ id, enabled }) => {
      context.features.setEnabled(String(id), enabled === true);
      context.schedule();
    },
    setTheme: ({ id, scope = "global" }) => {
      if (scope !== "workspace") {
        context.core.store.setPreference(
          activeThemePreference,
          requireInstalledTheme(context, id),
        );
        context.schedule();
        return;
      }
      if (context.isWelcomeScreen) return;
      const themePreferenceKey = workspaceThemeKey(
        context.core.conversation.workspace.id,
      );
      context.core.store.setPreference(
        themePreferenceKey,
        id === null ? "" : requireInstalledTheme(context, id),
      );
      context.schedule();
    },
  } satisfies Partial<Handlers>;
}

function requireInstalledTheme<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  id: string | null,
) {
  if (!id || !isThemeId(id))
    throw new Error(t("extensions.unknown", { id: `theme:${id}` }));
  if (!isBuiltinTheme(id) && !context.themeSnapshot().installed.includes(id))
    throw new Error(t("auth.notInstalled", { name: themeById(id).name }));
  return id;
}
