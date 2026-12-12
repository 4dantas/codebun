import {
  errorMessage,
  isEngine,
  type EngineId,
  type NativeResource,
} from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import {
  buildProxySnippet,
  connectExternalTarget,
  disconnectExternalTarget,
  listExternalTargets,
} from "../../../../src/adapters/mcp/external-config";
import {
  installManagedSkill,
  listManagedSkills,
  removeManagedMcp,
  removeManagedSkill,
  toggleManagedMcp,
  toggleManagedSkill,
  upsertManagedMcp,
} from "../../../../src/adapters/mcp/registry";
import {
  signOutMcpOAuth,
  startMcpOAuthSignIn,
} from "../../../../src/adapters/mcp/oauth/sign-in";
import { discoverAgentMcps } from "../../../../src/adapters/mcp/agent-mcp-discovery";
import { describeMcpRegistry, testManagedMcp } from "../../../../src/adapters/mcp/registry-inspection";
import { learningModes } from "../../../../src/domain/models/types";
import { agentManifest } from "../../../../src/adapters/engines/manifest";
import type { DesktopSession } from "../ports/session-port";
import {
  buildAgentResources,
} from "../../../../src/adapters/workspace/agent-profile";
import { inventory } from "../../../../src/adapters/workspace/extensions";
import type { Handlers } from "../ports/host-ports";
import { activeTaskStates } from "../sessions/session-activity";
import type { HostCommandsContext } from "../ports/host-command-context";
import { requireEngine } from "./host-command-validation";

export function agentSettingCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    configure: (input) => context.configure(context.core, input),
    models: async () => {
      const core = context.core;
      const engine = core.main.engine;
      if (core.main.session || core.cachedModels(engine).length)
        context.guarded("refresh models", () =>
          context.refreshModels(core, engine),
        );
      else await context.refreshModels(core, engine, true);
      if (!core.main.session && core.cachedModels(engine).length)
        return context.pickerModels(core, engine);
      const models = await core.modelOptions();
      return core.closing
        ? models
        : context.pickerModels(core, core.main.engine, models);
    },
    agentResources: (input) =>
      describeAgentResources(context.core, input?.engine),

    setDelegation: ({ delegation }) => {
      if (delegation !== "auto") requireEngine(delegation);
      context.core.setDelegation(delegation);
    },
    setAutoDelegate: ({ enabled }) =>
      context.core.setAutoDelegate(enabled),
    setRoutingLearning: ({ learningMode }) => {
      if (learningModes.includes(learningMode))
        context.core.setRoutingLearning(learningMode);
    },
    setAutoEscalate: ({ enabled }) => {
      if (typeof enabled === "boolean")
        context.core.setAutoEscalate(enabled);
    },
    worktreeUsage: () => context.core.worktreeUsage(),
    cleanWorktrees: async () => {
      await context.core.cleanWorktrees();
      return context.core.worktreeUsage();
    },
    setLimits: (limits) => context.core.setLimits(limits),
    setAvailability: ({ scope, availability }) => {
      if (scope !== "workspace" && scope !== "session")
        throw new Error(t("core.availabilityInvalid"));
      context.core.setAvailability(scope, availability ?? undefined);
    },
  } satisfies Partial<Handlers>;
}

export function engineCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    pluginConnect: ({ id }) => {
      requireEngine(id);
      context.plugins.setConnected(id, true);
      const core = context.core;
      if (
        !context.plugins.connected(core.main.engine) &&
        !core.main.busy &&
        core.availableEngines().includes(id)
      )
        context.runCommand(() => core.switch(id));
      core.notify();
      context.guarded("refresh plugins", () => context.refreshAgentConnections());
    },
    pluginDisconnect: ({ id }) => {
      requireEngine(id);
      const core = context.core;
      if (isEngineWorking(context, id))
        throw new Error(t("host.pluginWorking", { name: agentManifest(id).name }));
      context.plugins.setConnected(id, false);
      const next = core.availableEngines()[0];
      if (core.main.engine === id && next)
        context.runCommand(() => core.switch(next));
      core.notify();
      context.guarded("refresh plugins", () => context.refreshAgentConnections());
    },
    pluginsRefresh: () =>
      context.guarded("refresh plugins", () => context.refreshAgentConnections()),
    agentUpdate: async ({ engine } = {}) => {
      const updates = context.options.updates;
      if (!updates) throw new Error(t("updates.unavailable"));
      if (context.isUpdatingAgents || context.options.appUpdates?.isInstalling())
        throw new Error(t("updates.running"));
      if (engine !== undefined && !isEngine(engine))
        throw new Error(t("cmd.chooseEngine"));
      const enginesToUpdate = context
        .connectedEngines()
        .filter((id) => !engine || id === engine);
      const busy = enginesToUpdate.find((id) => context.engineBusy(id));
      if (busy) throw new Error(t("updates.busy", { name: agentManifest(busy).name }));
      context.isUpdatingAgents = true;
      let installMessageCount = 0;
      try {
        await updates.install(enginesToUpdate, (text) => {
          installMessageCount++;
          context.toast("info", text);
        });
        if (!installMessageCount) context.toast("info", t("updates.none"));
      } finally {
        context.isUpdatingAgents = false;
      }
      await context.checkUpdates();
      if (context.isInstallationStateRequested)
        context.guarded("refresh plugins", () => context.refreshAgentConnections());
    },
    appUpdate: async (input) => {
      const appUpdates = context.options.appUpdates;
      if (!appUpdates) throw new Error(t("appUpdate.unavailable"));
      if (context.isUpdatingAgents) throw new Error(t("updates.running"));
      const update = context.appUpdate;
      if (!update || update.latest !== input?.version)
        throw new Error(t("updates.none"));
      const workspace = context.isWelcomeScreen
        ? undefined
        : context.core.conversation.workspace;
      try {
        await appUpdates.install(
          update.latest,
          (text) => context.toast("info", text),
          workspace?.source || workspace?.folders[0]?.path,
        );
      } catch (error) {
        context.toast("error", errorMessage(error));
      }
    },
    login: ({ engine }) => context.login(engine),
    loginDismiss: ({ engine }) => context.core.dismissLogin(engine),
    usageRefresh: () => context.runCommand(() => context.core.refreshUsage()),
  } satisfies Partial<Handlers>;
}

export function agentToolCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    browserStatus: () => context.managedTools.lightpanda.getTool().status(),
    browserInstall: () => context.managedTools.lightpanda.getTool().install(),
    browserCancelInstall: () =>
      context.managedTools.lightpanda.getTool().cancelInstallAndReadStatus(),
    setBrowser: ({ enabled }) =>
      context.managedTools.lightpanda.getTool().setEnabled(enabled === true),
    codegraphStatus: (input) =>
      context.managedTools.codegraph.getTool().status(
        context.isWelcomeScreen || !input?.rootId
          ? undefined
          : context.project(input.rootId).path,
      ),
    codegraphInstall: () => context.managedTools.codegraph.getTool().install(),
    codegraphCancelInstall: () =>
      context.managedTools.codegraph.getTool().cancelInstallAndReadStatus(),
    setCodegraph: ({ enabled }) =>
      context.managedTools.codegraph.getTool().setEnabled(enabled === true),
    codegraphInitialize: ({ rootId }) => {
      if (context.isWelcomeScreen)
        throw new Error(
          context.locale === "pt"
            ? "Abra um projeto antes de indexar."
            : "Open a project before indexing.",
        );
      return context.managedTools.codegraph.getTool().initialize(context.project(rootId).path);
    },
    codegraphCancelInitialize: async ({ rootId }) => {
      const root = context.project(rootId).path;
      const codegraph = context.managedTools.codegraph.getTool();
      codegraph.cancelInitialize(root);
      return codegraph.status(root);
    },
    setRtk: ({ enabled }) =>
      context.managedTools.rtk.getTool().setEnabled(enabled === true),
    rtkConfigure: async ({ engine }) => {
      requireEngine(engine);
      const { terminal, exited } = context.terminals.open({
        command: await context.managedTools.rtk.getTool().initCommand(engine),
        cwd: context.activeRootPath(),
        title: `RTK · ${agentManifest(engine).name}`,
        kind: "setup",
        engine,
      });
      context.guarded("RTK terminal exit", () =>
        exited.then(() => context.refreshRtk()),
      );
      return terminal;
    },
  } satisfies Partial<Handlers>;
}

export function registryCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  const activeProjectPath = () => {
    const workspace = context.core.conversation.workspace;
    return workspace.folders.find((folder) => folder.id === workspace.activeRootId)?.path;
  };
  return {
    mcpRegistryList: () => describeMcpRegistry(activeProjectPath()),
    mcpRegistrySave: (input) => upsertManagedMcp(input),
    mcpRegistryToggle: ({ name, enabled, projectPath }) => toggleManagedMcp(name, enabled, projectPath),
    mcpRegistryTest: ({ name, projectPath }) =>
      testManagedMcp(name, projectPath ?? activeProjectPath()),
    mcpRegistryDiscover: async () => ({
      servers: await discoverAgentMcps({
        projectPaths: context.core.conversation.workspace.folders
          .filter((folder) => folder.available)
          .map((folder) => folder.path),
      }),
    }),
    mcpRegistryRemove: ({ name }) => removeManagedMcp(name),
    mcpOAuthStart: async ({ name }) => {
      const { authorizationUrl } = await startMcpOAuthSignIn(name);
      if (!/^https?:$/.test(new URL(authorizationUrl).protocol))
        throw new Error(t("mcp.oauthInsecureUrl"));
      context.options.openExternal(authorizationUrl);
      return { authorizationUrl };
    },
    mcpOAuthSignOut: ({ name }) => signOutMcpOAuth(name),
    mcpProxyTargets: async () => ({
      targets: await listExternalTargets(),
      snippet: buildProxySnippet(context.options.invocation),
    }),
    mcpProxyConnect: ({ target }) =>
      connectExternalTarget(target, context.options.invocation),
    mcpProxyDisconnect: ({ target }) => disconnectExternalTarget(target),
    skillRegistryList: () => listManagedSkills(),
    skillRegistryInstall: (input) => installManagedSkill(input),
    skillRegistryToggle: ({ name, enabled, projectPath }) =>
      toggleManagedSkill(name, enabled, projectPath),
    skillRegistryRemove: ({ name }) => removeManagedSkill(name),
  } satisfies Partial<Handlers>;
}

const nativeInspectionTimeoutMs = 400;

async function inspectNativeResource(
  session: DesktopSession["main"]["session"],
  kind: NativeResource["kind"],
) {
  if (!session?.inspect) return undefined;
  const abort = new AbortController();
  try {
    return await Promise.race([
      session.inspect(kind).catch(() => undefined),
      new Promise<undefined>((resolve) => {
        const timer = setTimeout(resolve, nativeInspectionTimeoutMs);
        abort.signal.addEventListener("abort", () => clearTimeout(timer));
      }),
    ]);
  } finally {
    abort.abort();
  }
}

async function describeAgentResources(
  core: DesktopSession,
  requestedEngine?: EngineId,
) {
  const engine = requestedEngine ?? core.conversation.engine;
  const discovered = await inventory(core.conversation.workspace, engine).catch(
    () => [],
  );
  const session = core.main.engine === engine ? core.main.session : undefined;
  const [skill, command, mcp, agent] = await Promise.all(
    (["skill", "command", "mcp", "agent"] as const).map((kind) =>
      inspectNativeResource(session, kind),
    ),
  );
  return buildAgentResources({
    engine,
    capabilities: session?.capabilities ?? agentManifest(engine).staticCapabilities,
    inventory: discovered,
    native: { skill, command, mcp, agent },
  });
}

function isEngineWorking<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  engine: string,
) {
  const hasActiveTask = (core: Session) =>
    core.tasks.some(
      (task) => task.engine === engine && activeTaskStates.includes(task.state),
    );
  const core = context.core;
  return (
    core.switchTarget?.engine === engine ||
    core.attendant?.engine === engine ||
    (core.main.engine === engine &&
      (!!core.main.busy || core.main.state === "unknown")) ||
    hasActiveTask(core) ||
    [...context.parked.values()].some(
      (parked) =>
        parked.core.main.engine === engine ||
        parked.core.switchTarget?.engine === engine ||
        hasActiveTask(parked.core),
    )
  );
}
