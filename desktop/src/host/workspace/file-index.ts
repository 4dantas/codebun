import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  searchFiles,
  workspaceFiles,
  workspaceMentionPaths,
} from "../../../../src/adapters/workspace/composer-content";
import type { WorkspaceFilesHost } from "./workspace-host";
import { searchWorkspaceMentions } from "./workspace-mentions";

const fileListCacheMs = 15_000;

type WorkspacePathKind = "files" | "mentionPaths";

export class FileIndex {
  private readonly fileListsByRoot = new Map<
    string,
    {
      readAt: number;
      files?: Promise<string[]>;
      mentionPaths?: Promise<string[]>;
    }
  >();

  constructor(private readonly host: Pick<WorkspaceFilesHost, "core" | "project">) {}

  invalidate() {
    this.fileListsByRoot.clear();
  }

  searchRoots(rootId?: string) {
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

  async rootFileList(root: string, shouldRefresh = false) {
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

async search(query: string, rootId?: string) {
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
  }

  findPaths(query: string, rootId: string | undefined, includeFolders: boolean | undefined) {
    return includeFolders ? this.findMentionPaths(query, rootId) : this.search(query, rootId);
  }
}
