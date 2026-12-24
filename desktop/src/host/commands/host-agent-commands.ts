import { MACHINE_WORKSPACE_ID } from "../../../../src/domain/workspace-scope";
import { installSshEnvironment, inspectSshExecutor, prepareSshExecutor, resetSshExecutor } from "../machines/executor";
import { prepareCodexImage } from "../execution/codex-image";
import { backUpInvalidExecutor, prepareLocalExecutor } from "../execution/automatic-executor";
import { inspectEnvironment, installEnvironment, installLocalPodman } from "../execution/environment";
import { loginEnvironment } from "../execution/environment-login";
import { checkContext, inspectLocalExecutor, environmentContext, installationContext, localSetupContext, saveLocalExecutor, executorContext } from "../execution/local-executor";
import { trackInstallation } from "../execution/installations";
import { localExecutorLimits, listMachines, localExecutorDirectory, machineDirectory, resolveVirtualDirectory, updateExecutionSettings } from "../execution/preferences";
import { rm } from "node:fs/promises";
import { removeAgentAccount } from "../../../../src/application/agent-account-removal";
import { readAgentAccounts, saveAgentAccount } from "../../../../src/application/agent-accounts";
import { accountDirectory } from "../../../../src/adapters/engines/account-environment";
import {
  errorMessage,
  isAccountEngine,
  isEngine,
  type AccountEngineId,
  type EngineId,
} from "../../../../src/domain/types";
import { recoverDelivery } from "../execution/recovery";
import { listSkillCatalog } from "../../../../src/adapters/mcp/skill-catalog";
import { SkillLibrary } from "../../../../src/adapters/mcp/skill-library";
import { t, textIn } from "../../../../src/i18n/core";
import {
  listManagedSkills,
  removeManagedMcp,
  removeManagedSkill,
  toggleManagedMcp,
  toggleManagedSkill,
  upsertManagedMcp,
} from "../../../../src/adapters/mcp/registry";
import { disconnectMcp, openMcpSignIn } from "../services/mcp-connections";
import { discoverAgentMcps } from "../../../../src/adapters/mcp/agent-mcp-discovery";
import { inspectNativeResource } from "../../../../src/application/native-inspection";
import { describeMcpAccess, queueMcpChanges } from "../services/mcp-access";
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
import { forgetCallAgent } from "../voice/voice";
import { AgentUpdateActivity } from "../services/agent-update-activity";

type BackgroundInstallation<Report extends { status: string }> = Omit<
  Parameters<typeof trackInstallation<Report>>[0],
  "target" | "announce"
>;

export function installInBackground<
  Session extends DesktopSession,
  Report extends { status: string },
>(
  context: HostCommandsContext<Session>,
  target: string | undefined,
  installation: BackgroundInstallation<Report>,
) {
  const environment =
    listMachines().find((machine) => machine.id === target)?.name ?? t("execution.thisComputer");
  return trackInstallation({
    ...installation,
    target: target ?? "local",
    announce: (isComplete) =>
      isComplete
        ? context.toast("info", t("execution.installed", { environment }))
        : context.toast("error", t("execution.installFailed", { environment })),
  });
}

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
    taskRecover: ({ id }) => context.runCommand(() => recoverDelivery(context.core, id)),
    setExecutionSettings: (request) => updateExecutionSettings(context.core, request),
    inspectLocalExecutor: (input) => {
      const allowInactive = Boolean(input?.localSetup);
      if (input?.engine) {
        return inspectLocalExecutor(
          executorContext(context.core, input.engine, input.target, allowInactive),
          localExecutorDirectory(input.target),
        );
      }
      const virtualDirectory = resolveVirtualDirectory(input?.target);
      if (virtualDirectory) {
        environmentContext(context.core, input?.target, allowInactive);
        return inspectEnvironment(localExecutorLimits(context.core), virtualDirectory);
      }
      if (input?.target) {
        return inspectSshExecutor(context.core, input.target, allowInactive);
      }
      environmentContext(context.core, undefined, allowInactive);
      return inspectEnvironment(localExecutorLimits(context.core));
    },
    backUpInvalidExecutor: async (request) => {
      const virtualDirectory = resolveVirtualDirectory(request.context.target);
      if (request.context.target && !virtualDirectory) {
        const report = await resetSshExecutor(context.core, request.context);
        context.core.notify();
        return report;
      }
      const current = () => localSetupContext(context.core, request.context);
      await backUpInvalidExecutor(current, request.context, virtualDirectory);
      context.core.notify();
      return inspectEnvironment(localExecutorLimits(context.core), virtualDirectory);
    },
    installLocalPodman: (request) => {
      checkContext(localSetupContext(context.core, request.context), request.context);
      const directory = localExecutorDirectory(request.context.target);
      const limits = localExecutorLimits(context.core);
      return installInBackground(context, request.context.target, {
        engines: [],
        first: { stage: "podman" },
        install: () => installLocalPodman(limits, directory),
        isComplete: ({ status }) => ["missing", "machine", "image", "ready"].includes(status),
      });
    },
    installEnvironment: (request) => {
      const core = context.core;
      const virtualDirectory = resolveVirtualDirectory(request.context.target);
      const isRemote = !!request.context.target && !virtualDirectory;
      if (!isRemote) checkContext(localSetupContext(core, request.context), request.context);
      return installInBackground(context, request.context.target, {
        engines: request.engines,
        first: { stage: "image" },
        install: (reportStage) =>
          isRemote
            ? installSshEnvironment(core, request, reportStage)
            : installEnvironment(
                {
                  request,
                  reportStage,
                  currentContext: installationContext(core.store.path, request.context),
                  limits: localExecutorLimits(core),
                },
                virtualDirectory,
              ),
        isComplete: ({ status }) => status === "ready",
      });
    },
    loginEnvironment: async (request) => {
      const report = await loginEnvironment(context.core, context.terminals, request);
      if (report.status === "ready") context.core.notify();
      return report;
    },
    prepareLocalExecutor: (request) =>
      request.context.target
        ? prepareSshExecutor(context.core, request)
        : prepareLocalExecutor({
            currentContext: () => executorContext(context.core, request.context.engine),
            limits: localExecutorLimits(context.core),
            request,
          }),
    prepareCodexImage: (input) =>
      prepareCodexImage(
        executorContext(
          context.core,
          input?.engine,
          input?.target,
          Boolean(input?.localSetup),
        ).engine,
      ),
    saveLocalExecutor: async (request) => {
      const directory = localExecutorDirectory(request.context.target);
      const allowInactive = request.context.localSetupFor !== undefined;
      const report = await saveLocalExecutor(
        () =>
          executorContext(
            context.core,
            request.context.engine,
            request.context.target,
            allowInactive,
          ),
        request,
        directory,
      );
      if (report.status === "ready") context.core.notify();
      return report;
    },
    setAvailability: ({ scope, availability }) => {
      if (scope !== "workspace" && scope !== "session" && scope !== "space")
        throw new Error(t("core.availabilityInvalid"));
      context.core.setAvailability(scope, availability ?? undefined);
    },
  } satisfies Partial<Handlers>;
}

export function engineCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  const activity = context.options.updates?.activity ?? new AgentUpdateActivity();
  return {
    pluginConnect: ({ id }) => {
      requireEngine(id);
      context.plugins.setConnected(id, true);
      const core = context.core;
      if (
        !isAccountEngine(id) &&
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
      if (core.main.engine === id && next && !isAccountEngine(id) && !isAccountEngine(next))
        context.runCommand(() => core.switch(next));
      core.notify();
      context.guarded("refresh plugins", () => context.refreshAgentConnections());
    },
    saveAgentAccount: async (request) => {
      const { store, conversation } = context.core;
      const engine = store.writeSessionChanges(() => saveAgentAccount(store, conversation.workspace.id, request));
      context.plugins.syncRegistryAdapters();
      context.core.notify();
      const refreshConnections = () =>
        context.guarded("refresh plugins", () => context.refreshAgentConnections());
      if (!request.create || !isAccountEngine(engine)) {
        refreshConnections();
        return null;
      }
      try {
        const loginTerminal = await context.login(engine);
        refreshConnections();
        return loginTerminal;
      } catch (error) {
        await discardAccount(context, engine);
        throw error;
      }
    },
    removeAgentAccount: async ({ engine }) => {
      const accounts = readAgentAccounts(context.core.store);
      if (!isAccountEngine(engine) || !accounts.some(account => account.id === engine))
        throw new Error(t("cmd.chooseEngine"));
      if (isAccountInUse(context, engine))
        throw new Error(t("accounts.removeWorking"));
      await discardAccount(context, engine);
    },
    pluginsRefresh: () =>
      context.guarded("refresh plugins", () => context.refreshAgentConnections()),
    agentUpdate: async ({ engine } = {}) => {
      const updates = context.options.updates;
      if (!updates) throw new Error(t("updates.unavailable"));
      if (engine !== undefined && !isEngine(engine))
        throw new Error(t("cmd.chooseEngine"));
      const selected = context.connectedEngines().filter((id) => !engine || id === engine);
      const enginesToUpdate = selected.filter((id) => !activity.isUpdating(id));
      if (selected.length && !enginesToUpdate.length) throw new Error(t("updates.running"));
      const busy = enginesToUpdate.find((id) => context.engineBusy(id));
      if (busy) throw new Error(t("updates.busy", { name: agentManifest(busy).name }));
      let hasProgress = false;
      const reportProgress = (text: string) => {
        hasProgress = true;
        context.toast("info", text);
      };
      const installations = await Promise.allSettled(
        enginesToUpdate.map((engineId) =>
          activity.track(engineId, () => updates.install([engineId], reportProgress)),
        ),
      );
      const failure = installations.find((installation) => installation.status === "rejected");
      if (!hasProgress && !failure) context.toast("info", t("updates.none"));
      await context.checkUpdates();
      if (context.isInstallationStateRequested)
        context.guarded("refresh plugins", () => context.refreshAgentConnections());
      if (failure) throw failure.reason;
    },
    appUpdate: async (input) => {
      const appUpdates = context.options.appUpdates;
      if (!appUpdates) throw new Error(t("appUpdate.unavailable"));
      const update = context.appUpdate;
      if (!update || update.latest !== input?.version)
        throw new Error(t("updates.none"));
      const workspace = context.isWelcomeScreen || context.core.conversation.workspace.id === MACHINE_WORKSPACE_ID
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
    codegraphStatus: (input) =>
      context.managedTools.codegraph.getTool().status(
        context.isWelcomeScreen || context.core.conversation.workspace.id === MACHINE_WORKSPACE_ID || !input?.rootId
          ? undefined
          : context.project(input.rootId).path,
      ),
    codegraphInitialize: ({ rootId }) => {
      if (context.isWelcomeScreen || context.core.conversation.workspace.id === MACHINE_WORKSPACE_ID)
        throw new Error(
          textIn(context.locale, "host.indexProject"),
        );
      return context.managedTools.codegraph.getTool().initialize(context.project(rootId).path);
    },
    codegraphCancelInitialize: async ({ rootId }) => {
      const root = context.project(rootId).path;
      const codegraph = context.managedTools.codegraph.getTool();
      codegraph.cancelInitialize(root);
      return codegraph.status(root);
    },
    rtkStatus: () => context.refreshRtk(),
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
  const skills = new SkillLibrary();
  const activeProjectPath = () => {
    const workspace = context.core.conversation.workspace;
    return workspace.folders.find((folder) => folder.id === workspace.activeRootId)?.path;
  };
  return {
    mcpRegistryList: async () => {
      const core = context.core;
      const projectPath = activeProjectPath();
      const registry = await describeMcpRegistry(projectPath);
      const access = await describeMcpAccess(core, context.liveSessions(), registry, projectPath);
      return { ...registry, access };
    },
    mcpRegistrySave: async ({ createOnly, ...input }) => {
      const server = await upsertManagedMcp(input, { createOnly });
      queueMcpChanges(context, server.name, server);
      return server;
    },
    mcpRegistryToggle: async ({ name, enabled, projectPath }) => {
      const server = await toggleManagedMcp(name, enabled, projectPath);
      queueMcpChanges(context, name, server, projectPath);
      return server;
    },
    mcpRegistryTest: ({ name, projectPath }) =>
      testManagedMcp(name, projectPath ?? activeProjectPath()),
    mcpRegistryDiscover: async () => ({
      servers: await discoverAgentMcps({
        projectPaths: context.core.conversation.workspace.folders
          .filter((folder) => folder.available)
          .map((folder) => folder.path),
      }),
    }),
    mcpRegistryRemove: async ({ name }) => {
      await removeManagedMcp(name);
      queueMcpChanges(context, name);
    },
    mcpOAuthStart: ({ name }) => openMcpSignIn(context, name),
    mcpOAuthSignOut: ({ name }) => disconnectMcp(context, name),
    skillCatalogList: (input) => listSkillCatalog(input),
    skillPreview: (input) => skills.preview(input),
    skillPackageInstall: ({ token }) => skills.install(token),
    skillRegistryList: () => listManagedSkills(),
    skillRegistryToggle: ({ name, enabled, projectPath }) =>
      toggleManagedSkill(name, enabled, projectPath),
    skillRegistryRemove: ({ name }) => removeManagedSkill(name),
  } satisfies Partial<Handlers>;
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

async function discardAccount<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  account: AccountEngineId,
) {
  for (const session of context.liveSessions()) await session.leaveRemovedAccount(account);
  await rm(accountDirectory(account), { recursive: true, force: true });
  const { store } = context.core;
  store.writeSessionChanges(() => removeAgentAccount(store, account));
  forgetCallAgent(store, account);
  context.plugins.syncRegistryAdapters();
  context.core.notify();
  context.guarded("refresh plugins", () => context.refreshAgentConnections());
}

function isAccountInUse<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  account: AccountEngineId,
) {
  const { store } = context.core;
  return (
    isEngineWorking(context, account) ||
    context.isLoggingIn(account) ||
    [...context.liveSessions()].some((session) => isSessionWorkingWith(session, account)) ||
    store.allConversations().some(({ id, engine }) => engine === account && !!store.holder(id))
  );
}

function isEngineWorking<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  engine: string,
) {
  return (
    isSessionWorkingWith(context.core, engine) ||
    [...context.parked.values()].some(
      ({ core }) => core.main.engine === engine || isSessionWorkingWith(core, engine),
    )
  );
}

function isSessionWorkingWith(session: DesktopSession, engine: string) {
  return (
    session.switchTarget?.engine === engine ||
    session.attendant?.engine === engine ||
    (session.main.engine === engine &&
      (!!session.main.busy || session.main.state === "unknown")) ||
    session.tasks.some(
      (task) => task.engine === engine && activeTaskStates.includes(task.state),
    )
  );
}
