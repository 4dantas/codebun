import { realpathSync, watch as watchFiles } from "node:fs";
import { realpath, readFile, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { t } from "../../../../src/i18n/core";
import { coalesceMs } from "./feature-slot";

export const maxOutputLength = 1 << 20;

export interface FileScope {
  inside: (path: string) => string;
  root: () => string;
  assertEnabled: () => void;
  callback: (work: () => unknown) => void;
  lease: (stop: () => void) => () => void;
}

export const resolveDirectoryIn = ({ inside, root }: FileScope, path = ".") =>
  inside(realpathSync(inside(isAbsolute(path) ? path : resolve(root(), path))));

export async function readFeatureFile({ inside, root, assertEnabled }: FileScope, path: string) {
  const requested = inside(resolve(root(), path));
  try {
    const resolved = inside(await realpath(requested));
    assertEnabled();
    if ((await stat(resolved)).size > maxOutputLength)
      throw new Error(t("plugins.fileTooLarge"));
    return await readFile(resolved, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return undefined;
    throw error;
  }
}

export function watchFeatureFolder(
  scope: FileScope,
  path: string | undefined,
  listener: (paths: string[]) => unknown,
) {
  const folder = resolveDirectoryIn(scope, path);
  let changedPaths = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flushChanges = () =>
    scope.callback(() => {
      const paths = [...changedPaths];
      changedPaths = new Set();
      return listener(paths);
    });
  const watcher = watchFiles(folder, { recursive: true }, (_event, name) => {
    if (!name) return;
    changedPaths.add(String(name));
    clearTimeout(timer);
    timer = setTimeout(flushChanges, coalesceMs);
  });
  const stop = scope.lease(() => {
    clearTimeout(timer);
    watcher.close();
  });
  watcher.on("error", stop);
  return stop;
}
