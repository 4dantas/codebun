import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import type { Coordinator } from "../../application/coordinator";
import { formatDateTime } from "../../presentation/format";
import { t } from "../../i18n/core";
import type { CommandInterface, CommandInvocation, LoadModal } from "./commands";

export function selectWorkspace({ core, interfaceActions, argumentText, loadModal }: CommandInvocation) {
  return openWorkspacePicker(core, interfaceActions, argumentText, loadModal);
}

export function showSessions({ core, interfaceActions, runReportingErrors }: CommandInvocation) {
  interfaceActions.modal({
    title: t("cmd.sessionsTitle"),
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

export async function openConversation({ core, interfaceActions }: CommandInvocation) {
  await interfaceActions.open(
    core.conversation.workspace.source ||
      core.conversation.workspace.folders[0]!.path,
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
  const showOtherWorkspaces = (): Promise<void> =>
    loadModal(
      t("cmd.otherWorkspaceTitle"),
      t("cmd.searchingWorkspaces"),
      async () => {
        const workspace = core.conversation.workspace;
        const activeFolder = workspace.folders.find(
          (root) => root.id === workspace.activeRootId,
        );
        const directory = workspace.source
          ? dirname(workspace.source)
          : activeFolder?.path || process.cwd();
        const workspacePaths = (await interfaceActions.workspaceDiscovery.findWorkspaces(directory)).filter(
          (path) => path !== workspace.source,
        );
        return {
          text: workspacePaths.length
            ? t("cmd.workspacesFound")
            : t("cmd.noOtherWorkspace"),
          choices: [
            {
              name: t("cmd.backToFolders"),
              description: workspace.name,
              value: "workspace:back",
            },
            ...workspacePaths.map((path) => ({
              name: basename(path),
              description: path,
              value: path,
            })),
          ],
          choose: async (value: string) => {
            if (value === "workspace:back") await showCurrentWorkspace();
            else if (workspacePaths.includes(value)) await interfaceActions.open(value);
            else throw new Error(t("cmd.workspaceNotListed"));
          },
        };
      },
    );
  const showCurrentWorkspace = (): Promise<void> =>
    loadModal(
      t("cmd.foldersTitle"),
      t("cmd.checkingFolders"),
      async () => {
        const workspace = core.conversation.workspace;
        const folders = await Promise.all(
          workspace.folders.map(async (root) => ({
            ...root,
            available: await isFolderAccessible(root.path),
          })),
        );
        const available = folders.filter((root) => root.available).length;
        const unavailable = folders.length - available;
        return {
          text: [
            `Workspace: ${workspace.name}`,
            ...(workspace.source
              ? [t("cmd.workspaceFile", { path: workspace.source })]
              : []),
            [
              t(folders.length === 1 ? "cmd.folderOne" : "cmd.folderMany", {
                count: folders.length,
              }),
              t(available === 1 ? "cmd.availableOne" : "cmd.availableMany", {
                count: available,
              }),
              t(
                unavailable === 1
                  ? "cmd.unavailableOne"
                  : "cmd.unavailableMany",
                { count: unavailable },
              ),
            ].join(" · "),
            t("cmd.chooseFolder"),
          ].join("\n"),
          selectedValue: `root:${workspace.activeRootId}`,
          choices: [
            ...folders.map((root) => ({
              name: `${root.name}${root.id === workspace.activeRootId ? ` · ${t("cmd.active")}` : ""} · ${t(root.available ? "cmd.available" : "cmd.unavailable")}`,
              description: root.path,
              value: `root:${root.id}`,
            })),
            {
              name: t("cmd.openOther"),
              description: t("cmd.openOtherDescription"),
              value: "workspace:other",
            },
          ],
          choose: async (value: string) => {
            if (value === "workspace:other") {
              await showOtherWorkspaces();
              return;
            }
            const root = core.conversation.workspace.folders.find(
              (root) => `root:${root.id}` === value,
            );
            if (!root) throw new Error(t("cmd.folderNotFound"));
            const available = await isFolderAccessible(root.path);
            root.available = available;
            if (!available)
              throw new Error(
                t("cmd.folderUnavailable", { path: root.path }),
              );
            if (root.id === core.conversation.workspace.activeRootId) return;
            await core.switch(
              core.conversation.engine,
              core.conversation.mode,
              undefined,
              root.id,
            );
          },
        };
      },
    );
  await showCurrentWorkspace();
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
