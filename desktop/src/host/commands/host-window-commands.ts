import { isDeepStrictEqual } from "node:util";
import { sessionGitHubAccount } from "../../../../src/application/github-accounts";
import { sessionEnvironment } from "../../../../src/adapters/engines/session-environment";
import { terminalScope } from "../sessions/machine-workspace";
import { basename, parse } from "node:path";
import { MACHINE_WORKSPACE_ID } from "../../../../src/domain/workspace-scope";
import { isLocale } from "../../../../src/i18n";
import { t } from "../../../../src/i18n/core";
import type { DesktopSession } from "../ports/session-port";
import { activeRoot, loadWorkspace } from "../../../../src/adapters/workspace/load";
import { notificationsKey, type Handlers } from "../ports/host-ports";
import type { HostCommandsContext } from "../ports/host-command-context";
import { isExternalUrl } from "./host-command-validation";
import { readEditorSnapshot } from "../sessions/editor-state";
import { selectTerminalShell } from "../workspace/terminals";

export function lifecycleCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    remoteStatus: () => context.remote.status(),
    remoteStart: ({ address }) => context.remote.start(address),
    remoteStop: () => context.remote.stop(),
    storageMaintenance: (input) => {
      if (input?.clean === true) context.maintenance.start();
      return context.maintenance.status();
    },
    ready: async () => {
      await context.swapQueue;
      context.isPageListening = true;
      context.markSeen(context.core.conversation.id);
      context.unsavedFileCount = 0;
      if (!context.hasAskedForUpdates) {
        context.hasAskedForUpdates = true;
        context.guarded("check updates", () => context.checkUpdates(true));
        context.startPeriodicUpdateCheck();
      }
      context.voice.reset();
      await context.btw.close();
      const snapshot = context.snapshot();
      context.primeSnapshot(snapshot);
      context.shouldResetTranscript = true;
      return {
        snapshot,
        transcript: context.transcript(),
        sessions: context.sessionsDelta(true),
      };
    },
  } satisfies Partial<Handlers>;
}

export function terminalCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    terminalOpen: async ({ cols, rows, rootId }) => {
      const root = context.project(rootId);
      const shell = selectTerminalShell();
      const { store, conversation } = context.core;
      const readGitHubAccount = () => sessionGitHubAccount(store, conversation.workspace.id, root.id);
      const githubAccount = readGitHubAccount();
      const environment = githubAccount && await sessionEnvironment({ githubAccount });
      if (conversation.workspace.id !== context.core.conversation.workspace.id || context.project(root.id).path !== root.path ||
          !isDeepStrictEqual(readGitHubAccount(), githubAccount))
        throw new Error(t("host.spaceUnavailable"));
      return context.terminals.open({
        command: [shell],
        ...(environment && { environment }),
        cwd: conversation.workspace.id === MACHINE_WORKSPACE_ID ? parse(root.path).root : root.path,
        rootId: root.id,
        workspaceId: terminalScope(conversation.workspace),
        title: `${root.name} · ${basename(shell)}`,
        kind: "shell",
        cols,
        rows,
      }).terminal;
    },
    terminalAttach: ({ id }) =>
      context.terminals.attach(id, terminalScope(context.core.conversation.workspace)),
    terminalReveal: ({ id }) =>
      context.terminals.reveal(id, terminalScope(context.core.conversation.workspace)),
    terminalWrite: ({ id, inputText }) =>
      context.terminals.write(
        id,
        inputText,
        terminalScope(context.core.conversation.workspace),
      ),
    terminalResize: ({ id, cols, rows }) =>
      context.terminals.resize(
        id,
        cols,
        rows,
        terminalScope(context.core.conversation.workspace),
      ),
    terminalClose: ({ id }) =>
      context.terminals.close(id, terminalScope(context.core.conversation.workspace)),
  } satisfies Partial<Handlers>;
}

export function windowCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    setLocale: ({ locale }) => {
      if (!isLocale(locale)) throw new Error(t("host.localeUnsupported"));
      context.setLocale(locale);
    },
    windowNew: async (input) => {
      const workspace = input ? await loadWorkspace(input.path) : undefined;
      await context.options.newWindow(
        workspace
          ? (workspace.source ?? activeRoot(workspace).path)
          : undefined,
      );
    },
    setUnsavedFileCount: ({ count }) => {
      context.unsavedFileCount = count > 0 ? count : 0;
    },
    editorState: (input) => {
      const snapshot = readEditorSnapshot(input);
      if (snapshot) context.setEditorSnapshot(snapshot);
      return null;
    },
    setNotificationsEnabled: ({ enabled }) => {
      context.core.store.setPreference(
        notificationsKey,
        enabled === false ? "0" : "1",
      );
      context.schedule();
    },
    openExternal: ({ url }) => {
      if (!isExternalUrl(url)) throw new Error(t("host.invalidUrl"));
      if (context.options.openExternal(url) === false)
        throw new Error(t("host.openFailed"));
    },
  } satisfies Partial<Handlers>;
}
