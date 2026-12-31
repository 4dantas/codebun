import { MACHINE_WORKSPACE_ID } from "../../../../src/domain/workspace-scope";
import { errorMessage, isEngine, type EngineId } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import { agentManifest } from "../../../../src/adapters/engines/manifest";
import type { DesktopSession } from "../ports/session-port";
import type { Handlers } from "../ports/host-ports";
import type { HostCommandsContext } from "../ports/host-command-context";
import { AgentUpdateActivity } from "../services/agent-update-activity";
export { installInBackground } from "./installation-commands";
export { registryCommands } from "./registry-commands";

export function updateCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  const activity = context.options.updates?.activity ?? new AgentUpdateActivity();
  return {
    agentUpdate: ({ engine } = {}) => updateAgents(context, activity, engine),
    appUpdate: (input) => updateApp(context, input),
  } satisfies Partial<Handlers>;
}

function selectEnginesToUpdate<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  activity: AgentUpdateActivity,
  engine: EngineId | undefined,
) {
  if (engine !== undefined && !isEngine(engine))
    throw new Error(t("cmd.chooseEngine"));
  const selected = context.connectedEngines().filter((id) => !engine || id === engine);
  const enginesToUpdate = selected.filter((id) => !activity.isUpdating(id));
  if (selected.length && !enginesToUpdate.length) throw new Error(t("updates.running"));
  const busy = enginesToUpdate.find((id) => context.engineBusy(id));
  if (busy) throw new Error(t("updates.busy", { name: agentManifest(busy).name }));
  return enginesToUpdate;
}

async function updateAgents<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  activity: AgentUpdateActivity,
  engine: EngineId | undefined,
) {
  const updates = context.options.updates;
  if (!updates) throw new Error(t("updates.unavailable"));
  const enginesToUpdate = selectEnginesToUpdate(context, activity, engine);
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
}

async function updateApp<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  input: Parameters<Handlers["appUpdate"]>[0],
) {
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
}
