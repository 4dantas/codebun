import { dirname } from "node:path";
import { stateDirectory } from "../../../../src/adapters/storage/state-directory";
import { autopilotEnabledKey } from "../../../../src/domain/autopilot/settings";
import { autopilotController, initializeAutopilot } from "./autopilot-vms";
import { ensureMachineDirectory, machineWorkspace } from "../sessions/machine-workspace";
import { MACHINE_WORKSPACE_ID } from "../../../../src/domain/workspace-scope";
import { isExecutionPanelOpen, monitorHealth } from "../execution/health";
import { createMachineInventory } from "./machine-inventory";
import { attachExecutionPolicy } from "../execution/policy";
import { attachTaskBrowsers } from "../live/task-browsers";
import { computerController } from "../computer-control/controller";
import { t, variants } from "../../../../src/i18n/core";
import type { ControlServer } from "../../../../src/adapters/mcp/control";
import type { AgentConnections } from "../../../../src/application/agent-connections";
import type { Workspace } from "../../../../src/domain/types";
import { SessionOwnershipError } from "../../features/api/host";
import { createEditorAccess } from "../sessions/editor-access";
import { activeWork, readPrincipalFailure, working, type Parked } from "../sessions/session-activity";
import type { SessionOwnership } from "../sessions/session-ownership";
import type { DesktopSession } from "../ports/session-port";
import type {
  InitialSessionSettings,
  SessionSupervisionContext,
} from "../sessions/session-supervision";

const parkedDisposalDelayMs = 1500;
export const maxBackground = 10;

interface SessionPreparation<Session extends DesktopSession> {
  store: Session["store"];
  workspace: Workspace;
  sessionId: string | undefined;
  configure: (plugins: AgentConnections) => InitialSessionSettings | undefined;
  title?: string;
  discardNewOnFailure?: boolean;
}

type Reservation = ReturnType<SessionOwnership["reserve"]>;

export async function prepareSession<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  preparation: SessionPreparation<Session>,
) {
  const { store, sessionId: id, configure, title } = preparation;
  let reservation: Reservation;
  let core: Session | undefined;
  let control: ControlServer | undefined;
  try {
    if (id) reservation = reserveSavedSession(context, store, id);
    const workspace = await resolveSessionWorkspace(context, preparation);
    if (store.preference(autopilotEnabledKey) === "1") void initializeAutopilot();
    const plugins = context.makeAgentConnections(store);
    const initial = configure(plugins);
    core = context.makeCoordinator(
      store,
      workspace,
      plugins.adapters,
      id,
      initial,
    );
    if (!id) reservation = context.ownership.reserve(core.conversation.id)!;
    reservation!.core = core;
    attachSessionCapabilities(context, core, plugins);
    if (!id && title?.trim()) {
      core.conversation.title = title.trim();
      store.saveConversation(core.conversation);
    }
    control = context.makeControl(core);
    await control.start();
    if (context.stopping) throw new Error(t("core.sessionClosing"));
    return { core, control, plugins };
  } catch (error) {
    await abandonPreparation(context, preparation, { core, control, reservation });
    throw error;
  }
}

function reserveSavedSession<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  store: Session["store"],
  id: string,
) {
  const reservation = store.holder(id) ? undefined : context.ownership.reserve(id);
  if (!reservation) throw new SessionOwnershipError(t("store.sessionHeld"));
  return reservation;
}

async function resolveSessionWorkspace<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  { store, workspace, sessionId }: SessionPreparation<Session>,
) {
  if (workspace.id !== MACHINE_WORKSPACE_ID) return workspace;
  const saved = sessionId ? store.conversation(sessionId) : undefined;
  if (saved && saved.workspace.id !== MACHINE_WORKSPACE_ID)
    throw new Error(t("core.conversationOtherWorkspace"));
  const resolved = saved
    ? machineWorkspace(context.options.statePath, saved.workspace.activeRootId)
    : workspace;
  await ensureMachineDirectory(resolved);
  return resolved;
}

function attachSessionCapabilities<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  core: Session,
  plugins: AgentConnections,
) {
  const isForeground = () => core === context.core;
  const { statePath } = context.options;
  core.engineEnabled = plugins.connected;
  plugins.canStart = (engine) => core.availableEngines().includes(engine);
  core.canRememberPrincipalDefaults = isForeground;
  attachExecutionPolicy(core, plugins);
  core.machines = createMachineInventory(core);
  core.disposeExecution = monitorHealth(core, () => isForeground() && isExecutionPanelOpen(context.options));
  attachTaskBrowsers(core);
  core.computerControl = computerController.attach(core);
  core.autopilot = autopilotController.attach(core, statePath ? dirname(statePath) : stateDirectory());
  core.editor = createEditorAccess(context, isForeground);
}

async function abandonPreparation<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  { store, sessionId, discardNewOnFailure }: SessionPreparation<Session>,
  { core, control, reservation }: { core?: Session; control?: ControlServer; reservation: Reservation },
) {
  if (core) {
    try {
      if (!sessionId && discardNewOnFailure)
        store.deleteUndispatchedConversation(core.conversation.id);
    } finally {
      await close(context, core, control);
    }
    return;
  }
  try {
    store.close();
  } finally {
    if (sessionId && reservation) context.ownership.release(sessionId, reservation);
  }
}

export function close<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  core: Session,
  control?: ControlServer,
): Promise<void> {
  const pendingShutdown = context.shutdowns.get(core);
  if (pendingShutdown) return pendingShutdown;
  const id = core.conversation.id;
  context.closingCores.add(core);
  context.workingSince.delete(id);
  const cleanup = Promise.resolve().then(async () => {
    try {
      try {
        core.taskBrowsers?.dispose();
        core.computerControl?.dispose();
        try {
          await core.autopilot?.dispose();
        } finally {
          await core.shutdown();
        }
      } finally {
        await control?.close();
      }
    } finally {
      context.ownership.release(id, core);
    }
  });
  context.shutdowns.set(core, cleanup);
  const forgetShutdown = () => {
    context.shutdowns.delete(core);
  };
  void cleanup.then(forgetShutdown, forgetShutdown);
  return cleanup;
}

export async function leaveCurrentSession<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
): Promise<void> {
  const core = context.core;
  core.taskBrowsers?.releaseControls();
  context.voice.dictationCancel();
  await context.voice.callEnd();
  await context.btw.close();
  core.off("change", context.onSessionChange);
  if (!working(core)) return close(context, core, context.control);
  const parked = createParkedSession(context, {
    core,
    control: context.control,
    plugins: context.plugins,
    source: context.currentWorkspaceSource(),
    wasWaitingForPermission: core.permissions.length > 0,
  });
  context.parked.set(core.conversation.id, parked);
  core.on("change", parked.onSessionChange);
}

export function resumeParked<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  parked: Parked<Session>,
): void {
  clearTimeout(parked.disposalTimer);
  parked.core.off("change", parked.onSessionChange);
  context.parked.delete(parked.core.conversation.id);
  if (
    context.workingSince.has(parked.core.conversation.id) &&
    !activeWork(parked.core)
  )
    context.recordFinished(parked.core.conversation.id, false);
  context.core = parked.core;
  context.control = parked.control;
  context.plugins = parked.plugins;
  context.core.on("change", context.onSessionChange);
  context.core.followPermittedSameAgentEngine();
}

export function createParkedSession<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  session: Omit<Parked<Session>, "onSessionChange" | "disposalTimer">,
): Parked<Session> {
  const parked: Parked<Session> = {
    ...session,
    onSessionChange: () =>
      context.guarded("background change", () =>
        reviewParkedSession(context, parked),
      ),
  };
  return parked;
}

export function reviewParkedSession<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  parked: Parked<Session>,
): void {
  const { core } = parked;
  if (context.parked.get(core.conversation.id) !== parked) return;
  context.checkNotifications(core);
  context.schedule();
  const title = core.conversation.title;
  const isWaiting = core.permissions.length > 0;
  if (isWaiting && !parked.wasWaitingForPermission)
    context.toast("info", t("host.backgroundWaiting", { title }));
  parked.wasWaitingForPermission = isWaiting;
  if (working(core)) {
    clearTimeout(parked.disposalTimer);
    parked.disposalTimer = undefined;
    return;
  }
  if (parked.disposalTimer) return;
  context.recordFinished(core.conversation.id, true);
  const failure = readPrincipalFailure(core.store, core.conversation.id);
  if (failure) {
    const label = t(failure === "uncertain" ? "state.unknown" : "state.failed");
    const notice = core.notice && !variants("state.idle").includes(core.notice) ? core.notice : undefined;
    context.toast("error", [title, label, notice].filter(Boolean).join(" · "));
  } else {
    context.toast("info", t("host.backgroundDone", { title }));
  }
  scheduleParkedDisposal(context, parked);
}

function scheduleParkedDisposal<Session extends DesktopSession>(
  context: SessionSupervisionContext<Session>,
  parked: Parked<Session>,
): void {
  const { core } = parked;
  parked.disposalTimer = setTimeout(
    () =>
      context.guarded("background disposal", async () => {
        parked.disposalTimer = undefined;
        if (
          context.parked.get(core.conversation.id) !== parked ||
          working(core)
        )
          return;
        if (context.swapsInProgress > 0)
          return scheduleParkedDisposal(context, parked);
        context.parked.delete(core.conversation.id);
        core.off("change", parked.onSessionChange);
        context.schedule();
        await close(context, core, parked.control);
      }),
    parkedDisposalDelayMs,
  );
}
