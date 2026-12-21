import { listMachines, executionPolicy } from "../execution/preferences";
import { terminalScope } from "../sessions/machine-workspace";
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Coordinator } from "../../../../src/application/coordinator";
import { errorMessage, type Attachment } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import {
  readClipboard,
  saveClipboardFile,
} from "../../../../src/adapters/process/clipboard";
import {
  fileAttachment,
  searchFiles,
  workspaceFiles,
  workspaceMentionPaths,
} from "../../../../src/adapters/workspace/composer-content";
import {
  checkpointFileRounds,
  readCheckpointFile,
} from "../../../../src/adapters/workspace/changes";
import {
  createEntry,
  listDirectory,
  moveEntry,
  readData,
  readPreview,
} from "../../../../src/adapters/workspace/files";
import {
  documentServiceId,
  isDocumentCommand,
  type DocumentCommands,
} from "../../contracts/document-commands";
import { documentT } from "../../contracts/document-i18n";
import { validDocumentName } from "../../contracts/document-name";
import type { Locale } from "../../contracts/protocol";
import {
  documentAttachment,
  documentBytes,
  isTextDocument,
} from "../documents";
import { localizeFileError } from "../../../../src/adapters/workspace/file-errors";
import { FileHistory, historyTarget } from "./file-history";
import { copyEntry } from "./file-operations";
import { resolveGeneratedImage, resolveWorkspaceFilePath } from "./file-resolve";
import {
  mentionAttachment,
  machineMentionSources,
  machineMentionText,
  conversationMentionText,
  terminalMentionText,
} from "./mentions";
import { Replacements } from "./replacements";
import { searchText } from "./search";
import type { Terminals } from "./terminals";
import { searchWorkspaceMentions } from "./workspace-mentions";

interface WorkspaceFilesHost {
  core(): Pick<Coordinator, "conversation" | "store" | "tasks">;
  root(): string;
  project(id?: string): { path: string };
  locale(): Locale;
  toast(kind: "info", text: string): void;
  pickFolder(): Promise<string | null | undefined>;
  pickFiles(): Promise<string[]>;
  openWorkspace(path: string): Promise<unknown>;
  trash(path: string): Promise<void>;
  terminals(): Pick<Terminals, "list" | "attach">;
}

const grantedFilesKey = "desktop:granted-files";
const maxAttachmentBytes = 25 * 1024 * 1024;
const fileListCacheMs = 15_000;
const maximumGrantedPaths = 200;
const fileOutsideProjectCode = "FILE_OUTSIDE_PROJECT";

type WorkspacePathKind = "files" | "mentionPaths";

function isMentionableTerminal(terminal: { kind: string }) {
  return terminal.kind === "shell" || terminal.kind === "command";
}

export class WorkspaceFiles {
  private readonly fileListsByRoot = new Map<
    string,
    {
      readAt: number;
      files?: Promise<string[]>;
      mentionPaths?: Promise<string[]>;
    }
  >();
  private authorizedPaths?: Set<string>;
  private readonly replacements = new Replacements(() => this.host.locale());

  constructor(private readonly host: WorkspaceFilesHost) {}

  invalidate() {
    this.fileListsByRoot.clear();
  }

  private searchRoots(rootId?: string) {
    const { folders } = this.host.core().conversation.workspace;
    if (rootId || folders.length === 1) return this.host.project(rootId).path;
    return folders.filter((root) => root.available).map((root) => root.path);
  }

  private cachedRootPaths(root: string, kind: WorkspacePathKind, shouldRefresh = false) {
    let cachedFiles = shouldRefresh
      ? undefined
      : this.fileListsByRoot.get(root);
    if (!cachedFiles || Date.now() - cachedFiles.readAt > fileListCacheMs) {
      cachedFiles = { readAt: Date.now() };
      this.fileListsByRoot.set(root, cachedFiles);
    }
    if (!cachedFiles[kind]) {
      const readPaths = kind === "files" ? workspaceFiles : workspaceMentionPaths;
      const rootPaths = readdir(root).then(() => readPaths(root));
      cachedFiles[kind] = rootPaths;
      void rootPaths.catch(() => {
        const current = this.fileListsByRoot.get(root);
        if (current?.[kind] === rootPaths) delete current[kind];
      });
    }
    return cachedFiles[kind];
  }

  private async rootFileList(root: string, shouldRefresh = false) {
    return this.cachedRootPaths(root, "files", shouldRefresh);
  }

  private async findMentionPaths(query: string, rootId?: string) {
    if (rootId) {
      const { path } = this.host.project(rootId);
      const entries = await this.cachedRootPaths(path, "mentionPaths");
      return searchWorkspaceMentions([{ path, name: basename(path), entries }], query, true);
    }
    const { folders } = this.host.core().conversation.workspace;
    const roots = await Promise.all(folders.filter((folder) => folder.available).map(async (folder) => {
      try {
        const entries = await this.cachedRootPaths(folder.path, "mentionPaths");
        return { path: folder.path, name: folder.name, entries };
      } catch {
        return undefined;
      }
    }));
    return searchWorkspaceMentions(roots.filter((root) => root !== undefined), query, false);
  }

  inside(path: string) {
    const target = isAbsolute(path)
      ? resolve(path)
      : resolve(this.host.root(), path);
    const isAllowed =
      this.host
        .core()
        .conversation.workspace.folders.some(
          (root) => target === root.path || target.startsWith(root.path + sep),
        ) || this.grantedPaths().has(target);
    if (!isAllowed)
      throw Object.assign(new Error(t("composer.invalidPath")), { code: fileOutsideProjectCode });
    return target;
  }

  private fileHistoryAccess(path: string) {
    const file = this.inside(path);
    const { id: workspaceId, folders } =
      this.host.core().conversation.workspace;
    const isGranted = this.grantedPaths().has(file);
    return {
      file,
      workspaceId,
      history: new FileHistory(this.host.core().store.path),
      isAllowed: (target: string) =>
        (isGranted && target === file) ||
        folders.some(
          (root) =>
            root.available &&
            target.startsWith(
              root.path.endsWith(sep) ? root.path : root.path + sep,
            ),
        ),
    };
  }

  private async checkpointAccess(path: string) {
    const { file, isAllowed } = this.fileHistoryAccess(path);
    const target = await historyTarget(file, isAllowed).catch(() => undefined);
    if (!target) return;
    for (const root of this.host.core().conversation.workspace.folders) {
      if (!root.available || !root.repository) continue;
      const repositoryRelativePath = relative(root.repository, target);
      if (
        repositoryRelativePath &&
        !repositoryRelativePath.startsWith("..") &&
        !isAbsolute(repositoryRelativePath)
      )
        return { root, repositoryRelativePath };
    }
  }

  private requirePathBelowRoot(path: string) {
    const target = this.inside(path);
    if (
      this.host
        .core()
        .conversation.workspace.folders.some((root) => root.path === target)
    )
      throw new Error(t("composer.invalidPath"));
    return target;
  }

  private grantedPaths() {
    if (!this.authorizedPaths)
      try {
        this.authorizedPaths = new Set(
          JSON.parse(
            this.host.core().store.preference(grantedFilesKey) || "[]",
          ) as string[],
        );
      } catch {
        this.authorizedPaths = new Set();
      }
    return this.authorizedPaths;
  }

  private grantFileAccess(paths: string[]) {
    const grantedPaths = this.grantedPaths();
    for (const path of paths) {
      grantedPaths.delete(path);
      grantedPaths.add(path);
    }
    this.authorizedPaths = new Set(
      [...grantedPaths].slice(-maximumGrantedPaths),
    );
    this.host
      .core()
      .store.setPreference(
        grantedFilesKey,
        JSON.stringify([...this.authorizedPaths]),
      );
  }

  private async attachDocumentText(
    attachment: Attachment,
  ): Promise<Attachment> {
    if (attachment.kind !== "file" || !isTextDocument(attachment.path))
      return attachment;
    try {
      return await documentAttachment(attachment.path);
    } catch (error) {
      this.host.toast(
        "info",
        documentT(this.host.locale())("documents.read.fallback", {
          name: attachment.name,
          reason: errorMessage(error),
        }),
      );
      return attachment;
    }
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

  readonly handlers: {
    [K in keyof DocumentCommands]: (
      ...commandArguments: Parameters<DocumentCommands[K]>
    ) =>
      | ReturnType<DocumentCommands[K]>
      | Promise<ReturnType<DocumentCommands[K]>>;
  } = {
    fileList: ({ path }) => listDirectory(this.inside(path)),
    fileRead: async ({ path, metadataOnly }) =>
      readPreview((await resolveGeneratedImage(path)) ?? this.inside(path), metadataOnly ? 0 : undefined),
    fileSave: ({ path, text, expectedMtimeMs, expectedText, format }) => {
      const { file, workspaceId, history, isAllowed } =
        this.fileHistoryAccess(path);
      return history.save(
        workspaceId,
        file,
        text,
        expectedMtimeMs,
        isAllowed,
        { expectedText, format: format ?? undefined },
      );
    },
    fileHistoryList: async ({ path }) => {
      const { file, workspaceId, history, isAllowed } =
        this.fileHistoryAccess(path);
      return (await historyTarget(file, isAllowed))
        ? history.list(workspaceId, file)
        : [];
    },
    fileHistoryRead: async ({ path, id }) => {
      const { file, workspaceId, history, isAllowed } =
        this.fileHistoryAccess(path);
      return (await historyTarget(file, isAllowed))
        ? history.read(workspaceId, file, id)
        : null;
    },
    fileCheckpoints: async ({ path }) => {
      const { conversation } = this.host.core();
      const checkpoint = await this.checkpointAccess(path);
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
      const checkpoint = await this.checkpointAccess(path);
      if (!checkpoint || checkpoint.root.id !== rootId) return null;
      return readCheckpointFile(
        checkpoint.root.repository!,
        this.host.core().conversation.id,
        String(checkpointRef),
        checkpoint.repositoryRelativePath,
      );
    },
    readFileBase64: async ({ path }) =>
      /\.pdf$/i.test(path)
        ? (await documentBytes(this.inside(path))).toString("base64")
        : readData(
            (await resolveGeneratedImage(path)) ?? this.inside(path),
            /\.(png|jpe?g|gif|webp|bmp|svg|ico)$/i.test(path)
              ? maxAttachmentBytes
              : undefined,
          ),
    fileSaveAs: async ({ sourcePath, text, suggestedName, format }) => {
      const {
        file: source,
        workspaceId,
        history,
      } = this.fileHistoryAccess(sourcePath);
      const name = suggestedName ?? basename(source);
      if (
        typeof name !== "string" ||
        !validDocumentName(name) ||
        name.trim() !== name
      )
        throw new Error(t("composer.invalidPath"));
      const destination = await this.host.pickFolder();
      if (!destination) return null;
      const savedCopy = await history.saveAs(
        workspaceId,
        join(destination, name),
        text,
        { source, format: format ?? undefined },
      );
      this.grantFileAccess([savedCopy.path]);
      this.invalidate();
      return savedCopy;
    },
    fileCreate: async ({ path, directory }) => {
      await createEntry(this.inside(path), directory === true);
      this.invalidate();
    },
    fileRename: async ({ from, to }) => {
      await moveEntry(this.requirePathBelowRoot(from), this.inside(to));
      this.invalidate();
    },
    fileCopy: async ({ from, to }) => {
      await copyEntry(
        this.requirePathBelowRoot(from),
        this.inside(to),
        this.host
          .core()
          .conversation.workspace.folders.filter((root) => root.available)
          .map((root) => root.path),
      );
      this.invalidate();
    },
    fileTrash: async ({ path }) => {
      await this.host.trash(this.requirePathBelowRoot(path));
      this.invalidate();
    },
    fileResolve: ({ path, directory, rootId }) =>
      resolveWorkspaceFilePath({
        path,
        directory,
        rootId,
        folders: this.host.core().conversation.workspace.folders,
        activeRootId: this.host.core().conversation.workspace.activeRootId,
        grants: this.grantedPaths(),
        worktrees: this.taskWorktrees(),
        listFiles: (rootPath, shouldRefresh) =>
          this.rootFileList(rootPath, shouldRefresh),
      }),
    fileSearch: async ({ query, rootId, folders: includeFolders }) => {
      if (includeFolders) return this.findMentionPaths(query, rootId);
      const roots = this.searchRoots(rootId);
      if (typeof roots === "string")
        return searchFiles(await this.rootFileList(roots), query);
      const matchesByRoot = await Promise.all(
        roots.map(async (root) => {
          const paths = searchFiles(await this.rootFileList(root).catch(() => []), query);
          return paths.map((path) => join(root, path));
        }),
      );
      return searchFiles([...new Set(matchesByRoot.flat())], query);
    },
    mentionSources: () => {
      const { store, conversation } = this.host.core();
      return {
        machines: machineMentionSources(listMachines()),
        terminals: this.host
          .terminals()
          .list(terminalScope(conversation.workspace))
          .filter((candidate) => isMentionableTerminal(candidate))
          .map(({ id, title }) => ({ id, title })),
        sessions: store
          .conversations(conversation.workspace.id)
          .filter((session) => session.id !== conversation.id)
          .slice(0, 12)
          .map(({ id, title }) => ({ id, title })),
      };
    },
    mentionRead: async ({ kind, id }) => {
      const { store, conversation } = this.host.core();
      const createAttachment = (text: string) =>
        mentionAttachment(randomUUID(), kind, text);
      if (kind === "machine") {
        const machine = listMachines().find((candidate) => candidate.id === id);
        if (!machine) throw new Error(t("mentions.machineGone"));
        return createAttachment(machineMentionText(machine, executionPolicy(this.host.core())));
      }
      if (kind === "terminal") {
        const terminal = this.host
          .terminals()
          .list(terminalScope(conversation.workspace))
          .find(
            (candidate) =>
              candidate.id === id && isMentionableTerminal(candidate),
          );
        if (!terminal) throw new Error(t("mentions.terminalGone"));
        return createAttachment(
          terminalMentionText(
            terminal.title,
            this.host.terminals().attach(terminal.id),
          ),
        );
      }
      const session = store
        .conversations(conversation.workspace.id)
        .find((session) => session.id === id);
      if (!session) throw new Error(t("mentions.sessionGone"));
      return createAttachment(
        conversationMentionText(
          session.title,
          store.messages(session.id, 60, undefined, undefined, true),
        ),
      );
    },
    searchText: ({ query, rootId, regex, matchCase }) =>
      searchText(this.searchRoots(rootId), query, { regex, matchCase }),
    replacePreview: ({ rootId, query, replacement, paths, regex, matchCase }) =>
      this.replacements.preview(
        this.host.project(rootId).path,
        query,
        replacement,
        paths,
        { regex, matchCase },
      ),
    replaceApply: ({ rootId, id }) =>
      this.replacements.apply(this.host.project(rootId).path, id),
    replaceUndo: ({ rootId, id }) =>
      this.replacements.apply(this.host.project(rootId).path, id, true),
    replaceLatest: ({ rootId }) =>
      this.replacements.latest(this.host.project(rootId).path),
    filePick: async (selectionOptions) => {
      const paths = (await this.host.pickFiles()).map((path) => resolve(path));
      const workspaceManifest =
        selectionOptions?.openWorkspace === true &&
        paths.find((path) => path.endsWith(".code-workspace"));
      if (workspaceManifest) await this.host.openWorkspace(workspaceManifest);
      const files = workspaceManifest
        ? paths.filter((path) => !path.endsWith(".code-workspace"))
        : paths;
      this.grantFileAccess(files);
      return files;
    },
    fileAttach: ({ paths }) =>
      Promise.all(
        paths.map(async (path) => {
          const attachment = await fileAttachment(path, this.host.root());
          if ("path" in attachment) this.grantFileAccess([attachment.path]);
          return this.attachDocumentText(attachment);
        }),
      ),

    attachBytes: async ({ name, base64 }) => {
      const encoded = typeof base64 === "string" ? base64 : "";
      const bytes =
        encoded.length > maxAttachmentBytes * 1.4
          ? undefined
          : Buffer.from(encoded, "base64");
      if (!bytes || bytes.length > maxAttachmentBytes)
        throw new Error(
          t("host.attachTooLarge", { limit: maxAttachmentBytes >> 20 }),
        );
      if (!bytes.length) throw new Error(t("host.attachEmpty"));
      const attachment = await saveClipboardFile(bytes, String(name ?? ""));
      if (attachment.kind === "file") {
        this.grantFileAccess([attachment.path]);
      }
      return this.attachDocumentText(attachment);
    },
    clipboardRead: async () => {
      const content = await readClipboard();
      if ("attachments" in content)
        this.grantFileAccess(
          content.attachments.flatMap((attachment) =>
            attachment.kind === "file" ? [attachment.path] : [],
          ),
        );
      return "attachments" in content
        ? {
            attachments: await Promise.all(
              content.attachments.map((attachment) =>
                this.attachDocumentText(attachment),
              ),
            ),
          }
        : content;
    },
  };
}
