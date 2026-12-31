import { copyEntry } from "./file-operations";
import {
  createEntry,
  listDirectory,
  moveEntry,
  readData,
  readPreview,
} from "../../../../src/adapters/workspace/files";
import { localizeFileError } from "../../../../src/adapters/workspace/file-errors";
import {
  documentServiceId,
  isDocumentCommand,
} from "../../contracts/document-commands";
import { documentBytes } from "../documents";
import { attachmentHandlers, maxAttachmentBytes } from "./attachment-handlers";
import { FileAccess } from "./file-access";
import { FileIndex } from "./file-index";
import { resolveGeneratedImage, resolveWorkspaceFilePath } from "./file-resolve";
import { historyHandlers } from "./history-handlers";
import { mentionHandlers } from "./mention-handlers";
import { Replacements } from "./replacements";
import { searchText } from "./search";
import type { DocumentHandlers, WorkspaceFilesHost } from "./workspace-host";

export class WorkspaceFiles {
  private readonly replacements = new Replacements(() => this.host.locale());
  private readonly access: FileAccess;
  private readonly index: FileIndex;

  constructor(private readonly host: WorkspaceFilesHost) {
    this.access = new FileAccess(host);
    this.index = new FileIndex(host);
  }

  invalidate() {
    this.index.invalidate();
  }

  inside(path: string) {
    return this.access.inside(path);
  }

  request(
    serviceId: string,
    command: string,
    commandInput: unknown,
  ): Promise<unknown> | undefined {
    if (serviceId !== documentServiceId || !isDocumentCommand(command))
      return undefined;
    const handler = this.handlers[command] as (
      commandInput: unknown,
    ) => unknown;
    return Promise.resolve().then(() => handler(commandInput)).catch((error) => {
      throw localizeFileError(error, this.host.locale());
    });
  }

  private taskWorktrees() {
    return this.host.core().tasks.flatMap((task) =>
      task.changeSet?.worktree
        ? [
            {
              worktree: task.changeSet.worktree,
              executionRoot: task.changeSet.executionRoot,
              rootId: task.rootId,
            },
          ]
        : [],
    );
  }

  private documentHandlers(): DocumentHandlers {
    return {
      ...this.fileHandlers(),
      ...historyHandlers({ host: this.host, access: this.access, index: this.index }),
      ...mentionHandlers(this.host),
      ...attachmentHandlers(this.host, this.access),
    };
  }

  private fileHandlers() {
    return {
      fileList: ({ path }) => listDirectory(this.inside(path)),
      fileRead: async ({ path, metadataOnly }) =>
        readPreview((await resolveGeneratedImage(path)) ?? this.inside(path), metadataOnly ? 0 : undefined),
      readFileBase64: async ({ path }) =>
        /\.pdf$/i.test(path)
          ? (await documentBytes(this.inside(path))).toString("base64")
          : readData(
              (await resolveGeneratedImage(path)) ?? this.inside(path),
              /\.(png|jpe?g|gif|webp|bmp|svg|ico)$/i.test(path)
                ? maxAttachmentBytes
                : undefined,
            ),
      fileCreate: async ({ path, directory }) => {
        await createEntry(this.inside(path), directory === true);
        this.invalidate();
      },
      fileRename: async ({ from, to }) => {
        await moveEntry(this.access.requirePathBelowRoot(from), this.inside(to));
        this.invalidate();
      },
      fileCopy: async ({ from, to }) => {
        await copyEntry(
          this.access.requirePathBelowRoot(from),
          this.inside(to),
          this.host
            .core()
            .conversation.workspace.folders.filter((root) => root.available)
            .map((root) => root.path),
        );
        this.invalidate();
      },
      fileTrash: async ({ path }) => {
        await this.host.trash(this.access.requirePathBelowRoot(path));
        this.invalidate();
      },
      fileResolve: ({ path, directory, rootId }) =>
        resolveWorkspaceFilePath({
          path,
          directory,
          rootId,
          folders: this.host.core().conversation.workspace.folders,
          activeRootId: this.host.core().conversation.workspace.activeRootId,
          grants: this.access.grantedPaths(),
          worktrees: this.taskWorktrees(),
          listFiles: (rootPath, shouldRefresh) =>
            this.index.rootFileList(rootPath, shouldRefresh),
        }),
      fileSearch: ({ query, rootId, folders: includeFolders }) =>
        this.index.findPaths(query, rootId, includeFolders),
      searchText: ({ query, rootId, regex, matchCase }) =>
        searchText(this.index.searchRoots(rootId), query, { regex, matchCase }),
      replacePreview: ({ rootId, query, replacement, paths, regex, matchCase }) =>
        this.replacements.preview(this.host.project(rootId).path, {
          query,
          replacement,
          paths,
          options: { regex, matchCase },
        }),
      replaceApply: ({ rootId, id }) =>
        this.replacements.apply(this.host.project(rootId).path, id),
      replaceUndo: ({ rootId, id }) =>
        this.replacements.apply(this.host.project(rootId).path, id, true),
      replaceLatest: ({ rootId }) =>
        this.replacements.latest(this.host.project(rootId).path),
    } satisfies Partial<DocumentHandlers>;
  }

  private cachedHandlers?: DocumentHandlers;

  get handlers() {
    return (this.cachedHandlers ??= this.documentHandlers());
  }
}
