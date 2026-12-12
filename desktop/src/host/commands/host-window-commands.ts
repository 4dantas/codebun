import { basename } from "node:path";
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
      context.shouldResetTranscript = true;
      context.unsavedFileCount = 0;
      context.unretainedDrafts.clear();
      if (!context.hasAskedForUpdates) {
        context.hasAskedForUpdates = true;
        context.guarded("check updates", () => context.checkUpdates(true));
        context.startPeriodicUpdateCheck();
      }
      context.voice.reset();
      await context.btw.close();
      const snapshot = context.snapshot();
      context.primeSnapshot(snapshot);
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
    terminalOpen: ({ cols, rows, rootId }) => {
      const root = context.project(rootId);
      const shell = selectTerminalShell();
      return context.terminals.open({
        command: [shell],
        cwd: root.path,
        rootId: root.id,
        workspaceId: context.core.conversation.workspace.id,
        title: `${root.name} · ${basename(shell)}`,
        kind: "shell",
        cols,
        rows,
      }).terminal;
    },
    terminalAttach: ({ id }) =>
      context.terminals.attach(id, context.core.conversation.workspace.id),
    terminalReveal: ({ id }) =>
      context.terminals.reveal(id, context.core.conversation.workspace.id),
    terminalWrite: ({ id, inputText }) =>
      context.terminals.write(
        id,
        inputText,
        context.core.conversation.workspace.id,
      ),
    terminalResize: ({ id, cols, rows }) =>
      context.terminals.resize(
        id,
        cols,
        rows,
        context.core.conversation.workspace.id,
      ),
    terminalClose: ({ id }) =>
      context.terminals.close(id, context.core.conversation.workspace.id),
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
    windowAction: ({ action }) => context.options.window(action),
    windowNew: async (input) => {
      const workspace = input ? await loadWorkspace(input.path) : undefined;
      await context.options.newWindow(
        workspace
          ? (workspace.source ?? activeRoot(workspace).path)
          : undefined,
      );
    },
    setWindowZoom: ({ level }) =>
      context.options.zoom(Math.min(2, Math.max(0.5, Number(level) || 1))),
    fileDraftWindows: () => context.options.draftWindows?.() ?? [],
    fileDraftRisk: ({ workspaceId, path, atRisk }) => {
      if (workspaceId !== context.core.conversation.workspace.id) return;
      if (atRisk) context.unretainedDrafts.add(path);
      else context.unretainedDrafts.delete(path);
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
