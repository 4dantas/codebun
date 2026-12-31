import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { agentManifest } from "../../../../src/adapters/engines/manifest";
import { CatalogueRefresh } from "../../../../src/application/models";
import {
  proposeDiscoveredModels,
  refreshPublicModels,
} from "../../../../src/application/public-models";
import { errorMessage, terminalStates, type EngineId } from "../../../../src/domain/types";
import type { AgentUpdate, AppUpdate } from "../../../../src/domain/updates";
import { t } from "../../../../src/i18n/core";
import { AgentConnections } from "../../../../src/application/agent-connections";
import type { AgentConnectionStatus } from "../../../../src/domain/agent-connections";
import type { RtkStatus } from "../../../../src/domain/rtk";
import type { DesktopSession } from "../ports/session-port";
import { runLocalCommand as command } from "../../../../src/composition/local-commands";
import type { Modal } from "../../../../src/presentation/commands/commands";
import type { TerminalInfo } from "../../contracts/protocol";
import { mcpActions } from "../services/mcp-connections";
import { Btw } from "../sessions/btw";
import type { HostOptions } from "../ports/host-ports";
import type { Parked } from "../sessions/session-activity";
import { openWorkspace, currentWorkspaceSource } from "./window-workspaces";
import { connectedEngines, refreshModels } from "./window-models";
export { connectedEngines, refreshModels, pickerModels } from "./window-models";
export { type WorkspaceTarget, openWorkspace, recentWorkspaces, currentWorkspaceSource, activeRootPath } from "./window-workspaces";

export interface HostWindowContext<Session extends DesktopSession> {
  readonly liveSessions: () => Iterable<DesktopSession>;
  readonly isPageListening: boolean;
  readonly spaces: import("../sessions/project-spaces").WindowSpaces;
  readonly plugins: AgentConnections;
  readonly options: HostOptions;
  agentUpdates: AgentUpdate[];
  latestUpdateCheck?: symbol;
  appUpdate: AppUpdate | undefined;
  readonly schedule: () => void;
  guarded(operation: string, work: () => unknown): void;
  readonly core: Session;
  readonly parked: Map<string, Parked<Session>>;
  isBusy: (core: Session) => boolean;
  isInstallationStateRequested: boolean;
  probeRun: number;
  probes: AgentConnectionStatus[];
  rtkRun: number;
  rtkStatus: RtkStatus | undefined;
  readonly readRtkStatus: (root: string) => Promise<RtkStatus>;
  pendingModalChoice: { id: string; run: NonNullable<Modal["choose"]> } | undefined;
  isWelcomeScreen: boolean;
  readonly btw: Btw;
  closeRequest: () => boolean;
  startSession: (projectPath: string, firstMessage: string) => Promise<void>;
  login: (engine: EngineId) => Promise<TerminalInfo>;
  open: (
    path: string,
    resume: "last" | "new" | (string & {}),
    focus?: string,
  ) => Promise<void>;
  readonly catalogues: CatalogueRefresh;
  stopping: boolean;
  push: () => void;
}

export async function checkUpdates<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
  announce = false,
): Promise<void> {
  if (context.stopping) return;
  const check = Symbol();
  context.latestUpdateCheck = check;
  await Promise.all([
    checkAppUpdate(context, announce, check),
    refreshModelKnowledge(context),
  ]);
  if (context.stopping || context.latestUpdateCheck !== check) return;
  const available = await context.options.updates
    ?.available(connectedEngines(context))
    .catch(() => undefined);
  if (!available || context.stopping || context.latestUpdateCheck !== check) return;
  context.agentUpdates = available;
  context.schedule();
  if (announce && available.length)
    toast(
      context,
      "info",
      t("updates.available", {
        list: available
          .map((update) => `${agentManifest(update.engine).name} ${update.latest}`)
          .join(", "),
      }),
    );
}

async function refreshModelKnowledge<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
): Promise<void> {
  const { publicModels } = context.options;
  if (!publicModels) return;
  const { core } = context;
  const engines = connectedEngines(context);
  await Promise.allSettled([
    refreshPublicModels(core.store, publicModels, () => !core.closing),
    ...engines.map(async (engine) => refreshModels(context, core, engine)),
  ]);
  if (context.stopping || core.closing) return;
  for (const engine of engines)
    proposeDiscoveredModels(core.store, engine, core.cachedModels(engine));
}

async function checkAppUpdate<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
  announce: boolean,
  check: symbol,
): Promise<void> {
  const update = await context.options.appUpdates
    ?.available()
    .catch(() => undefined);
  if (context.stopping || context.latestUpdateCheck !== check) return;
  const isNewAnnouncement = update && update.latest !== context.appUpdate?.latest;
  context.appUpdate = update;
  context.schedule();
  if (announce && isNewAnnouncement)
    toast(context, "info", t("appUpdate.available", { version: update.latest }));
}

export function engineBusy<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
  engine: EngineId,
): boolean {
  return [context.core, ...[...context.parked.values()].map((parked) => parked.core)].some(
    (core) =>
      (core.main.engine === engine && context.isBusy(core)) ||
      core.tasks.some(
        (task) =>
          task.engine === engine && !terminalStates.includes(task.state),
      ),
  );
}

export function hasBusySession<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
): boolean {
  return [context.core, ...[...context.parked.values()].map((parked) => parked.core)].some(
    (core) =>
      context.isBusy(core) ||
      core.tasks.some((task) => !terminalStates.includes(task.state)),
  );
}

export async function refreshAgentConnections<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
): Promise<void> {
  if (context.stopping) return;
  context.isInstallationStateRequested = true;
  const probeGeneration = ++context.probeRun;
  const [probes] = await Promise.all([
    context.plugins.status().catch(() => undefined),
    refreshRtk(context).catch(() => undefined),
  ]);
  if (!probes || context.stopping || probeGeneration !== context.probeRun) return;
  context.probes = probes;
  context.schedule();
}

export async function refreshRtk<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
): Promise<RtkStatus> {
  const rtkGeneration = ++context.rtkRun;
  const workspace = context.core.conversation.workspace;
  const root =
    workspace.folders.find(
      (folder) => folder.id === workspace.activeRootId && folder.available,
    )?.path ?? dirname(currentWorkspaceSource(context));
  const status = await context.readRtkStatus(root);
  if (!context.stopping && rtkGeneration === context.rtkRun) {
    context.rtkStatus = status;
    context.schedule();
  }
  return status;
}

export function toast<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
  kind: "info" | "error",
  text: string,
): void {
  context.options.emit("toast", { kind, text });
}

export function runCommand<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
  work: () => unknown,
): void {
  const core = context.core;
  context.guarded("command", async () => {
    try { await work(); } catch (error) {
      if (context.stopping || context.core !== core) return;
      const message = errorMessage(error);
      core.notice = message;
      core.notify();
      toast(context, "error", message);
    }
  });
}

export function showModal<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
  modal: Modal | null,
): void {
  if (!modal) {
    context.pendingModalChoice = undefined;
    context.options.emit("modal", null);
    return;
  }
  const id = modal.id || randomUUID();
  context.pendingModalChoice = modal.choose ? { id, run: modal.choose } : undefined;
  context.options.emit("modal", {
    id,
    replaceId: modal.replaceId,
    kind: modal.kind,
    title: modal.title,
    text: modal.text,
    path: modal.path,
    choices: modal.choices,
    selectedValue: modal.selectedValue,
  });
}

export function runSlashCommand<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
  line: string,
): Promise<void> {
  const btw = /^\/btw(?:\s+([\s\S]*))?$/.exec(line);
  if (btw) {
    if (context.isWelcomeScreen) return Promise.reject(new Error(t("host.noFolder")));
    return context.btw.ask(btw[1] ?? "");
  }
  return command(context.core, line, {
    modal: (modal) => showModal(context, modal),
    mcpActions: (server) => mcpActions(context, server),
    selectTask: (id) => context.options.emit("navigate", { view: "task", id }),
    open: (path, resume, firstMessage) => firstMessage === undefined
      ? openWorkspace(context, path, resume ?? "new")
      : context.startSession(path, firstMessage),
    quit: async () => {
      if (context.closeRequest()) context.options.window("close");
    },
    login: async (engine) => {
      await context.login(engine);
    },
    files: () => context.options.emit("navigate", { view: "documents" }),
  });
}
