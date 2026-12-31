import { updateCommands } from "./update-commands";
import { accountCommands, pluginCommands } from "./account-commands";
import { executorCommands } from "./executor-commands";
import { MACHINE_WORKSPACE_ID } from "../../../../src/domain/workspace-scope";
import { type EngineId } from "../../../../src/domain/types";
import { recoverDelivery } from "../execution/recovery";
import { t, textIn } from "../../../../src/i18n/core";
import { inspectNativeResource } from "../../../../src/application/native-inspection";
import { learningModes } from "../../../../src/domain/models/types";
import { agentManifest } from "../../../../src/adapters/engines/manifest";
import type { DesktopSession } from "../ports/session-port";
import {
  buildAgentResources,
} from "../../../../src/adapters/workspace/agent-profile";
import { inventory } from "../../../../src/adapters/workspace/extensions";
import type { Handlers } from "../ports/host-ports";
import type { HostCommandsContext } from "../ports/host-command-context";
import { requireEngine } from "./host-command-validation";
export { installInBackground } from "./installation-commands";
export { registryCommands } from "./registry-commands";

export function agentSettingCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    ...modelCommands(context),
    ...delegationCommands(context),
    ...executorCommands(context),
  } satisfies Partial<Handlers>;
}

function modelCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    configure: (input) => context.configure(context.core, input),
    models: () => listPickerModels(context),
    agentResources: (input) =>
      describeAgentResources(context.core, input?.engine),
    setAvailability: ({ scope, availability }) => {
      if (scope !== "workspace" && scope !== "session" && scope !== "space")
        throw new Error(t("core.availabilityInvalid"));
      context.core.setAvailability(scope, availability ?? undefined);
    },
  } satisfies Partial<Handlers>;
}

async function listPickerModels<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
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
}

function delegationCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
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
  } satisfies Partial<Handlers>;
}

export function engineCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    ...pluginCommands(context),
    ...accountCommands(context),
    ...updateCommands(context),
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
