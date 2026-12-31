import { basename, join } from "node:path";
import {
  checkpointFileRounds,
  readCheckpointFile,
} from "../../../../src/adapters/workspace/changes";
import { t } from "../../../../src/i18n/core";
import { validDocumentName } from "../../contracts/document-name";
import type { FileAccess } from "./file-access";
import { historyTarget } from "./file-history";
import type { FileIndex } from "./file-index";
import type { DocumentHandlers, WorkspaceFilesHost } from "./workspace-host";

interface HistoryHandlerContext {
  host: Pick<WorkspaceFilesHost, "core" | "pickFolder">;
  access: FileAccess;
  index: FileIndex;
}

export function historyHandlers({ host, access, index }: HistoryHandlerContext) {
  return {
    fileSave: ({ path, text, expectedMtimeMs, expectedText, format }) => {
      const { file, workspaceId, history, isAllowed } =
        access.fileHistoryAccess(path);
      return history.save(
        { workspace: workspaceId, path: file },
        { text, mtimeMs: expectedMtimeMs, expectedText, format: format ?? undefined },
        isAllowed,
      );
    },
    fileHistoryList: async ({ path }) => {
      const { file, workspaceId, history, isAllowed } =
        access.fileHistoryAccess(path);
      return (await historyTarget(file, isAllowed))
        ? history.list(workspaceId, file)
        : [];
    },
    fileHistoryRead: async ({ path, id }) => {
      const { file, workspaceId, history, isAllowed } =
        access.fileHistoryAccess(path);
      return (await historyTarget(file, isAllowed))
        ? history.read(workspaceId, file, id)
        : null;
    },
    fileCheckpoints: async ({ path }) => {
      const { conversation } = host.core();
      const checkpoint = await access.checkpointAccess(path);
      if (!checkpoint) return [];
      const { root, repositoryRelativePath } = checkpoint;
      return (
        await checkpointFileRounds(
          root.repository!,
          conversation.id,
          repositoryRelativePath,
        )
      ).map(({ ref, number, createdAt }) => ({
        checkpointRef: ref,
        number,
        createdAt,
        rootId: root.id,
        sessionTitle: conversation.title,
      }));
    },
    readFileCheckpoint: async ({ path, rootId, checkpointRef }) => {
      const checkpoint = await access.checkpointAccess(path);
      if (!checkpoint || checkpoint.root.id !== rootId) return null;
      return readCheckpointFile(
        checkpoint.root.repository!,
        host.core().conversation.id,
        String(checkpointRef),
        checkpoint.repositoryRelativePath,
      );
    },
    fileSaveAs: async ({ sourcePath, text, suggestedName, format }) => {
      const {
        file: source,
        workspaceId,
        history,
      } = access.fileHistoryAccess(sourcePath);
      const name = suggestedName ?? basename(source);
      if (
        typeof name !== "string" ||
        !validDocumentName(name) ||
        name.trim() !== name
      )
        throw new Error(t("composer.invalidPath"));
      const destination = await host.pickFolder();
      if (!destination) return null;
      const savedCopy = await history.saveAs(
        workspaceId,
        join(destination, name),
        text,
        { source, format: format ?? undefined },
      );
      access.grantFileAccess([savedCopy.path]);
      index.invalidate();
      return savedCopy;
    },
  } satisfies Partial<DocumentHandlers>;
}
