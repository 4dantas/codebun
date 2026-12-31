import { isAbsolute, relative, resolve, sep } from "node:path";
import { t } from "../../../../src/i18n/core";
import { FileHistory, historyTarget } from "./file-history";
import type { WorkspaceFilesHost } from "./workspace-host";

const grantedFilesKey = "desktop:granted-files";
const maximumGrantedPaths = 200;
const fileOutsideProjectCode = "FILE_OUTSIDE_PROJECT";

export class FileAccess {
  private authorizedPaths?: Set<string>;

  constructor(private readonly host: Pick<WorkspaceFilesHost, "core" | "root">) {}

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

  fileHistoryAccess(path: string) {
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

  async checkpointAccess(path: string) {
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

  requirePathBelowRoot(path: string) {
    const target = this.inside(path);
    if (
      this.host
        .core()
        .conversation.workspace.folders.some((root) => root.path === target)
    )
      throw new Error(t("composer.invalidPath"));
    return target;
  }

  grantedPaths() {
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

  grantFileAccess(paths: string[]) {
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
}
