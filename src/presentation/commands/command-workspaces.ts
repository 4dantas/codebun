import { MACHINE_WORKSPACE_ID } from "../../domain/workspace-scope";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { Coordinator } from "../../application/coordinator";
import { formatDateTime } from "../../presentation/format";
import { t } from "../../i18n/core";
import type { Workspace } from "../../domain/types";
import type { CommandInterface, CommandInvocation, LoadModal } from "./commands";

export function selectWorkspace({ core, interfaceActions, argumentText, loadModal }: CommandInvocation) {
  return openWorkspacePicker(core, interfaceActions, argumentText, loadModal);
}

export function showSessions({ core, interfaceActions, runReportingErrors }: CommandInvocation) {
  interfaceActions.modal({
    title: t(core.conversation.workspace.id === MACHINE_WORKSPACE_ID ? "host.sessions" : "cmd.sessionsTitle"),
    selectedValue: core.conversation.id,
    choices: core.store
      .conversations(core.conversation.workspace.id)
      .map((conversation) => {
        const busy = !!core.store.holder(conversation.id);
        return {
          name: conversation.title,
          description: `${conversation.engine} · ${formatDateTime(conversation.createdAt)}${busy ? ` · ${t("cmd.busyElsewhere")}` : ""}`,
          value: conversation.id,
          busy,
        };
      }),
    choose: (value) => {
      if (value === core.conversation.id || core.store.holder(value)) return;
      runReportingErrors(() =>
        interfaceActions.open(
          core.conversation.workspace.source ||
            core.conversation.workspace.folders[0]!.path,
          value,
        ),
      );
    },
  });
}

export async function openConversation({ core, interfaceActions, argumentText }: CommandInvocation) {
  await interfaceActions.open(
    core.conversation.workspace.source ||
      core.conversation.workspace.folders[0]!.path,
    undefined,
    argumentText,
  );
}

async function openWorkspacePicker(
  core: Coordinator,
  interfaceActions: CommandInterface,
  argumentText: string,
  loadModal: LoadModal,
): Promise<void> {
  if (argumentText) {
    await interfaceActions.open(resolve(argumentText));
    return;
  }
  await loadModal(
    t("cmd.foldersTitle"),
    t("cmd.checkingFolders"),
    () => describeCurrentWorkspace(core),
  );
}

async function describeCurrentWorkspace(core: Coordinator) {
  const workspace = core.conversation.workspace;
  const folders = await Promise.all(
    workspace.folders.map(async (root) => ({
      ...root,
      available: await isFolderAccessible(root.path),
    })),
  );
  return {
    text: workspaceSummary(workspace, folders),
    selectedValue: `root:${workspace.activeRootId}`,
    choices: folders.map((root) => ({
      name: `${root.name}${root.id === workspace.activeRootId ? ` · ${t("cmd.active")}` : ""} · ${t(root.available ? "cmd.available" : "cmd.unavailable")}`,
      description: root.path,
      value: `root:${root.id}`,
    })),
    choose: (value: string) => activateFolder(core, value),
  };
}

function workspaceSummary(workspace: Workspace, folders: Workspace["folders"]): string {
  const isMachine = workspace.id === MACHINE_WORKSPACE_ID;
  return [
    isMachine ? workspace.name : t("cmd.projectName", { name: workspace.name }),
    ...(workspace.source && !isMachine
      ? [t("cmd.workspaceFile", { path: workspace.source })]
      : []),
    folderCounts(folders),
    t("cmd.chooseFolder"),
  ].join("\n");
}

function folderCounts(folders: Workspace["folders"]): string {
  const available = folders.filter((root) => root.available).length;
  const unavailable = folders.length - available;
  return [
    t(folders.length === 1 ? "cmd.folderOne" : "cmd.folderMany", {
      count: folders.length,
    }),
    t(available === 1 ? "cmd.availableOne" : "cmd.availableMany", {
      count: available,
    }),
    t(unavailable === 1 ? "cmd.unavailableOne" : "cmd.unavailableMany", {
      count: unavailable,
    }),
  ].join(" · ");
}

async function activateFolder(core: Coordinator, value: string): Promise<void> {
  const root = core.conversation.workspace.folders.find(
    (root) => `root:${root.id}` === value,
  );
  if (!root) throw new Error(t("cmd.folderNotFound"));
  const available = await isFolderAccessible(root.path);
  root.available = available;
  if (!available)
    throw new Error(t("cmd.folderUnavailable", { path: root.path }));
  if (root.id === core.conversation.workspace.activeRootId) return;
  await core.switch(
    core.conversation.engine,
    { mode: core.conversation.mode, rootId: root.id },
  );
}

async function isFolderAccessible(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isDirectory()) return false;
    await access(path, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
