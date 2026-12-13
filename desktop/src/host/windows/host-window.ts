import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { agentManifest } from "../../../../src/adapters/engines/manifest";
import { CatalogueRefresh } from "../../../../src/application/models";
import {
  errorMessage,
  terminalStates,
  type EngineId,
  type ModelOption,
} from "../../../../src/domain/types";
import type { AgentUpdate, AppUpdate } from "../../../../src/domain/updates";
import { activeRoot } from "../../../../src/domain/workspace";
import { t } from "../../../../src/i18n/core";
import { AgentConnections } from "../../../../src/application/agent-connections";
import type { AgentConnectionStatus } from "../../../../src/domain/agent-connections";
import type { RtkStatus } from "../../../../src/domain/rtk";
import type { DesktopSession } from "../ports/session-port";
import { runLocalCommand as command } from "../../../../src/composition/local-commands";
import type { Modal } from "../../../../src/presentation/commands/commands";
import type { TerminalInfo } from "../../contracts/protocol";
import { Btw } from "../sessions/btw";
import type { HostOptions } from "../ports/host-ports";
import { recentsKey, workspaceKey } from "../ports/host-ports";
import { addProject, recentPaths } from "../sessions/host-projects";
import type { Parked } from "../sessions/session-activity";

const maxRecentWorkspaces = 12;

export interface HostWindowContext<Session extends DesktopSession> {
  readonly plugins: AgentConnections;
  readonly options: HostOptions;
  agentUpdates: AgentUpdate[];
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

export function connectedEngines<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
): EngineId[] {
  return context.plugins.ids().filter((id) => context.plugins.connected(id));
}

export async function checkUpdates<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
  announce = false,
): Promise<void> {
  await checkAppUpdate(context, announce);
  const available = await context.options.updates
    ?.available(connectedEngines(context))
    .catch(() => undefined);
  if (!available) return;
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

async function checkAppUpdate<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
  announce: boolean,
): Promise<void> {
  const update = await context.options.appUpdates
    ?.available()
    .catch(() => undefined);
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
  context.isInstallationStateRequested = true;
  const probeGeneration = ++context.probeRun;
  const [probes] = await Promise.all([
    context.plugins.status().catch(() => undefined),
    refreshRtk(context).catch(() => undefined),
  ]);
  if (!probes || probeGeneration !== context.probeRun) return;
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
  if (rtkGeneration === context.rtkRun) {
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
    selectTask: (id) => context.options.emit("navigate", { view: "task", id }),
    open: (path, resume) => openWorkspace(context, path, resume ?? "new"),
    quit: async () => {
      if (context.closeRequest()) context.options.window("close");
    },
    login: async (engine) => {
      await context.login(engine);
    },
    files: () => context.options.emit("navigate", { view: "documents" }),
  });
}

export async function openWorkspace<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
  path: string,
  resume: "last" | "new" | (string & {}),
  focus?: string,
): Promise<void> {
  await context.open(path, resume, focus);
  const store = context.core.store;
  const source = currentWorkspaceSource(context);
  store.setPreference(workspaceKey, source);
  store.setPreference(
    recentsKey,
    JSON.stringify(
      [source, ...recentWorkspaces(context).filter((recent) => recent !== source)].slice(0, maxRecentWorkspaces),
    ),
  );
  addProject(store, source);
  context.isWelcomeScreen = false;
  context.schedule();
}

export function recentWorkspaces<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
): string[] {
  return recentPaths(context.core.store);
}

export function currentWorkspaceSource<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
): string {
  const workspace = context.core.conversation.workspace;
  return workspace.source || workspace.folders[0]!.path;
}

export function activeRootPath<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
): string {
  return activeRoot(context.core.conversation.workspace).path;
}

export function refreshModels<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
  core: Session,
  engine: EngineId,
  force = false,
): Promise<boolean> {
  const adapter = context.plugins.adapters[engine];
  const isPrincipal = core.main.engine === engine;
  const session = isPrincipal ? core.main.session : undefined;
  if (
    !adapter ||
    !context.plugins.connected(engine) ||
    core.closing ||
    (isPrincipal && core.main.busy && !session)
  )
    return Promise.resolve(false);
  const cwd = activeRoot(core.conversation.workspace).path;
  const listModels = session
    ? session.listModels && (() => session.listModels!())
    : adapter.listModels
      ? () => adapter.listModels!(cwd)
      : adapter.seedModels && !core.cachedModels(engine).length
        ? () => adapter.seedModels!(cwd)
        : undefined;
  if (!listModels) return Promise.resolve(false);
  return context.catalogues
    .refresh(engine, core.store, listModels, force)
    .then((changed) => {
      if (changed && core === context.core && !context.stopping) context.push();
      return changed;
    });
}

export function pickerModels<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
  core: Session,
  engine: EngineId,
  models = core.cachedModels(engine),
): ModelOption[] {
  const allowed = core.allowedModels(engine);
  const selected =
    engine === core.conversation.engine ? core.conversation.model : undefined;
  return allowed
    ? models.filter(
        (model) => allowed.includes(model.id) || model.id === selected,
      )
    : models;
}
